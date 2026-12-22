// Service write/action tools (Parity Phase B). The first mutating surface on
// this MCP server: everything here builds on the shared `writeTool` factory so
// input validation, the confirm gate, path encoding, and APIError handling stay
// uniform. More service-write tools land here in Tasks 2 & 3.

import { z } from 'zod';
import { type ToolCallResult, type ToolDefinition, jsonResult, errorResult } from './types.js';
import { writeTool, encodeSegment, defineReadTool, formatZodError, replayNote } from './factories.js';
import { APIError, type RareCloudClient } from '../client.js';
import type { ReplayInfo } from '../idempotency.js';
import { hasSecretDelivery, pendingSteps, type WithSecretDelivery } from '../secretDelivery.js';

// --- cloud VM tags (the API's api/src/lib/services/vmTags.ts rules) ---------
// At most 50 tags, each 1 to 60 characters, no `,` `/` or control characters,
// and no tag starting with a platform-reserved prefix (case-insensitive).
export const VM_TAGS_MAX = 50;
export const VM_TAG_MAX_LENGTH = 60;
export const VM_TAG_RESERVED_PREFIXES = ['managed:', 'k8s:', 'rarecloud'] as const;
// eslint-disable-next-line no-control-regex
const VM_TAG_FORBIDDEN = /[,/\u0000-\u001f\u007f]/;

const vmTag = z
  .string()
  .min(1)
  .max(VM_TAG_MAX_LENGTH)
  .refine((t) => !VM_TAG_FORBIDDEN.test(t), { message: 'a tag cannot contain a comma, a slash or a control character' })
  .refine((t) => !VM_TAG_RESERVED_PREFIXES.some((p) => t.toLowerCase().startsWith(p)), {
    message: `tags starting with ${VM_TAG_RESERVED_PREFIXES.map((p) => `"${p}"`).join(', ')} are reserved for the platform`,
  });

export const vmTagsInput = z.array(vmTag).max(VM_TAGS_MAX);

const VM_TAG_LIMITS =
  `At most ${VM_TAGS_MAX} tags, each 1 to ${VM_TAG_MAX_LENGTH} characters, with no comma, slash or control ` +
  `character; tags starting with "managed:", "k8s:" or "rarecloud" (any case) are reserved for the platform.`;

export const vmTagsJsonSchema = {
  type: 'array',
  maxItems: VM_TAGS_MAX,
  items: { type: 'string', minLength: 1, maxLength: VM_TAG_MAX_LENGTH, pattern: '^[^,/\\u0000-\\u001f\\u007f]+$' },
  description: `cloud-vm: tags for the new VM. ${VM_TAG_LIMITS}`,
};

// --- customer user data on a cloud VM ---------------------------------------
// The API is the source of truth for these rules (customerUserData.ts there), and it
// counts bytes, so the input is a plain optional string with no limit or pattern here.
// The value is sent once: no tool result, error or log of this server repeats it.
const USER_DATA_FORMAT =
  'Plain text, not base64. The first line must start with `#cloud-config` or `#!`; other formats, including ' +
  '`#include`, MIME and `#cloud-boothook`, are refused with 400 INVALID_PARAM, as is a NUL byte. At most 32 KiB ' +
  "(32,768 bytes) measured as UTF-8; a payload near that limit can also be refused when it does not fit next to " +
  "this VM's own SSH key and password. The contents are not checked: invalid YAML does not fail the request, and " +
  'the server is reported ready without waiting for your script to finish. Do not put secrets in it: any local ' +
  'process inside the VM can read it.';

const USER_DATA_SNAPSHOT =
  'snapshot needs cloud-init and should be cleaned with `cloud-init clean` before it is taken, or nothing runs ' +
  'and the API reports no error.';

const deployUserDataJsonSchema = {
  type: 'string',
  description:
    'cloud-vm only: a cloud-config or a script that cloud-init runs at first boot. Any other product refuses it ' +
    `with 400 INVALID_PARAM. ${USER_DATA_FORMAT} check_order applies the first-line and size checks but not the ` +
    'fit next to the SSH key and password. It is not stored and no API returns it, so reinstall_service does not ' +
    `reuse it: send it again. From a snapshot: the ${USER_DATA_SNAPSHOT}`,
};

const reinstallUserDataJsonSchema = {
  type: 'string',
  description:
    'Cloud VM only (a legacy VPS refuses it with 400 INVALID_PARAM): a cloud-config or a script that cloud-init ' +
    `runs at first boot of the rebuilt VM. ${USER_DATA_FORMAT} It is not stored, so this reinstall does not reuse ` +
    'an earlier value: send it again, or the VM gets none. A reinstall from a snapshot of this same VM is refused ' +
    'with 400 INVALID_PARAM when userData is sent and its source VM is on record, and an older snapshot may be ' +
    'accepted with nothing run: create a new VM from that snapshot instead. Any other ' +
    USER_DATA_SNAPSHOT,
};

export const setServiceHostname: ToolDefinition = writeTool({
  name: 'set_service_hostname',
  description:
    `Rename a service. For a legacy VPS this sets its hostname. For a cloud VM it renames the server (the ` +
    `name shown in the console and the API); the hostname inside the running operating system is not ` +
    `changed. Requires scope services:write. service_id comes from list_services (a legacy VPS id or a ` +
    `cloud VM id); hostname is a valid DNS hostname (1-253 chars).`,
  method: 'POST',
  safety: { kind: 'plain' },
  input: z
    .object({
      service_id: z.string().min(1),
      hostname: z.string().min(1).max(253),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      hostname: { type: 'string', description: 'New hostname (valid DNS name, 1–253 chars).' },
    },
    required: ['service_id', 'hostname'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/hostname`,
  buildBody: (a) => ({ hostname: a.hostname }),
});

// ---------------------------------------------------------------------------
// Task 2: deploy + lifecycle + money-spend writes.
//
// Each tool's `safety` kind drives its confirm gate and annotations (see
// writeTool in factories.ts). `service_id` (from list_services) is always run
// through encodeSegment. Bodies are re-confirmed against console openapi.json.
// ---------------------------------------------------------------------------

const DEPLOY_CATEGORY = [
  'server', 'hosting', 'proxy', 'domain',
  'cloud-vm', 'cloud-k8s', 'cloud-volume', 'cloud-loadbalancer', 'cloud-network',
] as const;
const BILLING_CYCLE = [
  'monthly', 'quarterly', 'semiannually', 'annually', 'biennially', 'triennially', 'hourly',
] as const;

// deploy_service is polymorphic: `category` selects the product family and the
// relevant fields vary per family. The fields and the per-category requirements
// below mirror POST /v1/services (DeployInput + its category branches in the
// API's v1-services.ts):
//   cloud-loadbalancer  memberServerIds (at least one VM); port defaults to 80,
//                       name to "load-balancer"; no catalog SKU
//   cloud-volume        sizeGb (1 to 2048); no catalog SKU
//   cloud-network       name (or its alias hostname) with a letter or digit; no SKU
//   anything else, and a body with no category: productId (or its alias plan)
// The body is forwarded whole; check_order validates the same body the same way.
// writeTool's generic is `S extends z.ZodTypeAny`, so the ZodEffects that
// .superRefine produces flows through `opts.input.safeParse` unchanged.

const SKU_LESS_CATEGORIES = ['cloud-loadbalancer', 'cloud-volume', 'cloud-network'] as const;
const VOLUME_MAX_GB = 2048;
// POST /v1/services `app`: a one-click app on a legacy VPS, by name (maxLength 64 in openapi.json).
const APP_NAME_MAX = 64;

const deployFields = z
  .object({
    category: z.enum(DEPLOY_CATEGORY).optional(),
    productId: z.string().min(1).optional(),
    plan: z.string().min(1).optional(),
    region: z.string().optional(),
    billingCycle: z.enum(BILLING_CYCLE).optional(),
    hostname: z.string().optional(),
    name: z.string().optional(),
    imageId: z.string().optional(),
    image: z.string().optional(),
    sshKeyId: z.string().optional(),
    sshKey: z.string().optional(),
    sshPublicKey: z.string().optional(),
    rootPassword: z.string().optional(),
    k8sVersion: z.string().optional(),
    machineType: z.string().optional(),
    workerMin: z.number().int().optional(),
    workerMax: z.number().int().optional(),
    pools: z.array(z.record(z.unknown())).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    memberServerIds: z.array(z.string().min(1)).optional(),
    healthCheck: z.boolean().optional(),
    sizeGb: z.number().int().min(1).max(VOLUME_MAX_GB).optional(),
    addons: z.array(z.string()).optional(),
    tags: vmTagsInput.optional(),
    userData: z.string().optional(),
    vpcId: z.string().optional(),
    configOptions: z.record(z.unknown()).optional(),
    customFields: z.record(z.unknown()).optional(),
    payWith: z.string().optional(),
    app: z.string().max(APP_NAME_MAX).optional(),
  })
  .strict();

/** The deploy body, validated per category exactly as POST /v1/services requires it. */
export const deployInput = deployFields.superRefine((v, ctx) => {
  switch (v.category) {
    case 'cloud-loadbalancer':
      if (!v.memberServerIds?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['memberServerIds'],
          message: 'add at least one cloud VM (its service_id from list_services) for category cloud-loadbalancer',
        });
      }
      return;
    case 'cloud-volume':
      if (v.sizeGb == null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['sizeGb'],
          message: `sizeGb is required for category cloud-volume (1 to ${VOLUME_MAX_GB})`,
        });
      }
      return;
    case 'cloud-network': {
      const name = v.name ?? v.hostname;
      if (name == null || name.trim() === '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['name'],
          message: 'a name (or its alias hostname) is required for category cloud-network',
        });
      } else if (!/[a-zA-Z0-9]/.test(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['name'],
          message: 'the network name must contain at least one letter or digit',
        });
      }
      return;
    }
    default:
      if (!v.productId && !v.plan) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [],
          message: v.category
            ? `productId (or its alias plan) is required for category ${v.category}`
            : `productId (or its alias plan) is required; only ${SKU_LESS_CATEGORIES.join(', ')} are created without one, and they need category set`,
        });
      }
  }
});

// --- one-click app guard ----------------------------------------------------
//
// An API older than `app` by name drops the unknown field without an error, and
// the order goes through, and is charged, as a plain VPS. Before an order or a
// preflight that sends `app`, read the plan's card: an API that takes `app` by
// name lists `apps[].name` on it. The tool never matches the app name itself;
// the API does that and answers INVALID_PARAM (field app) for a name the plan
// does not offer.

export const APP_NOT_BY_NAME =
  'This RareCloud API does not take `app` by name yet; nothing was ordered. Order the app with ' +
  "configOptions[optionId]=valueId from the card's apps, or retry after the API is updated.";

// The internal backend prefix of a legacy VPS SKU; a card lists the SKU without it.
const LEGACY_BACKEND_PREFIX = 'whmcs.';

type DeployArgs = z.infer<typeof deployInput>;

/** The refusal for an order or preflight with `app`, or undefined when it may go to the API. */
async function appGuard(client: RareCloudClient, args: DeployArgs): Promise<string | undefined> {
  if (args.app === undefined) return undefined;
  const sku = args.productId ?? args.plan ?? '';
  let cards: unknown;
  try {
    cards = await client.get('/v1/catalog/listings/server');
  } catch (e) {
    const why = e instanceof APIError ? e.message : (e as Error).message;
    return `Could not read the legacy VPS cards to check the plan's apps (${why}); nothing was ordered. Try again later.`;
  }
  const want = sku.startsWith(LEGACY_BACKEND_PREFIX) ? sku.slice(LEGACY_BACKEND_PREFIX.length) : sku;
  const card = (Array.isArray(cards) ? cards : []).find(
    (c): c is { sku: string; apps?: unknown } =>
      typeof c === 'object' && c !== null && (c as { sku?: unknown }).sku === want,
  );
  if (!card) {
    return (
      `Plan ${sku} was not found among the legacy VPS cards (list_catalog_listings, category server); nothing ` +
      'was ordered. app is for a legacy VPS only: send productId as the sku of a card that lists apps.'
    );
  }
  if (!Array.isArray(card.apps) || card.apps.length === 0) {
    return (
      `Plan ${sku} offers no one-click apps; nothing was ordered. Pick a card from list_catalog_listings ` +
      '(category server) that lists apps.'
    );
  }
  const named = card.apps.some((a) => {
    const name = typeof a === 'object' && a !== null ? (a as { name?: unknown }).name : undefined;
    return typeof name === 'string' && name !== '';
  });
  return named ? undefined : APP_NOT_BY_NAME;
}

/** Second line of defence: an order with `app` whose answer has no appUrl was placed without the app. */
function appMissingFromOrder(args: DeployArgs, data: unknown): string | undefined {
  if (args.app === undefined) return undefined;
  const d = (typeof data === 'object' && data !== null ? data : {}) as { appUrl?: unknown; serviceId?: unknown; id?: unknown };
  if (typeof d.appUrl === 'string' && d.appUrl !== '') return undefined;
  const id = d.serviceId ?? d.id ?? '(unknown id)';
  return (
    `Service ${String(id)} was ordered and charged WITHOUT the app; do not order again. Tell the user; ` +
    'reinstall or cancel it with their approval.'
  );
}

/**
 * What kind of login the order answer's appLogin names: a web login of the app's own (a username or
 * an email), `root` (a page on the server that takes the server's root password), or none (no app
 * login, e.g. Docker, or an API that does not send appLogin). Only the kind is used; the value itself
 * is never copied into a note.
 */
type AppLoginKind = 'web' | 'root' | 'none';

function appLoginKind(data: unknown): AppLoginKind {
  const login = typeof data === 'object' && data !== null ? (data as { appLogin?: unknown }).appLogin : undefined;
  if (typeof login !== 'string' || login === '') return 'none';
  return login === 'root' ? 'root' : 'web';
}

/** Recovery steps for a web login whose first password was the lost one. */
const WEB_LOGIN_RECOVERY =
  'tell the user its password can then be recovered only on the server (SSH as root with the new root ' +
  "password, then the app's own reset steps) or by reinstalling the server with their approval.";

/** What a new root password does for the app login whose first password was lost. */
const NEW_ROOT_PASSWORD_EFFECT: Record<AppLoginKind, string> = {
  web: `A new root password does not change that app login's password: ${WEB_LOGIN_RECOVERY}`,
  root: "The page at appUrl takes the server's current root password, so a new one is enough to sign in again.",
  none:
    'A new root password is enough for an app whose login is root, or with no login (SSH as root). For an app ' +
    `with a web login of its own, it does not change that login's password: ${WEB_LOGIN_RECOVERY}`,
};

/** True when an answer with files or links, or its replay, is about a generated appPassword. */
function concernsAppPassword(data: WithSecretDelivery): boolean {
  return data.secretDelivery.some((e) => e.fields?.includes('appPassword'));
}

/** The replay note for an app or generated-password order: what a lost appPassword or serverPassword means. */
function appReplayNote(_args: DeployArgs, info: ReplayInfo, data: unknown): string | undefined {
  if (hasSecretDelivery(data)) return undefined; // aboutDeployPassword says it, on a replay too
  if (info.secretsOmittedOnReplay.includes('serverPassword') && !info.secretsOmittedOnReplay.includes('appPassword')) {
    return (
      'Note: idempotent replay. The API answered with the stored result of an earlier identical request with ' +
      'the same Idempotency-Key; the operation ran once, not again. secretsOmittedOnReplay: ' +
      `${JSON.stringify(info.secretsOmittedOnReplay)}. serverPassword was shown only in the first answer ` +
      'and cannot be shown again. Set a new password with set_service_password.'
    );
  }
  // Only an app order omits appPassword, also one placed by raw configOptions without `app`.
  if (!info.secretsOmittedOnReplay.includes('appPassword')) return undefined;
  const head =
    'Note: idempotent replay. The API answered with the stored result of an earlier identical request with ' +
    'the same Idempotency-Key; the operation ran once, not again. secretsOmittedOnReplay: ' +
    `${JSON.stringify(info.secretsOmittedOnReplay)}. appPassword was shown only in the first answer and cannot ` +
    "be shown again. It was the server's root password.";
  switch (appLoginKind(data)) {
    case 'web':
      return (
        `${head} It was also the first password of the app login in appLogin. Setting a new root password ` +
        "(set_service_password) does not change that app login's password: " +
        WEB_LOGIN_RECOVERY
      );
    case 'root':
      return (
        `${head} The page at appUrl takes the server's current root password and shows the app's own secret, ` +
        'so setting a new root password (set_service_password) is enough to sign in again.'
      );
    default:
      return (
        `${head} Setting a new root password (set_service_password) is enough for an app ` +
        "whose login is root, or with no login (SSH as root). For an app with a web login of " +
        "its own (a username or an email), it does not change that login's password: " +
        WEB_LOGIN_RECOVERY
      );
  }
}

/** What a generated appPassword opens, by appLogin (the CLI prints the same). */
const APP_PASSWORD_USE: Record<AppLoginKind, string> = {
  web: "appPassword is the server's root password and the first password of the app login in appLogin.",
  root:
    "appPassword is the server's root password. appLogin root means the page at appUrl takes it; the app's " +
    'own secret (such as an API key or a database password) is made on the server and shown on that page, ' +
    'never returned by the API.',
  none:
    "appPassword is the server's root password. A missing appLogin usually means the app has no login of its " +
    "own (SSH as root); if the plan card's apps[].login or get_service app.login names a web login (not root), this is also that " +
    "login's first password.",
};

/** The same, for a value in the result itself (inline delivery). */
const APP_PASSWORD_NOTE: Record<AppLoginKind, string> = {
  web: `${APP_PASSWORD_USE.web} It is shown only once: give it to the user now, with appUrl and appLogin.`,
  root: `${APP_PASSWORD_USE.root} It is shown only once: give it to the user now, with appUrl.`,
  none: `${APP_PASSWORD_USE.none} It is shown only once: give it to the user now, with appUrl.`,
};

const SERVER_PASSWORD_NOTE =
  "serverPassword is the Windows server's generated password. It is shown only once: give it to the user " +
  'now and write it nowhere else.';

const PASSWORD_WARNING_SUFFIX =
  ' The server may not accept this password (see warning); offer set_service_password.';

/** What a password that went to a file or a link is for: the note next to it, without the value. */
function aboutDeployPassword(data: unknown): string | undefined {
  if (!hasSecretDelivery(data)) return undefined;
  const warning = (data as { warning?: unknown }).warning;
  const app = concernsAppPassword(data);
  return [
    app ? APP_PASSWORD_USE[appLoginKind(data)] : '',
    app && pendingSteps(data.secretDelivery).length > 0 ? NEW_ROOT_PASSWORD_EFFECT[appLoginKind(data)] : '',
    typeof warning === 'string' && warning.trim() !== ''
      ? "The server may not accept this password (see warning): the user can set a new one on the server's page in the console."
      : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The order answer as JSON, then (only when it carries a generated appPassword or serverPassword) a short note. */
function deployResult(data: unknown): ToolCallResult {
  const result = jsonResult(data);
  const d = typeof data === 'object' && data !== null
    ? (data as { appPassword?: unknown; serverPassword?: unknown; warning?: unknown })
    : {};
  const warn = typeof d.warning === 'string' && d.warning.trim() !== '' ? PASSWORD_WARNING_SUFFIX : '';
  if (typeof d.appPassword === 'string' && d.appPassword !== '') {
    return { ...result, content: [...result.content, { type: 'text', text: APP_PASSWORD_NOTE[appLoginKind(data)] + warn }] };
  }
  if (typeof d.serverPassword === 'string' && d.serverPassword !== '') {
    return { ...result, content: [...result.content, { type: 'text', text: SERVER_PASSWORD_NOTE + warn }] };
  }
  return result;
}

/** Advertised JSON Schema properties of the deploy body (shared by deploy_service and check_order). */
export const DEPLOY_PROPERTIES: Record<string, unknown> = {
  category: { type: 'string', enum: [...DEPLOY_CATEGORY], description: 'Product family; inferred from the SKU if omitted. Required for cloud-loadbalancer, cloud-volume and cloud-network, which have no SKU.' },
  productId: { type: 'string', description: 'Catalog SKU / backend product id from list_catalog_products or list_catalog_listings. Required for every category except cloud-loadbalancer, cloud-volume and cloud-network (not used for cloud-loadbalancer, cloud-volume or cloud-network).' },
  plan: { type: 'string', description: 'Alias for productId.' },
  region: { type: 'string', description: 'Region code (see list_regions).' },
  billingCycle: { type: 'string', enum: [...BILLING_CYCLE] },
  hostname: { type: 'string', description: 'Hostname of the new server; for cloud-loadbalancer, cloud-volume and cloud-network an alias for name.' },
  name: { type: 'string', description: 'Alias for hostname. The resource name for cloud-loadbalancer (default "load-balancer"), cloud-volume (default "volume") and cloud-network; required for cloud-network (needs at least one letter or digit).' },
  imageId: {
    type: 'string',
    description:
      'OS image id or slug from list_images (cloud VM) or list_prepurchase_os_templates (legacy VPS SKU). ' +
      'For a legacy VPS, curated cloud slugs (ubuntu-24.04, ubuntu-22.04, debian-12, rocky-9, almalinux-9, ' +
      'centos-stream-9) and the older Windows ids win-server-2019 / win-server-2022 are also accepted where ' +
      'the plan offers the matching template; any OS the plan does not offer is refused with 400 INVALID_PARAM ' +
      'before anything is ordered.',
  },
  image: { type: 'string', description: 'Alias for imageId.' },
  sshKeyId: { type: 'string', description: 'Account SSH key id or name from list_account_ssh_keys.' },
  sshKey: { type: 'string', description: 'Alias for sshKeyId.' },
  sshPublicKey: { type: 'string', description: 'cloud-vm: raw public key injected via cloud-init.' },
  rootPassword: {
    type: 'string',
    description:
      'Root password for the new server; a secret, never echoed or logged. Never make one up and never ask the ' +
      'user for one in the chat. Leave it out when the server gets an SSH key, and for an app order, which ' +
      "generates one. A cloud VM without it gets a generated consolePassword that works in the server's web " +
      'console only, not over SSH. A legacy VPS without app needs an SSH key or a root password, or the order is ' +
      'refused. If the user has no SSH key, help them add one (add_account_ssh_key) or send them to the console ' +
      'to order there. With app it must have 10 to 64 ' +
      'characters with at least one uppercase letter, one digit, and a lowercase letter or one of ! # $ % * ? @ ^ _, printable ASCII only (unaccented letters, ' +
      'digits and symbols), no spaces, and none of the characters & < > " \' \\ or backtick. With app it is also ' +
      "the first password of the app's own web login (appLogin a username or an email); when the card's login " +
      "(appLogin in the answer) is root it opens a page on the server instead, and that page shows the app's own secret (such as Qdrant's API " +
      "key or PostgreSQL's database password), which is made on the server; with no app login (Docker) it is only " +
      "the root password. Without it an app order generates " +
      'one, delivered once as appPassword.',
  },
  k8sVersion: { type: 'string', description: 'cloud-k8s: version from list_kubernetes_versions.' },
  machineType: { type: 'string' },
  workerMin: { type: 'integer' }, workerMax: { type: 'integer' },
  pools: { type: 'array', items: { type: 'object' } },
  port: { type: 'integer', minimum: 1, maximum: 65535, description: 'cloud-loadbalancer: the TCP port the load balancer listens on and forwards to on each member (1 to 65535, default 80).' },
  memberServerIds: {
    type: 'array',
    minItems: 1,
    items: { type: 'string', minLength: 1 },
    description: 'cloud-loadbalancer: cloud VMs to balance across (each the same value as the cloud VM service_id from list_services); at least one, required for cloud-loadbalancer.',
  },
  healthCheck: { type: 'boolean', description: 'cloud-loadbalancer: check each member and send traffic only to healthy ones (default on).' },
  sizeGb: { type: 'integer', minimum: 1, maximum: VOLUME_MAX_GB, description: `cloud-volume: size of the block volume in GB (1 to ${VOLUME_MAX_GB}); required for cloud-volume.` },
  addons: { type: 'array', items: { type: 'string' } },
  tags: vmTagsJsonSchema,
  userData: deployUserDataJsonSchema,
  vpcId: { type: 'string', description: 'cloud-vm: private network id from list_networks.' },
  configOptions: { type: 'object' },
  customFields: {
    type: 'object',
    description:
      "Optional plan custom fields. A legacy VPS order forwards only the product's Operating System (checked " +
      'like imageId) and SSH key fields; any other product forwards only customer-visible custom fields. ' +
      'Internal or unrecognised keys are dropped, and sending two keys that name one field (such as "5" and ' +
      '"05") is refused. If the plan details cannot be read, an order sending customFields is refused with ' +
      '503 BACKEND_UNAVAILABLE and nothing is placed.',
  },
  payWith: { type: 'string' },
  app: {
    type: 'string',
    maxLength: APP_NAME_MAX,
    description:
      'Legacy VPS (category server) only: install a one-click app at first boot, by name. Send apps[].name ' +
      'from list_catalog_listings for that plan (e.g. nextcloud, n8n-pro); the label or slug also work. The ' +
      'server gets its own name and HTTPS address (appUrl), so no hostname is needed; it installs on the ' +
      "plan's Ubuntu 24.04. Leave rootPassword out: the API generates the password and delivers it as " +
      'appPassword. A retry with the same Idempotency-Key is a replay, and a replay never returns a generated ' +
      'password; for an app with a web login of its own, a root password reset does not bring a lost one back ' +
      'for that login. A name this plan does not offer is refused with INVALID_PARAM (field app) listing the ' +
      "plan's app names; a plan below the app's minimums and a rootPassword the app would refuse are refused " +
      'with INVALID_PARAM too. check_order runs the same checks and orders nothing; the OS is checked only ' +
      "when the order is placed. Before the order the tool reads the plan's card and refuses, with nothing " +
      'ordered, when the API does not take app by name yet.',
  },
};

export const deployService: ToolDefinition = writeTool({
  name: 'deploy_service',
  description:
    `Deploy (order + provision) a new service. Requires scope services:write. Polymorphic: \`category\` ` +
    `selects the product family (cloud-vm | cloud-k8s | cloud-volume | cloud-loadbalancer | cloud-network ` +
    `| server | hosting | proxy | domain); category may be omitted and is then inferred from the catalog ` +
    `product. \`productId\` (alias \`plan\`) is the catalog SKU from list_catalog_products / ` +
    `list_catalog_listings, required for every family except three that have no SKU: cloud-loadbalancer ` +
    `needs memberServerIds (port defaults to 80), cloud-volume needs sizeGb, cloud-network needs name. The ` +
    `other fields depend on the family: discover them with get_product_details, list_catalog_listings, ` +
    `list_kubernetes_versions, list_regions, list_images. Preview the plan and its cost with ` +
    `get_product_details before asking the user to approve. Call check_order first to see whether the ` +
    `order will be accepted. Outbound TCP port 25 is blocked on new cloud VMs (see get_service_smtp); if the account's Private network firewall allows port 25, a cloud-vm deploy answers 409 SMTP_EGRESS_NOT_APPROVED. A cloud VM deployed without rootPassword returns a one-time ` +
    `consolePassword that works in the server's web console only, not over SSH: give the VM an SSH key ` +
    `(sshKeyId) for SSH. A legacy VPS without app needs an SSH key or a root password, or the order is refused; ` +
    `a Windows one ordered with a key and no rootPassword returns a one-time serverPassword (omitted on ` +
    `idempotent replay). An app order without rootPassword generates one. Never make up a password and never ask ` +
    `the user for one in the chat: if the user has no SSH key, help them add one (add_account_ssh_key) or send ` +
    `them to the console to order there. ` +
    `A generated password is delivered as a file path or a one-time console link in secretDelivery, never as ` +
    `text for the chat: pass that on (only with inline delivery is the value in the result, to give to the user ` +
    `once). A legacy VPS order may also carry an optional warning when the server built before its root password ` +
    `could be confirmed (the user can set a new one on the server's page in the console; set_service_password ` +
    `sets one the user already gave you). ` +
    `One-click app on a legacy VPS: order category server with \`app\` (see that field). The result carries ` +
    `hostname, appUrl, appLogin and, only when the order generated the password (no rootPassword sent), ` +
    `appPassword. appPassword is the only copy of the generated password, never returned again: the server's ` +
    `root password and, when appLogin is a username or an email, also that app login's first password. When ` +
    `appLogin is root, appUrl is a page on the server that takes this password, and the app's own secret ` +
    `(such as Qdrant's API key or PostgreSQL's database password) is made on the server and shown on that ` +
    `page, never returned by the API. No appLogin usually means no app login (e.g. Docker, SSH as root); the ` +
    `plan card's apps[].login or get_service app.login settles it. The result adds a short ` +
    `note after the answer saying which case applies. The user needs appPassword to sign in: pass on where it ` +
    `was delivered, together with appUrl and appLogin. Then poll get_service ` +
    `every 10 to 15 s until app.status is ready, and sign in at appUrl. An order with app whose answer has no appUrl comes back as an error ` +
    `result: the service was ordered without the app. ` +
    `For category cloud-loadbalancer the call returns status "provisioning" with serviceId as soon as the ` +
    `load balancer exists; poll get_load_balancer (or get_service) until status is "active".`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'spends',
    reason: "places a real order and provisions billable infrastructure, charged to the account",
  },
  returnsSecret: "the new server's console/root password (consolePassword), a Windows VPS's generated serverPassword, or a one-click app's generated appPassword",
  secretFields: ['consolePassword', 'appPassword', 'serverPassword'],
  secretKind: { consolePassword: 'vm-password', appPassword: 'app-password', serverPassword: 'server-password' },
  input: deployInput,
  inputSchema: {
    type: 'object',
    properties: DEPLOY_PROPERTIES,
    required: [],
    additionalProperties: false,
  },
  buildPath: () => '/v1/services',
  buildBody: (a) => a, // whole validated body; the API validates per family again
  beforeRequest: appGuard,
  formatResult: deployResult,
  aboutSecret: aboutDeployPassword,
  checkResponse: appMissingFromOrder,
  describeReplay: appReplayNote,
});

// check_order: POST /v1/services/preflight. A POST that changes nothing (the API
// runs its order guard as a dry run: no hold, no reservation, nothing created),
// so it is a READ tool: read annotations, no confirm gate, no idempotency_key
// (the route is not in idempotency.ts). It takes the deploy body minus confirm
// and idempotency_key, validated by the same per-category rules as deploy_service.
export const checkOrder: ToolDefinition = defineReadTool({
  name: 'check_order',
  description:
    `Check whether deploy_service would be accepted for this account right now, without creating or ` +
    `reserving anything. Takes the same body as deploy_service. Requires scope services:write. Answers ` +
    `{ allowed, reason, neededCents?, availableCents?, missingCents?, currency?, addFundsUrl?, invoiceId?, ` +
    `payInvoiceUrl?, message? }; reason is one of ok, guard_off, admin, established, free, checked_at_order, ` +
    `no_billing_account, overdue_invoice, insufficient_balance. If allowed is false, show the human the ` +
    `message and the addFundsUrl or payInvoiceUrl: an agent cannot pay. checked_at_order means the order ` +
    `is checked by billing only when it is placed (VPS, hosting, proxy, domain). The answer is advice, not ` +
    `a reservation. With \`app\` (a one-click app on a legacy VPS) it refuses, as deploy_service would, an ` +
    `app name the plan does not offer (INVALID_PARAM, field app), a plan below the app's minimums and a ` +
    `rootPassword the app would refuse; the operating system is checked only when the order is placed. It ` +
    `first reads the plan's card and refuses, with no preflight sent, when the API does not take app by name yet.`,
  inputSchema: {
    type: 'object',
    properties: DEPLOY_PROPERTIES,
    required: [],
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = deployInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for check_order: ${formatZodError(parsed.error)}`);
    }
    try {
      const refusal = await appGuard(client, parsed.data);
      if (refusal !== undefined) return errorResult(refusal);
      return jsonResult(await client.post('/v1/services/preflight', parsed.data));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const destroyService: ToolDefinition = writeTool({
  name: 'destroy_service',
  description:
    `Permanently destroy a service and release its resources. Requires scope services:write. service_id ` +
    `comes from list_services. For a load balancer, the result includes status "deleted" (gone now) or ` +
    `"deleting" (it was still being set up and is deleted in the background within a few minutes; poll ` +
    `get_service until not found). Repeating the call while it is deleting is safe. It also deletes load ` +
    `balancers, volumes and private networks by id; object storage buckets are deleted with delete_bucket.`,
  method: 'DELETE',
  safety: {
    kind: 'destructive',
    reason: "permanently deletes the service and all of its data",
  },
  input: z.object({ service_id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: { service_id: { type: 'string', description: 'Service ID from list_services.' } },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}`,
});

export const resizeService: ToolDefinition = writeTool({
  name: 'resize_service',
  description:
    `Resize a cloud VM service to a new flavor (target plan PUBLIC SKU, e.g. c-4vcpu-8gb, from ` +
    `list_catalog_products). Requires scope services:write. Runs asynchronously ` +
    `(returns 202). service_id comes from list_services. Take a snapshot first with create_snapshot so ` +
    `restore_snapshot can undo it.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'spends',
    reason: "moves the VM to a different plan, which changes what the service costs from then on",
  },
  input: z.object({ service_id: z.string().min(1), flavor: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      flavor: { type: 'string', description: 'Target plan public SKU from list_catalog_products (e.g. c-4vcpu-8gb).' },
    },
    required: ['service_id', 'flavor'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/resize`,
  buildBody: (a) => ({ flavor: a.flavor }),
});

export const upgradeService: ToolDefinition = writeTool({
  name: 'upgrade_service',
  description:
    `Create an upgrade order moving a service to a new product/plan. Requires scope services:write. ` +
    `Preview the options and prices with list_upgrade_options. To change only the billing cycle of the same ` +
    `plan, use list_billing_cycle_options and change_billing_cycle instead: upgrade_service refuses a longer ` +
    `cycle of the same plan. service_id comes from list_services; newProductId comes from list_upgrade_options.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'spends',
    reason: "places a real upgrade order and bills the price difference",
  },
  input: z
    .object({
      service_id: z.string().min(1),
      newProductId: z.string().min(1).max(64),
      cycle: z.enum(BILLING_CYCLE),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      newProductId: { type: 'string', maxLength: 64, description: 'Target product id (see list_upgrade_options).' },
      cycle: { type: 'string', enum: [...BILLING_CYCLE], description: 'Billing cycle for the upgraded product (e.g. monthly, annually).' },
    },
    required: ['service_id', 'newProductId', 'cycle'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/upgrade`,
  // Forward the API's own quote-vs-order flag confirm:true — the MCP confirm
  // gate has already passed by the time buildBody runs.
  buildBody: (a) => ({ newProductId: a.newProductId, cycle: a.cycle, confirm: true }),
});

// The cycles a legacy service can move to here: every term longer than monthly.
// The API refuses a cycle that is not longer than the current one (and hourly).
export const LONGER_BILLING_CYCLES = ['quarterly', 'semiannually', 'annually', 'biennially', 'triennially'] as const;
// Bounds on expectedAmount: the API takes a positive amount up to 1,000,000
// (api/src/routes/v1-services.ts); a price is never below one cent.
const EXPECTED_AMOUNT_MIN = 0.01;
const EXPECTED_AMOUNT_MAX = 1_000_000;

export const changeBillingCycle: ToolDefinition = writeTool({
  name: 'change_billing_cycle',
  description:
    `Move a legacy VPS service to a longer billing cycle of the same plan. Requires scope ` +
    `services:write. It creates one invoice for the full list price of the new cycle (the plan plus its priced ` +
    `options, not a prorated amount); VAT is added on the invoice where it applies. The confirm emails the ` +
    `invoice to the user. Nothing changes before that invoice is paid, and until it is paid (or support cancels ` +
    `it) the service cannot be upgraded. Once it is paid, the service moves to the new cycle and its next due date moves forward by ` +
    `the new cycle from the current next due date, so no paid day is lost and no credit is created. The result ` +
    `is cycle, currentCycle, amount, currentNextDueDate, newNextDueDate, replacesRenewalInvoiceIds and invoiceId. ` +
    `An agent cannot pay: the user pays invoice invoiceId in the console; paid from the account balance the ` +
    `change applies at once, paid by a gateway within about an hour. An open renewal invoice for the service ` +
    `(replacesRenewalInvoiceIds) loses this service's lines once the change is paid. First call ` +
    `list_billing_cycle_options, show the user the amount and newNextDueDate of the chosen cycle, and pass that ` +
    `amount as expected_amount. Refusals are 400 INVALID_PARAM and the message says what to do. The main ` +
    `refusals: a cycle that is not longer than the current one (a shorter cycle needs support); a price that is no longer expected_amount ` +
    `(the message gives the new price: show it to the user and confirm again only on their word); an open plan ` +
    `upgrade invoice on the account, or an earlier billing cycle change still unpaid or being applied (the ` +
    `message names the invoice: it must be paid, or support must cancel it, first); a renewal invoice for the ` +
    `service that is partly paid; a cloud VM, a proxy or a service that is not active. A different plan is ` +
    `upgrade_service. service_id comes from list_services.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'spends',
    reason: 'creates an invoice for the full list price of the new billing cycle; the service moves to that cycle once the invoice is paid',
  },
  input: z
    .object({
      service_id: z.string().min(1),
      cycle: z.enum(LONGER_BILLING_CYCLES),
      expected_amount: z.number().min(EXPECTED_AMOUNT_MIN).max(EXPECTED_AMOUNT_MAX),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Legacy VPS service ID from list_services.' },
      cycle: {
        type: 'string',
        enum: [...LONGER_BILLING_CYCLES],
        description: 'The new billing cycle; it must be longer than the current one (see list_billing_cycle_options).',
      },
      expected_amount: {
        type: 'number',
        minimum: EXPECTED_AMOUNT_MIN,
        maximum: EXPECTED_AMOUNT_MAX,
        description:
          'The net amount (amount.amount) the user was shown by list_billing_cycle_options for this cycle. When ' +
          'the price is no longer exactly this, nothing is created and the API answers INVALID_PARAM with the ' +
          'current price.',
      },
    },
    required: ['service_id', 'cycle', 'expected_amount'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/billing-cycle`,
  // The API quotes when confirm is absent; this tool never quotes (list_billing_cycle_options
  // is the preview), so the MCP confirm gate has passed and the order flag is always sent.
  // expected_amount is required here (optional in the API) so every order follows a preview.
  buildBody: (a) => ({ cycle: a.cycle, confirm: true, expectedAmount: a.expected_amount }),
});

export const renewService: ToolDefinition = writeTool({
  name: 'renew_service',
  description:
    `Ensure a renewal invoice exists for a service (renew the current term). Requires scope ` +
    `services:write. service_id comes from list_services.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'spends',
    reason: "returns the service's open renewal invoice, or creates one; the term extends when that invoice is paid",
  },
  input: z.object({ service_id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: { service_id: { type: 'string', description: 'Service ID from list_services.' } },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/renew`,
});

export const cancelService: ToolDefinition = writeTool({
  name: 'cancel_service',
  description:
    `File a cancellation request for a service. Legacy services only (numeric id): for a cloud VM use ` +
    `destroy_service. Requires scope services:write. type "immediate" files a request for immediate ` +
    `termination; "end_of_term" (the server default) cancels at the paid-through date. service_id comes ` +
    `from list_services.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'destructive',
    reason: "schedules the service for termination (now, or at the end of the paid term); once it is terminated the service and its data are gone",
  },
  input: z
    .object({
      service_id: z.string().min(1),
      // openapi enum values are end_of_term / immediate (underscore), authoritative.
      type: z.enum(['immediate', 'end_of_term']).optional(),
      reason: z.string().max(1000).optional(),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      type: { type: 'string', enum: ['immediate', 'end_of_term'], description: 'Cancellation timing (default end_of_term server-side).' },
      reason: { type: 'string', maxLength: 1000, description: 'Optional free-text reason for cancelling.' },
    },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/cancel`,
  buildBody: (a) => {
    const body: Record<string, unknown> = {};
    if (a.type !== undefined) body.type = a.type;
    if (a.reason !== undefined) body.reason = a.reason;
    return body;
  },
});

export const setServiceAutorenew: ToolDefinition = writeTool({
  name: 'set_service_autorenew',
  description:
    `Toggle auto-renew (renew automatically from account balance) for a service. Requires scope ` +
    `services:write. Nothing is charged now; a later automatic renewal is billed on its own schedule. ` +
    `service_id comes from list_services; read the current setting with get_service_autorenew.`,
  method: 'PUT',
  safety: { kind: 'plain' },
  input: z.object({ service_id: z.string().min(1), enabled: z.boolean() }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      enabled: { type: 'boolean', description: 'true to enable auto-renew, false to disable.' },
    },
    required: ['service_id', 'enabled'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/autorenew`,
  buildBody: (a) => ({ enabled: a.enabled }),
});

export const createServiceBackup: ToolDefinition = writeTool({
  name: 'create_service_backup',
  description:
    `Create an on-demand backup of a legacy VPS service. Requires scope services:write. service_id comes ` +
    `from list_services (a legacy VPS); see existing backups with list_backups.`,
  method: 'POST',
  idempotent: true,
  safety: { kind: 'plain' },
  input: z.object({ service_id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: { service_id: { type: 'string', description: 'Service ID from list_services.' } },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/backups`,
});

export const mountServiceIso: ToolDefinition = writeTool({
  name: 'mount_service_iso',
  description:
    `Mount a rescue/install ISO on a VPS as a virtual CD-ROM. Requires scope services:write. The iso_url ` +
    `is fetched server-side (SSRF-guarded against private/metadata targets). service_id comes from ` +
    `list_services.`,
  method: 'PUT',
  safety: { kind: 'plain' },
  input: z.object({ service_id: z.string().min(1), iso_url: z.string().min(1).max(2048) }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      iso_url: { type: 'string', maxLength: 2048, description: 'URL of the ISO to mount as a virtual CD-ROM.' },
    },
    required: ['service_id', 'iso_url'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/iso`,
  buildBody: (a) => ({ iso_url: a.iso_url }),
});

export const unmountServiceIso: ToolDefinition = writeTool({
  name: 'unmount_service_iso',
  description:
    `Unmount the currently mounted ISO from a VPS. Requires scope services:write. service_id comes from ` +
    `list_services; see the current mount with get_service_iso.`,
  method: 'DELETE',
  safety: { kind: 'plain' },
  input: z.object({ service_id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: { service_id: { type: 'string', description: 'Service ID from list_services.' } },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/iso`,
});

// set_service_password and reset_service_password need a password and the API
// makes none up for them, so the model is told where a new one is set instead.
const PASSWORD_FROM_THE_USER =
  "Never make up a password and never ask the user for one in the chat: send the user to the server's page in " +
  'the console to set a new one there. Use this tool only with a password the user already gave you.';

export const setServicePassword: ToolDefinition = writeTool({
  name: 'set_service_password',
  description:
    `Set the root/administrator password of a legacy VPS service. Requires scope services:write. For a ` +
    `cloud VM use reset_service_password. ${PASSWORD_FROM_THE_USER} service_id comes from list_services.`,
  method: 'POST',
  safety: {
    kind: 'disruptive',
    reason: "replaces the server's root password (the guest may reboot); anyone using the old password is locked out",
  },
  acceptsSecret: "the password",
  input: z.object({ service_id: z.string().min(1), password: z.string().min(8).max(128) }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      password: { type: 'string', minLength: 8, maxLength: 128, description: 'New root/admin password (8–128 chars). Never echoed or logged.' },
    },
    required: ['service_id', 'password'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/password`,
  buildBody: (a) => ({ password: a.password }),
});

// ---------------------------------------------------------------------------
// Task 3 — service actions (start/stop/reboot/reinstall/reset-password) +
// ssh-keys (8 tools).
//
// The 3 power actions POST /v1/services/{service_id}/actions/<literal> with NO
// body. reinstall/reset-password hit the SAME /actions/{action} endpoint but,
// per the live contract (console openapi.json + api/src/routes/v1-services.ts
// — verified together, both agree and both diverge from an earlier draft of
// this task's spec that assumed a bare no-body call):
//   - reinstall requires `imageId` in the body for BOTH a cloud VM (Nova UUID
//     service_id) and a legacy VPS (numeric service_id) — an empty body always
//     400s on the live endpoint. It is NOT legacy-only: the route's UUID_RE
//     branch calls cloudServices.reinstallCloudVm for a cloud VM id.
//   - reset-password requires a caller-chosen `password` (min 8 chars) — it
//     does not auto-generate one — and is CLOUD-VM-ONLY; a legacy numeric id
//     is rejected server-side with INVALID_PARAM. set_service_password's own
//     endpoint (/services/{id}/password) is the legacy-VPS twin.
// ---------------------------------------------------------------------------

export const startService: ToolDefinition = writeTool({
  name: 'start_service',
  description:
    `Power on a service (cloud VM or legacy VPS). Requires scope services:write. service_id comes from ` +
    `list_services.`,
  method: 'POST',
  idempotent: true,
  safety: { kind: 'plain' },
  input: z.object({ service_id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: { service_id: { type: 'string', description: 'Service ID from list_services.' } },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/actions/start`,
});

export const stopService: ToolDefinition = writeTool({
  name: 'stop_service',
  description:
    `Power off a service (cloud VM or legacy VPS). Requires scope services:write. service_id comes from ` +
    `list_services. Power it back on with start_service.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'disruptive',
    reason: "powers the server off; everything running on it stops until it is started again",
  },
  input: z.object({ service_id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: { service_id: { type: 'string', description: 'Service ID from list_services.' } },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/actions/stop`,
});

export const rebootService: ToolDefinition = writeTool({
  name: 'reboot_service',
  description:
    `Reboot a service (cloud VM or legacy VPS). Requires scope services:write. service_id comes from ` +
    `list_services.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'disruptive',
    reason: "restarts the server; everything running on it is interrupted until it is back up",
  },
  input: z.object({ service_id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: { service_id: { type: 'string', description: 'Service ID from list_services.' } },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/actions/reboot`,
});

export const reinstallService: ToolDefinition = writeTool({
  name: 'reinstall_service',
  description:
    `Reinstall (rebuild from scratch) a service; works on BOTH a cloud VM (UUID service_id) and a legacy ` +
    `VPS (numeric service_id). Requires scope services:write. The service keeps its IP. Requires imageId, ` +
    `an OS template/image slug from list_os_templates (for this service) or list_images. password and ` +
    `sshPublicKey are optional (sshPublicKey only applies to a cloud VM). userData is optional and cloud VM ` +
    `only; it is not kept from an earlier deploy or reinstall, so send it again if the rebuilt VM needs it. ` +
    `For a cloud VM reinstalled without a password, the API generates one, the one-time consolePassword, and the ` +
    `result says where it was delivered. Never make up a password and never ask the user for one in the chat: on ` +
    `a cloud VM leave it out; a legacy VPS needs one, so send the user to the server's page in the console to ` +
    `reinstall it there. service_id comes from list_services. For a cloud VM, take a snapshot first with create_snapshot: restore_snapshot is the ` +
    `undo.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'destructive',
    reason: "wipes the server's disk and reinstalls the operating system; all data on it is lost",
  },
  returnsSecret: "the one-time consolePassword root password (cloud VM, when no password was supplied)",
  secretFields: ['consolePassword'],
  secretKind: 'vm-password',
  secretResource: 'service_id',
  input: z
    .object({
      service_id: z.string().min(1),
      imageId: z.string().min(1).max(128),
      password: z.string().min(8).max(128).optional(),
      sshPublicKey: z.string().min(1).max(4096).optional(),
      userData: z.string().optional(),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      imageId: { type: 'string', maxLength: 128, description: 'OS template/image slug (see list_os_templates or list_images).' },
      password: { type: 'string', minLength: 8, maxLength: 128, description: 'Optional root password for the rebuilt server (8-128 chars); leave it out on a cloud VM and the API generates one. Never echoed or logged.' },
      sshPublicKey: { type: 'string', maxLength: 4096, description: 'Optional inline SSH public key to install for root (cloud VM only).' },
      userData: reinstallUserDataJsonSchema,
    },
    required: ['service_id', 'imageId'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/actions/reinstall`,
  buildBody: (a) => {
    const body: Record<string, unknown> = { imageId: a.imageId };
    if (a.password !== undefined) body.password = a.password;
    if (a.sshPublicKey !== undefined) body.sshPublicKey = a.sshPublicKey;
    if (a.userData !== undefined) body.userData = a.userData;
    return body;
  },
});

export const resetServicePassword: ToolDefinition = writeTool({
  name: 'reset_service_password',
  description:
    `Reset the root password on a RUNNING cloud VM (UUID service_id) live via qemu-guest-agent; the VM ` +
    `keeps running and keeps its data (this is NOT a reboot or rebuild). Requires scope services:write. ` +
    `CLOUD VM ONLY: a legacy VPS (numeric service_id) is rejected; use set_service_password for that. You ` +
    `supply the new password (8-128 chars); the response does not return it. ${PASSWORD_FROM_THE_USER} ` +
    `service_id comes from list_services.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'disruptive',
    reason: "replaces the root password on the running VM; the old password stops working immediately",
  },
  acceptsSecret: "the new password",
  input: z.object({ service_id: z.string().min(1), password: z.string().min(8).max(128) }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services (cloud VM / Nova UUID only).' },
      password: { type: 'string', minLength: 8, maxLength: 128, description: 'New root password (8–128 chars). Never echoed or logged.' },
    },
    required: ['service_id', 'password'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/actions/reset-password`,
  buildBody: (a) => ({ password: a.password }),
});

export const addServiceSshKey: ToolDefinition = writeTool({
  name: 'add_service_ssh_key',
  description:
    `Install an SSH public key on a service (per-server), distinct from ` +
    `add_service_ssh_key_to_library, which registers a key in the server's reinstall-time key library. ` +
    `On a legacy VPS the key takes effect after the server is stopped and started (a full power cycle). ` +
    `Requires scope services:write. service_id comes from list_services.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'sensitive',
    reason: "grants SSH access to the server to whoever holds the matching private key",
  },
  input: z
    .object({
      service_id: z.string().min(1),
      public_key: z.string().min(1).max(4096),
      name: z.string().max(200).optional(),
      id: z.string().max(64).optional(),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      public_key: { type: 'string', maxLength: 4096, description: 'The SSH public key material to install.' },
      name: { type: 'string', maxLength: 200, description: 'Optional label for the key.' },
      id: { type: 'string', maxLength: 64, description: 'Optional caller-supplied key id.' },
    },
    required: ['service_id', 'public_key'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/ssh-keys`,
  buildBody: (a) => {
    const body: Record<string, unknown> = { public_key: a.public_key };
    if (a.name !== undefined) body.name = a.name;
    if (a.id !== undefined) body.id = a.id;
    return body;
  },
});

export const addServiceSshKeyToLibrary: ToolDefinition = writeTool({
  name: 'add_service_ssh_key_to_library',
  description:
    `Register a new SSH key in a legacy VPS's key library (Virtualizor): the set of keys selectable when ` +
    `reinstalling this server (see list_service_ssh_key_library). It does not touch the keys authorized ` +
    `on the running server (add_service_ssh_key does that). Requires scope services:write. service_id ` +
    `comes from list_services.`,
  method: 'POST',
  idempotent: true,
  safety: { kind: 'plain' },
  input: z.object({ service_id: z.string().min(1), name: z.string().min(1).max(200), key: z.string().min(1).max(4096) }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      name: { type: 'string', maxLength: 200, description: 'A label for the key.' },
      key: { type: 'string', maxLength: 4096, description: 'The SSH public key material.' },
    },
    required: ['service_id', 'name', 'key'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/ssh-keys/library`,
  buildBody: (a) => ({ name: a.name, key: a.key }),
});

export const applyServiceSshKeyLibrary: ToolDefinition = writeTool({
  name: 'apply_service_ssh_key_library',
  description:
    `Install a selected set of library SSH keys on a legacy VPS. Keys already installed stay. They take effect after the server is ` +
    `stopped and started (a full power cycle); a reboot from inside the OS is not enough. Requires scope ` +
    `services:write. An omitted or empty list changes nothing. service_id comes from list_services; ` +
    `keyIds come from list_service_ssh_key_library.`,
  method: 'POST',
  safety: {
    kind: 'disruptive',
    reason: "adds SSH keys that can log in to the server once it is stopped and started",
  },
  input: z.object({ service_id: z.string().min(1), keyIds: z.array(z.string().min(1).max(64)).max(50).optional() }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Service ID from list_services.' },
      keyIds: {
        type: 'array',
        items: { type: 'string', maxLength: 64 },
        maxItems: 50,
        description: 'Library key ids to apply (see list_service_ssh_key_library). Omit for an empty set.',
      },
    },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/ssh-keys/library/apply`,
  buildBody: (a) => {
    const body: Record<string, unknown> = {};
    if (a.keyIds !== undefined) body.keyIds = a.keyIds;
    return body;
  },
});

// --- set_service_tags (PUT /v1/services/{id}/tags, plain) -----------------
// Replaces a cloud VM's whole tag set (stored as server tags); [] clears it.
// Legacy services and other categories have no tags (the API answers
// NOT_IMPLEMENTED).
export const setServiceTags: ToolDefinition = writeTool({
  name: 'set_service_tags',
  description:
    `Replace the tags of a cloud VM with the given list: the whole set is replaced, so pass every tag the VM ` +
    `should keep, and [] removes them all. Cloud VMs only (other services have no tags). Requires scope ` +
    `services:write. service_id is the cloud VM id from list_services. ${VM_TAG_LIMITS} Exact duplicates are ` +
    `dropped. Returns the updated service; get_service shows the current tags.`,
  method: 'PUT',
  safety: { kind: 'plain' },
  input: z.object({ service_id: z.string().min(1), tags: vmTagsInput }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { type: 'string', description: 'Cloud VM service ID from list_services.' },
      tags: { ...vmTagsJsonSchema, description: `The complete new tag set ([] clears every tag). ${VM_TAG_LIMITS}` },
    },
    required: ['service_id', 'tags'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/tags`,
  buildBody: (a) => ({ tags: a.tags }),
});
