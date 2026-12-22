// Proxy READ tools for ISP Proxies Global, Residential Proxies Global,
// mobile proxy pricing, legacy mobile VPN config downloads, proxy tags,
// and per-request live checks on legacy GB Residential buckets.
//
// Two tools here return LIVE credentials and carry the factory's standardized
// `returnsSecret` SECURITY sentence:
//   - get_residential_global_credentials (gateway username and password)
//   - get_proxy_vpn_config (plain-text OpenVPN / WireGuard config with keys)

import { z } from 'zod';
import { APIError } from '../client.js';
import { type ToolDefinition, jsonResult, textResult, errorResult } from './types.js';
import { readList, readTool, defineReadTool, deliveredResult, encodeSegment, formatZodError } from './factories.js';

const COUNTRY_RE = /^[A-Za-z]{2}$/;
const RG_GEO_SLUG_RE = /^[A-Za-z0-9_]{1,64}$/;
const RG_COUNTRY_TIERS = ['country', 'full-geo'] as const;
const RG_FULL_GEO_TIERS = ['full-geo'] as const;

const ispGlobalLocationQueryFields = {
  country: z.string().regex(COUNTRY_RE, 'country must be a 2-letter ISO country code').optional(),
  region: z.string().max(64).optional(),
  city: z.string().max(64).optional(),
  q: z.string().max(64).optional(),
  page: z.number().int().positive().optional(),
};

const ispGlobalLocationQueryProps = {
  country: {
    type: 'string',
    pattern: '^[A-Za-z]{2}$',
    description: 'Optional 2-letter ISO country code from list_isp_global_countries (e.g. "US", "DE").',
  },
  region: {
    type: 'string',
    maxLength: 64,
    description: 'Optional region/state filter (max 64 chars).',
  },
  city: {
    type: 'string',
    maxLength: 64,
    description: 'Optional city filter (max 64 chars).',
  },
  q: {
    type: 'string',
    maxLength: 64,
    description: 'Optional free-text search query across location names (max 64 chars).',
  },
  page: {
    type: 'integer',
    minimum: 1,
    description: 'Optional 1-based page number.',
  },
};

function buildIspGlobalLocationQueryString(args: {
  country?: string;
  region?: string;
  city?: string;
  q?: string;
  page?: number;
}): string {
  const params = new URLSearchParams();
  if (args.country !== undefined) params.set('country', args.country);
  if (args.region !== undefined && args.region !== '') params.set('region', args.region);
  if (args.city !== undefined && args.city !== '') params.set('city', args.city);
  if (args.q !== undefined && args.q !== '') params.set('q', args.q);
  if (args.page !== undefined) params.set('page', String(args.page));
  return params.toString();
}

// ===========================================================================
// ISP Proxies Global (6 read tools)
// ===========================================================================

export const getIspGlobalCatalog = readList(
  'get_isp_global_catalog',
  '/v1/proxies/isp-global/catalog',
  'Get the ISP Proxies Global catalog: tiers (monthly IP-count tiers with EUR and USD prices), planSizes, ' +
    'cycle, maxChangesPerIp, shared gateway endpoint, and current order availability. Use before ordering an ' +
    'isp-global plan with order_proxy. No input.',
);

export const listIspGlobalCountries = readList(
  'list_isp_global_countries',
  '/v1/proxies/isp-global/location-countries',
  'List the countries available for ISP Proxies Global location filtering, each with its 2-letter ISO code and ' +
    'location count. Use before calling list_isp_global_locations or list_proxy_locations. No input.',
);

const listIspGlobalLocationsInput = z.object(ispGlobalLocationQueryFields).strict();

export const listIspGlobalLocations: ToolDefinition = defineReadTool({
  name: 'list_isp_global_locations',
  description:
    'Search orderable ISP Proxies Global locations (with locationId values for order_proxy placements, ' +
    'place_isp_global_ips, move_isp_global_ip, and move_isp_global_ips). Filter by 2-letter ISO country code ' +
    '(from list_isp_global_countries), region, city, free-text q, and 1-based page. Subject to a per-account ' +
    'rate limit (10 searches/minute).',
  inputSchema: {
    type: 'object',
    properties: { ...ispGlobalLocationQueryProps },
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = listIspGlobalLocationsInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for list_isp_global_locations: ${formatZodError(parsed.error)}`);
    }
    try {
      const qs = buildIspGlobalLocationQueryString(parsed.data);
      const path = qs ? `/v1/proxies/isp-global/locations?${qs}` : '/v1/proxies/isp-global/locations';
      return jsonResult(await client.get(path));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

const listProxyLocationsInput = z
  .object({
    id: z.string().min(1),
    ...ispGlobalLocationQueryFields,
  })
  .strict();

export const listProxyLocations: ToolDefinition = defineReadTool({
  name: 'list_proxy_locations',
  description:
    'Search available target locations for an existing ISP Proxies Global plan (returns locationId values for ' +
    'place_isp_global_ips, move_isp_global_ip, and move_isp_global_ips). Filter by 2-letter ISO country code ' +
    '(from list_isp_global_countries), region, city, free-text q, and 1-based page. ISP Proxies Global only. ' +
    'Subject to a per-account rate limit (10 searches/minute). The id comes from list_proxies.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'ISP Proxies Global service id from list_proxies.' },
      ...ispGlobalLocationQueryProps,
    },
    required: ['id'],
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = listProxyLocationsInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for list_proxy_locations: ${formatZodError(parsed.error)}`);
    }
    try {
      const seg = encodeSegment(parsed.data.id, 'id');
      const qs = buildIspGlobalLocationQueryString(parsed.data);
      const path = qs ? `/v1/proxies/${seg}/locations?${qs}` : `/v1/proxies/${seg}/locations`;
      return jsonResult(await client.get(path));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const listProxyIps = readTool({
  name: 'list_proxy_ips',
  description:
    'List the per-IP records of an ISP Proxies Global plan: proxyId (needed by move_isp_global_ip and ' +
    'move_isp_global_ips), username, country, region, city, isp, asn, and changesLeft (remaining location changes ' +
    'for that IP). Does not return host, port, or passwords: use get_proxy (endpoint) or get_proxy_list for ' +
    'host, port, and passwords. ISP Proxies Global only. The id comes from list_proxies.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'ISP Proxies Global service id from list_proxies.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/ips`,
});

const getProxyUsageInput = z
  .object({
    id: z.string().min(1),
    days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional(),
  })
  .strict();

export const getProxyUsage: ToolDefinition = defineReadTool({
  name: 'get_proxy_usage',
  description:
    'Get traffic totals (bandwidth upload/download and request counts) for an ISP Proxies Global plan over a ' +
    '7, 30 (default), or 90 day window. Readable for ended plans too while history remains available. ' +
    'ISP Proxies Global only (for metered GB / Residential Global bandwidth usage, use get_proxy_bandwidth). ' +
    'The id comes from list_proxies.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'ISP Proxies Global service id from list_proxies.' },
      days: {
        type: 'integer',
        enum: [7, 30, 90],
        default: 30,
        description: 'Lookback window in days (7, 30, or 90; default 30).',
      },
    },
    required: ['id'],
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = getProxyUsageInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for get_proxy_usage: ${formatZodError(parsed.error)}`);
    }
    try {
      const seg = encodeSegment(parsed.data.id, 'id');
      const path =
        parsed.data.days === undefined ? `/v1/proxies/${seg}/usage` : `/v1/proxies/${seg}/usage?days=${parsed.data.days}`;
      return jsonResult(await client.get(path));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

// ===========================================================================
// Residential Proxies Global (8 read tools)
// ===========================================================================

export const getResidentialGlobalCatalog = readList(
  'get_residential_global_catalog',
  '/v1/proxies/residential-global/catalog',
  'Get the Residential Proxies Global catalog: tiers (non-geo, country, full-geo), targeting capabilities per ' +
    'tier, GB package sizes (1, 2, 5, 10, 50, 100, 250, 500, and 1000 GB), EUR and USD pricing, and current ' +
    'availability. Use before ordering a residential-global plan with order_proxy or adding traffic with ' +
    'top_up_proxy. No input.',
);

const rgCountryTierSchema = z.enum(RG_COUNTRY_TIERS);
const rgFullGeoTierSchema = z.enum(RG_FULL_GEO_TIERS);
const rgCountryTierProp = {
  type: 'string',
  enum: [...RG_COUNTRY_TIERS],
  description: 'Residential Proxies Global tier that supports country targeting ("country" or "full-geo"; non-geo has no geo targeting).',
};
const rgFullGeoTierProp = {
  type: 'string',
  enum: [...RG_FULL_GEO_TIERS],
  description: 'Residential Proxies Global tier ("full-geo" only; non-geo and country plans do not support region, city, or ASN targeting).',
};
const rgCountryProp = {
  type: 'string',
  pattern: '^[A-Za-z]{2}$',
  description: 'Optional 2-letter ISO country code from list_residential_global_countries (e.g. "us", "de").',
};
const rgRegionProp = {
  type: 'string',
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9_]{1,64}$',
  description: 'Optional region slug (1 to 64 letters, digits, or underscores) from list_residential_global_regions.',
};
const rgCityProp = {
  type: 'string',
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9_]{1,64}$',
  description:
    'Optional city slug (1 to 64 letters, digits, or underscores) from list_residential_global_cities (narrows ASNs only when the account holds an active Full Geo plan).',
};

const listRgCountriesInput = z.object({ tier: rgCountryTierSchema }).strict();

export const listResidentialGlobalCountries: ToolDefinition = defineReadTool({
  name: 'list_residential_global_countries',
  description:
    'List selectable countries for Residential Proxies Global targeting on a geo-capable tier ("country" or ' +
    '"full-geo"; "non-geo" has no geo targeting). Use to find valid 2-letter country codes for ' +
    'list_residential_global_regions, list_residential_global_cities, list_residential_global_asns, or ' +
    'create_proxy_preset.',
  inputSchema: {
    type: 'object',
    properties: { tier: rgCountryTierProp },
    required: ['tier'],
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = listRgCountriesInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for list_residential_global_countries: ${formatZodError(parsed.error)}`);
    }
    try {
      const qs = new URLSearchParams({ tier: parsed.data.tier }).toString();
      return jsonResult(await client.get(`/v1/proxies/residential-global/geo/countries?${qs}`));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

const listRgRegionsInput = z
  .object({
    tier: rgFullGeoTierSchema,
    country: z.string().regex(COUNTRY_RE, 'country must be a 2-letter ISO country code').optional(),
  })
  .strict();

export const listResidentialGlobalRegions: ToolDefinition = defineReadTool({
  name: 'list_residential_global_regions',
  description:
    'List selectable regions/states for Residential Proxies Global Full Geo targeting (tier "full-geo" only), ' +
    'optionally narrowed by a 2-letter ISO country code from list_residential_global_countries. Use to pick ' +
    'region slugs for list_residential_global_cities, list_residential_global_asns, or create_proxy_preset.',
  inputSchema: {
    type: 'object',
    properties: {
      tier: rgFullGeoTierProp,
      country: rgCountryProp,
    },
    required: ['tier'],
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = listRgRegionsInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for list_residential_global_regions: ${formatZodError(parsed.error)}`);
    }
    try {
      const params = new URLSearchParams({ tier: parsed.data.tier });
      if (parsed.data.country !== undefined) params.set('country', parsed.data.country);
      return jsonResult(await client.get(`/v1/proxies/residential-global/geo/regions?${params.toString()}`));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

const listRgCitiesInput = z
  .object({
    tier: rgFullGeoTierSchema,
    country: z.string().regex(COUNTRY_RE, 'country must be a 2-letter ISO country code').optional(),
    region: z.string().regex(RG_GEO_SLUG_RE, 'region must be 1 to 64 letters, digits, or underscores').optional(),
  })
  .strict();

export const listResidentialGlobalCities: ToolDefinition = defineReadTool({
  name: 'list_residential_global_cities',
  description:
    'List selectable cities for Residential Proxies Global Full Geo targeting (tier "full-geo" only), ' +
    'optionally narrowed by country (from list_residential_global_countries) and region (from ' +
    'list_residential_global_regions). Use to pick city slugs for list_residential_global_asns or ' +
    'create_proxy_preset.',
  inputSchema: {
    type: 'object',
    properties: {
      tier: rgFullGeoTierProp,
      country: rgCountryProp,
      region: rgRegionProp,
    },
    required: ['tier'],
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = listRgCitiesInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for list_residential_global_cities: ${formatZodError(parsed.error)}`);
    }
    try {
      const params = new URLSearchParams({ tier: parsed.data.tier });
      if (parsed.data.country !== undefined) params.set('country', parsed.data.country);
      if (parsed.data.region !== undefined) params.set('region', parsed.data.region);
      return jsonResult(await client.get(`/v1/proxies/residential-global/geo/cities?${params.toString()}`));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

const listRgAsnsInput = z
  .object({
    tier: rgFullGeoTierSchema,
    country: z.string().regex(COUNTRY_RE, 'country must be a 2-letter ISO country code').optional(),
    region: z.string().regex(RG_GEO_SLUG_RE, 'region must be 1 to 64 letters, digits, or underscores').optional(),
    city: z.string().regex(RG_GEO_SLUG_RE, 'city must be 1 to 64 letters, digits, or underscores').optional(),
  })
  .strict();

export const listResidentialGlobalAsns: ToolDefinition = defineReadTool({
  name: 'list_residential_global_asns',
  description:
    'List selectable ASNs (ISPs) for Residential Proxies Global Full Geo targeting (tier "full-geo" only), ' +
    'optionally narrowed by country, region, and city. Note: city narrowing applies only when the account holds ' +
    'an active Full Geo plan; otherwise the API falls back to a broader scope. Use to pick ASN integers for ' +
    'create_proxy_preset.',
  inputSchema: {
    type: 'object',
    properties: {
      tier: rgFullGeoTierProp,
      country: rgCountryProp,
      region: rgRegionProp,
      city: rgCityProp,
    },
    required: ['tier'],
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = listRgAsnsInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for list_residential_global_asns: ${formatZodError(parsed.error)}`);
    }
    try {
      const params = new URLSearchParams({ tier: parsed.data.tier });
      if (parsed.data.country !== undefined) params.set('country', parsed.data.country);
      if (parsed.data.region !== undefined) params.set('region', parsed.data.region);
      if (parsed.data.city !== undefined) params.set('city', parsed.data.city);
      return jsonResult(await client.get(`/v1/proxies/residential-global/geo/asns?${params.toString()}`));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const getResidentialGlobalCredentials = readTool({
  name: 'get_residential_global_credentials',
  description:
    'Get the gateway endpoint, regional endpoints, supported protocols, and plan username/password for an active ' +
    'Residential Proxies Global plan. Password rotation is not supported on Residential Proxies Global plans. ' +
    'Residential Proxies Global only (for ISP and mobile proxies use get_proxy_list). The id comes from list_proxies.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Residential Proxies Global service id from list_proxies.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  returnsSecret: 'the Residential Proxies Global gateway username and password',
  secretFields: ['credentials.password', 'password'],
  secretKind: 'proxy-credentials',
  secretResource: 'id',
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/credentials`,
});

export const getProxyAutoTopUp = readTool({
  name: 'get_proxy_auto_top_up',
  description:
    'Get the automatic Add GB top-up settings for a Residential Proxies Global plan: enabled, thresholdGb, ' +
    'packageGb, monthlyMax, and usedThisPeriod. Read-only; change these settings with set_proxy_auto_top_up. ' +
    'Residential Proxies Global only. The id comes from list_proxies.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Residential Proxies Global service id from list_proxies.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/auto-top-up`,
});

export const listProxyPresets = readTool({
  name: 'list_proxy_presets',
  description:
    'List the saved endpoint builder presets on a Residential Proxies Global plan (up to 25 per plan): each ' +
    'preset has id (pass to delete_proxy_preset), name, protocol, format, sticky, minutes, quantity, sid, ' +
    'country, region, city, asn, strict, and createdAt. Create a preset with create_proxy_preset. Residential ' +
    'Proxies Global only. The id comes from list_proxies.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Residential Proxies Global service id from list_proxies.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  buildPath: (args) => `/v1/proxies/${encodeSegment(args.id, 'id')}/presets`,
});

// ===========================================================================
// Mobile prices, VPN config, proxy tags, GB per-request live check (4 reads)
// ===========================================================================

export const getMobileProxyPrices = readList(
  'get_mobile_proxy_prices',
  '/v1/proxies/mobile/prices',
  'Get live mobile proxy prices per kind and location: per-line monthly prices for full plans and the flat ' +
    '1-day test (test24h) price in the account billing currency. Use to quote mobile-4g or mobile-multisim ' +
    'orders before calling order_proxy. No input.',
);

const getProxyVpnConfigInput = z.object({ id: z.string().min(1) }).strict();

export const getProxyVpnConfig: ToolDefinition = defineReadTool(
  {
    name: 'get_proxy_vpn_config',
    description:
      'Download the plain-text OpenVPN (.ovpn) or WireGuard (.conf) configuration file for a legacy mobile VPN ' +
      '(mobile-vpn) proxy line. Returns its path or console link (the file verbatim only when delivery is ' +
      'inline). Answers 404 while the config is still being prepared. ' +
      'Legacy mobile-vpn lines only. The id comes from list_proxies.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, description: 'Legacy mobile VPN (mobile-vpn) proxy service id from list_proxies.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async handler(client, args, secret) {
      const parsed = getProxyVpnConfigInput.safeParse(args);
      if (!parsed.success) {
        return errorResult(`Invalid input for get_proxy_vpn_config: ${formatZodError(parsed.error)}`);
      }
      try {
        const seg = encodeSegment(parsed.data.id, 'id');
        const answer = await client.getSecretText(`/v1/proxies/${seg}/vpn-config`, secret!);
        return 'text' in answer ? textResult(answer.text) : deliveredResult(answer.data, args);
      } catch (e) {
        return errorResult(e instanceof APIError ? e.message : (e as Error).message);
      }
    },
  },
  {
    returnsSecret: 'the VPN configuration file with embedded credentials and keys',
    secretFields: [''], // the whole plain-text body
    secretKind: 'vpn-config',
    secretResource: 'id',
  },
);

export const listProxyTags = readList(
  'list_proxy_tags',
  '/v1/proxies/tags',
  'List all distinct tags used across your proxy services along with the count of proxies carrying each tag. ' +
    'Use to discover tag filters for list_proxies or existing tag spellings before calling set_proxy_tags. No input.',
);

const checkProxyRequestInput = z
  .object({
    id: z.string().min(1),
    reqId: z.string().min(1),
  })
  .strict();

export const checkProxyRequest: ToolDefinition = defineReadTool({
  name: 'check_proxy_request',
  description:
    'Run a live connectivity check on the proxies belonging to a single proxy-request on a legacy GB Residential ' +
    'bucket: reports ip, port, up (true/false), exit IP, ISP, city, country, countryCode, latencyMs, and routed. ' +
    'Scoped to one proxy-request so checking one group does not re-check the whole plan. Side effects: sends a ' +
    'small amount of traffic through each proxy (uses a negligible amount of bandwidth) and changes nothing else. ' +
    'GB Residential only. The id comes from list_proxies and reqId comes from list_proxy_requests.',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'GB Residential proxy service id from list_proxies.' },
      reqId: { type: 'string', minLength: 1, description: 'Proxy-request id from list_proxy_requests.' },
    },
    required: ['id', 'reqId'],
    additionalProperties: false,
  },
  async handler(client, args) {
    const parsed = checkProxyRequestInput.safeParse(args);
    if (!parsed.success) {
      return errorResult(`Invalid input for check_proxy_request: ${formatZodError(parsed.error)}`);
    }
    try {
      const idSeg = encodeSegment(parsed.data.id, 'id');
      const reqSeg = encodeSegment(parsed.data.reqId, 'reqId');
      return jsonResult(await client.post(`/v1/proxies/${idSeg}/proxy-requests/${reqSeg}/check`));
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});
