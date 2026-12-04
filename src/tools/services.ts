// Services tools — wrap /v1/services. Read-only for v1: list, get,
// list snapshots. No create/destroy/snapshot-create until we ship the
// derived-token + plan-and-approve flow described in
// docs/ideas/2026-05-22-agent-ai-architecture.md.

import { APIError, type ResponseMeta } from '../client.js';
import { type ToolDefinition, jsonResult, errorResult } from './types.js';
import { readTool, encodeSegment, defineReadTool } from './factories.js';

export const listServices: ToolDefinition = defineReadTool({
  name: 'list_services',
  description: 'List all services in the authenticated account: VPS servers, cloud VMs, proxies, hosting, domains. Returns each service\'s id, kind, name, status, IPv4, region, specs, billing cycle, and apiAccess ("full", or "read_only" when the user made it read-only for agents and API tokens: no tool can change it, see list_api_access; missing means "full"). Use to answer "what do I have running?" or to find a service ID for follow-up calls.' +
    ' If the response carries an X-Partial-Results header, the list is incomplete: the named categories (for example cloud-vm) could not be loaded right now; those resources still exist and are not deleted, so retry in a minute instead of treating them as gone.' +
    ' status is one of: pending/provisioning (being built), active, suspended (unpaid: billing suspended it), hibernated (stopped on purpose, not unpaid), deleting, terminating, error (statusReason says why). For a cloud VM, powerStatus tells whether it is running, stopped, or unknown. For an active legacy VPS, powerStatus is returned only when include="power" is passed (omitted by default: it makes the list slower; values can be up to 30 seconds old, and unknown never means running).',
  inputSchema: {
    type: 'object',
    properties: {
      category: {
        type: 'string',
        description: 'Optional filter by service category: "server" (legacy VPS), "cloud-vm", "cloud-k8s", "proxy", "hosting", "domain". Omit to return all.',
      },
      include: {
        type: 'string',
        enum: ['power'],
        description: 'Optional extra fields to load: pass "power" to include live powerStatus (running, stopped, or unknown) on active legacy VPS rows.',
      },
    },
    additionalProperties: false,
  },
  async handler(client, args) {
    try {
      const include = args.include;
      if (include !== undefined && include !== 'power') {
        return errorResult('Invalid include value; only "power" is supported.');
      }
      // The /v1/services route filters by `category` (not `kind`).
      const meta: ResponseMeta = {};
      const data = await client.get('/v1/services', {
        category: args.category as string | undefined,
        include: include as string | undefined,
      }, meta);
      const result = jsonResult(data);
      if (!meta.partialResults) return result;
      return {
        ...result,
        content: [
          { type: 'text', text: `Note: partial results, missing: ${meta.partialResults.join(', ')}` },
          ...result.content,
        ],
      };
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const getService: ToolDefinition = defineReadTool({
  name: 'get_service',
  description: 'Get full details for a single service by ID: status, network config, billing state, current-month usage. For a cloud VM it also returns tags (change them with set_service_tags) and, while egress metering is on, bandwidthUsage {usedGb, includedGb, periodStart, measuredThrough} (outbound traffic this period against the included allowance). It also carries apiAccess ("full", or "read_only" when the user made the service read-only for agents and API tokens: no tool can change it; ask the user to turn API access on in the console if a change is really wanted); missing means "full". Use when you need more than the list_services summary (e.g. to inspect logs, current cost, attached resources).' +
    ' status is one of: pending/provisioning (being built), active, suspended (unpaid: billing suspended it), hibernated (stopped on purpose, not unpaid), deleting, terminating, error (statusReason says why). For a cloud VM, powerStatus tells whether it is running or stopped.' +
    ' For a legacy VPS ordered with a one-click app it also returns app {name, slug, label, url, login?, status, step?} (absent otherwise; the password is never returned). app.status is the install state of the app: installing, ready (the app answers on app.url), failed (with app.step; the installer retries a failed step for up to 45 minutes, so treat it as failed only when status stays failed with the same step for 3 minutes, and check again before reinstalling), or unknown (the server is not active yet, has no IPv4 yet or is not answering yet, normal in the first minutes; still unknown 10 minutes after the server is active means the install did not get far: open a ticket). Treat any other or missing status as unknown. Poll every 10 to 15 s, at most 50 minutes after the server is active. Do not judge by the status code of app.url: while the app installs it answers 200 with a setup page.',
  inputSchema: {
    type: 'object',
    properties: {
      service_id: {
        type: 'string',
        description: 'Service ID from list_services (e.g. "srv_01H8E9...").',
      },
    },
    required: ['service_id'],
    additionalProperties: false,
  },
  async handler(client, args) {
    try {
      const id = encodeSegment(args.service_id, 'service_id');
      const data = await client.get(`/v1/services/${id}`);
      return jsonResult(data);
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const getServiceMetrics: ToolDefinition = defineReadTool({
  name: 'get_service_metrics',
  description: 'Get resource metrics (CPU / RAM / disk / bandwidth time series) for a single service. Use to answer "is my server busy?" or "how much bandwidth have I used?".',
  inputSchema: {
    type: 'object',
    properties: {
      service_id: {
        type: 'string',
        description: 'Service ID from list_services.',
      },
      period: {
        type: 'string',
        enum: ['hour', 'day', 'week', 'month'],
        description: 'Aggregation window (default: hour).',
      },
    },
    required: ['service_id'],
    additionalProperties: false,
  },
  async handler(client, args) {
    try {
      const id = encodeSegment(args.service_id, 'service_id');
      const data = await client.get(`/v1/services/${id}/metrics`, {
        period: args.period as string | undefined,
      });
      return jsonResult(data);
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const listBackups: ToolDefinition = defineReadTool({
  name: 'list_backups',
  description: 'List existing backups for a single legacy VPS server. Use to check whether a recent backup exists before a risky change, or to find a backup ID for restore.',
  inputSchema: {
    type: 'object',
    properties: {
      service_id: {
        type: 'string',
        description: 'Server ID from list_services.',
      },
    },
    required: ['service_id'],
    additionalProperties: false,
  },
  async handler(client, args) {
    try {
      const id = encodeSegment(args.service_id, 'service_id');
      // /snapshots doesn't exist in v1; backups is the real read endpoint.
      const data = await client.get(`/v1/services/${id}/backups`);
      return jsonResult(data);
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const getProvisioningState: ToolDefinition = defineReadTool({
  name: 'get_provisioning_state',
  description:
    'Setup state of a new or rebuilding service: whether its order is paid, whether it is provisioned/built, ' +
    'and whether provisioning looks stuck. Works for legacy VPS ids (numeric) and cloud VM ids (UUID). ' +
    'For a legacy VPS, status turns "active" as soon as the build starts while provisioned stays false until ' +
    'the build finishes, and the response carries build: "pending" (no server id yet; keep polling), ' +
    '"building" (OS install/rebuild in progress; stuck becomes true past 90 minutes or when the build stopped ' +
    'making progress while build stays "building"; a running server past the 90-minute limit counts as ' +
    '"ready"), "ready" (built and usable), "failed" (with stuck: true; create or rebuild ended in an error ' +
    'and is not retried automatically), or "unknown" (panel did not answer; keep polling for about 30 ' +
    'seconds). Wait on this tool after deploy_service rather than treating status "active" as ready. An active ' +
    'service without build (not a panel-managed VPS) is ready. The service_id comes from list_services.',
  inputSchema: {
    type: 'object',
    properties: {
      service_id: {
        type: 'string',
        description: 'Service ID from list_services.',
      },
    },
    required: ['service_id'],
    additionalProperties: false,
  },
  async handler(client, args) {
    try {
      const id = encodeSegment(args.service_id, 'service_id');
      const data = await client.get(`/v1/services/${id}/provisioning`);
      return jsonResult(data);
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const listOsTemplates: ToolDefinition = defineReadTool({
  name: 'list_os_templates',
  description: 'Operating systems a service can be reinstalled with: Virtualizor templates for a legacy VPS, or the curated reinstall images for a cloud VM. Use to pick the imageId for reinstall_service (an irreversible, confirm-gated tool that wipes the disk). Read-only. The service_id comes from list_services.',
  inputSchema: {
    type: 'object',
    properties: {
      service_id: {
        type: 'string',
        description: 'Server ID from list_services.',
      },
    },
    required: ['service_id'],
    additionalProperties: false,
  },
  async handler(client, args) {
    try {
      const id = encodeSegment(args.service_id, 'service_id');
      const data = await client.get(`/v1/services/${id}/os-templates`);
      return jsonResult(data);
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

export const listUpgradeOptions: ToolDefinition = defineReadTool({
  name: 'list_upgrade_options',
  description: 'Plans (and billing cycles with prices) a service could be upgraded/downgraded to, from its product group. Read-only; use it to preview the price before upgrade_service (which places a charged order and is confirm-gated). To change only the billing cycle of the same plan, use list_billing_cycle_options and change_billing_cycle instead: upgrade_service refuses a longer cycle of the same plan. The service_id comes from list_services.',
  inputSchema: {
    type: 'object',
    properties: {
      service_id: {
        type: 'string',
        description: 'Service ID from list_services.',
      },
    },
    required: ['service_id'],
    additionalProperties: false,
  },
  async handler(client, args) {
    try {
      const id = encodeSegment(args.service_id, 'service_id');
      const data = await client.get(`/v1/services/${id}/upgrade`);
      return jsonResult(data);
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

// GET /v1/services/{id}/billing-cycle (services:read): the preview for
// change_billing_cycle. Legacy (WHMCS) services only; it creates nothing.
export const listBillingCycleOptions: ToolDefinition = defineReadTool({
  name: 'list_billing_cycle_options',
  description:
    'The longer billing cycles a legacy VPS service can move to on its own plan, each with its price and ' +
    'new due date. Returns productName, currentCycle, currentNextDueDate and options, each {cycle, amount ' +
    '{amount, currency}, newNextDueDate}. amount is the full list price of that cycle (the plan plus its priced ' +
    'options), excluding VAT, which is added on the invoice; newNextDueDate is the current next due date plus the ' +
    'new cycle, so no paid day is lost. A cycle that cannot be priced is left out. Read-only: it places nothing ' +
    'and creates no invoice. Show the user the amount and newNextDueDate of the cycle they want, then call ' +
    'change_billing_cycle with expected_amount set to that amount. A cloud VM, a proxy or a service that is not ' +
    'active is refused with INVALID_PARAM. A shorter cycle needs support; a different plan is ' +
    'list_upgrade_options. Requires scope services:read. The service_id comes from list_services.',
  inputSchema: {
    type: 'object',
    properties: {
      service_id: {
        type: 'string',
        description: 'Legacy VPS service ID from list_services.',
      },
    },
    required: ['service_id'],
    additionalProperties: false,
  },
  async handler(client, args) {
    try {
      const id = encodeSegment(args.service_id, 'service_id');
      const data = await client.get(`/v1/services/${id}/billing-cycle`);
      return jsonResult(data);
    } catch (e) {
      return errorResult(e instanceof APIError ? e.message : (e as Error).message);
    }
  },
});

// service_id-scoped detail reads. Each hits a fixed sub-path under the service.
const serviceIdSchema = {
  type: 'object' as const,
  properties: {
    service_id: { type: 'string', description: 'Service ID from list_services.' },
  },
  required: ['service_id'],
  additionalProperties: false,
};

export const getServiceIso = readTool({
  name: 'get_service_iso',
  description: 'Get the mounted-ISO status for a legacy VPS: whether a rescue/install ISO is currently attached and, if so, which one. Use to check a server\'s boot media before a reinstall or rescue. Read-only; change it with mount_service_iso / unmount_service_iso. The service_id comes from list_services.',
  inputSchema: serviceIdSchema,
  buildPath: (args) => `/v1/services/${encodeSegment(args.service_id, 'service_id')}/iso`,
});

export const listServiceSshKeyLibrary = readTool({
  name: 'list_service_ssh_key_library',
  description: 'List the SSH keys registered in a legacy VPS\'s key library (Virtualizor): each with id, name, publicKey, and a server-computed fingerprint. These are the keys selectable when reinstalling this server. Distinct from list_ssh_keys, which returns the keys already installed on the running server. The service_id comes from list_services.',
  inputSchema: serviceIdSchema,
  buildPath: (args) => `/v1/services/${encodeSegment(args.service_id, 'service_id')}/ssh-keys/library`,
});

export const getServiceAutorenew = readTool({
  name: 'get_service_autorenew',
  description: 'Get whether a service auto-renews from account balance ({enabled}). Auto-renew defaults on: at the due date the renewal invoice is paid automatically from promo bonus first, then real credit: enabled:false is the per-service opt-out (bonus still applies). Use to confirm a service won\'t lapse, or explain an unexpected renewal charge. The service_id comes from list_services.',
  inputSchema: serviceIdSchema,
  buildPath: (args) => `/v1/services/${encodeSegment(args.service_id, 'service_id')}/autorenew`,
});

// NOTE: get_vpanel_status was dropped in Parity Phase A final review. Its API
// route (/v1/services/{id}/vpanel/status) enforces assertBrowserOnly, so every
// bearer-token (MCP) call is PERMISSION_DENIED — the tool could never succeed.
// Same class as the earlier list_tokens drop.
