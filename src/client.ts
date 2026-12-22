// Tiny HTTP client for the RareCloud /v1 surface. Same envelope shape
// the CLI + Terraform provider use: { ok: true, data: ... } or
// { ok: false, error: { code, message } }.
//
// Idempotency-Key handling lives here, once, for every tool: a POST made with
// the `idempotent` option on a route the API covers (see idempotency.ts) carries
// the header, and only such a POST is ever retried.

import { randomUUID } from 'node:crypto';
import { SERVER_VERSION } from './version.js';
import { prepareSecretDir } from './secretFiles.js';
import {
  deliverSecrets,
  hasSecretDelivery,
  secretDeliveryOption,
  type SecretDelivery,
  type SecretRequest,
  type WithSecretDelivery,
} from './secretDelivery.js';
import {
  isIdempotentPostPath,
  type ReplayInfo,
  IN_PROGRESS_RETRY_AFTER_CAP_SECONDS,
  IN_PROGRESS_MAX_RETRIES,
  GENERATED_KEY_TRANSPORT_RETRIES,
} from './idempotency.js';

export interface RareCloudClientConfig {
  endpoint: string;
  token: string;
  userAgent?: string;
  /** Test seam: how to wait before a retry. Default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Injected fetch. Default: the global fetch. An embedding host (e.g. the API
   * serving MCP in-process) passes one that routes requests into its own app.
   * It is called without a `this` binding.
   */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>;
  /** How credentials in an answer are delivered (secretDelivery.ts). Default: `inline`. */
  secretDelivery?: SecretDelivery;
}

export interface APIErrorPayload {
  code: string;
  message: string;
  /** Optional field-level details some errors carry, e.g. [{ field: 'size', message: 'size_unavailable' }]. */
  details?: unknown;
}

/** One `{ field, message }` entry of an API error's details. */
export interface APIErrorDetail {
  field?: string;
  message?: string;
}

/**
 * The guidance an agent gets when the user made a resource read-only for agents
 * and API tokens (HTTP 403 RESOURCE_PROTECTED). The one place it is worded.
 */
export const RESOURCE_PROTECTED_GUIDANCE =
  'The user made this resource read-only for agents and API tokens, so this request was refused and ' +
  'nothing was changed. Agents can still list it and read its details, but cannot change it or read its ' +
  'credentials. Do not retry, and do not try to reach the same result through another tool. If the change ' +
  'is really wanted, ask the user to turn API access on for this resource';

function describeError(payload: APIErrorPayload): string {
  if (payload.code === 'RESOURCE_PROTECTED') {
    const link = /https?:\/\/[^\s"'<>]+/.exec(payload.message ?? '')?.[0]?.replace(/[.,;:)]+$/, '');
    return `[RESOURCE_PROTECTED] ${RESOURCE_PROTECTED_GUIDANCE} in the console${link ? `: ${link}` : '.'}`;
  }
  if (payload.code === 'IDEMPOTENCY_KEY_REUSED') {
    return (
      `[${payload.code}] ${payload.message} Nothing was run. Use a new idempotency_key (or omit it) for a ` +
      'different request; reuse a key only to retry the exact same request.'
    );
  }
  return `[${payload.code}] ${payload.message}`;
}

export interface APIErrorDetails {
  /** HTTP status, when an answer arrived. */
  status?: number;
  /** Retry-After in seconds, when the answer carried one. */
  retryAfterSeconds?: number;
  /** The answer never arrived (network drop, timeout) or a gateway replaced it. */
  transport?: boolean;
}

export class APIError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  readonly transport: boolean;
  /** The envelope's `details` array, when the API sent one (never part of the message). */
  readonly details?: APIErrorDetail[];
  constructor(payload: APIErrorPayload, details: APIErrorDetails = {}) {
    super(describeError(payload));
    this.code = payload.code;
    if (Array.isArray(payload.details)) {
      this.details = payload.details.filter(
        (d): d is APIErrorDetail => d !== null && typeof d === 'object' && !Array.isArray(d),
      );
    }
    this.status = details.status;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.transport = details.transport ?? false;
  }
}

/** Options for a POST that may carry an Idempotency-Key. */
export interface IdempotentPostOptions {
  /** The agent's own key; when absent one UUIDv4 is generated for this call. */
  key?: string;
  /** Called when the API answered with a replay of an earlier identical request. */
  onReplay?: (info: ReplayInfo) => void;
}

export interface PostOptions {
  /**
   * Send an Idempotency-Key and retry safely. Honoured only on a route the API
   * covers (idempotency.ts); on any other path the POST goes out plain.
   */
  idempotent?: IdempotentPostOptions;
  /**
   * Extra request headers, additive over Authorization / User-Agent /
   * Content-Type. Used by exactly one call site today
   * (create_registry_kubernetes_manifest): that endpoint's default response is a raw
   * `application/yaml` manifest for a plain `curl | kubectl apply -f -` flow,
   * and it only answers with the structured `{credential,manifest,secret}`
   * JSON envelope when the request carries `Accept: application/json`.
   * Ignored on the idempotent path.
   */
  headers?: Record<string, string>;
  /** The credentials this answer may hold. They travel with the request: one client serves many calls at once. */
  secret?: SecretRequest;
}

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: APIErrorPayload;
  secretsOmittedOnReplay?: unknown;
}

/** Response facts a caller can ask for next to the data (see RareCloudClient.get). */
export interface ResponseMeta {
  /** Categories named by the X-Partial-Results header: the list is incomplete without them. */
  partialResults?: string[];
}

interface DoResult<T> {
  data: T;
  replayed: boolean;
  partialResults: string[];
  secretsOmittedOnReplay: string[];
}

const DEFAULT_IN_PROGRESS_WAIT_SECONDS = 5;
const GATEWAY_STATUSES = new Set([502, 503, 504]);

/** `ovpn` or `conf` (WireGuard) when a Content-Disposition header names such a file. Never another: it could be run. */
function vpnExtensionIn(disposition: string | null): string | undefined {
  const name = /filename\*?=(?:UTF-8'')?"?([^";]+)/i.exec(disposition ?? '')?.[1];
  return /\.(ovpn|conf)$/i.exec(name?.trim() ?? '')?.[1].toLowerCase();
}

export class RareCloudClient {
  private readonly delivery: SecretDelivery;

  constructor(private readonly config: RareCloudClientConfig) {
    this.delivery = secretDeliveryOption(config.secretDelivery);
  }

  async get<T = unknown>(
    path: string,
    query?: Record<string, string | number | undefined>,
    meta?: ResponseMeta,
    secret?: SecretRequest,
  ): Promise<T> {
    const url = this.url(path, query);
    const r = await this.do<T>('GET', url, undefined, {}, secret);
    if (meta && r.partialResults.length > 0) meta.partialResults = r.partialResults;
    return r.data;
  }

  /**
   * GET for a plain-text endpoint (sandbox logs): a 2xx body is returned verbatim,
   * never JSON-parsed. A failure still carries the JSON envelope and throws the
   * same APIError (code, message, status) as every other call.
   */
  async getText(path: string, query?: Record<string, string | number | undefined>): Promise<string> {
    return (await this.fetchText(path, query)).text;
  }

  /**
   * GET for a plain-text endpoint whose body IS a credential (the VPN config).
   * Inline: the text, verbatim. Otherwise, and whenever the API answers with links
   * instead of the text, `data` with `secretDelivery` and no value.
   */
  async getSecretText(path: string, secret: SecretRequest): Promise<{ text: string } | { data: WithSecretDelivery }> {
    const { text, disposition } = await this.fetchText(path, undefined, secret);
    try {
      const env = JSON.parse(text) as Envelope<unknown> | null;
      if (env?.ok === true && hasSecretDelivery(env.data)) return { data: env.data };
    } catch {
      /* the text itself */
    }
    if (this.delivery === 'inline' || text === '') return { text };
    const data = await deliverSecrets(this.delivery, text, { ...secret, ext: vpnExtensionIn(disposition) });
    return { data: data as WithSecretDelivery };
  }

  private async fetchText(
    path: string,
    query?: Record<string, string | number | undefined>,
    secret?: SecretRequest,
  ): Promise<{ text: string; disposition: string | null }> {
    const url = this.url(path, query);
    let resp: Response;
    let text: string;
    try {
      resp = await (this.config.fetch ?? fetch)(url, { method: 'GET', headers: this.baseHeaders() });
      text = await resp.text();
    } catch (e) {
      throw new APIError({ code: 'NETWORK_ERROR', message: (e as Error).message }, { transport: true });
    }
    if (resp.status >= 200 && resp.status < 300) {
      return { text, disposition: resp.headers?.get?.('Content-Disposition') ?? null };
    }
    let env: Envelope<unknown> | null = null;
    try {
      env = JSON.parse(text) as Envelope<unknown>;
    } catch {
      /* not an envelope: reported below */
    }
    if (env?.error) {
      const ra = Number.parseInt(resp.headers?.get?.('Retry-After') ?? '', 10);
      throw new APIError(env.error, {
        status: resp.status,
        retryAfterSeconds: Number.isFinite(ra) && ra >= 0 ? ra : undefined,
      });
    }
    throw new APIError(
      { code: 'INVALID_RESPONSE', message: this.unreadable('GET', resp.status, text, secret) },
      { status: resp.status, transport: GATEWAY_STATUSES.has(resp.status) },
    );
  }

  async post<T = unknown>(path: string, body?: unknown, opts: PostOptions = {}): Promise<T> {
    if (opts.idempotent && isIdempotentPostPath(path)) {
      return this.postIdempotent<T>(path, body, opts.idempotent, opts.secret);
    }
    return this.change<T>('POST', path, body, opts.headers, opts.secret);
  }

  async put<T = unknown>(path: string, body?: unknown, secret?: SecretRequest): Promise<T> {
    return this.change<T>('PUT', path, body, undefined, secret);
  }

  async patch<T = unknown>(path: string, body?: unknown, secret?: SecretRequest): Promise<T> {
    return this.change<T>('PATCH', path, body, undefined, secret);
  }

  async delete<T = unknown>(path: string, secret?: SecretRequest): Promise<T> {
    return this.change<T>('DELETE', path, undefined, undefined, secret);
  }

  private async change<T>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
    secret?: SecretRequest,
  ): Promise<T> {
    await this.checkSecretDir(secret);
    return (await this.do<T>(method, this.url(path), body, headers, secret)).data;
  }

  /**
   * Before a request that creates a credential to be saved: a directory that
   * cannot hold it stops the call while nothing exists yet.
   */
  private async checkSecretDir(secret: SecretRequest | undefined): Promise<void> {
    if (secret === undefined || this.delivery !== 'file') return;
    try {
      await prepareSecretDir();
    } catch (e) {
      throw new Error(
        `Nothing was sent: this tool saves a credential to a file, and its directory cannot be used ` +
          `(${(e as Error).message}). Tell the user; run the tool again once it is fixed.`,
      );
    }
  }

  /** The message for a body that is not the API's envelope; it is quoted only when it cannot be a credential. */
  private unreadable(method: string, status: number, text: string, secret: SecretRequest | undefined): string {
    if (secret === undefined || this.delivery === 'inline') {
      return `Non-JSON response (HTTP ${status}): ${text.slice(0, 200)}`;
    }
    const ran = method === 'GET' ? '' : ' The request may have gone through: check before you repeat it.';
    return `Non-JSON response (HTTP ${status}), not shown because it may hold a credential.${ran}`;
  }

  // One logical operation = one key. A generated key earns one transport retry
  // (the agent cannot retry with a key it never saw); an agent-supplied key gets
  // none (the agent retries with it). IDEMPOTENCY_IN_PROGRESS is waited out a
  // bounded number of times either way. Every other error is final.
  private async postIdempotent<T>(
    path: string,
    body: unknown,
    opts: IdempotentPostOptions,
    secret?: SecretRequest,
  ): Promise<T> {
    await this.checkSecretDir(secret);
    const key = opts.key ?? randomUUID();
    let transportRetries = opts.key === undefined ? GENERATED_KEY_TRANSPORT_RETRIES : 0;
    let inProgressRetries = IN_PROGRESS_MAX_RETRIES;
    const url = this.url(path);
    for (;;) {
      try {
        const r = await this.do<T>('POST', url, body, { 'Idempotency-Key': key }, secret);
        if (r.replayed) opts.onReplay?.({ secretsOmittedOnReplay: r.secretsOmittedOnReplay });
        return r.data;
      } catch (e) {
        if (!(e instanceof APIError)) throw e;
        if (e.transport && transportRetries > 0) {
          transportRetries--;
          continue;
        }
        if (e.code === 'IDEMPOTENCY_IN_PROGRESS' && inProgressRetries > 0) {
          inProgressRetries--;
          const secs = Math.min(e.retryAfterSeconds ?? DEFAULT_IN_PROGRESS_WAIT_SECONDS, IN_PROGRESS_RETRY_AFTER_CAP_SECONDS);
          await this.sleep(secs * 1000);
          continue;
        }
        throw e;
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    if (this.config.sleep) return this.config.sleep(ms);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private url(path: string, query?: Record<string, string | number | undefined>): string {
    const url = new URL(this.config.endpoint + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === '') continue;
        url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  private baseHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.token}`,
      'User-Agent': this.config.userAgent ?? `rarecloud-mcp/${SERVER_VERSION}`,
      // On every request, so that the API also withholds a credential no tool here declares.
      ...(this.delivery === 'link' ? { 'X-RareCloud-Secret-Delivery': 'link' } : {}),
    };
  }

  private async do<T>(
    method: string,
    url: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
    secret?: SecretRequest,
  ): Promise<DoResult<T>> {
    const headers: Record<string, string> = { ...this.baseHeaders(), ...extraHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let resp: Response;
    let text: string;
    try {
      resp = await (this.config.fetch ?? fetch)(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      text = await resp.text();
    } catch (e) {
      throw new APIError({ code: 'NETWORK_ERROR', message: (e as Error).message }, { transport: true });
    }

    const header = (name: string): string | null => resp.headers?.get?.(name) ?? null;

    // A bare 204 No Content (revoke_registry_credential, delete_registry_tag,
    // delete_registry_manifest, and any future DELETE-style route with no body)
    // has an EMPTY text body. JSON.parse('') throws, which used to map every one
    // of these successful calls to a false INVALID_RESPONSE error. An empty body
    // on a 2xx status is a success with nothing to report ({} as T, the same as
    // a `{data: undefined}` envelope). An empty body on a NON-2xx status is still
    // an error, just one with no envelope to read a code from, so it maps to a
    // synthetic HTTP_<status> code.
    if (text.trim() === '') {
      if (resp.ok) {
        return { data: {} as T, replayed: false, partialResults: [], secretsOmittedOnReplay: [] };
      }
      throw new APIError(
        { code: `HTTP_${resp.status}`, message: `HTTP ${resp.status} (empty body)` },
        { status: resp.status, transport: GATEWAY_STATUSES.has(resp.status) },
      );
    }

    let env: Envelope<T>;
    try {
      env = JSON.parse(text) as Envelope<T>;
    } catch {
      throw new APIError(
        {
          code: 'INVALID_RESPONSE',
          message: this.unreadable(method, resp.status, text, secret),
        },
        // A gateway timeout/error page in place of the API's answer: the request
        // may or may not have run, exactly like a dropped connection.
        { status: resp.status, transport: GATEWAY_STATUSES.has(resp.status) },
      );
    }

    if (!env.ok) {
      const ra = Number.parseInt(header('Retry-After') ?? '', 10);
      throw new APIError(env.error ?? { code: 'UNKNOWN', message: `HTTP ${resp.status}` }, {
        status: resp.status,
        retryAfterSeconds: Number.isFinite(ra) && ra >= 0 ? ra : undefined,
      });
    }

    const data = (env.data ?? ({} as T)) as T;
    const replayed = header('Idempotent-Replayed')?.toLowerCase() === 'true';
    const omitted = env.secretsOmittedOnReplay ?? (data as { secretsOmittedOnReplay?: unknown } | null)?.secretsOmittedOnReplay;
    const partialResults = (header('X-Partial-Results') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    const secretsOmittedOnReplay = Array.isArray(omitted) ? omitted.filter((s): s is string => typeof s === 'string') : [];
    return {
      data:
        this.delivery === 'inline'
          ? data
          : ((await deliverSecrets(this.delivery, data, secret, replayed ? secretsOmittedOnReplay : [])) as T),
      replayed,
      partialResults,
      secretsOmittedOnReplay,
    };
  }
}

export function clientFromEnv(secretDelivery?: SecretDelivery): RareCloudClient {
  const endpoint = process.env.RARECLOUD_API_ENDPOINT?.replace(/\/$/, '') ?? 'https://api.rarecloud.io';
  const token = process.env.RARECLOUD_API_TOKEN;
  if (!token) {
    throw new APIError({
      code: 'MISSING_TOKEN',
      message: 'Set RARECLOUD_API_TOKEN to your personal access token (Dashboard → Account → API tokens).',
    });
  }
  return new RareCloudClient({ endpoint, token, secretDelivery });
}
