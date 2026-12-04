// Unit tests for the services-core read tools added in Parity Phase A / Task 3
// (mounted ISO status, SSH key library, auto-renew flag). Fake client records
// the constructed path; no network. (get_vpanel_status was dropped in final
// review — its route is browser-only, so a bearer token can never succeed.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getService,
  listServices,
  getServiceIso,
  listServiceSshKeyLibrary,
  getServiceAutorenew,
} from './services.js';
import { APIError, type RareCloudClient } from '../client.js';
import type { ToolCallResult, ToolDefinition } from './types.js';

function fakeClient(onGet: (path: string) => unknown): { client: RareCloudClient; calls: string[] } {
  const calls: string[] = [];
  const client = {
    async get(path: string) {
      calls.push(path);
      return onGet(path);
    },
  } as unknown as RareCloudClient;
  return { client, calls };
}

function textOf(result: ToolCallResult): string {
  const block = result.content[0];
  assert.equal(block.type, 'text');
  return (block as { type: 'text'; text: string }).text;
}

// Each tool takes exactly one required service_id and hits a fixed sub-path.
// [tool, name, suffix] — the path is /v1/services/{service_id}{suffix}.
const idScoped: Array<[ToolDefinition, string, string]> = [
  [getServiceIso, 'get_service_iso', '/iso'],
  [listServiceSshKeyLibrary, 'list_service_ssh_key_library', '/ssh-keys/library'],
  [getServiceAutorenew, 'get_service_autorenew', '/autorenew'],
];

for (const [tool, name, suffix] of idScoped) {
  test(`services: ${name} — encodes service_id into ${suffix}`, async () => {
    assert.equal(tool.name, name);
    assert.ok(tool.description.trim().length > 0, `empty description for ${name}`);
    const { client, calls } = fakeClient(() => ({}));
    await tool.handler(client, { service_id: 'srv 1/2' });
    assert.deepEqual(calls, [`/v1/services/srv%201%2F2${suffix}`]);
  });

  test(`services: ${name} — requires service_id (closed schema, only service_id)`, () => {
    assert.deepEqual(tool.inputSchema.required, ['service_id']);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['service_id']);
  });

  test(`services: ${name} — APIError maps to errorResult`, async () => {
    const { client } = fakeClient(() => {
      throw new APIError({ code: 'NOT_FOUND', message: 'no such service' });
    });
    const result = await tool.handler(client, { service_id: 'srv-1' });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), 'Error: [NOT_FOUND] no such service');
  });
}

// Dot-segment guard also covers the hand-written single-id handlers (get_service
// et al.), not just the factory-built tools. A ".." service_id must be rejected
// before any request goes out.
test('services: get_service — a ".." service_id is rejected before any request', async () => {
  const { client, calls } = fakeClient(() => ({ ok: true }));
  const result = await getService.handler(client, { service_id: '..' });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), 'Error: Invalid service_id value');
  assert.deepEqual(calls, [], 'no request may reach the client for a ".." service_id');
});

test('services: list_services puts a partial-results note first when the client reports one', async () => {
  const client = {
    async get(_p: string, _q: unknown, meta?: { partialResults?: string[] }) {
      if (meta) meta.partialResults = ['cloud-vm', 'cloud-k8s'];
      return [{ id: 'a' }];
    },
  } as unknown as RareCloudClient;
  const r = await listServices.handler(client, {});
  assert.equal(r.content.length, 2);
  assert.equal((r.content[0] as { text: string }).text, 'Note: partial results, missing: cloud-vm, cloud-k8s');
  assert.match((r.content[1] as { text: string }).text, /"id": "a"/);
});

test('services: list_services has no note when the list is complete', async () => {
  const { client } = fakeClient(() => [{ id: 'a' }]);
  const r = await listServices.handler(client, {});
  assert.equal(r.content.length, 1);
});

test('services: list_services forwards include=power and rejects unsupported include values', async () => {
  const seen: Array<{ path: string; query: unknown }> = [];
  const client = {
    async get(path: string, query?: unknown) {
      seen.push({ path, query });
      return [{ id: '123', powerStatus: 'running' }];
    },
  } as unknown as RareCloudClient;
  const ok = await listServices.handler(client, { category: 'server', include: 'power' });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(seen, [{ path: '/v1/services', query: { category: 'server', include: 'power' } }]);
  const bad = await listServices.handler(client, { include: 'all' });
  assert.equal(bad.isError, true);
  assert.equal(seen.length, 1, 'invalid include value must not reach the API');
});
