// Proxy READ tools: service list/detail, live proxy list, auth settings,
// legacy US ISP / GB Residential metadata and proxy-requests, replacement
// allowance, bandwidth, live check, and mobile rotation / IP schedules.
// ISP Proxies Global, Residential Proxies Global, mobile prices, VPN config,
// proxy tags, and per-request live check live in proxies-global.ts.
//
// get_proxy_list and get_proxy_request_list return LIVE proxy credentials
// (ip, port, username, password), and get_proxy_auth returns the proxy
// credentials too (null when the service is IP-only). The endpoints return
// JSON, so these stay jsonResult reads, marked with the factory's standard
// `returnsSecret` SECURITY sentence (same as the kubeconfig tools in k8s.ts).

import { z } from 'zod';
import { APIError } from '../client.js';
import { type ToolDefinition, jsonResult, errorResult } from './types.js';
import { readList, readOne, readTool, defineReadTool, encodeSegment, formatZodError } from './factories.js';

// Shared: an id-scoped detail read on /v1/proxies/{id}{suffix}.
const proxyIdSchema = {
  type: 'object' as const,
  properties: { id: { type: 'string', description: 'Proxy service id from list_proxies.' } },
  required: ['id'],
  additionalProperties: false,
};

// --- list and catalog reads ------------------------------------------------

const listProxiesInput = z
  .object({
    tag: z.string().max(200).optional(),
  })
  .strict();

export const listProxies: ToolDefinition = defineReadTool({
  name: 'list_proxies',
  description:
    'List your proxy services across all kinds (isp-global, residential-global, residential-isp, residential-gb, ' +
    'mobile-4g, mobile-vpn, or mobile-multisim): id, kind, status, quantity, location, expiry, auto-renew, tags, ' +
    'and apiAccess ("full", or "read_only" when protected in the console). Pass an optional tag to filter by tag ' +
    '(case-insensitive; list existing tags with list_proxy_tags). Use for "what proxy services do I have?" or to ' +
    'find a proxy service id.',
  inputSchema: {
    type: 'object',
    properties: {
      tag: {
        type: 'string',
        maxLength: 200,
        description: 'Optional tag filter (case-insensitive). Omit to list all proxy services.',
      },
    },
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = listProxiesInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for list_proxies: ${formatZodError(parsed.error)}`);
    }
    try {
      const trimmed = parsed.data.tag?.trim();
      const path = trimmed ? `/v1/proxies?${new URLSearchParams({ tag: trimmed }).toString()}` : '/v1/proxies';
      return jsonResult(await client.get(path));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const getProxyCatalog = readList(
  'get_proxy_catalog',
  '/v1/proxies/catalog',
  'Get the legacy residential proxy catalog (US Residential ISP and legacy GB Residential only): ISP IP-count ' +
    'tiers with EUR + USD pricing per Day/Week/Month, orderable locations, protocol + authentication options, ' +
    'plus a `gb` section of monthly GB Residential bandwidth-bucket tiers (EUR + USD). For newer proxy products ' +
    'use get_isp_global_catalog (ISP Proxies Global), get_residential_global_catalog (Residential Proxies Global), ' +
    'or get_mobile_proxy_prices (mobile 4G and Multi-SIM). No input.',
);

export const listGbResidentialCountries = readList(
  'list_gb_residential_countries',
  '/v1/proxies/residential/countries',
  'List the countries (id + name) selectable when creating a GB Residential proxy-request. Use to pick a valid country before creating a proxy-request on a GB bucket. GB Residential only: ISP fixed-IP plans do not use this. No input.',
);

export const listGbRotationIntervals = readList(
  'list_gb_rotation_intervals',
  '/v1/proxies/residential/rotation-intervals',
  'List the rotation intervals (id + label: all, high, 1min, 10min, 30min) selectable when creating a GB Residential proxy-request. Use to pick a valid rotation before creating a proxy-request on a GB bucket. GB Residential only: ISP fixed-IP plans do not use this. No input.',
);

// --- single-id detail read -------------------------------------------------

export const getProxy = readOne(
  'get_proxy',
  '/v1/proxies',
  'Get one proxy service: kind (isp-global, residential-global, residential-isp, residential-gb, mobile-4g, ' +
    'mobile-vpn, or mobile-multisim), status, quantity, location, expiry/renewal, tags, apiAccess ("full", or ' +
    '"read_only" when protected in the console), and kind-specific fields such as endpoint, ips (ISP Proxies Global), ' +
    'and residentialGlobal (Residential Proxies Global). closedReason bandwidth_exhausted means a GB plan whose ' +
    'bandwidth is used up: its status is expired and it cannot be renewed, so order a new GB plan. Use after ' +
    'list_proxies to inspect a single service. The id comes from list_proxies.',
  'id',
  { idSource: 'list_proxies' },
);

// --- per-id sub-path reads -------------------------------------------------

export const getProxyList = readTool({
  name: 'get_proxy_list',
  description:
    'List the live proxy endpoints and credentials (ip, port, username, password) for an active proxy service: ' +
    'direct endpoints for ISP Proxies Global (isp-global) and legacy US ISP (residential-isp) plans, and live ' +
    'mobile endpoints on 4G and Multi-SIM mobile lines. Eligible active 4G mobile (mobile-4g) lines also include ' +
    'a private branded rotationUrl (an unauthenticated GET link for instant on-demand IP rotation, 60-second ' +
    'minimum cooldown per line; treat it like a password because anyone holding it can trigger a rotation and ' +
    'regenerating proxy credentials may not revoke it - the link is for the user\'s own tools; do not fetch it ' +
    'yourself, call rotate_proxy to rotate) alongside optional branded statusUrl (current IP check link). ' +
    'Multi-SIM (mobile-multisim) lines rotate automatically from a pool and never include rotationUrl. Legacy ' +
    'mobile VPN (mobile-vpn) lines connect via their VPN config file (download with get_proxy_vpn_config) rather ' +
    'than host:port, so get_proxy_list returns only statusUrl (if present) and may return an empty list. For ' +
    'Residential Proxies Global (residential-global), use get_residential_global_credentials instead. For a ' +
    'legacy GB Residential bucket the endpoints live under its proxy-requests instead (use list_proxy_requests + ' +
    'get_proxy_request_list). The id comes from list_proxies.',
  inputSchema: proxyIdSchema,
  returnsSecret: 'the proxy endpoints with their usernames, passwords, and any private rotationUrl / statusUrl bearer links',
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/proxy-list`,
});

export const getProxyAuth = readTool({
  name: 'get_proxy_auth',
  description:
    'Get the authentication settings for a proxy service: the auth method, the proxy credentials (null when the service is IP-authenticated only), the IP whitelist, and the caller\'s detected IP. Use to see how the service authenticates before adding a whitelisted IP or switching auth mode. Read-only; change it with set_proxy_auth_method, set_proxy_credentials, add_proxy_whitelisted_ip and remove_proxy_whitelisted_ip. The id comes from list_proxies.',
  inputSchema: proxyIdSchema,
  returnsSecret: 'the proxy username and password (null for IP-only services)',
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/auth`,
});

export const listProxyRequests = readTool({
  name: 'list_proxy_requests',
  description:
    'List the proxy-requests on a GB Residential bandwidth bucket: the country + rotation-interval + count groups that allocate endpoints from the bucket. A plan whose bandwidth is used up answers 409 CONFLICT. Use to see the groups on a GB service or to find a proxy-request id. GB Residential only; ISP fixed-IP plans expose their endpoints directly via get_proxy_list. The id comes from list_proxies (a GB Residential service).',
  inputSchema: proxyIdSchema,
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/proxy-requests`,
});

export const getProxyReplacements = readTool({
  name: 'get_proxy_replacements',
  description:
    'Get the IP-replacement allowance and history for a proxy service: the included monthly allowance (1/month), how much is used, and past replacement requests. Use to check whether a free IP replacement is available before requesting one. Read-only; request one with request_proxy_replacement. The id comes from list_proxies.',
  inputSchema: proxyIdSchema,
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/replacements`,
});

// --- two-param path --------------------------------------------------------
// /v1/proxies/{id}/proxy-requests/{reqId}/proxy-list: inputs named id +
// request_id. Returns live credentials, same secret handling as get_proxy_list.

export const getProxyRequestList = readTool({
  name: 'get_proxy_request_list',
  description:
    'List the live proxy endpoints and credentials (ip, port, username, password) for one proxy-request on a GB Residential bucket. Use to fetch the endpoints for a specific country/rotation group; for ISP fixed-IP plans use get_proxy_list instead. The id (a GB Residential service) comes from list_proxies and the request_id from list_proxy_requests.',
  returnsSecret: 'the proxy endpoints with their usernames and passwords',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'GB Residential proxy service id from list_proxies.' },
      request_id: { type: 'string', description: 'Proxy-request id from list_proxy_requests.' },
    },
    required: ['id', 'request_id'],
    additionalProperties: false,
  },
  buildPath: (args) =>
    `/v1/proxies/${encodeSegment(args.id, 'id')}/proxy-requests/${encodeSegment(args.request_id, 'request_id')}/proxy-list`,
});

// --- proxy extras: bandwidth, live check, replacement locations, auto-rotation ---
// Routes confirmed against api/src/routes/v1-proxies.ts and openapi.json:
//   GET  /v1/proxies/{id}/bandwidth               (services:read; GB Residential only)
//   POST /v1/proxies/{id}/check                   (services:read; any kind)
//   GET  /v1/proxies/{id}/replacements/locations  (services:read; ISP only)
//   GET  /v1/proxies/{id}/auto-rotation           (services:read; mobile only, retired 2026-12-10 10:00 UTC)
//   GET  /v1/proxies/{id}/ip-schedule             (services:read; mobile-4g and mobile-vpn)

export const getProxyBandwidth = readTool({
  name: 'get_proxy_bandwidth',
  description:
    'Get the bandwidth usage of a metered proxy plan (both residential-global and legacy residential-gb): unit ' +
    '(e.g. GB or MB), total, used, and available. state exhausted means the bandwidth is used up: for legacy ' +
    'residential-gb the plan is closed (order a new GB plan); for residential-global add traffic with top_up_proxy ' +
    'or configure set_proxy_auto_top_up. Metered plans only: ISP and mobile services return an INVALID_PARAM error ' +
    '(for ISP Proxies Global traffic totals, use get_proxy_usage). The id comes from list_proxies.',
  inputSchema: proxyIdSchema,
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/bandwidth`,
});

// check_proxy: POST /v1/proxies/{id}/check. The API scopes it services:read and
// documents it as a read-only connectivity check (it is exempt from
// Idempotency-Key for that reason), so it is a READ tool: read annotations, no
// confirm gate, no idempotency_key. Its only writes are the API refreshing its
// own display cache (the service's shown location and the per-IP exit geo it
// learns), and for rotating proxies it routes a few hundred bytes through each
// proxy. Hand-written (defineReadTool) because readTool only issues GETs.
const checkProxyInput = z.object({ id: z.string() }).strict();

export const checkProxy: ToolDefinition = defineReadTool({
  name: 'check_proxy',
  description:
    'Run a live check on every proxy of a service: the API routes a small request through each one and reports ' +
    'ip, port, up (true/false), the real exit IP, ISP, city, country, countryCode, latencyMs and routed. Use to ' +
    'confirm a proxy works or to see where it actually exits. Supported on isp-global, residential-isp, ' +
    'residential-gb, and mobile lines (residential-global is not supported here; for a single GB Residential ' +
    'proxy-request use check_proxy_request). Side effects: it sends a small amount of traffic through each proxy ' +
    '(on GB Residential and mobile this uses a negligible amount of bandwidth), and it refreshes the location the ' +
    'API shows for the service from the exit it finds. It changes nothing else. The id comes from list_proxies.',
  inputSchema: proxyIdSchema,
  async handler(client, args) {
    const parsed = checkProxyInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for check_proxy: ${formatZodError(parsed.error)}`);
    }
    try {
      return jsonResult(await client.post(`/v1/proxies/${encodeSegment(parsed.data.id, 'id')}/check`));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const listProxyReplacementLocations = readTool({
  name: 'list_proxy_replacement_locations',
  description:
    'List the locations (id + label) a new IP can be placed in when replacing an IP of an ISP proxy service. ' +
    'This set differs from the order catalog locations in get_proxy_catalog. ' +
    'ISP proxy services only. Check get_proxy_replacements first for the monthly allowance. The id comes from list_proxies.',
  inputSchema: proxyIdSchema,
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/replacements/locations`,
});

export const getProxyAutoRotation = readTool({
  name: 'get_proxy_auto_rotation',
  description:
    'Deprecated (retired on 2026-12-10 10:00 UTC; returns 409 ROTATION_MANAGED): use ' +
    'get_proxy_ip_schedule instead (or rotate_proxy for instant on-demand IP rotation on eligible 4G lines). ' +
    'Legacy interval auto-rotation settings of a mobile proxy line. The id comes from list_proxies.',
  inputSchema: proxyIdSchema,
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/auto-rotation`,
});

export const getProxyIpSchedule = readTool({
  name: 'get_proxy_ip_schedule',
  description:
    'Get a mobile proxy line\'s IP change schedule: mode ("managed" default/recommended, or "times" for exact ' +
    'daily change times), enabled (whether a custom daily schedule is active or paused), timeZone (IANA name, or ' +
    'null when no schedule is saved), batches ([{id, name}]), times ([{time, batch}]), lastChange / lastChangeBatch, ' +
    'and nextChange / nextChangeBatch. Instant on-demand IP rotation (rotate_proxy or the private rotationUrl from ' +
    'get_proxy_list) works alongside both modes on eligible active 4G mobile lines. 4G mobile (mobile-4g) and legacy ' +
    'mobile VPN (mobile-vpn) lines only; Multi-SIM (mobile-multisim) rotates automatically from a pool and answers ' +
    '409 CONFLICT, an unprovisioned mobile line also answers 409 CONFLICT, and non-mobile proxies answer 400 ' +
    'INVALID_PARAM. Read-only; update it with set_proxy_ip_schedule. The id comes from list_proxies.',
  inputSchema: proxyIdSchema,
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/ip-schedule`,
});
