// Residential-proxy WRITE tools (Parity Phase B, Task 9): order / renew /
// auto-renew / cancel a proxy service, manage ISP authentication (method /
// credentials / IP whitelist), request an included IP replacement, and
// create/delete a GB Residential proxy-request. Everything here builds on
// the shared `writeTool` factory so input validation, the confirm gate,
// `encodeSegment` path encoding, and the APIError -> errorResult mapping
// stay uniform with infra-write.ts / services-write.ts / domains-write.ts.
//
// SCOPE: all 13 tools are services:write — there is NO proxy-specific
// scope. Every description says so explicitly: an agent holding
// services:write can manage proxies AND production VMs/clusters/etc (same
// scope, no finer split), so a caller granting services:write to an agent
// is granting both surfaces at once.
//
// order_proxy is the one `oneOf` union (US Residential ISP vs GB
// Residential, discriminated by `kind`). The union flows through the
// `writeTool<S extends z.ZodTypeAny>` factory bound natively (widened in
// e569f9d) — no cast needed, unlike an earlier draft of this task's brief
// that assumed a `ZodObject`-only bound.
//
// Bodies + bounds re-confirmed against console openapi.json AND the route
// source (api/src/routes/v1-proxies.ts):
//
//   - order_proxy: openapi's POST /proxies requestBody is `oneOf` ["US
//     Residential ISP", "GB Residential"] and matches the brief's exemplar
//     verbatim — ISP required [ips, cycle, locationId, protocol, authType]
//     with `kind` optional (defaults residential-isp for back-compat); GB
//     required [kind, gb] with kind pinned to the literal 'residential-gb'.
//     Implemented as given, no deviation. Task 10 review pass: openapi types
//     `ips`/`gb` as bare `integer` and `locationId` as bare `string`, but the
//     route source's `IspOrderInput`/`GbOrderInput` (v1-proxies.ts:117,119,127)
//     enforce `.positive()` on `ips`/`gb` and `.min(1)` on `locationId`.
//     Mirrored here (`ips`/`gb` -> `.int().positive()` + JSON `minimum: 1`;
//     `locationId` -> `.min(1)` + JSON `minLength: 1`), same "min side" rule as
//     the other route-source enrichments below.
//   - DEVIATION FROM BRIEF: renew_proxy's `periods` — the brief's row says
//     `periods?:int` (any integer), but openapi's POST /proxies/{id}/renew
//     request schema documents `periods` as `integer` with `enum:[1,3,6,12]`
//     and `default:1` (bulk-discount tiers: 3 -> 5%, 6 -> 10%, 12 -> 20%).
//     openapi wins per the task rule; mirrored as a literal-union in zod and
//     `enum`+`default` in the JSON inputSchema. (The route itself silently
//     falls back to 1 for an out-of-set value rather than erroring — we
//     still reject client-side against the documented contract so a caller
//     finds out immediately rather than being silently overridden.)
//   - DEVIATION FROM BRIEF: create_proxy_request's `rotationInterval` — the
//     brief's row types it as bare `string`, but openapi documents a real
//     enum (`all`, `high`, `1min`, `10min`, `30min`) and the route source's
//     `ROTATION_INTERVALS` constant agrees. openapi wins; mirrored as a zod
//     enum + JSON Schema `enum`.
//   - set_proxy_credentials: openapi's PUT /proxies/{id}/auth/credentials
//     documents `username`/`password` as `maxLength:64` each but is SILENT
//     on a minimum; the route source's `CredentialsInput` enforces
//     `.min(1)` server-side on both (in addition to `.trim()`, not
//     mirrored here — trimming is a value transform, not a validation
//     bound, and no other write tool in this repo transforms input values).
//     Per the "mirror both layers incl. the min side" rule, `.min(1)` is
//     added here too (enrichment beyond the brief's bare cells / openapi's
//     silence, matching the Task 7 domains-write.ts precedent).
//   - add_proxy_whitelisted_ip / remove_proxy_whitelisted_ip: openapi types
//     `ip` as a bare `string` (no format), but the route source validates
//     it as `z.union([z.ipv4(), z.ipv6()])` on BOTH the add body and the
//     delete path segment. Mirrored here via zod's `z.string().ip()`
//     (accepts v4 or v6, equivalent to the route's union) — an enrichment
//     from route source; the JSON Schema keeps a plain string (no combined
//     ipv4-or-ipv6 `format` keyword exists) with a description noting the
//     accepted shape.
//   - create_proxy_request: openapi types `countryId`/`proxyCount` as bare
//     `integer` (no bound), but the route source's `ProxyRequestInput`
//     enforces `.positive()` on both. Mirrored as `.int().positive()` in
//     zod and `minimum: 1` in the JSON Schema (enrichment from route
//     source, same "min side" rule as above).
//   - All other METHOD/path/body shapes (set_proxy_auto_renew,
//     cancel_proxy, set_proxy_auth_method, request_proxy_replacement,
//     delete_proxy_request) matched the brief exactly.
//
// Secret hygiene: set_proxy_credentials carries LIVE proxy credentials in
// its REQUEST body (the response is just `{ok:true}` — no echo). Per the
// same treat-as-secret precedent as get_proxy_auth / get_proxy_list (Phase
// A) and set_service_password / reset_service_password (services-write.ts),
// the description says the values are secrets that must never be echoed or
// logged, and a dedicated test proves an invalid value never leaks into the
// zod validation error text.

import { z } from 'zod';
import { type ToolDefinition } from './types.js';
import { writeTool, encodeSegment } from './factories.js';

const SCOPE_NOTE =
  'proxy writes share the same scope as VM/k8s mutations: there is no proxy-specific scope';

const RENEW_PERIODS = [1, 3, 6, 12] as const;
const AUTH_METHODS = ['ip', 'password', 'combined'] as const;
const ROTATION_INTERVALS = ['all', 'high', '1min', '10min', '30min'] as const;

// --- order_proxy (POST /v1/proxies, spends) --------------------------------
// POST /v1/proxies body is a oneOf: US Residential ISP | GB Residential.
const orderProxyInput = z.union([
  z
    .object({
      kind: z.literal('residential-isp').optional(),
      ips: z.number().int().positive(), // tier: 1,3,5,10,20,25,50,100,150,200
      cycle: z.enum(['day', 'week', 'month']),
      locationId: z.string().min(1),
      protocol: z.enum(['http', 'socks']),
      authType: z.enum(['password', 'combined']),
    })
    .strict(),
  z
    .object({
      kind: z.literal('residential-gb'),
      gb: z.number().int().positive(), // bucket: 1,2,5,10,50,100,250,500,1000 (monthly only)
    })
    .strict(),
]);

export const orderProxy: ToolDefinition = writeTool({
  name: 'order_proxy',
  description:
    `Order a new residential proxy plan. Mobile lines cannot be ordered with this tool (use the console or ` +
    `the CLI). Requires scope services:write (${SCOPE_NOTE}). Two shapes: a US ` +
    `Residential ISP plan {ips, cycle, locationId, protocol, authType} (discover the options and prices ` +
    `with get_proxy_catalog), or a GB Residential bucket {kind:"residential-gb", gb}. For an ISP plan the ` +
    `result includes the new proxy list.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'spends',
    reason: "places a charged order for a new proxy plan",
  },
  returnsSecret: "the new proxy endpoints with their usernames and passwords (ISP plans)",
  input: orderProxyInput,
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['residential-isp', 'residential-gb'], description: 'Plan family; defaults to residential-isp.' },
      ips: { type: 'integer', minimum: 1, description: 'ISP: IP-count tier (1,3,5,10,20,25,50,100,150,200).' },
      cycle: { type: 'string', enum: ['day', 'week', 'month'], description: 'ISP: billing cycle.' },
      locationId: { type: 'string', minLength: 1, description: 'ISP: location id from get_proxy_catalog.' },
      protocol: { type: 'string', enum: ['http', 'socks'], description: 'ISP: protocol.' },
      authType: { type: 'string', enum: ['password', 'combined'], description: 'ISP: auth type.' },
      gb: { type: 'integer', minimum: 1, description: 'GB: bucket tier (1,2,5,10,50,100,250,500,1000; monthly only).' },
    },
    required: [],
    additionalProperties: false,
  },
  buildPath: () => '/v1/proxies',
  buildBody: (a) => a,
});

// --- renew_proxy (POST /v1/proxies/{id}/renew, spends) ---------------------
// DEVIATION FROM BRIEF: `periods` is restricted to openapi's documented enum
// [1,3,6,12] (bulk-discount tiers), not a bare int as the brief's row says.

export const renewProxy: ToolDefinition = writeTool({
  name: 'renew_proxy',
  description:
    `Renew a proxy service for another billing term. Requires scope services:write (${SCOPE_NOTE}). ISP and ` +
    `GB plans: periods (1, 3, 6, or 12; default 1) selects how many terms to prolong in one call; bulk ` +
    `periods carry a discount (3 -> 5%, 6 -> 10%, 12 -> 20%); see get_proxy_catalog for prices. A mobile ` +
    `line renews for one month here, whatever periods says; other terms are in the console and the CLI. ` +
    `A GB plan closed because its bandwidth is used up cannot be renewed (409 CONFLICT): order a new GB ` +
    `plan. id comes from list_proxies.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'spends',
    reason: "creates a charged renewal invoice for the proxy service, settled from credit or bonus when available",
  },
  input: z
    .object({
      id: z.string().min(1),
      periods: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)]).optional(),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Proxy service id from list_proxies.' },
      periods: {
        type: 'integer',
        enum: [1, 3, 6, 12],
        default: 1,
        description: 'How many billing periods to extend (bulk discounts: 3 -> 5%, 6 -> 10%, 12 -> 20%).',
      },
    },
    required: ['id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/renew`,
  buildBody: (a) => {
    const body: Record<string, unknown> = {};
    if (a.periods !== undefined) body.periods = a.periods;
    return body;
  },
});

// --- set_proxy_auto_renew (POST /v1/proxies/{id}/auto-renew, plain) --------

export const setProxyAutoRenew: ToolDefinition = writeTool({
  name: 'set_proxy_auto_renew',
  description:
    `Turn a proxy service's auto-renew on or off. Requires scope services:write (${SCOPE_NOTE}). ISP ` +
    `and mobile services; a GB plan answers INVALID_PARAM. Nothing is charged now; a later automatic renewal is billed on its own ` +
    `schedule. id comes from list_proxies.`,
  method: 'POST',
  safety: { kind: 'plain' },
  input: z.object({ id: z.string().min(1), enabled: z.boolean() }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Proxy service id from list_proxies (ISP only).' },
      enabled: { type: 'boolean', description: 'true enables auto-renew; false disables it.' },
    },
    required: ['id', 'enabled'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/auto-renew`,
  buildBody: (a) => ({ enabled: a.enabled }),
});

// --- cancel_proxy (POST /v1/proxies/{id}/cancel, destructive) --------------

export const cancelProxy: ToolDefinition = writeTool({
  name: 'cancel_proxy',
  description:
    `Cancel a proxy service (ISP, GB Residential, or mobile, any kind). Requires scope services:write ` +
    `(${SCOPE_NOTE}). Prepaid semantics: flags the service to stop auto-renewing; it stays usable until ` +
    `its paid expiry, then ends normally (no refund). cancel:true (the ` +
    `default) cancels at period end; cancel:false undoes a prior cancel and restores auto-renew, except on ` +
    `a GB plan closed because its bandwidth is used up (409 CONFLICT). id comes ` +
    `from list_proxies.`,
  method: 'POST',
  safety: {
    kind: 'destructive',
    reason: "stops the proxy service from renewing; it stops working at its paid expiry (no refund) unless the cancellation is undone first",
  },
  input: z.object({ id: z.string().min(1), cancel: z.boolean().optional() }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Proxy service id from list_proxies.' },
      cancel: {
        type: 'boolean',
        description: 'true (default) cancels at period end; false undoes a prior cancel.',
      },
    },
    required: ['id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/cancel`,
  buildBody: (a) => {
    const body: Record<string, unknown> = {};
    if (a.cancel !== undefined) body.cancel = a.cancel;
    return body;
  },
});

// --- set_proxy_auth_method (PATCH /v1/proxies/{id}/auth, disruptive) -------

export const setProxyAuthMethod: ToolDefinition = writeTool({
  name: 'set_proxy_auth_method',
  description:
    `Switch a proxy service's authentication method (ip / password / combined). Requires scope ` +
    `services:write (${SCOPE_NOTE}). ISP proxy services only (GB Residential is always combined). ` +
    `Switching to 'ip' relies on add_proxy_whitelisted_ip entries instead of a username/password. Use ` +
    `get_proxy_auth first to see the current method. id comes from list_proxies.`,
  method: 'PATCH',
  safety: {
    kind: 'disruptive',
    reason: "changes how the proxy authenticates; clients that rely on the current method stop working",
  },
  input: z.object({ id: z.string().min(1), method: z.enum(AUTH_METHODS) }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Proxy service id from list_proxies (ISP only).' },
      method: { type: 'string', enum: [...AUTH_METHODS], description: 'The authentication method to switch to.' },
    },
    required: ['id', 'method'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/auth`,
  buildBody: (a) => ({ method: a.method }),
});

// --- set_proxy_credentials (PUT /v1/proxies/{id}/auth/credentials, disruptive) ---
// SECURITY: username/password are secrets sent in the REQUEST body — never
// echo or log them. The response is just {ok:true} (no echo server-side
// either). See file header for the min(1)/max(64) enrichment from route
// source (openapi is silent on the minimum).

export const setProxyCredentials: ToolDefinition = writeTool({
  name: 'set_proxy_credentials',
  description:
    `Set a proxy service's username/password credentials. Requires scope services:write (${SCOPE_NOTE}). ` +
    `Works for ISP and GB Residential services (GB Residential changes only the password) and mobile ` +
    `non-VPN lines. username and password are 1-64 chars each; the response does not return them. See ` +
    `set_proxy_auth_method to also switch the auth method itself. id comes from list_proxies.`,
  method: 'PUT',
  safety: {
    kind: 'disruptive',
    reason: "replaces the proxy username and password; clients using the old credentials stop working",
  },
  acceptsSecret: "the username and password",
  input: z
    .object({
      id: z.string().min(1),
      username: z.string().min(1).max(64),
      password: z.string().min(1).max(64),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Proxy service id from list_proxies (ISP only).' },
      username: { type: 'string', minLength: 1, maxLength: 64, description: 'New proxy username (1-64 chars). Never echoed or logged.' },
      password: { type: 'string', minLength: 1, maxLength: 64, description: 'New proxy password (1-64 chars). Never echoed or logged.' },
    },
    required: ['id', 'username', 'password'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/auth/credentials`,
  buildBody: (a) => ({ username: a.username, password: a.password }),
});

// --- add_proxy_whitelisted_ip (POST .../auth/whitelisted-ips, plain) -------

export const addProxyWhitelistedIp: ToolDefinition = writeTool({
  name: 'add_proxy_whitelisted_ip',
  description:
    `Add an IP address to a proxy service's whitelist (used by the 'ip' auth method). Requires scope ` +
    `services:write (${SCOPE_NOTE}). Works for ISP and GB Residential services and mobile non-VPN lines. ` +
    `ip must be a valid IPv4 or IPv6 address; use get_proxy_auth's yourIp field to whitelist the caller's ` +
    `own detected IP. id comes from list_proxies.`,
  method: 'POST',
  idempotent: true,
  safety: { kind: 'plain' },
  input: z.object({ id: z.string().min(1), ip: z.string().ip() }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Proxy service id from list_proxies (ISP only).' },
      ip: { type: 'string', description: 'IPv4 or IPv6 address to whitelist.' },
    },
    required: ['id', 'ip'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/auth/whitelisted-ips`,
  buildBody: (a) => ({ ip: a.ip }),
});

// --- remove_proxy_whitelisted_ip (DELETE .../whitelisted-ips/{ip}, destructive) ---

export const removeProxyWhitelistedIp: ToolDefinition = writeTool({
  name: 'remove_proxy_whitelisted_ip',
  description:
    `Remove an IP address from a proxy service's whitelist. Requires scope services:write ` +
    `(${SCOPE_NOTE}). Works for ISP and GB Residential services and mobile non-VPN lines. id comes from ` +
    `list_proxies; ip comes from get_proxy_auth.`,
  method: 'DELETE',
  safety: {
    kind: 'destructive',
    reason: "removes the address from the whitelist; it loses IP-based access to the proxy right away",
  },
  input: z.object({ id: z.string().min(1), ip: z.string().ip() }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Proxy service id from list_proxies (ISP only).' },
      ip: { type: 'string', description: 'IPv4 or IPv6 address to remove from the whitelist (from get_proxy_auth).' },
    },
    required: ['id', 'ip'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/auth/whitelisted-ips/${encodeSegment(a.ip, 'ip')}`,
});

// --- request_proxy_replacement (POST /v1/proxies/{id}/replacements, disruptive) ---
// Optional body, from the route's ReplacementInput: locationId (string, min 1)
// moves the new IP to a location from GET /replacements/locations;
// locationLabel (string, 1-120) updates the displayed location. Neither given:
// no body, a same-location replacement (the original behaviour).

export const requestProxyReplacement: ToolDefinition = writeTool({
  name: 'request_proxy_replacement',
  description:
    `Request an IP replacement for a proxy service, consuming the included monthly allowance (1/month). ` +
    `Requires scope services:write (${SCOPE_NOTE}). ISP proxy services only. The replacement is requested ` +
    `at once; check get_proxy_replacements first to confirm an allowance is available this month ` +
    `(the request is refused server-side once the allowance is used). To move the new IP to another ` +
    `location, pick one from list_proxy_replacement_locations and pass its id as locationId (and its label ` +
    `as locationLabel so the shown location follows); omit both to replace in the same location. id comes ` +
    `from list_proxies.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'disruptive',
    reason: "uses this month's included replacement and swaps an IP out; clients pinned to the old IP stop working once it is replaced",
  },
  input: z
    .object({
      id: z.string().min(1),
      locationId: z.string().min(1).optional(),
      locationLabel: z.string().min(1).max(120).optional(),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Proxy service id from list_proxies (ISP only).' },
      locationId: {
        type: 'string',
        minLength: 1,
        description: 'Optional target location id from list_proxy_replacement_locations; omit to replace in place.',
      },
      locationLabel: {
        type: 'string',
        minLength: 1,
        maxLength: 120,
        description: 'Optional label of that location (1-120 chars), from list_proxy_replacement_locations; becomes the displayed location.',
      },
    },
    required: ['id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/replacements`,
  buildBody: (a) => {
    const body: Record<string, unknown> = {};
    if (a.locationId !== undefined) body.locationId = a.locationId;
    if (a.locationLabel !== undefined) body.locationLabel = a.locationLabel;
    return Object.keys(body).length > 0 ? body : undefined;
  },
});

// --- create_proxy_request (POST /v1/proxies/{id}/proxy-requests, plain) ----
// DEVIATION FROM BRIEF: rotationInterval is restricted to openapi's/the
// route's real enum, not a bare string as the brief's row says.

export const createProxyRequest: ToolDefinition = writeTool({
  name: 'create_proxy_request',
  description:
    `Create a proxy-request (country + rotation-interval + count group) on a GB Residential bucket, ` +
    `allocating endpoints from it. A plan whose bandwidth is used up answers 409 CONFLICT. Requires scope services:write (${SCOPE_NOTE}). GB Residential only: ` +
    `ISP fixed-IP plans expose their endpoints directly via get_proxy_list. The result is the request ` +
    `metadata only; fetch its endpoints with get_proxy_request_list. countryId comes from ` +
    `list_gb_residential_countries; rotationInterval comes from list_gb_rotation_intervals. id comes from ` +
    `list_proxies (a GB Residential service).`,
  method: 'POST',
  idempotent: true,
  safety: { kind: 'plain' },
  input: z
    .object({
      id: z.string().min(1),
      countryId: z.number().int().positive(),
      proxyCount: z.number().int().positive(),
      rotationInterval: z.enum(ROTATION_INTERVALS),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'GB Residential proxy service id from list_proxies.' },
      countryId: { type: 'integer', minimum: 1, description: 'A country id from list_gb_residential_countries.' },
      proxyCount: { type: 'integer', minimum: 1, description: 'How many proxies to allocate.' },
      rotationInterval: {
        type: 'string',
        enum: [...ROTATION_INTERVALS],
        description: 'Rotation interval id from list_gb_rotation_intervals.',
      },
    },
    required: ['id', 'countryId', 'proxyCount', 'rotationInterval'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/proxy-requests`,
  buildBody: (a) => ({ countryId: a.countryId, proxyCount: a.proxyCount, rotationInterval: a.rotationInterval }),
});

// --- delete_proxy_request (DELETE .../proxy-requests/{reqId}, destructive) ---

export const deleteProxyRequest: ToolDefinition = writeTool({
  name: 'delete_proxy_request',
  description:
    `Delete a proxy-request from a GB Residential bucket. Requires scope services:write (${SCOPE_NOTE}). ` +
    `GB Residential only. id comes from list_proxies; reqId comes from list_proxy_requests.`,
  method: 'DELETE',
  safety: {
    kind: 'destructive',
    reason: "deletes the proxy-request; its endpoints stop working right away",
  },
  input: z.object({ id: z.string().min(1), reqId: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'GB Residential proxy service id from list_proxies.' },
      reqId: { type: 'string', minLength: 1, description: 'Proxy-request id from list_proxy_requests.' },
    },
    required: ['id', 'reqId'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/proxy-requests/${encodeSegment(a.reqId, 'reqId')}`,
});

// --- set_proxy_auto_rotation (PUT /v1/proxies/{id}/auto-rotation, disruptive) ---
// Mobile only. Bounds from the route's MobileAutoRotationInput and openapi:
// enabled boolean + intervalMinutes integer 5-1440, both required.

export const setProxyAutoRotation: ToolDefinition = writeTool({
  name: 'set_proxy_auto_rotation',
  description:
    `Deprecated (retires on 2026-12-10 10:00 UTC and returns 409 ROTATION_MANAGED after cutover): use ` +
    `set_proxy_ip_schedule instead. Turns a mobile proxy line's legacy interval auto-rotation on or off until ` +
    `cutover. Requires scope services:write (${SCOPE_NOTE}). Mobile proxy lines only (mobile-4g, mobile-vpn, ` +
    `mobile-multisim). Both enabled and intervalMinutes (5 to 1440) are required, also when turning it off. ` +
    `See the current settings with get_proxy_auto_rotation. id comes from list_proxies.`,
  method: 'PUT',
  safety: {
    kind: 'disruptive',
    reason: "changes when the line's exit IP rotates; clients that rely on keeping the same IP see it change on the new schedule",
  },
  input: z
    .object({
      id: z.string().min(1),
      enabled: z.boolean(),
      intervalMinutes: z.number().int().min(5).max(1440),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Mobile proxy service id from list_proxies.' },
      enabled: { type: 'boolean', description: 'true turns automatic rotation on; false turns it off.' },
      intervalMinutes: {
        type: 'integer',
        minimum: 5,
        maximum: 1440,
        description: 'Minutes between automatic rotations (5 to 1440).',
      },
    },
    required: ['id', 'enabled', 'intervalMinutes'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/auto-rotation`,
  buildBody: (a) => ({ enabled: a.enabled, intervalMinutes: a.intervalMinutes }),
});

// --- rotate_proxy (POST /v1/proxies/{id}/rotate, disruptive) ---------------
// Mobile only. No body. The API exempts this route from Idempotency-Key (it
// creates and charges nothing), so no idempotency_key.

export const rotateProxy: ToolDefinition = writeTool({
  name: 'rotate_proxy',
  description:
    `Deprecated (retires on 2026-12-10 10:00 UTC and returns 409 ROTATION_MANAGED after cutover): use ` +
    `set_proxy_ip_schedule instead (or Multi-SIM for constant IP changes). Rotates the exit IP of a mobile ` +
    `proxy line now until cutover. Requires scope services:write (${SCOPE_NOTE}). Mobile proxy lines only ` +
    `(mobile-4g, mobile-vpn, mobile-multisim); ISP and GB Residential services return an error. Nothing is ` +
    `charged. Answers { rotated: true } once the rotation has started. id comes from list_proxies.`,
  method: 'POST',
  safety: {
    kind: 'disruptive',
    reason: "changes the line's exit IP at once; open connections drop and clients pinned to the old IP lose it",
  },
  input: z.object({ id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: { id: { type: 'string', minLength: 1, description: 'Mobile proxy service id from list_proxies.' } },
    required: ['id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/rotate`,
});

// --- set_proxy_ip_schedule (PUT /v1/proxies/{id}/ip-schedule, disruptive) ---
// Replaces legacy on-demand rotation and interval auto-rotation for 4G mobile
// (mobile-4g) and legacy mobile VPN (mobile-vpn) lines. Multi-SIM lines answer
// 409 CONFLICT (pool-managed automatically). Validation mirrors the API route's
// managedRotation.ts (canonical IANA timeZone, 1..24 unique batches, 1..24
// daily HH:MM times spaced >= 30 minutes apart around the 24-hour clock
// including wrap-around midnight).

const IP_SCHEDULE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const IP_SCHEDULE_MIN_GAP_MINUTES = 30;
const IP_SCHEDULE_MINUTES_PER_DAY = 24 * 60;
const IP_SCHEDULE_OFFSET_TZ_RE = /^[+-]\d{2}:?\d{2}$/;

function parseTimeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function canonicalizeIanaTimeZone(tz: string): string | null {
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > 64 || IP_SCHEDULE_OFFSET_TZ_RE.test(trimmed)) return null;
  if (trimmed.toUpperCase() === 'UTC') return 'UTC';
  if (!trimmed.includes('/')) return null;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone;
    if (!resolved || IP_SCHEDULE_OFFSET_TZ_RE.test(resolved)) return null;
    if (resolved !== 'UTC' && !resolved.includes('/')) return null;
    return resolved;
  } catch {
    return null;
  }
}

const ipScheduleBatchSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    name: z.string().trim().min(1).max(80),
  })
  .strict();

const ipScheduleTimeSchema = z
  .object({
    time: z.string().regex(IP_SCHEDULE_TIME_RE, 'Time must be in 24-hour HH:MM format (00:00 to 23:59)'),
    batch: z.string().trim().min(1).max(64),
  })
  .strict();

const setProxyIpScheduleInput = z
  .discriminatedUnion('mode', [
    z
      .object({
        id: z.string().min(1),
        mode: z.literal('managed'),
      })
      .strict(),
    z
      .object({
        id: z.string().min(1),
        mode: z.literal('times'),
        enabled: z.boolean().optional(),
        timeZone: z.string().trim().min(1).max(64),
        batches: z.array(ipScheduleBatchSchema).min(1).max(24),
        times: z.array(ipScheduleTimeSchema).min(1).max(24),
      })
      .strict(),
  ])
  .superRefine((val, ctx) => {
    if (val.mode !== 'times') return;
    if (canonicalizeIanaTimeZone(val.timeZone) === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['timeZone'],
        message: 'Invalid IANA time zone (for example "Europe/Bucharest" or "America/New_York")',
      });
    }
    const batchIds = new Set<string>();
    for (let i = 0; i < val.batches.length; i += 1) {
      const bid = val.batches[i].id;
      if (batchIds.has(bid)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['batches', i, 'id'],
          message: `Duplicate batch id "${bid}"`,
        });
      }
      batchIds.add(bid);
    }
    for (let i = 0; i < val.times.length; i += 1) {
      const t = val.times[i];
      if (!batchIds.has(t.batch)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['times', i, 'batch'],
          message: `Batch "${t.batch}" must be defined in batches`,
        });
      }
    }
    if (val.times.length > 1) {
      const sorted = val.times
        .map((t, index) => ({ index, minutes: parseTimeToMinutes(t.time), time: t.time }))
        .sort((a, b) => a.minutes - b.minutes);
      for (let i = 0; i < sorted.length; i += 1) {
        const cur = sorted[i];
        const next = sorted[(i + 1) % sorted.length];
        const gap =
          i + 1 < sorted.length
            ? next.minutes - cur.minutes
            : IP_SCHEDULE_MINUTES_PER_DAY - cur.minutes + next.minutes;
        if (gap < IP_SCHEDULE_MIN_GAP_MINUTES) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['times', next.index, 'time'],
            message: `Daily change times must be at least ${IP_SCHEDULE_MIN_GAP_MINUTES} minutes apart (${cur.time} and ${next.time} are ${gap} minutes apart)`,
          });
          break;
        }
      }
    }
  });

export const setProxyIpSchedule: ToolDefinition = writeTool({
  name: 'set_proxy_ip_schedule',
  description:
    `Set how a mobile proxy line changes its IP: either mode "managed" (default and recommended: send only id and ` +
    `mode; the network handles IP changes and switching back preserves saved batch times) or mode "times" (pick ` +
    `1 to 24 exact daily 24-hour HH:MM change times at least 30 minutes apart including across midnight, grouped ` +
    `into named account batches in an IANA timeZone). mode "times" replaces the whole saved schedule: read it with ` +
    `get_proxy_ip_schedule first and send every batch and time to keep, including when pausing with enabled:false. ` +
    `At each scheduled time the IP switches within a minute (start the next batch of accounts 2 minutes later). ` +
    `Requires scope services:write (${SCOPE_NOTE}). 4G mobile (mobile-4g) and legacy mobile VPN (mobile-vpn) lines ` +
    `only; Multi-SIM (mobile-multisim) rotates automatically from a pool and returns 409 CONFLICT. Inspect the ` +
    `current schedule with get_proxy_ip_schedule. id comes from list_proxies.`,
  method: 'PUT',
  safety: {
    kind: 'disruptive',
    reason: "changes when the mobile line's exit IP switches; open connections briefly reconnect (about a minute) at each scheduled change",
  },
  input: setProxyIpScheduleInput,
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Mobile proxy service id from list_proxies (mobile-4g or mobile-vpn).' },
      mode: {
        type: 'string',
        enum: ['managed', 'times'],
        description:
          '"managed" lets the network manage IP changes (send only id and mode; keeps saved times); ' +
          '"times" replaces the full daily schedule with timeZone, batches, and times.',
      },
      enabled: {
        type: 'boolean',
        default: true,
        description: 'mode "times" only: true runs scheduled changes, false pauses them while keeping saved batches and times.',
      },
      timeZone: {
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: 'mode "times" only (required): IANA time zone such as "Europe/Bucharest", "America/New_York", or "UTC".',
      },
      batches: {
        type: 'array',
        minItems: 1,
        maxItems: 24,
        description: 'mode "times" only (required): 1 to 24 named account batches with unique ids.',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 64, description: 'Unique batch identifier (e.g. "morning").' },
            name: { type: 'string', minLength: 1, maxLength: 80, description: 'Display name for the batch (e.g. "Morning").' },
          },
          required: ['id', 'name'],
          additionalProperties: false,
        },
      },
      times: {
        type: 'array',
        minItems: 1,
        maxItems: 24,
        description: 'mode "times" only (required): 1 to 24 daily 24-hour HH:MM change times spaced at least 30 minutes apart (including across midnight).',
        items: {
          type: 'object',
          properties: {
            time: {
              type: 'string',
              pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$',
              description: 'Daily change time in 24-hour HH:MM format (00:00 to 23:59).',
            },
            batch: { type: 'string', minLength: 1, maxLength: 64, description: 'Batch id defined in batches.' },
          },
          required: ['time', 'batch'],
          additionalProperties: false,
        },
      },
    },
    required: ['id', 'mode'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/ip-schedule`,
  buildBody: (a) => {
    if (a.mode === 'managed') return { mode: 'managed' };
    return {
      mode: 'times',
      enabled: a.enabled ?? true,
      timeZone: canonicalizeIanaTimeZone(a.timeZone) ?? a.timeZone,
      batches: a.batches,
      times: a.times,
    };
  },
});
