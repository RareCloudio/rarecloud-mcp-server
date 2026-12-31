// Unit tests for the proxy extras: bandwidth usage, the live proxy check, the
// replacement locations, and the mobile auto-rotation read/write + rotate. A
// fake client records method + path + body (no network); we assert the exact
// request each tool makes, closed schemas, read vs write annotations, the
// confirm gate (refusal with NO request), the intervalMinutes bounds on both
// layers, traversal guards and the APIError -> errorResult mapping.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getProxyBandwidth,
  checkProxy,
  listProxyReplacementLocations,
  getProxyAutoRotation,
  getProxyIpSchedule,
} from './proxies.js';
import { setProxyAutoRotation, rotateProxy, setProxyIpSchedule } from './proxies-write.js';
import { APIError, type RareCloudClient, type PostOptions } from '../client.js';
import type { ToolCallResult, ToolDefinition } from './types.js';

type Call = { method: string; path: string; body?: unknown; idempotent: boolean };

function fakeClient(impl: (m: string, p: string) => unknown = () => ({ ok: true })) {
  const calls: Call[] = [];
  const rec = (method: string) => async (path: string, body?: unknown, opts?: PostOptions) => {
    calls.push({ method, path, body, idempotent: Boolean(opts?.idempotent) });
    return impl(method, path);
  };
  const client = {
    get: async (path: string) => {
      calls.push({ method: 'GET', path, idempotent: false });
      return impl('GET', path);
    },
    post: rec('POST'),
    put: rec('PUT'),
    patch: rec('PATCH'),
    delete: async (path: string) => {
      calls.push({ method: 'DELETE', path, idempotent: false });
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

const PX = '5f0c7e2a-3b4d-4e5f-8a9b-0c1d2e3f4a5b';
const READ_ANN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

// ---------------------------------------------------------------------------
// Reads: name, read annotations, closed schema requiring id, exact request.
// ---------------------------------------------------------------------------

const READS: Array<[ToolDefinition, string, string, string]> = [
  [getProxyBandwidth, 'get_proxy_bandwidth', 'GET', `/v1/proxies/${PX}/bandwidth`],
  [checkProxy, 'check_proxy', 'POST', `/v1/proxies/${PX}/check`],
  [listProxyReplacementLocations, 'list_proxy_replacement_locations', 'GET', `/v1/proxies/${PX}/replacements/locations`],
  [getProxyAutoRotation, 'get_proxy_auto_rotation', 'GET', `/v1/proxies/${PX}/auto-rotation`],
  [getProxyIpSchedule, 'get_proxy_ip_schedule', 'GET', `/v1/proxies/${PX}/ip-schedule`],
];

for (const [tool, name, method, path] of READS) {
  test(`proxy extras: ${name} is a read that sends ${method} ${path}`, async () => {
    assert.equal(tool.name, name);
    assert.deepEqual(tool.annotations, READ_ANN);
    assert.deepEqual(tool.inputSchema.required, ['id']);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['id']);
    assert.ok(!tool.description.includes('Safety:'));
    const { client, calls } = fakeClient(() => ({ value: 1 }));
    const result = await tool.handler(client, { id: PX });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, method);
    assert.equal(calls[0].path, path);
    assert.equal(calls[0].idempotent, false);
    assert.deepEqual(JSON.parse(textOf(result)), { value: 1 });
  });

  test(`proxy extras: ${name} rejects a traversal id with no request`, async () => {
    for (const id of ['..', '.', '']) {
      const { client, calls } = fakeClient();
      const result = await tool.handler(client, { id });
      assert.equal(result.isError, true);
      assert.deepEqual(calls, []);
    }
  });

  test(`proxy extras: ${name} maps an APIError to an errorResult`, async () => {
    const { client } = fakeClient(() => {
      throw new APIError({ code: 'INVALID_PARAM', message: 'wrong proxy kind' });
    });
    const result = await tool.handler(client, { id: PX });
    assert.equal(result.isError, true);
    assert.equal(textOf(result), 'Error: [INVALID_PARAM] wrong proxy kind');
  });
}

test('check_proxy: sends no body (the route takes none)', async () => {
  const { client, calls } = fakeClient(() => ({ results: [] }));
  await checkProxy.handler(client, { id: PX });
  assert.equal(calls[0].body, undefined);
});

test('check_proxy: description says plainly it sends traffic through the proxy and refreshes the shown location', () => {
  assert.match(checkProxy.description, /sends a small amount of traffic through each proxy/);
  assert.match(checkProxy.description, /refreshes the location the API shows/);
});

test('check_proxy: rejects unknown input with no request', async () => {
  const { client, calls } = fakeClient();
  const result = await checkProxy.handler(client, { id: PX, extra: 1 });
  assert.equal(result.isError, true);
  assert.deepEqual(calls, []);
});

// ---------------------------------------------------------------------------
// Writes: set_proxy_auto_rotation (PUT) and rotate_proxy (POST), both disruptive.
// ---------------------------------------------------------------------------

const WRITE_ANN = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

test('set_proxy_auto_rotation: closed schema with the 5-1440 bounds, confirm required, services:write, DISRUPTIVE', () => {
  const t = setProxyAutoRotation;
  assert.equal(t.name, 'set_proxy_auto_rotation');
  assert.deepEqual(t.annotations, WRITE_ANN);
  assert.equal(t.inputSchema.additionalProperties, false);
  assert.deepEqual([...(t.inputSchema.required ?? [])].sort(), ['confirm', 'enabled', 'id', 'intervalMinutes']);
  assert.deepEqual(t.inputSchema.properties.intervalMinutes, {
    type: 'integer',
    minimum: 5,
    maximum: 1440,
    description: (t.inputSchema.properties.intervalMinutes as { description: string }).description,
  });
  assert.ok(!('idempotency_key' in t.inputSchema.properties));
  assert.match(t.description, /services:write/);
  assert.match(t.description, /Safety: DISRUPTIVE;/);
});

test('set_proxy_auto_rotation: PUTs {enabled, intervalMinutes} to /v1/proxies/{id}/auto-rotation when confirmed', async () => {
  const { client, calls } = fakeClient(() => ({ enabled: true, intervalMinutes: 30 }));
  const result = await setProxyAutoRotation.handler(client, { id: PX, enabled: true, intervalMinutes: 30, confirm: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'PUT', path: `/v1/proxies/${PX}/auto-rotation`, body: { enabled: true, intervalMinutes: 30 }, idempotent: false },
  ]);
});

test('set_proxy_auto_rotation: refuses with NO request without confirm:true', async () => {
  for (const confirm of [undefined, false]) {
    const { client, calls } = fakeClient();
    const args: Record<string, unknown> = { id: PX, enabled: false, intervalMinutes: 60 };
    if (confirm !== undefined) args.confirm = confirm;
    const result = await setProxyAutoRotation.handler(client, args);
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Error: set_proxy_auto_rotation was NOT executed because it is disruptive/);
    assert.deepEqual(calls, []);
  }
});

test('set_proxy_auto_rotation: rejects intervalMinutes outside 5-1440, a non-integer, or a missing field, with no request', async () => {
  for (const bad of [
    { intervalMinutes: 4, enabled: true },
    { intervalMinutes: 1441, enabled: true },
    { intervalMinutes: 7.5, enabled: true },
    { enabled: true },
    { intervalMinutes: 30 },
  ]) {
    const { client, calls } = fakeClient();
    const result = await setProxyAutoRotation.handler(client, { id: PX, ...bad, confirm: true });
    assert.equal(result.isError, true, JSON.stringify(bad));
    assert.deepEqual(calls, []);
  }
});

test('set_proxy_auto_rotation: accepts the bounds 5 and 1440', async () => {
  for (const intervalMinutes of [5, 1440]) {
    const { client, calls } = fakeClient();
    await setProxyAutoRotation.handler(client, { id: PX, enabled: true, intervalMinutes, confirm: true });
    assert.equal(calls.length, 1);
  }
});

test('rotate_proxy: closed schema, confirm required, no idempotency_key, services:write, DISRUPTIVE', () => {
  const t = rotateProxy;
  assert.equal(t.name, 'rotate_proxy');
  assert.deepEqual(t.annotations, WRITE_ANN);
  assert.equal(t.inputSchema.additionalProperties, false);
  assert.deepEqual([...(t.inputSchema.required ?? [])].sort(), ['confirm', 'id']);
  assert.ok(!('idempotency_key' in t.inputSchema.properties));
  assert.match(t.description, /services:write/);
  assert.match(t.description, /Safety: DISRUPTIVE;/);
});

test('rotate_proxy: POSTs to /v1/proxies/{id}/rotate with no body and no Idempotency-Key when confirmed', async () => {
  const payload = {
    rotated: true,
    previousIp: '198.51.100.10',
    newIp: '198.51.100.42',
    cooldownSeconds: 60,
    nextAllowedAt: '2026-12-31T16:00:00.000Z',
  };
  const { client, calls } = fakeClient(() => payload);
  const result = await rotateProxy.handler(client, { id: PX, confirm: true });
  assert.deepEqual(JSON.parse(textOf(result)), payload);
  assert.deepEqual(calls, [{ method: 'POST', path: `/v1/proxies/${PX}/rotate`, body: undefined, idempotent: false }]);
});

test('rotate_proxy: appends Retry-After seconds on 429 RATE_LIMITED error', async () => {
  const { client } = fakeClient(() => {
    throw new APIError(
      { code: 'RATE_LIMITED', message: 'Cooldown active. Please wait before rotating again.' },
      { status: 429, retryAfterSeconds: 45 },
    );
  });
  const result = await rotateProxy.handler(client, { id: PX, confirm: true });
  assert.equal(result.isError, true);
  assert.equal(
    textOf(result),
    'Error: [RATE_LIMITED] Cooldown active. Please wait before rotating again. Retry after 45s.',
  );
});

test('rotate_proxy: does not append Retry-After suffix on 503 BACKEND_UNAVAILABLE (unconfirmed rotation)', async () => {
  const { client } = fakeClient(() => {
    throw new APIError(
      {
        code: 'BACKEND_UNAVAILABLE',
        message: 'Could not confirm the IP change right now. Check your current IP on a new connection before trying again.',
      },
      { status: 503, retryAfterSeconds: 30 },
    );
  });
  const result = await rotateProxy.handler(client, { id: PX, confirm: true });
  assert.equal(result.isError, true);
  assert.equal(
    textOf(result),
    'Error: [BACKEND_UNAVAILABLE] Could not confirm the IP change right now. Check your current IP on a new connection before trying again.',
  );
});

test('rotate_proxy: refuses with NO request without confirm:true', async () => {
  const { client, calls } = fakeClient();
  const result = await rotateProxy.handler(client, { id: PX });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /^Error: rotate_proxy was NOT executed because it is disruptive/);
  assert.deepEqual(calls, []);
});

test('proxy extras writes: a traversal id is rejected before any request', async () => {
  for (const [tool, extra] of [
    [setProxyAutoRotation, { enabled: true, intervalMinutes: 30 }],
    [rotateProxy, {}],
    [setProxyIpSchedule, { mode: 'managed' }],
  ] as Array<[ToolDefinition, Record<string, unknown>]>) {
    const { client, calls } = fakeClient();
    const result = await tool.handler(client, { id: '..', ...extra, confirm: true });
    assert.equal(result.isError, true, tool.name);
    assert.deepEqual(calls, []);
  }
});

test('proxy extras writes: an APIError maps to an errorResult', async () => {
  const { client } = fakeClient(() => {
    throw new APIError({ code: 'INVALID_PARAM', message: 'mobile only' });
  });
  const result = await rotateProxy.handler(client, { id: PX, confirm: true });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), 'Error: [INVALID_PARAM] mobile only');
});

// ---------------------------------------------------------------------------
// set_proxy_ip_schedule (PUT /v1/proxies/{id}/ip-schedule, disruptive)
// ---------------------------------------------------------------------------

test('set_proxy_ip_schedule: closed schema, confirm required, no idempotency_key, services:write, DISRUPTIVE', () => {
  const t = setProxyIpSchedule;
  assert.equal(t.name, 'set_proxy_ip_schedule');
  assert.deepEqual(t.annotations, WRITE_ANN);
  assert.equal(t.inputSchema.additionalProperties, false);
  assert.deepEqual([...(t.inputSchema.required ?? [])].sort(), ['confirm', 'id', 'mode']);
  assert.ok(!('idempotency_key' in t.inputSchema.properties));
  assert.match(t.description, /services:write/);
  assert.match(t.description, /Safety: DISRUPTIVE;/);
});

test('set_proxy_ip_schedule: refuses with NO request without confirm:true', async () => {
  for (const confirm of [undefined, false]) {
    const { client, calls } = fakeClient();
    const args: Record<string, unknown> = { id: PX, mode: 'managed' };
    if (confirm !== undefined) args.confirm = confirm;
    const result = await setProxyIpSchedule.handler(client, args);
    assert.equal(result.isError, true);
    assert.match(textOf(result), /^Error: set_proxy_ip_schedule was NOT executed because it is disruptive/);
    assert.deepEqual(calls, []);
  }
});

test('set_proxy_ip_schedule: PUTs { mode: "managed" } when confirmed', async () => {
  const { client, calls } = fakeClient(() => ({ mode: 'managed', enabled: false, timeZone: null, batches: [], times: [], lastChange: null, lastChangeBatch: null, nextChange: null, nextChangeBatch: null }));
  const result = await setProxyIpSchedule.handler(client, { id: PX, mode: 'managed', confirm: true });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    { method: 'PUT', path: `/v1/proxies/${PX}/ip-schedule`, body: { mode: 'managed' }, idempotent: false },
  ]);
});

test('set_proxy_ip_schedule: PUTs times schedule with canonicalized IANA timezone, batches, and pause support', async () => {
  const { client, calls } = fakeClient(() => ({ mode: 'times', enabled: false }));
  const result = await setProxyIpSchedule.handler(client, {
    id: PX,
    mode: 'times',
    enabled: false,
    timeZone: 'europe/bucharest',
    batches: [
      { id: 'morning', name: 'Morning' },
      { id: 'night', name: 'Night' },
    ],
    times: [
      { time: '23:45', batch: 'night' },
      { time: '00:15', batch: 'morning' },
    ],
    confirm: true,
  });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, [
    {
      method: 'PUT',
      path: `/v1/proxies/${PX}/ip-schedule`,
      body: {
        mode: 'times',
        enabled: false,
        timeZone: 'Europe/Bucharest',
        batches: [
          { id: 'morning', name: 'Morning' },
          { id: 'night', name: 'Night' },
        ],
        times: [
          { time: '23:45', batch: 'night' },
          { time: '00:15', batch: 'morning' },
        ],
      },
      idempotent: false,
    },
  ]);
});

test('set_proxy_ip_schedule: defaults enabled to true in times mode', async () => {
  const { client, calls } = fakeClient(() => ({ mode: 'times', enabled: true }));
  const result = await setProxyIpSchedule.handler(client, {
    id: PX,
    mode: 'times',
    timeZone: 'UTC',
    batches: [{ id: 'b1', name: 'Batch 1' }],
    times: [{ time: '08:00', batch: 'b1' }],
    confirm: true,
  });
  assert.equal(result.isError, undefined);
  assert.equal((calls[0].body as { enabled: boolean }).enabled, true);
});

test('set_proxy_ip_schedule: rejects invalid timeZone, <30m spacing (incl. midnight wrap), unknown/duplicate batch, >24 times, or extra fields on managed with NO request', async () => {
  const badCases: Array<[Record<string, unknown>, RegExp]> = [
    // extra fields on managed
    [{ mode: 'managed', timeZone: 'UTC' }, /Unrecognized key/i],
    // invalid time zones (offset, abbrev, nonexistent)
    [{ mode: 'times', timeZone: '+02:00', batches: [{ id: 'b1', name: 'B1' }], times: [{ time: '08:00', batch: 'b1' }] }, /Invalid IANA time zone/],
    [{ mode: 'times', timeZone: 'EST', batches: [{ id: 'b1', name: 'B1' }], times: [{ time: '08:00', batch: 'b1' }] }, /Invalid IANA time zone/],
    [{ mode: 'times', timeZone: 'Mars/Olympus', batches: [{ id: 'b1', name: 'B1' }], times: [{ time: '08:00', batch: 'b1' }] }, /Invalid IANA time zone/],
    // <30m same day
    [{ mode: 'times', timeZone: 'UTC', batches: [{ id: 'b1', name: 'B1' }], times: [{ time: '08:00', batch: 'b1' }, { time: '08:29', batch: 'b1' }] }, /at least 30 minutes apart/],
    // <30m across midnight
    [{ mode: 'times', timeZone: 'UTC', batches: [{ id: 'b1', name: 'B1' }], times: [{ time: '23:45', batch: 'b1' }, { time: '00:10', batch: 'b1' }] }, /at least 30 minutes apart/],
    // unknown batch id
    [{ mode: 'times', timeZone: 'UTC', batches: [{ id: 'b1', name: 'B1' }], times: [{ time: '08:00', batch: 'missing' }] }, /must be defined in batches/],
    // duplicate batch id
    [{ mode: 'times', timeZone: 'UTC', batches: [{ id: 'b1', name: 'B1' }, { id: 'b1', name: 'B2' }], times: [{ time: '08:00', batch: 'b1' }] }, /Duplicate batch id/],
    // >24 times
    [
      {
        mode: 'times',
        timeZone: 'UTC',
        batches: [{ id: 'b1', name: 'B1' }],
        times: Array.from({ length: 25 }, (_, i) => ({ time: `${String(i % 24).padStart(2, '0')}:00`, batch: 'b1' })),
      },
      /24/,
    ],
    // invalid time format
    [{ mode: 'times', timeZone: 'UTC', batches: [{ id: 'b1', name: 'B1' }], times: [{ time: '8:00', batch: 'b1' }] }, /HH:MM/],
  ];
  for (const [bad, pattern] of badCases) {
    const { client, calls } = fakeClient();
    const result = await setProxyIpSchedule.handler(client, { id: PX, ...bad, confirm: true });
    assert.equal(result.isError, true, `expected rejection for ${JSON.stringify(bad)}`);
    assert.match(textOf(result), pattern, `error message for ${JSON.stringify(bad)}`);
    assert.deepEqual(calls, []);
  }
});
