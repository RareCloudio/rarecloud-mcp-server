// Proxy WRITE tools for ISP Proxies Global (place/move IPs), Residential
// Proxies Global (Add GB top-up, auto top-up, saved endpoint presets),
// proxy tags, US ISP protocol format switch, and mobile credential
// regeneration.
//
// All 10 tools require scope services:write (shared with VM/k8s/proxy writes).

import { z } from 'zod';
import { type ToolDefinition } from './types.js';
import { writeTool, encodeSegment } from './factories.js';
import { PROXY_WRITE_SCOPE_NOTE, RG_PACKAGES_GB, rgPackageGbSchema } from './proxies-write.js';

const SCOPE_NOTE = PROXY_WRITE_SCOPE_NOTE;
const POSITIVE_INT = z.number().int().positive();

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SID_RE = /^[A-Za-z0-9_]{1,32}$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const GEO_SLUG_RE = /^[a-z0-9_]{1,64}$/;
const MAX_ASN = 4_294_967_295;
const PRESET_QUANTITIES = [1, 10, 25, 50, 100] as const;

// ===========================================================================
// ISP Proxies Global writes (3 tools)
// ===========================================================================

// --- place_isp_global_ips (POST /v1/proxies/{id}/ips/place, disruptive) ---

const placementSchema = z
  .object({
    locationId: POSITIVE_INT,
    count: POSITIVE_INT,
  })
  .strict();

export const placeIspGlobalIps: ToolDefinition = writeTool({
  name: 'place_isp_global_ips',
  description:
    `Assign unplaced IPs on an ISP Proxies Global plan to selected locations. Requires scope services:write ` +
    `(${SCOPE_NOTE}). Discover valid locationId values with list_proxy_locations or list_isp_global_locations. ` +
    `ISP Proxies Global only. id comes from list_proxies.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'disruptive',
    reason: 'assigns unplaced ISP Global IPs to the selected locations',
  },
  input: z
    .object({
      id: z.string().min(1),
      placements: z.array(placementSchema).min(1).max(200),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'ISP Proxies Global service id from list_proxies.' },
      placements: {
        type: 'array',
        minItems: 1,
        maxItems: 200,
        description: 'Location placements to assign unplaced IPs (1 to 200 entries).',
        items: {
          type: 'object',
          properties: {
            locationId: {
              type: 'integer',
              minimum: 1,
              description: 'Target location id from list_proxy_locations or list_isp_global_locations.',
            },
            count: { type: 'integer', minimum: 1, description: 'Number of unplaced IPs to assign to this location.' },
          },
          required: ['locationId', 'count'],
          additionalProperties: false,
        },
      },
    },
    required: ['id', 'placements'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/ips/place`,
  buildBody: (a) => ({ placements: a.placements }),
});

// --- move_isp_global_ip (POST /v1/proxies/{id}/ips/{proxyId}/location, disruptive) ---

export const moveIspGlobalIp: ToolDefinition = writeTool({
  name: 'move_isp_global_ip',
  description:
    `Move a single IP on an ISP Proxies Global plan to a new location, consuming one of that IP's limited ` +
    `location changes (check changesLeft with list_proxy_ips first). Requires scope services:write ` +
    `(${SCOPE_NOTE}). ISP Proxies Global only. id comes from list_proxies, proxyId comes from list_proxy_ips, ` +
    `and locationId comes from list_proxy_locations or list_isp_global_locations.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'disruptive',
    reason: 'moves the IP to a new location and spends one of its limited location changes; connections using the old IP drop',
  },
  input: z
    .object({
      id: z.string().min(1),
      proxyId: POSITIVE_INT,
      locationId: POSITIVE_INT,
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'ISP Proxies Global service id from list_proxies.' },
      proxyId: { type: 'integer', minimum: 1, description: 'IP id (proxyId) from list_proxy_ips.' },
      locationId: {
        type: 'integer',
        minimum: 1,
        description: 'Target location id from list_proxy_locations or list_isp_global_locations.',
      },
    },
    required: ['id', 'proxyId', 'locationId'],
    additionalProperties: false,
  },
  buildPath: (a) =>
    `/v1/proxies/${encodeSegment(a.id, 'id')}/ips/${encodeSegment(a.proxyId, 'proxyId')}/location`,
  buildBody: (a) => ({ locationId: a.locationId }),
});

// --- move_isp_global_ips (POST /v1/proxies/{id}/ips/location, disruptive) ---

const ipMoveSchema = z
  .object({
    proxyId: POSITIVE_INT,
    locationId: POSITIVE_INT,
  })
  .strict();

export const moveIspGlobalIps: ToolDefinition = writeTool({
  name: 'move_isp_global_ips',
  description:
    `Move multiple IPs on an ISP Proxies Global plan to new locations in one batch (up to 1000 moves). Pass ` +
    `dryRun:true to validate moves without spending location changes. Requires scope services:write ` +
    `(${SCOPE_NOTE}). ISP Proxies Global only. Check changesLeft with list_proxy_ips first. id comes from ` +
    `list_proxies; each move pairs a proxyId from list_proxy_ips with a locationId from list_proxy_locations or ` +
    `list_isp_global_locations.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'disruptive',
    reason: 'moves the selected ISP Global IPs to new locations and spends location changes unless dryRun is true',
  },
  input: z
    .object({
      id: z.string().min(1),
      moves: z.array(ipMoveSchema).min(1).max(1000),
      dryRun: z.boolean().optional(),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'ISP Proxies Global service id from list_proxies.' },
      moves: {
        type: 'array',
        minItems: 1,
        maxItems: 1000,
        description: 'Batch of IP moves (1 to 1000 entries).',
        items: {
          type: 'object',
          properties: {
            proxyId: { type: 'integer', minimum: 1, description: 'IP id (proxyId) from list_proxy_ips.' },
            locationId: {
              type: 'integer',
              minimum: 1,
              description: 'Target location id from list_proxy_locations or list_isp_global_locations.',
            },
          },
          required: ['proxyId', 'locationId'],
          additionalProperties: false,
        },
      },
      dryRun: {
        type: 'boolean',
        description: 'When true, validates the batch without moving IPs or spending location changes.',
      },
    },
    required: ['id', 'moves'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/ips/location`,
  buildBody: (a) => (a.dryRun === undefined ? { moves: a.moves } : { moves: a.moves, dryRun: a.dryRun }),
});

// ===========================================================================
// Residential Proxies Global writes (4 tools)
// ===========================================================================

// --- top_up_proxy (POST /v1/proxies/{id}/top-up, spends) ------------------

export const topUpProxy: ToolDefinition = writeTool({
  name: 'top_up_proxy',
  description:
    `Buy an Add GB traffic package for an active Residential Proxies Global plan, credited to the current ` +
    `billing period immediately. Requires scope services:write (${SCOPE_NOTE}). Check package prices with ` +
    `get_residential_global_catalog first. Idempotency-Key is mandatory on the API and sent automatically by ` +
    `this tool (pass idempotency_key when retrying to guarantee at-most-once charging). Residential Proxies ` +
    `Global only. id comes from list_proxies.`,
  method: 'POST',
  idempotent: true,
  safety: {
    kind: 'spends',
    reason: 'charges an Add GB package immediately from balance or bonus and adds it to the current period',
  },
  input: z
    .object({
      id: z.string().min(1),
      gb: rgPackageGbSchema,
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Residential Proxies Global service id from list_proxies.' },
      gb: {
        type: 'integer',
        enum: [...RG_PACKAGES_GB],
        description: 'Add GB package size (1, 2, 5, 10, 50, 100, 250, 500, or 1000 GB).',
      },
    },
    required: ['id', 'gb'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/top-up`,
  buildBody: (a) => ({ gb: a.gb }),
});

// --- set_proxy_auto_top_up (PUT /v1/proxies/{id}/auto-top-up, spends) -----

export const setProxyAutoTopUp: ToolDefinition = writeTool({
  name: 'set_proxy_auto_top_up',
  description:
    `Configure automatic Add GB top-ups on a Residential Proxies Global plan. Whenever remaining traffic drops ` +
    `below thresholdGb, the API charges packageGb from balance or bonus up to monthlyMax times per billing ` +
    `period. Requires scope services:write (${SCOPE_NOTE}). Inspect current settings with get_proxy_auto_top_up ` +
    `and package prices with get_residential_global_catalog. Residential Proxies Global only. id comes from ` +
    `list_proxies.`,
  method: 'PUT',
  safety: {
    kind: 'spends',
    reason: 'configures automatic Add GB charges whenever remaining traffic drops below thresholdGb',
  },
  input: z
    .object({
      id: z.string().min(1),
      enabled: z.boolean(),
      thresholdGb: z.number().int().min(1).max(1000),
      packageGb: rgPackageGbSchema,
      monthlyMax: z.number().int().min(1).max(10),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Residential Proxies Global service id from list_proxies.' },
      enabled: { type: 'boolean', description: 'true enables automatic top-ups; false disables them.' },
      thresholdGb: {
        type: 'integer',
        minimum: 1,
        maximum: 1000,
        description: 'Remaining GB threshold (1 to 1000) that triggers an automatic top-up.',
      },
      packageGb: {
        type: 'integer',
        enum: [...RG_PACKAGES_GB],
        description: 'Add GB package size purchased on each trigger (1, 2, 5, 10, 50, 100, 250, 500, or 1000 GB).',
      },
      monthlyMax: {
        type: 'integer',
        minimum: 1,
        maximum: 10,
        description: 'Maximum number of automatic top-ups allowed per billing period (1 to 10).',
      },
    },
    required: ['id', 'enabled', 'thresholdGb', 'packageGb', 'monthlyMax'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/auto-top-up`,
  buildBody: (a) => ({
    enabled: a.enabled,
    thresholdGb: a.thresholdGb,
    packageGb: a.packageGb,
    monthlyMax: a.monthlyMax,
  }),
});

// --- create_proxy_preset (POST /v1/proxies/{id}/presets, plain) -----------

const createProxyPresetInput = z
  .object({
    id: z.string().min(1),
    name: z
      .string()
      .refine((s) => !CONTROL_CHAR_RE.test(s), 'name cannot contain control characters')
      .refine((s) => {
        const len = s.trim().length;
        return len >= 1 && len <= 60;
      }, 'name must be 1 to 60 characters after trimming'),
    protocol: z.enum(['http', 'socks5']).optional(),
    format: z.enum(['url', 'host-port-user-pass']).optional(),
    sticky: z.boolean().optional(),
    minutes: z.number().int().min(1).max(30).optional(),
    quantity: z.union([z.literal(1), z.literal(10), z.literal(25), z.literal(50), z.literal(100)]).optional(),
    sid: z.string().regex(SID_RE, 'sid must be 1 to 32 letters, digits, or underscores').nullable().optional(),
    country: z.string().regex(COUNTRY_RE, 'country must be a 2-letter ISO country code').nullable().optional(),
    region: z
      .string()
      .regex(GEO_SLUG_RE, 'region must be 1 to 64 lowercase letters, digits, or underscores')
      .nullable()
      .optional(),
    city: z
      .string()
      .regex(GEO_SLUG_RE, 'city must be 1 to 64 lowercase letters, digits, or underscores')
      .nullable()
      .optional(),
    asn: z.number().int().min(1).max(MAX_ASN).nullable().optional(),
    strict: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const sticky = val.sticky ?? false;
    const quantity = val.quantity ?? 1;
    if (!sticky && quantity > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['quantity'],
        message: 'Bulk quantity (> 1) requires sticky: true',
      });
    }
    if (val.sid !== undefined && val.sid !== null && (!sticky || quantity !== 1)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sid'],
        message: 'sid requires sticky: true and quantity: 1',
      });
    }
    const hasCountry = val.country !== undefined && val.country !== null;
    if (!hasCountry) {
      if (val.region !== undefined && val.region !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['region'],
          message: 'country must be set when specifying region',
        });
      }
      if (val.city !== undefined && val.city !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['city'],
          message: 'country must be set when specifying city',
        });
      }
      if (val.asn !== undefined && val.asn !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['asn'],
          message: 'country must be set when specifying asn',
        });
      }
    }
  });

export const createProxyPreset: ToolDefinition = writeTool({
  name: 'create_proxy_preset',
  description:
    `Save a reusable endpoint builder preset on a Residential Proxies Global plan (max 25 presets per plan). ` +
    `Requires scope services:write (${SCOPE_NOTE}). Bulk quantity (> 1) requires sticky:true; a custom session ` +
    `id (sid) requires sticky:true and quantity:1; region, city, and asn require country (and a Full Geo plan ` +
    `server-side). Discover geo targets with list_residential_global_countries, list_residential_global_regions, ` +
    `list_residential_global_cities, and list_residential_global_asns. Residential Proxies Global only. id comes ` +
    `from list_proxies.`,
  method: 'POST',
  idempotent: true,
  safety: { kind: 'plain' },
  input: createProxyPresetInput,
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Residential Proxies Global service id from list_proxies.' },
      name: {
        type: 'string',
        minLength: 1,
        maxLength: 60,
        description: 'Preset display name (1 to 60 chars after trimming, no control characters).',
      },
      protocol: {
        type: 'string',
        enum: ['http', 'socks5'],
        default: 'http',
        description: 'Proxy protocol ("http" or "socks5"; defaults to "http").',
      },
      format: {
        type: 'string',
        enum: ['url', 'host-port-user-pass'],
        default: 'url',
        description: 'Output format ("url" or "host-port-user-pass"; defaults to "url").',
      },
      sticky: {
        type: 'boolean',
        default: false,
        description: 'true for sticky sessions, false for rotating per request.',
      },
      minutes: {
        type: 'integer',
        minimum: 1,
        maximum: 30,
        default: 10,
        description: 'Sticky session lifetime in minutes (1 to 30; defaults to 10).',
      },
      quantity: {
        type: 'integer',
        enum: [...PRESET_QUANTITIES],
        default: 1,
        description: 'Number of endpoints (1, 10, 25, 50, or 100). Values > 1 require sticky:true.',
      },
      sid: {
        type: 'string',
        pattern: '^[A-Za-z0-9_]{1,32}$',
        description: 'Optional custom session ID (1 to 32 letters, digits, or underscores). Requires sticky:true and quantity:1.',
      },
      country: {
        type: 'string',
        pattern: '^[A-Za-z]{2}$',
        description: 'Optional 2-letter ISO country code from list_residential_global_countries.',
      },
      region: {
        type: 'string',
        pattern: '^[a-z0-9_]{1,64}$',
        description: 'Optional region slug from list_residential_global_regions (requires country and Full Geo plan).',
      },
      city: {
        type: 'string',
        pattern: '^[a-z0-9_]{1,64}$',
        description: 'Optional city slug from list_residential_global_cities (requires country and Full Geo plan).',
      },
      asn: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_ASN,
        description: 'Optional ASN number from list_residential_global_asns (requires country and Full Geo plan).',
      },
      strict: {
        type: 'boolean',
        default: false,
        description: 'Strict geo matching (requires Full Geo plan).',
      },
    },
    required: ['id', 'name'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/presets`,
  buildBody: (a) => {
    const { id: _id, ...body } = a;
    return body;
  },
});

// --- delete_proxy_preset (DELETE /v1/proxies/{id}/presets/{presetId}, destructive) ---

export const deleteProxyPreset: ToolDefinition = writeTool({
  name: 'delete_proxy_preset',
  description:
    `Delete a saved endpoint builder preset from a Residential Proxies Global plan. Requires scope ` +
    `services:write (${SCOPE_NOTE}). Residential Proxies Global only. id comes from list_proxies and presetId ` +
    `comes from list_proxy_presets.`,
  method: 'DELETE',
  safety: {
    kind: 'destructive',
    reason: 'permanently removes the saved Residential Proxies Global endpoint preset',
  },
  input: z
    .object({
      id: z.string().min(1),
      presetId: z.string().min(1),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Residential Proxies Global service id from list_proxies.' },
      presetId: { type: 'string', minLength: 1, description: 'Saved preset id from list_proxy_presets.' },
    },
    required: ['id', 'presetId'],
    additionalProperties: false,
  },
  buildPath: (a) =>
    `/v1/proxies/${encodeSegment(a.id, 'id')}/presets/${encodeSegment(a.presetId, 'presetId')}`,
});

// ===========================================================================
// Proxy tags, US ISP format switch, mobile credential regenerate (3 tools)
// ===========================================================================

// --- set_proxy_tags (PUT /v1/proxies/{id}/tags, plain) --------------------

export const setProxyTags: ToolDefinition = writeTool({
  name: 'set_proxy_tags',
  description:
    `Replace the tags on a proxy service (any kind). Pass an empty array [] to clear all tags. The API ` +
    `normalizes tags and snaps casing to existing account tags (discover existing tags with list_proxy_tags). ` +
    `Requires scope services:write (${SCOPE_NOTE}). id comes from list_proxies.`,
  method: 'PUT',
  safety: { kind: 'plain' },
  input: z
    .object({
      id: z.string().min(1),
      tags: z.array(z.string().max(200)).max(100),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'Proxy service id from list_proxies.' },
      tags: {
        type: 'array',
        maxItems: 100,
        items: { type: 'string', maxLength: 200 },
        description: 'Complete replacement tag list (pass [] to clear tags; max 100 entries, 200 chars each).',
      },
    },
    required: ['id', 'tags'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/tags`,
  buildBody: (a) => ({ tags: a.tags }),
});

// --- set_proxy_format (POST /v1/proxies/{id}/format, disruptive) ----------

export const setProxyFormat: ToolDefinition = writeTool({
  name: 'set_proxy_format',
  description:
    `Switch a legacy US Residential ISP proxy service's protocol between HTTP ("http") and SOCKS5 ("socks"). ` +
    `Requires scope services:write (${SCOPE_NOTE}). US Residential ISP (residential-isp) only. id comes from ` +
    `list_proxies.`,
  method: 'POST',
  safety: {
    kind: 'disruptive',
    reason: 'switches the proxy protocol between HTTP and SOCKS; clients configured for the old protocol stop working',
  },
  input: z
    .object({
      id: z.string().min(1),
      protocol: z.enum(['http', 'socks']),
    })
    .strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1, description: 'US Residential ISP proxy service id from list_proxies.' },
      protocol: {
        type: 'string',
        enum: ['http', 'socks'],
        description: 'Target proxy protocol ("http" for HTTP/HTTPS, "socks" for SOCKS5).',
      },
    },
    required: ['id', 'protocol'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/format`,
  buildBody: (a) => ({ protocol: a.protocol }),
});

// --- regenerate_proxy_credentials (POST .../auth/credentials/regenerate, disruptive) ---

export const regenerateProxyCredentials: ToolDefinition = writeTool({
  name: 'regenerate_proxy_credentials',
  description:
    `Regenerate the username and password of a mobile non-VPN proxy line (mobile-4g or mobile-multisim) and ` +
    `return the new credentials. Requires scope services:write (${SCOPE_NOTE}). Mobile non-VPN lines only ` +
    `(mobile-vpn authenticates via its VPN config file; for custom credentials use set_proxy_credentials). ` +
    `id comes from list_proxies.`,
  method: 'POST',
  safety: {
    kind: 'disruptive',
    reason: 'replaces the mobile proxy username and password immediately; clients using the old credentials stop working',
  },
  returnsSecret: 'the new mobile proxy username and password',
  secretFields: ['credentials.password', 'password'],
  secretKind: 'proxy-credentials',
  secretResource: 'id',
  input: z.object({ id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        minLength: 1,
        description: 'Mobile non-VPN proxy service id from list_proxies (mobile-4g or mobile-multisim).',
      },
    },
    required: ['id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/proxies/${encodeSegment(a.id, 'id')}/auth/credentials/regenerate`,
});
