// Reverse DNS WRITE tools (API: PUT/DELETE /v1/services/:id/rdns in
// api/src/routes/v1-services.ts). Works for both cloud VMs (UUID) and legacy
// VPS (numeric service ID). Scope services:write. The request never names an
// IP: the API derives the server's primary public IPv4 server-side.
//
// Both are `disruptive` (gated, destructiveHint): the PTR record is live DNS
// that other mail servers check, so a wrong or missing name can get the
// server's mail rejected, but it is reversible by setting the record again
// (the same classification as set_domain_dns).

import { z } from 'zod';
import { type APIError } from '../client.js';
import { type ToolDefinition } from './types.js';
import { writeTool, encodeSegment } from './factories.js';

const SERVICE_ID = {
  type: 'string',
  minLength: 1,
  description: 'Cloud VM (UUID) or legacy VPS (numeric) service_id from list_services.',
} as const;

const RDNS_RETRY_NOTE =
  ` Only one reverse DNS change runs at a time per VPS: a BACKEND_UNAVAILABLE (503) saying "Reverse DNS is ` +
  `busy for this server right now. Nothing was changed; try again in a few seconds." changed nothing (safe ` +
  `to retry after the suggested wait, or a few seconds). Any other BACKEND_UNAVAILABLE (503) or a ` +
  `BACKEND_BAD_RESPONSE (502) may follow a write that was already sent: read the current record with ` +
  `get_service_rdns before retrying.`;

const describeRdnsError = (e: APIError): string =>
  e.retryAfterSeconds !== undefined ? `${e.message} Retry after ${e.retryAfterSeconds}s.` : e.message;

export const setServiceRdns: ToolDefinition = writeTool({
  name: 'set_service_rdns',
  description:
    `Set the reverse DNS (PTR) record of a cloud VM or legacy VPS's primary public IPv4 address, e.g. ` +
    `mail.example.com for a mail server. Requires scope services:write. service_id is the cloud VM (UUID) or ` +
    `legacy VPS (numeric ID); hostname is 1-254 chars and should also resolve forward (A record) to the ` +
    `server's IP. Replaces any existing record. Returns the ip and hostname.` + RDNS_RETRY_NOTE,
  method: 'PUT',
  safety: {
    kind: 'disruptive',
    reason: "replaces the reverse DNS record of the server's public IP; mail servers that check it see the new name, and a wrong one can get the server's mail rejected",
  },
  input: z.object({ service_id: z.string().min(1), hostname: z.string().trim().min(1).max(254) }).strict(),
  inputSchema: {
    type: 'object',
    properties: {
      service_id: { ...SERVICE_ID },
      hostname: { type: 'string', minLength: 1, maxLength: 254, description: 'Hostname the IP should resolve back to, e.g. mail.example.com.' },
    },
    required: ['service_id', 'hostname'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/rdns`,
  buildBody: (a) => ({ hostname: a.hostname }),
  describeApiError: describeRdnsError,
});

export const deleteServiceRdns: ToolDefinition = writeTool({
  name: 'delete_service_rdns',
  description:
    `Remove the reverse DNS (PTR) record of a cloud VM or legacy VPS's primary public IPv4 address. ` +
    `Requires scope services:write. service_id is the cloud VM (UUID) or legacy VPS (numeric ID).` + RDNS_RETRY_NOTE,
  method: 'DELETE',
  safety: {
    kind: 'disruptive',
    reason: "removes the reverse DNS record of the server's public IP; mail servers that check it may reject the server's mail until a record is set again",
  },
  input: z.object({ service_id: z.string().min(1) }).strict(),
  inputSchema: {
    type: 'object',
    properties: { service_id: { ...SERVICE_ID } },
    required: ['service_id'],
    additionalProperties: false,
  },
  buildPath: (a) => `/v1/services/${encodeSegment(a.service_id, 'service_id')}/rdns`,
  describeApiError: describeRdnsError,
});
