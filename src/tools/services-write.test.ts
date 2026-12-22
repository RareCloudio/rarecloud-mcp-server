// Unit tests for the first Parity Phase B write tool, set_service_hostname.
// A fake client records method+path+body (no network); we assert the closed
// schema, path encoding, body shape, the traversal guard, zod rejection, and
// the uniform APIError -> errorResult mapping the factory provides.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setServiceHostname,
  deployService,
  destroyService,
  resizeService,
  upgradeService,
  renewService,
  cancelService,
  setServiceAutorenew,
  createServiceBackup,
  mountServiceIso,
  unmountServiceIso,
  setServicePassword,
  startService,
  stopService,
  rebootService,
  reinstallService,
  resetServicePassword,
  addServiceSshKey,
  addServiceSshKeyToLibrary,
  applyServiceSshKeyLibrary,
  setServiceTags,
  checkOrder,
} from './services-write.js';
import { setProxyCredentials } from './proxies-write.js';
import { APIError, type RareCloudClient } from '../client.js';
import type { ToolCallResult, ToolDefinition } from './types.js';

function fakeWriteClient(
  impl: (m: string, p: string, b?: unknown) => unknown = () => ({ ok: true }),
): { client: RareCloudClient; calls: Array<{ method: string; path: string; body?: unknown }> } {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const withBody = (method: string) => async (path: string, body?: unknown) => {
    calls.push({ method, path, body });
    return impl(method, path, body);
  };
  const client = {
    async get(path: string) {
      calls.push({ method: 'GET', path });
      return impl('GET', path);
    },
    post: withBody('POST'),
    put: withBody('PUT'),
    patch: withBody('PATCH'),
    async delete(path: string) {
      calls.push({ method: 'DELETE', path });
      return impl('DELETE', path);
    },
  } as unknown as RareCloudClient;
  return { client, calls };
}

function textOf(result: ToolCallResult): string {
  const block = result.content[0];
  assert.equal(block.type, 'text');
  return (block as { type: 'text'; text: string }).text;
}

test('set_service_hostname: name + closed schema (no confirm — plain write)', () => {
  assert.equal(setServiceHostname.name, 'set_service_hostname');
  assert.ok(setServiceHostname.description.trim().length > 0);
  assert.deepEqual(setServiceHostname.inputSchema.required, ['service_id', 'hostname']);
  assert.equal(setServiceHostname.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(setServiceHostname.inputSchema.properties), ['service_id', 'hostname']);
  // A non-gated write must NOT advertise confirm, and carries no destructiveHint.
  assert.ok(!('confirm' in setServiceHostname.inputSchema.properties));
  assert.equal(setServiceHostname.annotations.destructiveHint, false);
});

test('set_service_hostname: encodes service_id into the path and POSTs the hostname body', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await setServiceHostname.handler(client, { service_id: 'svc 1/2', hostname: 'h' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/svc%201%2F2/hostname', body: { hostname: 'h' } },
  ]);
});

test('set_service_hostname: a ".." service_id is rejected before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await setServiceHostname.handler(client, { service_id: '..', hostname: 'h' });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), 'Error: Invalid service_id value');
  assert.deepEqual(calls, [], 'no request may reach the client for a ".." service_id');
});

test('set_service_hostname: missing hostname is rejected by zod before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await setServiceHostname.handler(client, { service_id: 'srv-1' });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for set_service_hostname:/);
  assert.deepEqual(calls, [], 'a zod-rejected call must not reach the client');
});

test('set_service_hostname: APIError maps to errorResult with [CODE] message', async () => {
  const { client } = fakeWriteClient(() => {
    throw new APIError({ code: 'FORBIDDEN', message: 'services:write scope required' });
  });
  const result = await setServiceHostname.handler(client, { service_id: 'srv-1', hostname: 'h' });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), 'Error: [FORBIDDEN] services:write scope required');
});

// ---------------------------------------------------------------------------
// Task 2 — services deploy + lifecycle + money-spend (11 tools).
// ---------------------------------------------------------------------------

// Every new tool, with its gate flags and a set of minimal valid DOMAIN args
// (excluding service_id and the factory-owned confirm). Drives the shared
// schema / gate / traversal / error assertions below.
type NewToolCase = {
  tool: ToolDefinition;
  gated: boolean; // advertises confirm
  destructive: boolean; // advertises annotations.destructiveHint
  hasServiceId: boolean; // has a service_id path segment (deploy does not)
  args: Record<string, unknown>;
};

const NEW_TOOLS: Record<string, NewToolCase> = {
  deploy_service: { tool: deployService, gated: true, destructive: false, hasServiceId: false, args: { productId: 'sku-1' } },
  destroy_service: { tool: destroyService, gated: true, destructive: true, hasServiceId: true, args: {} },
  resize_service: { tool: resizeService, gated: true, destructive: false, hasServiceId: true, args: { flavor: 'c-2vcpu-4gb' } },
  upgrade_service: { tool: upgradeService, gated: true, destructive: false, hasServiceId: true, args: { newProductId: 'p2', cycle: 'monthly' } },
  renew_service: { tool: renewService, gated: true, destructive: false, hasServiceId: true, args: {} },
  cancel_service: { tool: cancelService, gated: true, destructive: true, hasServiceId: true, args: {} },
  set_service_autorenew: { tool: setServiceAutorenew, gated: false, destructive: false, hasServiceId: true, args: { enabled: true } },
  create_service_backup: { tool: createServiceBackup, gated: false, destructive: false, hasServiceId: true, args: {} },
  mount_service_iso: { tool: mountServiceIso, gated: false, destructive: false, hasServiceId: true, args: { iso_url: 'https://ex/a.iso' } },
  unmount_service_iso: { tool: unmountServiceIso, gated: false, destructive: false, hasServiceId: true, args: {} },
  set_service_password: { tool: setServicePassword, gated: true, destructive: true, hasServiceId: true, args: { password: 'supersecret1' } },
};

test('task2 registry: each tool has its expected name, closed schema, and services:write in the description', () => {
  for (const [name, c] of Object.entries(NEW_TOOLS)) {
    assert.equal(c.tool.name, name);
    assert.equal(c.tool.inputSchema.additionalProperties, false, `${name} must have a closed schema`);
    assert.equal(c.tool.inputSchema.type, 'object');
    assert.match(c.tool.description, /services:write/, `${name} description must name the scope`);
  }
});

test('task2 gates: confirm advertised iff gated; destructiveHint iff destructive', () => {
  for (const [name, c] of Object.entries(NEW_TOOLS)) {
    const hasConfirm = 'confirm' in c.tool.inputSchema.properties;
    assert.equal(hasConfirm, c.gated, `${name}: confirm-in-schema must match gated=${c.gated}`);
    if (c.gated) {
      assert.ok(
        (c.tool.inputSchema.required ?? []).includes('confirm'),
        `${name}: gated tool must require confirm`,
      );
    }
    assert.equal(
      c.tool.annotations?.destructiveHint ?? false,
      c.destructive,
      `${name}: destructiveHint must match destructive=${c.destructive}`,
    );
  }
});

test('task2 required service_id: tools with a path segment require service_id; deploy does not', () => {
  for (const [name, c] of Object.entries(NEW_TOOLS)) {
    const required = c.tool.inputSchema.required ?? [];
    if (c.hasServiceId) {
      assert.ok(required.includes('service_id'), `${name} must require service_id`);
    } else {
      assert.ok(!required.includes('service_id'), `${name} must not require service_id`);
    }
  }
});

test('task2 confirm gate: gated tools refuse with NO request when confirm is absent', async () => {
  for (const [name, c] of Object.entries(NEW_TOOLS)) {
    if (!c.gated) continue;
    const { client, calls } = fakeWriteClient();
    const base = c.hasServiceId ? { service_id: 'svc-1' } : {};
    const result = await c.tool.handler(client, { ...base, ...c.args });
    assert.equal(result.isError, true, `${name} must refuse without confirm`);
    assert.match(textOf(result), /was NOT executed/, `${name} refusal message`);
    assert.deepEqual(calls, [], `${name} must issue no request without confirm`);
  }
});

test('task2 traversal guard: a ".." service_id is rejected before any request', async () => {
  for (const [name, c] of Object.entries(NEW_TOOLS)) {
    if (!c.hasServiceId) continue;
    const { client, calls } = fakeWriteClient();
    const confirmArg = c.gated ? { confirm: true } : {};
    const result = await c.tool.handler(client, { service_id: '..', ...c.args, ...confirmArg });
    assert.equal(result.isError, true, `${name} must reject ".."`);
    assert.equal(textOf(result), 'Error: Invalid service_id value', `${name} traversal message`);
    assert.deepEqual(calls, [], `${name} must issue no request for ".."`);
  }
});

test('task2 APIError mapping: a representative gated tool maps [CODE] message', async () => {
  const { client } = fakeWriteClient(() => {
    throw new APIError({ code: 'FORBIDDEN', message: 'services:write scope required' });
  });
  const result = await resizeService.handler(client, {
    service_id: 'srv-1',
    flavor: 'c-2vcpu-4gb',
    confirm: true,
  });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), 'Error: [FORBIDDEN] services:write scope required');
});

// --- deploy_service (polymorphic, no path segment) ---

test('deploy_service: POSTs the whole validated body to /v1/services (confirm stripped from body)', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await deployService.handler(client, {
    category: 'cloud-vm',
    productId: 'sku-1',
    region: 'ro-buc',
    confirm: true,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services', body: { category: 'cloud-vm', productId: 'sku-1', region: 'ro-buc' } },
  ]);
});

test('deploy_service: the plan alias satisfies the productId||plan requirement', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await deployService.handler(client, { plan: 'sku-2', confirm: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services', body: { plan: 'sku-2' } }]);
});

test('deploy_service: neither productId nor plan is rejected before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await deployService.handler(client, { region: 'ro-buc', confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for deploy_service:/);
  assert.match(textOf(result), /productId \(or its alias plan\) is required/);
  assert.deepEqual(calls, [], 'a deploy with no productId/plan must not reach the client');
});

test('deploy_service: an unknown property is rejected by the strict schema', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await deployService.handler(client, { productId: 'sku-1', bogus: 'x', confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for deploy_service:/);
  assert.deepEqual(calls, []);
});

// --- destroy_service (DELETE, no body) ---

test('destroy_service: DELETEs /v1/services/{id} with no body when confirmed', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await destroyService.handler(client, { service_id: 'svc/9', confirm: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'DELETE', path: '/v1/services/svc%2F9' }]);
});

// --- resize_service ---

test('resize_service: POSTs {flavor} to /resize when confirmed', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await resizeService.handler(client, { service_id: 's1', flavor: 'c-4vcpu-8gb', confirm: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/s1/resize', body: { flavor: 'c-4vcpu-8gb' } },
  ]);
});

// --- upgrade_service (must forward confirm:true in the body) ---

test('upgrade_service: POSTs {newProductId,cycle,confirm:true} to /upgrade', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await upgradeService.handler(client, {
    service_id: 's1',
    newProductId: 'p2',
    cycle: 'annually',
    confirm: true,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/s1/upgrade', body: { newProductId: 'p2', cycle: 'annually', confirm: true } },
  ]);
});

// --- renew_service (POST, no body) ---

test('renew_service: POSTs /renew with no body when confirmed', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await renewService.handler(client, { service_id: 's1', confirm: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services/s1/renew', body: undefined }]);
});

// --- cancel_service (optional type/reason; omit undefined) ---

test('cancel_service: forwards type + reason when provided', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await cancelService.handler(client, {
    service_id: 's1',
    type: 'immediate',
    reason: 'no longer needed',
    confirm: true,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/s1/cancel', body: { type: 'immediate', reason: 'no longer needed' } },
  ]);
});

test('cancel_service: omits undefined type/reason (empty body)', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await cancelService.handler(client, { service_id: 's1', confirm: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services/s1/cancel', body: {} }]);
});

test('cancel_service: rejects an out-of-enum type before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await cancelService.handler(client, { service_id: 's1', type: 'end-of-term', confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for cancel_service:/);
  assert.deepEqual(calls, []);
});

// --- set_service_autorenew (PUT, no confirm) ---

test('set_service_autorenew: PUTs {enabled} with no confirm gate', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await setServiceAutorenew.handler(client, { service_id: 's1', enabled: false });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'PUT', path: '/v1/services/s1/autorenew', body: { enabled: false } },
  ]);
});

// --- create_service_backup (POST, no body, no confirm) ---

test('create_service_backup: POSTs /backups with no body', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await createServiceBackup.handler(client, { service_id: 's1' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services/s1/backups', body: undefined }]);
});

// --- mount_service_iso (PUT {iso_url}) ---

test('mount_service_iso: PUTs {iso_url} to /iso', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await mountServiceIso.handler(client, { service_id: 's1', iso_url: 'https://ex/a.iso' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'PUT', path: '/v1/services/s1/iso', body: { iso_url: 'https://ex/a.iso' } },
  ]);
});

// --- unmount_service_iso (DELETE, no body, no confirm) ---

test('unmount_service_iso: DELETEs /iso with no body', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await unmountServiceIso.handler(client, { service_id: 's1' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'DELETE', path: '/v1/services/s1/iso' }]);
});

// --- set_service_password (secret; confirm+destr) ---

test('set_service_password: POSTs {password} to /password when confirmed', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await setServicePassword.handler(client, { service_id: 's1', password: 'supersecret1', confirm: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/s1/password', body: { password: 'supersecret1' } },
  ]);
});

test('set_service_password: rejects a short password before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await setServicePassword.handler(client, { service_id: 's1', password: 'short', confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for set_service_password:/);
  assert.deepEqual(calls, []);
});

// Secret hygiene: an invalid password must never be echoed back in the zod
// validation error, even though zod's default message quotes offending
// values for some checks. If this ever regressed, the literal secret would
// leak into MCP client logs/transcripts.
test('set_service_password: an invalid password value is never echoed in the error, and no request is issued', async () => {
  const { client, calls } = fakeWriteClient();
  const badPassword = 'hunter1';
  const result = await setServicePassword.handler(client, {
    service_id: 's1',
    password: badPassword,
    confirm: true,
  });
  assert.equal(result.isError, true);
  assert.ok(
    !textOf(result).includes(badPassword),
    `error text must not contain the literal password value, got: ${textOf(result)}`,
  );
  assert.deepEqual(calls, [], 'an invalid password must never reach the client');
});

// ---------------------------------------------------------------------------
// Task 3 — service actions (start/stop/reboot/reinstall/reset-password) +
// ssh-keys (8 tools).
//
// DEVIATION FROM BRIEF (verified against console openapi.json AND the actual
// route handler in api/src/routes/v1-services.ts, both of which AGREE with
// each other and DISAGREE with the task-3 brief — openapi/source win per the
// task's own tie-break rule):
//   - reinstall_service: the live endpoint requires `imageId` in the body for
//     BOTH a cloud VM (Nova UUID id) AND a legacy VPS (numeric id) — an empty
//     body always 400s. It is NOT legacy-VPS-only either: the route's
//     UUID_RE branch calls cloudServices.reinstallCloudVm. The brief's stale
//     "cloud-vm rebuild is unsupported by this endpoint" wording is copied
//     from an outdated code comment (v1-services.ts line 388) that predates
//     the cloud-VM branch actually implemented a few lines below it.
//   - reset_service_password: the live endpoint requires a caller-chosen
//     `password` in the body (min 8 chars) — it does NOT auto-generate a
//     random password. It is CLOUD-VM-ONLY (a legacy numeric id is rejected
//     with INVALID_PARAM); set_service_password's own endpoint
//     (/services/{id}/password) is the legacy-VPS twin.
// Both tools therefore carry a body, matching the real API contract instead
// of the brief's "no body" / "random password" description.
// ---------------------------------------------------------------------------

type Task3ToolCase = {
  tool: ToolDefinition;
  gated: boolean;
  destructive: boolean;
  args: Record<string, unknown>;
};

const TASK3_TOOLS: Record<string, Task3ToolCase> = {
  start_service: { tool: startService, gated: false, destructive: false, args: {} },
  stop_service: { tool: stopService, gated: true, destructive: true, args: {} },
  reboot_service: { tool: rebootService, gated: true, destructive: true, args: {} },
  reinstall_service: { tool: reinstallService, gated: true, destructive: true, args: { imageId: 'ubuntu-24.04' } },
  reset_service_password: { tool: resetServicePassword, gated: true, destructive: true, args: { password: 'supersecret1' } },
  add_service_ssh_key: { tool: addServiceSshKey, gated: true, destructive: false, args: { public_key: 'ssh-ed25519 AAAAtest' } },
  add_service_ssh_key_to_library: {
    tool: addServiceSshKeyToLibrary,
    gated: false,
    destructive: false,
    args: { name: 'laptop', key: 'ssh-ed25519 AAAAtest' },
  },
  apply_service_ssh_key_library: { tool: applyServiceSshKeyLibrary, gated: true, destructive: true, args: {} },
};

test('task3 registry: each tool has its expected name, closed schema, requires service_id, services:write in description', () => {
  for (const [name, c] of Object.entries(TASK3_TOOLS)) {
    assert.equal(c.tool.name, name);
    assert.equal(c.tool.inputSchema.additionalProperties, false, `${name} must have a closed schema`);
    assert.equal(c.tool.inputSchema.type, 'object');
    assert.match(c.tool.description, /services:write/, `${name} description must name the scope`);
    assert.ok(
      (c.tool.inputSchema.required ?? []).includes('service_id'),
      `${name} must require service_id`,
    );
  }
});

test('task3 gates: confirm advertised iff gated; destructiveHint iff destructive', () => {
  for (const [name, c] of Object.entries(TASK3_TOOLS)) {
    const hasConfirm = 'confirm' in c.tool.inputSchema.properties;
    assert.equal(hasConfirm, c.gated, `${name}: confirm-in-schema must match gated=${c.gated}`);
    if (c.gated) {
      assert.ok(
        (c.tool.inputSchema.required ?? []).includes('confirm'),
        `${name}: gated tool must require confirm`,
      );
    }
    assert.equal(
      c.tool.annotations?.destructiveHint ?? false,
      c.destructive,
      `${name}: destructiveHint must match destructive=${c.destructive}`,
    );
  }
});

test('task3 confirm gate: gated tools (reinstall, reset-password) refuse with NO request when confirm is absent', async () => {
  for (const [name, c] of Object.entries(TASK3_TOOLS)) {
    if (!c.gated) continue;
    const { client, calls } = fakeWriteClient();
    const result = await c.tool.handler(client, { service_id: 'svc-1', ...c.args });
    assert.equal(result.isError, true, `${name} must refuse without confirm`);
    assert.match(textOf(result), /was NOT executed/, `${name} refusal message`);
    assert.deepEqual(calls, [], `${name} must issue no request without confirm`);
  }
});

test('task3 traversal guard: a ".." service_id is rejected before any request', async () => {
  for (const [name, c] of Object.entries(TASK3_TOOLS)) {
    const { client, calls } = fakeWriteClient();
    const confirmArg = c.gated ? { confirm: true } : {};
    const result = await c.tool.handler(client, { service_id: '..', ...c.args, ...confirmArg });
    assert.equal(result.isError, true, `${name} must reject ".."`);
    assert.equal(textOf(result), 'Error: Invalid service_id value', `${name} traversal message`);
    assert.deepEqual(calls, [], `${name} must issue no request for ".."`);
  }
});

test('task3 APIError mapping: a representative tool maps [CODE] message', async () => {
  const { client } = fakeWriteClient(() => {
    throw new APIError({ code: 'FORBIDDEN', message: 'services:write scope required' });
  });
  const result = await startService.handler(client, { service_id: 'srv-1' });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), 'Error: [FORBIDDEN] services:write scope required');
});

// --- start / stop / reboot (POST, no body, no confirm, distinct literal suffixes) ---

test('start_service: POSTs /actions/start with no body', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await startService.handler(client, { service_id: 's1' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services/s1/actions/start', body: undefined }]);
});

test('stop_service: POSTs /actions/stop with no body', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await stopService.handler(client, {confirm: true,  service_id: 's1' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services/s1/actions/stop', body: undefined }]);
});

test('reboot_service: POSTs /actions/reboot with no body', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await rebootService.handler(client, {confirm: true,  service_id: 's1' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services/s1/actions/reboot', body: undefined }]);
});

// --- reinstall_service (confirm + destructiveHint; requires imageId) ---

test('reinstall_service: POSTs {imageId} to /actions/reinstall when confirmed (optional fields omitted)', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await reinstallService.handler(client, {
    service_id: 's1',
    imageId: 'ubuntu-24.04',
    confirm: true,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/s1/actions/reinstall', body: { imageId: 'ubuntu-24.04' } },
  ]);
});

test('reinstall_service: forwards optional password + sshPublicKey when supplied', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await reinstallService.handler(client, {
    service_id: 's1',
    imageId: 'ubuntu-24.04',
    password: 'supersecret1',
    sshPublicKey: 'ssh-ed25519 AAAAtest',
    confirm: true,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/v1/services/s1/actions/reinstall',
      body: { imageId: 'ubuntu-24.04', password: 'supersecret1', sshPublicKey: 'ssh-ed25519 AAAAtest' },
    },
  ]);
});

test('reinstall_service: missing imageId is rejected by zod before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await reinstallService.handler(client, { service_id: 's1', confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for reinstall_service:/);
  assert.deepEqual(calls, []);
});

// Guard: the response can carry a one-time consolePassword root credential
// (cloud VM only, when no password was supplied) — the description must carry
// the same treat-as-secret guidance as the other credential-returning tools
// (get_proxy_auth, get_cluster_kubeconfig).
test('reinstall_service: description flags the one-time consolePassword as a secret', () => {
  assert.match(reinstallService.description, /consolePassword/);
  assert.match(reinstallService.description, /SECURITY: the result contains .*consolePassword.*, a live credential\. Treat it as a secret/);
  assert.match(reinstallService.description, /unless the user explicitly asks/i);
});

// --- reset_service_password (confirm + destructiveHint; requires password) ---

test('reset_service_password: POSTs {password} to /actions/reset-password when confirmed', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await resetServicePassword.handler(client, {
    service_id: 's1',
    password: 'supersecret1',
    confirm: true,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/s1/actions/reset-password', body: { password: 'supersecret1' } },
  ]);
});

test('reset_service_password: rejects a short password before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await resetServicePassword.handler(client, { service_id: 's1', password: 'short', confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for reset_service_password:/);
  assert.deepEqual(calls, []);
});

test('reset_service_password: an invalid password value is never echoed in the error, and no request is issued', async () => {
  const { client, calls } = fakeWriteClient();
  const badPassword = 'hunter1';
  const result = await resetServicePassword.handler(client, {
    service_id: 's1',
    password: badPassword,
    confirm: true,
  });
  assert.equal(result.isError, true);
  assert.ok(
    !textOf(result).includes(badPassword),
    `error text must not contain the literal password value, got: ${textOf(result)}`,
  );
  assert.deepEqual(calls, [], 'an invalid password must never reach the client');
});

// --- add_service_ssh_key (POST {public_key, name?, id?}, no confirm) ---

test('add_service_ssh_key: POSTs {public_key} to /ssh-keys (optional name/id omitted)', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await addServiceSshKey.handler(client, {confirm: true,  service_id: 's1', public_key: 'ssh-ed25519 AAAAtest' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/s1/ssh-keys', body: { public_key: 'ssh-ed25519 AAAAtest' } },
  ]);
});

test('add_service_ssh_key: forwards optional name + id when supplied', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await addServiceSshKey.handler(client, {confirm: true, 
    service_id: 's1',
    public_key: 'ssh-ed25519 AAAAtest',
    name: 'laptop',
    id: 'key-1',
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/v1/services/s1/ssh-keys',
      body: { public_key: 'ssh-ed25519 AAAAtest', name: 'laptop', id: 'key-1' },
    },
  ]);
});

test('add_service_ssh_key: missing public_key is rejected by zod before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await addServiceSshKey.handler(client, {confirm: true,  service_id: 's1' });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for add_service_ssh_key:/);
  assert.deepEqual(calls, []);
});

// --- add_service_ssh_key_to_library (POST {name, key}, no confirm) ---

test('add_service_ssh_key_to_library: POSTs {name, key} to /ssh-keys/library', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await addServiceSshKeyToLibrary.handler(client, {
    service_id: 's1',
    name: 'laptop',
    key: 'ssh-ed25519 AAAAtest',
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/s1/ssh-keys/library', body: { name: 'laptop', key: 'ssh-ed25519 AAAAtest' } },
  ]);
});

test('add_service_ssh_key_to_library: missing name/key is rejected by zod before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await addServiceSshKeyToLibrary.handler(client, { service_id: 's1' });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for add_service_ssh_key_to_library:/);
  assert.deepEqual(calls, []);
});

// --- apply_service_ssh_key_library (POST {keyIds?}, no confirm) ---

test('apply_service_ssh_key_library: POSTs {keyIds} to /ssh-keys/library/apply when supplied', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await applyServiceSshKeyLibrary.handler(client, {confirm: true,  service_id: 's1', keyIds: ['k1', 'k2'] });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'POST', path: '/v1/services/s1/ssh-keys/library/apply', body: { keyIds: ['k1', 'k2'] } },
  ]);
});

test('apply_service_ssh_key_library: omits undefined keyIds (empty body) when not supplied', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await applyServiceSshKeyLibrary.handler(client, {confirm: true,  service_id: 's1' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services/s1/ssh-keys/library/apply', body: {} }]);
});

// --- set_service_tags -------------------------------------------------------

test('set_service_tags: PUTs the whole tag set to /v1/services/{id}/tags; plain, no confirm', async () => {
  assert.equal(setServiceTags.name, 'set_service_tags');
  assert.ok(!('confirm' in setServiceTags.inputSchema.properties));
  assert.deepEqual(setServiceTags.inputSchema.required, ['service_id', 'tags']);
  assert.match(setServiceTags.description, /Cloud VMs only/);
  assert.match(setServiceTags.description, /\[\] removes them all/);
  assert.match(setServiceTags.description, /At most 50 tags, each 1 to 60 characters/);
  assert.match(setServiceTags.description, /"managed:", "k8s:" or "rarecloud"/);
  const { client, calls } = fakeWriteClient();
  const r = await setServiceTags.handler(client, { service_id: 'vm 1', tags: ['web', 'env:prod'] });
  assert.equal(r.isError, undefined);
  assert.deepEqual(calls, [{ method: 'PUT', path: '/v1/services/vm%201/tags', body: { tags: ['web', 'env:prod'] } }]);
});

test('set_service_tags: [] clears every tag', async () => {
  const { client, calls } = fakeWriteClient();
  await setServiceTags.handler(client, { service_id: 'vm-1', tags: [] });
  assert.deepEqual(calls[0].body, { tags: [] });
});

test('set_service_tags: the API tag limits are enforced before any request', async () => {
  const bad: unknown[][] = [
    [''],
    ['x'.repeat(61)],
    ['a,b'],
    ['a/b'],
    ['tab\there'],
    ['managed:kubernetes'],
    ['K8S:cluster'],
    ['RareCloud_user_id'],
    Array.from({ length: 51 }, (_, i) => `t${i}`),
  ];
  for (const tags of bad) {
    const { client, calls } = fakeWriteClient();
    const r = await setServiceTags.handler(client, { service_id: 'vm-1', tags });
    assert.equal(r.isError, true, JSON.stringify(tags).slice(0, 60));
    assert.match((r.content[0] as { text: string }).text, /^Error: Invalid input for set_service_tags/);
    assert.equal(calls.length, 0);
  }
  const { client, calls } = fakeWriteClient();
  await setServiceTags.handler(client, { service_id: 'vm-1', tags: [...Array.from({ length: 50 }, (_, i) => `t${i}`)] });
  assert.equal(calls.length, 1, '50 tags is the limit, not over it');
});

test('set_service_tags: the JSON schema mirrors the limits', () => {
  const tags = setServiceTags.inputSchema.properties.tags as { maxItems: number; items: { minLength: number; maxLength: number; pattern: string } };
  assert.equal(tags.maxItems, 50);
  assert.equal(tags.items.minLength, 1);
  assert.equal(tags.items.maxLength, 60);
  const re = new RegExp(tags.items.pattern);
  assert.equal(re.test('env:prod'), true);
  assert.equal(re.test('a,b'), false);
  assert.equal(re.test('a/b'), false);
});

test('set_service_tags: traversal service_id is rejected before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const r = await setServiceTags.handler(client, { service_id: '..', tags: [] });
  assert.equal(r.isError, true);
  assert.equal(calls.length, 0);
});

test('deploy_service: cloud-vm tags follow the same limits (schema + validation)', async () => {
  const tags = deployService.inputSchema.properties.tags as { maxItems: number; description: string };
  assert.equal(tags.maxItems, 50);
  assert.match(tags.description, /reserved for the platform/);
  const { client, calls } = fakeWriteClient();
  const r = await deployService.handler(client, { productId: 'sku', tags: ['managed:x'], confirm: true });
  assert.equal(r.isError, true);
  assert.equal(calls.length, 0);
  await deployService.handler(client, { productId: 'sku', tags: ['web'], confirm: true });
  assert.deepEqual((calls[0].body as { tags: string[] }).tags, ['web']);
});

// --- deploy_service: per-category requirements (mirrors POST /v1/services) ---
//
// The API creates a load balancer, a volume and a private network WITHOUT a
// catalog SKU; everything else (and a body with no category) names one.

const DEPLOY_MINIMAL: Array<[string, Record<string, unknown>]> = [
  ['no category (inferred from the SKU)', { productId: 'sku-1' }],
  ['cloud-vm', { category: 'cloud-vm', productId: 'c-2vcpu-4gb' }],
  ['cloud-k8s', { category: 'cloud-k8s', plan: 'k8s-standard' }],
  ['server', { category: 'server', productId: '12' }],
  ['hosting', { category: 'hosting', productId: '30' }],
  ['proxy', { category: 'proxy', productId: '40' }],
  ['domain', { category: 'domain', productId: '50' }],
  ['cloud-loadbalancer', { category: 'cloud-loadbalancer', memberServerIds: ['vm-1'] }],
  ['cloud-loadbalancer (full)', { category: 'cloud-loadbalancer', name: 'web', region: 'ro-buc', port: 80, memberServerIds: ['vm-1'], healthCheck: true }],
  ['cloud-volume', { category: 'cloud-volume', sizeGb: 20 }],
  ['cloud-network (name)', { category: 'cloud-network', name: 'backend' }],
  ['cloud-network (hostname alias)', { category: 'cloud-network', hostname: 'backend' }],
];

for (const [label, body] of DEPLOY_MINIMAL) {
  test(`deploy_service: the minimal valid ${label} body is sent as is`, async () => {
    const { client, calls } = fakeWriteClient();
    const result = await deployService.handler(client, { ...body, confirm: true });
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services', body }]);
  });
}

const DEPLOY_INVALID: Array<[string, Record<string, unknown>, RegExp]> = [
  ['cloud-vm without productId/plan', { category: 'cloud-vm', region: 'ro-buc' }, /productId \(or its alias plan\) is required for category cloud-vm/],
  ['cloud-k8s without productId/plan', { category: 'cloud-k8s' }, /productId \(or its alias plan\) is required for category cloud-k8s/],
  ['server without productId/plan', { category: 'server' }, /productId \(or its alias plan\) is required for category server/],
  ['hosting without productId/plan', { category: 'hosting' }, /productId \(or its alias plan\) is required for category hosting/],
  ['proxy without productId/plan', { category: 'proxy' }, /productId \(or its alias plan\) is required for category proxy/],
  ['domain without productId/plan', { category: 'domain' }, /productId \(or its alias plan\) is required for category domain/],
  ['cloud-loadbalancer without memberServerIds', { category: 'cloud-loadbalancer', name: 'web', port: 80 }, /memberServerIds: .*at least one cloud VM.*cloud-loadbalancer/],
  ['cloud-loadbalancer with empty memberServerIds', { category: 'cloud-loadbalancer', memberServerIds: [] }, /memberServerIds: .*at least one cloud VM/],
  ['cloud-loadbalancer with port 0', { category: 'cloud-loadbalancer', memberServerIds: ['vm-1'], port: 0 }, /port:/],
  ['cloud-loadbalancer with port 70000', { category: 'cloud-loadbalancer', memberServerIds: ['vm-1'], port: 70000 }, /port:/],
  ['cloud-volume without sizeGb', { category: 'cloud-volume', name: 'data' }, /sizeGb: sizeGb is required for category cloud-volume/],
  ['cloud-volume with sizeGb 0', { category: 'cloud-volume', sizeGb: 0 }, /sizeGb:/],
  ['cloud-volume with sizeGb 4096', { category: 'cloud-volume', sizeGb: 4096 }, /sizeGb:/],
  ['cloud-network without a name', { category: 'cloud-network' }, /name: a name \(or its alias hostname\) is required for category cloud-network/],
  ['cloud-network with a name of only symbols', { category: 'cloud-network', name: '---' }, /name: .*letter or digit/],
];

for (const [label, body, message] of DEPLOY_INVALID) {
  test(`deploy_service: ${label} is refused before any request`, async () => {
    const { client, calls } = fakeWriteClient();
    const result = await deployService.handler(client, { ...body, confirm: true });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Error: Invalid input for deploy_service: /);
    assert.match(textOf(result), message);
    assert.deepEqual(calls, []);
  });
}

test('deploy_service: the advertised schema describes the load balancer, volume and network fields', () => {
  const p = deployService.inputSchema.properties as Record<string, { description?: string; minimum?: number; maximum?: number; minItems?: number }>;
  assert.match(p.port.description ?? '', /cloud-loadbalancer/);
  assert.equal(p.port.minimum, 1);
  assert.equal(p.port.maximum, 65535);
  assert.match(p.memberServerIds.description ?? '', /required for cloud-loadbalancer/);
  assert.equal(p.memberServerIds.minItems, 1);
  assert.match(p.healthCheck.description ?? '', /cloud-loadbalancer/);
  assert.match(p.sizeGb.description ?? '', /required for cloud-volume/);
  assert.equal(p.sizeGb.minimum, 1);
  assert.equal(p.sizeGb.maximum, 2048);
  assert.match(p.name.description ?? '', /required for cloud-network/);
  assert.match(p.productId.description ?? '', /not used for cloud-loadbalancer, cloud-volume or cloud-network/);
});

test('deploy_service: the description points at check_order', () => {
  assert.match(deployService.description, /Call check_order first to see whether the order will be accepted\./);
});

// --- check_order (read-only POST /v1/services/preflight) ---

test('check_order: a read (read annotations), no confirm, no idempotency_key, scope services:write', () => {
  assert.equal(checkOrder.name, 'check_order');
  assert.deepEqual(checkOrder.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.ok(!('confirm' in checkOrder.inputSchema.properties));
  assert.ok(!('idempotency_key' in checkOrder.inputSchema.properties));
  assert.deepEqual(checkOrder.inputSchema.required ?? [], []);
  assert.equal(checkOrder.inputSchema.additionalProperties, false);
  assert.match(checkOrder.description, /Requires scope services:write\./);
  assert.match(checkOrder.description, /without creating or reserving anything/);
  assert.match(checkOrder.description, /an agent cannot pay/);
  assert.match(checkOrder.description, /checked_at_order/);
  assert.match(checkOrder.description, /advice, not a reservation/);
  assert.ok(!checkOrder.description.includes('Safety:'));
  assert.ok(!checkOrder.description.includes('—'));
});

test('check_order: advertises the same fields as deploy_service, minus confirm and idempotency_key', () => {
  const deployKeys = Object.keys(deployService.inputSchema.properties).filter((k) => k !== 'confirm' && k !== 'idempotency_key').sort();
  assert.deepEqual(Object.keys(checkOrder.inputSchema.properties).sort(), deployKeys);
});

test('check_order: POSTs the validated body to /v1/services/preflight and returns the answer', async () => {
  const answer = { allowed: false, reason: 'insufficient_balance', neededCents: 1200, availableCents: 200, missingCents: 1000, currency: 'EUR', addFundsUrl: 'https://console.rarecloud.io/billing/add-funds?amount=10', message: 'Add funds.' };
  const calls: Array<{ path: string; body: unknown; opts: unknown }> = [];
  const client = {
    async post(path: string, body: unknown, opts?: unknown) {
      calls.push({ path, body, opts });
      return answer;
    },
  } as unknown as RareCloudClient;
  const body = { category: 'cloud-vm', productId: 'c-2vcpu-4gb', region: 'ro-buc' };
  const result = await checkOrder.handler(client, body);
  assert.equal(result.isError, undefined);
  assert.deepEqual(JSON.parse(textOf(result)), answer);
  assert.deepEqual(calls, [{ path: '/v1/services/preflight', body, opts: undefined }]);
});

for (const [label, body] of DEPLOY_MINIMAL) {
  test(`check_order: the minimal valid ${label} body is checked`, async () => {
    const { client, calls } = fakeWriteClient(() => ({ allowed: true, reason: 'ok' }));
    const result = await checkOrder.handler(client, { ...body });
    assert.equal(result.isError, undefined, textOf(result));
    assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services/preflight', body }]);
  });
}

for (const [label, body, message] of DEPLOY_INVALID) {
  test(`check_order: ${label} is refused before any request`, async () => {
    const { client, calls } = fakeWriteClient();
    const result = await checkOrder.handler(client, { ...body });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Error: Invalid input for check_order: /);
    assert.match(textOf(result), message);
    assert.deepEqual(calls, []);
  });
}

test('check_order: confirm and idempotency_key are unknown inputs, refused with no request', async () => {
  for (const extra of [{ confirm: true }, { idempotency_key: 'k-1' }]) {
    const { client, calls } = fakeWriteClient();
    const result = await checkOrder.handler(client, { productId: 'sku-1', ...extra });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Error: Invalid input for check_order: /);
    assert.deepEqual(calls, []);
  }
});

test('check_order: an API error becomes an error result', async () => {
  const { client } = fakeWriteClient(() => {
    throw new APIError({ code: 'FORBIDDEN', message: 'services:write scope required' });
  });
  const result = await checkOrder.handler(client, { productId: 'sku-1' });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), 'Error: [FORBIDDEN] services:write scope required');
});

// --- one-click apps on a legacy VPS: `app` by name (POST /v1/services and /preflight) ---

const APP_ORDER = { category: 'server', productId: 'kvm-vps-2', region: 'frankfurt-de', billingCycle: 'monthly', app: 'nextcloud', rootPassword: 'Secret-pass-123' };
const LISTINGS_PATH = '/v1/catalog/listings/server';
const APP_CARD = {
  sku: 'kvm-vps-2',
  specs: { vcpus: 2, ram_gb: 4, disk_gb: 80 },
  apps: [{ name: 'nextcloud', label: 'Nextcloud', slug: 'nextcloud', minVcpu: 2, minRamMb: 2048, minDiskGb: 20, login: 'admin', optionId: '41', valueId: '187' }],
};
const APP_RESULT = { serviceId: '9001', hostname: 'nextcloud-5btwmn.rarestack.cloud', appUrl: 'https://nextcloud-5btwmn.rarestack.cloud', appLogin: 'admin' };

/** A fake API: GET answers the catalog cards, POST answers `post`. */
function appClient(cards: unknown, post: unknown = APP_RESULT) {
  return fakeWriteClient((m) => (m === 'GET' ? cards : post));
}

const NOT_BY_NAME =
  'This RareCloud API does not take `app` by name yet; nothing was ordered. Order the app with ' +
  "configOptions[optionId]=valueId from the card's apps, or retry after the API is updated.";

test('deploy_service: app is advertised as an optional string of at most 64 characters', () => {
  const p = deployService.inputSchema.properties as Record<string, { type?: string; maxLength?: number; description?: string }>;
  assert.equal(p.app.type, 'string');
  assert.equal(p.app.maxLength, 64);
  assert.ok(!(deployService.inputSchema.required ?? []).includes('app'));
  assert.equal(deployService.inputSchema.additionalProperties, false);
  const d = p.app.description ?? '';
  // The contract facts an agent needs; the wording around them may change.
  assert.match(d, /Legacy VPS \(category server\) only/);
  assert.match(d, /apps\[\]\.name/);
  assert.match(d, /replay never returns/);
  assert.match(d, /INVALID_PARAM \(field app\)/);
  assert.ok(!d.includes('—'));
});

test('deploy_service: the app description leaves the password to the API and says a lost one is lost for a web login', () => {
  const d = (deployService.inputSchema.properties as Record<string, { description?: string }>).app.description ?? '';
  assert.match(d, /Leave rootPassword out: the API generates the password/);
  assert.ok(!/your own rootPassword|generate one that/.test(d), d);
  // Only an app with a web login of its own keeps the lost password as its first password.
  assert.match(d, /web login of its own/);
  assert.ok(!/admin account/.test(d), d);
});

test('deploy_service: app reaches the request body unchanged after the card check', async () => {
  const { client, calls } = appClient([APP_CARD]);
  const result = await deployService.handler(client, { ...APP_ORDER, app: 'Uptime Kuma', confirm: true });
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(calls, [
    { method: 'GET', path: LISTINGS_PATH },
    { method: 'POST', path: '/v1/services', body: { ...APP_ORDER, app: 'Uptime Kuma' } },
  ]);
});

test('deploy_service: a plan given as plan, or with the whmcs. prefix, finds its card', async () => {
  for (const ref of [{ plan: 'kvm-vps-2' }, { productId: 'whmcs.kvm-vps-2' }]) {
    const { productId: _p, ...rest } = APP_ORDER;
    const { client, calls } = appClient([APP_CARD]);
    const result = await deployService.handler(client, { ...rest, ...ref, confirm: true });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(calls.length, 2);
  }
});

test('deploy_service: with app and without confirm, nothing is called (not even the card check)', async () => {
  const { client, calls } = appClient([APP_CARD]);
  const result = await deployService.handler(client, { ...APP_ORDER });
  assert.equal(result.isError, true);
  assert.deepEqual(calls, []);
});

test('deploy_service: without app there is no card check', async () => {
  const { app: _a, ...plain } = APP_ORDER;
  const { client, calls } = appClient([APP_CARD], { serviceId: '9002' });
  const result = await deployService.handler(client, { ...plain, confirm: true });
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services', body: plain }]);
});

test('deploy_service: app on a plan with no server card is refused after one GET, nothing ordered', async () => {
  const { client, calls } = appClient([{ ...APP_CARD, sku: 'other-plan' }]);
  const result = await deployService.handler(client, { ...APP_ORDER, confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Plan kvm-vps-2 was not found among the legacy VPS cards/);
  assert.match(textOf(result), /nothing was ordered/);
  assert.deepEqual(calls, [{ method: 'GET', path: LISTINGS_PATH }]);
});

test('deploy_service: app on a card without apps is refused after one GET, nothing ordered', async () => {
  const { apps: _apps, ...bare } = APP_CARD;
  for (const card of [bare, { ...bare, apps: [] }]) {
    const { client, calls } = appClient([card]);
    const result = await deployService.handler(client, { ...APP_ORDER, confirm: true });
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Error: Plan kvm-vps-2 offers no one-click apps; nothing was ordered\./);
    assert.deepEqual(calls, [{ method: 'GET', path: LISTINGS_PATH }]);
  }
});

test('deploy_service: app on a card whose apps carry no name (an API that does not take app yet) is refused after one GET', async () => {
  const { name: _n, ...unnamed } = APP_CARD.apps[0];
  const { client, calls } = appClient([{ ...APP_CARD, apps: [unnamed] }]);
  const result = await deployService.handler(client, { ...APP_ORDER, confirm: true });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), `Error: ${NOT_BY_NAME}`);
  assert.deepEqual(calls, [{ method: 'GET', path: LISTINGS_PATH }]);
});

test('deploy_service: a failed card check orders nothing', async () => {
  const { client, calls } = fakeWriteClient((m) => {
    if (m === 'GET') throw new APIError({ code: 'BACKEND_UNAVAILABLE', message: 'catalog down' }, { status: 503 });
    return APP_RESULT;
  });
  const result = await deployService.handler(client, { ...APP_ORDER, confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /catalog down/);
  assert.match(textOf(result), /nothing was ordered/);
  assert.deepEqual(calls, [{ method: 'GET', path: LISTINGS_PATH }]);
});

test('deploy_service: the tool does not match the app name itself (a name the card does not list still goes to the API)', async () => {
  const { client, calls } = appClient([APP_CARD]);
  await deployService.handler(client, { ...APP_ORDER, app: 'not-on-this-plan', confirm: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, { ...APP_ORDER, app: 'not-on-this-plan' });
});

test('deploy_service: an order with app that comes back without appUrl is an error: charged without the app', async () => {
  const { client, calls } = appClient([APP_CARD], { serviceId: '9001', hostname: 'vps.example.com' });
  const result = await deployService.handler(client, { ...APP_ORDER, confirm: true });
  assert.equal(result.isError, true);
  assert.equal(
    textOf(result),
    'Error: Service 9001 was ordered and charged WITHOUT the app; do not order again. Tell the user; reinstall or cancel it with their approval.',
  );
  // The order result itself still follows, so the agent has the service id and details.
  assert.match((result.content[1] as { text: string }).text, /"serviceId": "9001"/);
  assert.equal(calls.length, 2);
});

test('deploy_service: a generated appPassword comes back in an inline result, and the description says to pass on where it was delivered', async () => {
  const { client } = appClient([APP_CARD], { ...APP_RESULT, appPassword: 'Gen3rated-pass-xyz' });
  const { rootPassword: _r, ...noPassword } = APP_ORDER;
  const result = await deployService.handler(client, { ...noPassword, confirm: true });
  assert.equal(result.isError, undefined, textOf(result));
  assert.match(textOf(result), /"appPassword": "Gen3rated-pass-xyz"/);
  const d = deployService.description;
  assert.match(d, /appPassword is the only copy of the generated password/);
  assert.match(d, /pass on where it was delivered, together with appUrl and appLogin/);
  assert.ok(d.indexOf('appPassword is the only copy') < d.indexOf('SECURITY:'));
});

test('tools that take a password never tell the model to make one up or to ask for one in the chat', () => {
  const texts: Record<string, string> = {
    deploy_service: deployService.description,
    'deploy_service rootPassword': (deployService.inputSchema.properties as Record<string, { description?: string }>).rootPassword.description ?? '',
    reinstall_service: reinstallService.description,
    set_service_password: setServicePassword.description,
    reset_service_password: resetServicePassword.description,
    set_proxy_credentials: setProxyCredentials.description,
  };
  for (const [name, d] of Object.entries(texts)) {
    assert.match(d, /Never make (one up|up a password) and never ask the user for one in the chat/, name);
    assert.match(d, /API generates (it|one)|(in|to) the console/, name);
  }
  // Only a cloud VM gets a generated password on a reinstall: a legacy VPS order without one is refused.
  assert.match(reinstallService.description, /on a cloud VM leave it out; a legacy VPS needs one/);
});

test('deploy_service: the description says what appPassword opens, by appLogin', () => {
  const d = deployService.description;
  // Never "the app's admin password" in general: that holds only for an app with a web login.
  assert.ok(!/app's admin password/.test(d), d);
  assert.match(d, /server's root password/);
  assert.match(d, /when appLogin is a username or an email, also that app login's first password/);
  assert.match(d, /When appLogin is root, appUrl is a page on the server that takes this password/);
  assert.match(d, /app's own secret \(such as Qdrant's API key or PostgreSQL's database password\) is made on the server/);
  assert.match(d, /never returned by the API/);
  assert.match(d, /No appLogin usually means no app login \(e\.g\. Docker, SSH as root\); the plan card's apps\[\]\.login or get_service app\.login settles it/);
  assert.ok(!d.includes('—'));
});

test('deploy_service: rootPassword says it is the first password of a web login only, and what a root login does', () => {
  const d = (deployService.inputSchema.properties as Record<string, { description?: string }>).rootPassword.description ?? '';
  assert.ok(!/admin password/.test(d), d);
  assert.match(d, /first password of the app's own web login \(appLogin a username or an email\)/);
  assert.match(d, /\(appLogin in the answer\) is root it opens a page on the server instead/);
  assert.match(d, /app's own secret/);
  // The contract's full rules, so an agent never makes up a password the API refuses.
  assert.match(d, /one uppercase letter, one digit, and a lowercase letter or one of ! # \$ % \* \? @ \^ _/);
  // Before ordering, the agent knows the login from the plan card, not from the answer.
  assert.match(d, /the card's login \(appLogin in the answer\)/);
  assert.ok(!d.includes('—'));
});

// The API generates a password in three cases only, and each works somewhere else (POST /v1/services).
test('deploy_service: says what happens without rootPassword for each kind of server', () => {
  const field = (deployService.inputSchema.properties as Record<string, { description?: string }>).rootPassword.description ?? '';
  for (const d of [field, deployService.description]) {
    assert.match(d, /cloud VM[^.]*consolePassword[^.]*web console only, not over SSH/);
    assert.match(d, /legacy VPS without app needs an SSH key or a root password/);
    assert.match(d, /user has no SSH key[^.]*console/);
  }
  assert.doesNotMatch(field, /Leave it out: the API then generates one/);
});

/** The note block the result adds after the order answer, or undefined when there is none. */
function appPasswordNote(result: ToolCallResult): string | undefined {
  const texts = result.content.map((b) => (b as { text: string }).text);
  return texts.find((t) => t.startsWith('appPassword is'));
}

test('deploy_service: a generated appPassword gets a note that follows appLogin, as the CLI prints it', async () => {
  const { rootPassword: _r, ...noPassword } = APP_ORDER;
  const cases: Array<[Record<string, unknown>, RegExp, RegExp | undefined]> = [
    // A web login of the app's own (a username or an email): also that login's first password.
    [{ appLogin: 'admin' }, /the first password of the app login in appLogin/, /app's own secret/],
    [{ appLogin: 'someone@example.com' }, /the first password of the app login in appLogin/, /app's own secret/],
    // A root login: a page on the server takes the root password and shows the app's own secret.
    [{ appLogin: 'root' }, /appLogin root means the page at appUrl takes it.*app's own secret.*never returned by the API/, /first password/],
    // No appLogin (Docker, or an older API): the generic text, the root password only.
    // A missing appLogin usually means no login, but the contract also leaves it out when an email could not be read.
    [{ appLogin: undefined }, /^appPassword is the server's root password\..*usually means the app has no login of its own.*apps\[\]\.login.*app\.login names a web login \(not root\)/, /own secret/],
  ];
  for (const [login, want, notWant] of cases) {
    const { client } = appClient([APP_CARD], { ...APP_RESULT, ...login, appPassword: 'Gen3rated-pass-xyz' });
    const result = await deployService.handler(client, { ...noPassword, confirm: true });
    assert.equal(result.isError, undefined, textOf(result));
    // The order answer stays first and unchanged.
    assert.match(textOf(result), /"appPassword": "Gen3rated-pass-xyz"/);
    const note = appPasswordNote(result);
    assert.ok(note !== undefined, JSON.stringify(login));
    assert.match(note, want);
    if (notWant) assert.ok(!notWant.test(note), note);
    // The note never repeats the password or any value from the answer.
    assert.ok(!note.includes('Gen3rated-pass-xyz') && !note.includes('example.com'), note);
    assert.ok(!note.includes('—'));
  }
});

test('deploy_service: no appPassword in the answer, no note', async () => {
  const { app: _a, ...plainOrder } = APP_ORDER;
  const cases: Array<[Record<string, unknown>, unknown]> = [
    [APP_ORDER, APP_RESULT], // an app order that sent its own rootPassword
    [plainOrder, { serviceId: '42', publicIp: '203.0.113.5' }], // no app at all
  ];
  for (const [order, post] of cases) {
    const { client } = appClient([APP_CARD], post);
    const result = await deployService.handler(client, { ...order, confirm: true });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(result.content.length, 1);
  }
});

/** A client whose order POST is an idempotent replay that omitted appPassword, answering `answer`. */
function replayClient(answer: unknown, calls: string[] = []) {
  return {
    async get(path: string) { calls.push(`GET ${path}`); return [APP_CARD]; },
    async post(path: string, _body: unknown, opts?: { idempotent?: { onReplay?: (i: { secretsOmittedOnReplay: string[] }) => void } }) {
      calls.push(`POST ${path}`);
      opts?.idempotent?.onReplay?.({ secretsOmittedOnReplay: ['appPassword'] });
      return answer;
    },
  } as unknown as RareCloudClient;
}

test('deploy_service: a replay of an app order that omits appPassword explains what a root password reset does and does not do', async () => {
  const calls: string[] = [];
  const { rootPassword: _r, ...noPassword } = APP_ORDER;
  const result = await deployService.handler(replayClient(APP_RESULT, calls), { ...noPassword, confirm: true });
  assert.equal(result.isError, undefined, textOf(result));
  const note = textOf(result);
  assert.match(note, /^Note: idempotent replay/);
  assert.match(note, /appPassword/);
  // appLogin admin: a web login, whose first password a root password reset does not change.
  assert.match(note, /was also the first password of the app login in appLogin/);
  assert.match(note, /does not change that app login's password/);
  assert.match(note, /set_service_password/);
  assert.ok(!/reset_service_password/.test(note), note);
  assert.ok(!/admin password/.test(note), note);
  assert.ok(!/reset the password/.test(note), note);
  assert.deepEqual(calls, [`GET ${LISTINGS_PATH}`, 'POST /v1/services']);
});

test('deploy_service: a replay with appLogin root says the page takes the current root password', async () => {
  const { rootPassword: _r, ...noPassword } = APP_ORDER;
  const result = await deployService.handler(replayClient({ ...APP_RESULT, appLogin: 'root' }), { ...noPassword, confirm: true });
  const note = textOf(result);
  assert.match(note, /^Note: idempotent replay/);
  assert.match(note, /page at appUrl takes the server's current root password/);
  assert.match(note, /app's own secret/);
  // An app runs on a legacy VPS, whose root password is set with set_service_password (reset is cloud VM only).
  assert.match(note, /set_service_password/);
  assert.ok(!/reset_service_password/.test(note), note);
  assert.ok(!/first password|admin password|recovered only on the server/.test(note), note);
});

test('deploy_service: a replay without appLogin keeps a generic note that covers both kinds of login', async () => {
  const { rootPassword: _r, ...noPassword } = APP_ORDER;
  const { appLogin: _l, ...noLogin } = APP_RESULT;
  const result = await deployService.handler(replayClient(noLogin), { ...noPassword, confirm: true });
  const note = textOf(result);
  assert.match(note, /^Note: idempotent replay/);
  assert.match(note, /set_service_password/);
  assert.ok(!/reset_service_password/.test(note), note);
  assert.match(note, /web login of its own/);
  assert.match(note, /recovered only on the server/);
  assert.match(note, /whose login is root/);
  assert.ok(!/admin password/.test(note), note);
});

test('deploy_service: a replay of an app ordered by raw configOptions (no app) still gets the app note', async () => {
  const { rootPassword: _r, app: _a, ...noApp } = APP_ORDER;
  const result = await deployService.handler(replayClient({ ...APP_RESULT, appLogin: 'root' }), {
    ...noApp,
    configOptions: { '14': '405' },
    confirm: true,
  });
  const note = textOf(result);
  assert.match(note, /^Note: idempotent replay/);
  assert.match(note, /page at appUrl takes the server's current root password/);
});

test('deploy_service: an app name longer than 64 characters is refused before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await deployService.handler(client, { ...APP_ORDER, app: 'x'.repeat(65), confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for deploy_service: app:/);
  assert.deepEqual(calls, []);
});

test('deploy_service: generated serverPassword on plain Windows VPS adds one-time note and replay note names set_service_password', async () => {
  const { app: _a, rootPassword: _r, ...winOrder } = APP_ORDER;
  const { client } = appClient([APP_CARD], { serviceId: '99', serverPassword: 'Win-Gen-Pass-99' });
  const fresh = await deployService.handler(client, { ...winOrder, confirm: true });
  assert.equal(fresh.isError, undefined, textOf(fresh));
  assert.equal(fresh.content.length, 2);
  const note = (fresh.content[1] as { text: string }).text;
  assert.match(note, /serverPassword is the Windows server's generated password/);
  assert.ok(!note.includes('see warning'));
  assert.ok(!note.includes('Win-Gen-Pass-99'));
  assert.ok(!note.includes('—'));

  // When the API also carries warning, both serverPassword and appPassword notes point the agent to set_service_password.
  const warnWin = await deployService.handler(
    appClient([APP_CARD], { serviceId: '99', serverPassword: 'Win-Gen-Pass-99', warning: 'built before password confirmed' }).client,
    { ...winOrder, confirm: true },
  );
  assert.match((warnWin.content[1] as { text: string }).text, /The server may not accept this password \(see warning\); offer set_service_password\./);
  const { rootPassword: _rp, ...noPwApp } = APP_ORDER;
  const warnApp = await deployService.handler(
    appClient([APP_CARD], { ...APP_RESULT, appPassword: 'App-Gen-Pass-99', warning: 'built before password confirmed' }).client,
    { ...noPwApp, confirm: true },
  );
  assert.match((warnApp.content[1] as { text: string }).text, /The server may not accept this password \(see warning\); offer set_service_password\./);

  const replay = {
    async get() { return [APP_CARD]; },
    async post(_p: string, _b: unknown, opts?: { idempotent?: { onReplay?: (i: { secretsOmittedOnReplay: string[] }) => void } }) {
      opts?.idempotent?.onReplay?.({ secretsOmittedOnReplay: ['serverPassword'] });
      return { serviceId: '99' };
    },
  } as unknown as RareCloudClient;
  const replayed = await deployService.handler(replay, { ...winOrder, confirm: true });
  const rnote = textOf(replayed);
  assert.match(rnote, /^Note: idempotent replay/);
  assert.match(rnote, /serverPassword/);
  assert.match(rnote, /set_service_password/);
  assert.ok(!rnote.includes('—'));
});

test('deploy_service: with app, an unknown property is still refused', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await deployService.handler(client, { ...APP_ORDER, appName: 'nextcloud', confirm: true });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for deploy_service:/);
  assert.deepEqual(calls, []);
});

test('deploy_service: the description explains the app flow and marks appPassword as a secret', () => {
  const d = deployService.description;
  assert.match(d, /hostname, appUrl, appLogin/);
  assert.match(d, /get_service/);
  assert.match(d, /app\.status/);
  assert.match(d, /SECURITY: the result contains [^.]*appPassword[^.]*, a live credential\. Treat it as a secret/);
  assert.ok(!d.includes('—'));
});

test('deploy_service: rootPassword states the app password rules, printable ASCII only', () => {
  const d = (deployService.inputSchema.properties as Record<string, { description?: string }>).rootPassword.description ?? '';
  assert.match(d, /10 to 64 characters/);
  assert.match(d, /printable ASCII only \(unaccented letters, digits and symbols\)/);
});

test('check_order: app is advertised and reaches the preflight body unchanged after the card check', async () => {
  assert.deepEqual(checkOrder.inputSchema.properties.app, deployService.inputSchema.properties.app);
  const { client, calls } = appClient([APP_CARD], { allowed: true, reason: 'checked_at_order' });
  const result = await checkOrder.handler(client, { ...APP_ORDER });
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(calls, [
    { method: 'GET', path: LISTINGS_PATH },
    { method: 'POST', path: '/v1/services/preflight', body: APP_ORDER },
  ]);
});

test('check_order: the same card check refuses with no preflight call', async () => {
  const { apps: _apps, ...bare } = APP_CARD;
  const { name: _n, ...unnamed } = APP_CARD.apps[0];
  const cases: Array<[unknown, RegExp]> = [
    [[{ ...APP_CARD, sku: 'other-plan' }], /^Error: Plan kvm-vps-2 was not found among the legacy VPS cards/],
    [[bare], /^Error: Plan kvm-vps-2 offers no one-click apps; nothing was ordered\./],
    [[{ ...APP_CARD, apps: [unnamed] }], /^Error: This RareCloud API does not take `app` by name yet; nothing was ordered\./],
  ];
  for (const [cards, msg] of cases) {
    const { client, calls } = appClient(cards, { allowed: true });
    const result = await checkOrder.handler(client, { ...APP_ORDER });
    assert.equal(result.isError, true);
    assert.match(textOf(result), msg);
    assert.deepEqual(calls, [{ method: 'GET', path: LISTINGS_PATH }]);
  }
});

test('check_order: without app there is no card check', async () => {
  const { app: _a, ...plain } = APP_ORDER;
  const { client, calls } = appClient([APP_CARD], { allowed: true });
  await checkOrder.handler(client, { ...plain });
  assert.deepEqual(calls, [{ method: 'POST', path: '/v1/services/preflight', body: plain }]);
});

test('check_order: the description names the app checks it runs and the one it does not', () => {
  const d = checkOrder.description;
  assert.match(d, /below the app's minimums/);
  assert.match(d, /rootPassword the app would refuse/);
  assert.match(d, /operating system is checked only when the order is placed/);
});

test('check_order: an app name longer than 64 characters is refused before any request', async () => {
  const { client, calls } = fakeWriteClient();
  const result = await checkOrder.handler(client, { ...APP_ORDER, app: 'x'.repeat(65) });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: Invalid input for check_order: app:/);
  assert.deepEqual(calls, []);
});
