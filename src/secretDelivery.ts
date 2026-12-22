// How a credential in an API answer reaches the person without passing through
// the model. One place, used by the client right after an answer is parsed, so a
// tool never holds a value it could format by mistake.
//
//   inline  the value stays in the result (the default for library callers)
//   link    the API is asked for console links instead of values
//   file    the value is saved to a private file and the result gives its path
//
// A tool names its secret fields in `secretFields`, as paths under `data`: `a.b`,
// `proxies[].password`, or '' for the whole body of a plain-text answer. In link
// and file mode an answer in a shape the path does not expect is withheld as a
// whole, never shown, and a credential that no tool declares is found by the name
// of its field.

import { writeSecretFile } from './secretFiles.js';

export type SecretDelivery = 'inline' | 'link' | 'file';

const MODES: readonly string[] = ['inline', 'link', 'file'] satisfies SecretDelivery[];

/** The option as given by a caller, checked: a typo must not quietly mean `inline`. */
export function secretDeliveryOption(value: SecretDelivery | undefined): SecretDelivery {
  if (value === undefined) return 'inline';
  if (!MODES.includes(value)) throw new Error(`secretDelivery must be one of ${MODES.join(', ')}`);
  return value;
}

/** The stdio server saves to files; RARECLOUD_MCP_INLINE_SECRETS=1 gives the values back in the result. */
export function stdioSecretDelivery(env: Record<string, string | undefined> = process.env): SecretDelivery {
  return env.RARECLOUD_MCP_INLINE_SECRETS === '1' ? 'inline' : 'file';
}

const KINDS = {
  kubeconfig: { label: 'Kubeconfig', ext: 'yaml' },
  's3-key': { label: 'Object Storage key', ext: 'env' },
  'registry-credential': { label: 'Registry credential', ext: 'txt' },
  'registry-manifest': { label: 'Registry pull secret for Kubernetes', ext: 'yaml' },
  'vm-password': { label: 'Root password for the web console', ext: 'txt' },
  'app-password': { label: 'App and root password', ext: 'txt' },
  'server-password': { label: 'Windows password', ext: 'txt' },
  'proxy-list': { label: 'Proxy list', ext: 'json' },
  'proxy-credentials': { label: 'Proxy password', ext: 'txt' },
  'vpn-config': { label: 'VPN config', ext: 'ovpn' },
  email: { label: 'Email body', ext: 'html' },
  secret: { label: 'Credential', ext: 'txt' },
} as const;

export type SecretKind = keyof typeof KINDS;

/** What one request says about the credentials its answer may hold. Never stored on the client. */
export interface SecretRequest {
  fields: readonly string[];
  /** One kind, or a kind per field for a tool that returns one of several. */
  kind?: SecretKind | Readonly<Record<string, SecretKind>>;
  /** Names the file; without it the id in the answer does. */
  resource?: string;
  /** File extension, when the answer itself says it. */
  ext?: string;
}

/** One entry of `secretDelivery` in a result: where a credential is, or how to get a new one. */
export interface SecretDeliveryEntry {
  kind: string;
  label: string;
  fields: string[];
  /** file: the file on this machine. */
  savedTo?: string;
  /** link: a console page that shows it again. */
  url?: string;
  /** link: a console page that shows it once. */
  oneTimeUrl?: string;
  expiresAt?: string;
  /** Neither a file nor a link: `nextStep` says what to do. */
  unavailable?: true;
  nextStep?: string;
}

/** An answer whose credentials went to files or links. */
export interface WithSecretDelivery {
  secretDelivery: SecretDeliveryEntry[];
}

/** True when an answer says where its credentials are instead of holding them. */
export function hasSecretDelivery(data: unknown): data is WithSecretDelivery {
  const entries = isObject(data) ? data.secretDelivery : undefined;
  return Array.isArray(entries) && entries.length > 0;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// --- how to get a credential that is not here any more ------------------------

const NEW_PASSWORD =
  "It cannot be read again. Ask the user to set a new root password on the server's page in the console.";
const NEW_REGISTRY_CREDENTIAL =
  'It cannot be read again. Make a new one (create_registry_credential, or create_registry_kubernetes_manifest ' +
  'for a manifest) and revoke this one with revoke_registry_credential.';
const PROXY_AGAIN =
  "The user can read it on the proxy's page in the console, or call the tool that reads it again " +
  '(get_proxy_list, get_proxy_request_list, get_proxy_auth or get_residential_global_credentials).';

const NEXT_STEP: Readonly<Record<string, string>> = {
  kubeconfig:
    "The user can download it on the cluster's page in the console, or call download_cluster_kubeconfig with a " +
    'credential_id from list_cluster_kubeconfigs (get_cluster_kubeconfig for a short-lived one).',
  secretAccessKey:
    'It cannot be read again. Make a new key with create_object_storage_key and delete this one with ' +
    'delete_object_storage_key.',
  secret: NEW_REGISTRY_CREDENTIAL,
  manifest: NEW_REGISTRY_CREDENTIAL,
  consolePassword: NEW_PASSWORD,
  appPassword: NEW_PASSWORD,
  serverPassword: NEW_PASSWORD,
  password: PROXY_AGAIN,
  rotationUrl: PROXY_AGAIN,
  statusUrl: PROXY_AGAIN,
  html: 'The user can read the email on the Emails page in the console.',
  '': "The user can download it on the proxy's page in the console, or call get_proxy_vpn_config again.",
};

const lastKey = (field: string): string => field.split('.').pop() ?? '';

/** What to do about each of these fields, each step once. */
function nextStep(fields: readonly string[]): string {
  const steps = fields.map((f) => NEXT_STEP[lastKey(f)] ?? 'The user can get it, or a new one, in the console.');
  return [...new Set(steps)].join(' ');
}

// --- taking the values out ------------------------------------------------------

interface Taken {
  field: string;
  value: unknown;
}

/** Field names that hold a credential in any answer. The API withholds the same ones when it is asked for links. */
const SECRET_FIELD_NAMES: ReadonlySet<string> = new Set([
  'consolePassword', 'appPassword', 'serverPassword', 'password', 'rootPassword', 'secretAccessKey', 'secret',
  'kubeconfig', 'privateKey', 'private_key', 'token', 'access_token', 'refresh_token', 'rotationUrl', 'otpauthUrl',
  'qrDataUrl', 'backupCodes', 'manifest',
]);

/** Sets every value under one of those names to null, at any depth, and adds it to `taken`. */
function takeUndeclared(node: unknown, taken: Taken[], at = ''): void {
  if (Array.isArray(node)) {
    for (const item of node) takeUndeclared(item, taken, `${at}[]`);
  } else if (isObject(node)) {
    for (const [key, value] of Object.entries(node)) {
      const field = at === '' ? key : `${at}.${key}`;
      const holdsOne = value !== null && value !== '' && typeof value !== 'boolean' && SECRET_FIELD_NAMES.has(key);
      if (holdsOne) {
        taken.push({ field, value });
        node[key] = null;
      } else if (key !== 'labels') {
        // The customer names a sandbox label, so `token` in there is no credential of ours.
        takeUndeclared(value, taken, field);
      }
    }
  }
}

/**
 * A copy of `data` without its credentials, and their values: the ones at
 * `fields`, then any other under a name that holds one. A path that meets
 * another shape than it names takes the whole of what it met.
 */
export function takeSecrets(data: unknown, fields: readonly string[]): { data: unknown; taken: Taken[] } {
  const holder = { root: structuredClone(data) };
  const taken: Taken[] = [];
  for (const field of fields) {
    const steps = field === '' ? [] : field.split('.').flatMap((s) => (s.endsWith('[]') ? [s.slice(0, -2), '[]'] : [s]));
    const take = (node: unknown, at: number, clear: () => void): void => {
      if (node === null || node === undefined || node === '') return;
      const step = steps[at];
      if (step === undefined) {
        taken.push({ field, value: node });
        clear();
      } else if (Array.isArray(node)) {
        const next = step === '[]' ? at + 1 : at;
        node.forEach((item, i) => take(item, next, () => { node[i] = null; }));
      } else if (step !== '[]' && isObject(node)) {
        take(node[step], at + 1, () => { node[step] = null; });
      } else {
        taken.push({ field, value: node });
        clear();
      }
    };
    take(holder.root, 0, () => { holder.root = null; });
  }
  takeUndeclared(holder.root, taken);
  return { data: holder.root, taken };
}

// --- delivering them ----------------------------------------------------------------

function kindOf(req: SecretRequest, field: string): SecretKind {
  if (typeof req.kind === 'string') return req.kind;
  return req.kind?.[field] ?? 'secret';
}

/** The id the answer gives its resource, for the file name of a tool that has none in its arguments. */
function idIn(data: unknown): string {
  if (!isObject(data)) return '';
  const nested = [data.service, data.credential].filter(isObject).map((o) => o.id);
  const id = [data.serviceId, data.id, ...nested].find((v) => typeof v === 'string' || typeof v === 'number');
  return id === undefined ? '' : String(id);
}

/** One file per answer: a single value as it is, an S3 key as a .env, anything else as the whole answer in JSON. */
function fileContent(kind: SecretKind, req: SecretRequest, data: unknown, taken: Taken[]): { ext: string; content: string } {
  const ext = req.ext ?? KINDS[kind].ext;
  // The manifest already holds the secret, and `kubectl apply -f` needs it as YAML.
  const manifest = kind === 'registry-manifest' ? taken.find((t) => t.field === 'manifest') : undefined;
  const [only] = manifest ? [manifest] : taken.length === 1 && !taken[0].field.includes('[]') ? taken : [];
  if (typeof only?.value !== 'string') return { ext: 'json', content: `${JSON.stringify(data, null, 2)}\n` };
  if (kind === 's3-key') {
    const id = isObject(data) && typeof data.accessKeyId === 'string' ? `AWS_ACCESS_KEY_ID=${data.accessKeyId}\n` : '';
    return { ext, content: `${id}AWS_SECRET_ACCESS_KEY=${only.value}\n` };
  }
  return { ext, content: only.value };
}

function withEntry(data: unknown, entry: SecretDeliveryEntry): unknown {
  const rest = isObject(data) ? data : {};
  return { ...rest, secretDelivery: [...(hasSecretDelivery(data) ? data.secretDelivery : []), entry] };
}

/**
 * The answer as a tool may see it in link or file mode: no credential, and an
 * entry in `secretDelivery` for each one. `omittedOnReplay` names what the API
 * left out of a replayed answer. Never throws for a failed write: the resource
 * exists by then, so the entry gives the next step instead.
 */
export async function deliverSecrets(
  mode: 'link' | 'file',
  data: unknown,
  req: SecretRequest = { fields: [] },
  omittedOnReplay: readonly string[] = [],
): Promise<unknown> {
  const { data: clean, taken } = takeSecrets(data, req.fields);
  const describe = (fields: string[]) => {
    const kind = kindOf(req, fields[0]);
    return { kind, label: KINDS[kind].label, fields };
  };

  if (taken.length === 0) {
    const declared = new Set(req.fields.map(lastKey));
    const lost = omittedOnReplay.filter((name) => declared.has(name));
    if (lost.length === 0 || hasSecretDelivery(clean)) return clean;
    return withEntry(clean, { ...describe(lost), unavailable: true, nextStep: nextStep(lost) });
  }

  // A list has no place for the entry, and its other rows still count.
  if (Array.isArray(clean)) return clean;

  const fields = [...new Set(taken.map((t) => t.field))];
  if (mode === 'link') {
    // The API did not honour the header, for all or some of the fields.
    const linked = new Set(hasSecretDelivery(clean) ? clean.secretDelivery.flatMap((e) => e.fields ?? []) : []);
    const missing = fields.filter((f) => !linked.has(f));
    if (missing.length === 0) return clean;
    return withEntry(clean, { ...describe(missing), unavailable: true, nextStep: nextStep(missing) });
  }

  const entry = describe(fields);
  const { ext, content } = fileContent(entry.kind, req, data, taken);
  try {
    const savedTo = await writeSecretFile(entry.kind, req.resource || idIn(data), ext, content);
    return withEntry(clean, { ...entry, savedTo });
  } catch (e) {
    return withEntry(clean, {
      ...entry,
      unavailable: true,
      nextStep: `It could not be saved to a file (${(e as Error).message}). ${nextStep(fields)}`,
    });
  }
}

// --- what the model is told -------------------------------------------------------------

/** One line per entry: the path or the link, and what to do with it. */
export function deliveryNote(entries: readonly SecretDeliveryEntry[]): string {
  return entries
    .map((e) => {
      const label = e.label || 'Credential';
      if (e.savedTo) {
        const env = e.kind === 'kubeconfig' && e.savedTo.endsWith('.yaml') ? ` For kubectl: kubectl --kubeconfig=${quoted(e.savedTo)}` : '';
        return `${label}: Saved to ${e.savedTo}. Use the path; do not print the file.${env}`;
      }
      if (e.oneTimeUrl) {
        const until = e.expiresAt ? `, until ${e.expiresAt}` : '';
        const lost = e.nextStep ? ` If it is missed or lost: ${e.nextStep}` : '';
        return `${label}: give the user this link: ${e.oneTimeUrl} (it opens once${until}, for this account signed in to the console). Do not open it yourself.${lost}`;
      }
      if (e.url) {
        return `${label}: give the user this link: ${e.url} (it opens for this account signed in to the console).`;
      }
      return `${label}: not in this result. ${e.nextStep ?? 'The user can get it, or a new one, in the console.'}`;
    })
    .join('\n');
}

/** Quoted for a shell only when the path needs it (spaces, Windows backslashes). */
function quoted(path: string): string {
  return /^[\w./-]+$/.test(path) ? path : `"${path}"`;
}

/** The next steps of the entries that have neither a file nor a link, each once. */
export function pendingSteps(entries: readonly SecretDeliveryEntry[]): string[] {
  return [
    ...new Set(entries.filter((e) => !e.savedTo && !e.url && !e.oneTimeUrl && e.nextStep).map((e) => e.nextStep!)),
  ];
}
