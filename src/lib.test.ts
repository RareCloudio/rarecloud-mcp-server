// The library entry is what the RareCloud API imports to serve MCP remotely.
// These tests run the real MCP handshake over an in-memory transport with an
// injected fetch, so no network is touched.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRareCloudMcpServer, TOOLS, SERVER_INSTRUCTIONS } from './lib.js';

interface Seen {
  url: string;
  method: string;
  headers: Headers;
}

async function connect(): Promise<{ client: Client; calls: Seen[] }> {
  const calls: Seen[] = [];
  const server = createRareCloudMcpServer({
    endpoint: 'http://in-process/api',
    token: 'rc_oat_test',
    userAgent: 'rarecloud-mcp-remote/test',
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
      });
      return new Response(JSON.stringify({ ok: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, calls };
}

test('lists the same tools as the stdio entry', async () => {
  const { client } = await connect();
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 229);
    assert.deepEqual(
      tools.map((t) => t.name),
      TOOLS.map((t) => t.name),
    );
  } finally {
    await client.close();
  }
});

test('calls the API through the injected fetch with the given token', async () => {
  const { client, calls } = await connect();
  try {
    const result = await client.callTool({ name: 'list_services', arguments: {} });
    assert.ok(!result.isError);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'http://in-process/api/v1/services');
    assert.equal(calls[0].headers.get('authorization'), 'Bearer rc_oat_test');
    assert.equal(calls[0].headers.get('user-agent'), 'rarecloud-mcp-remote/test');
  } finally {
    await client.close();
  }
});

test('a gated tool without confirm makes no request', async () => {
  const { client, calls } = await connect();
  try {
    const result = await client.callTool({ name: 'delete_volume', arguments: { id: 'v1' } });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /was NOT executed/);
    assert.equal(calls.length, 0);
  } finally {
    await client.close();
  }
});

test('an unknown tool is reported as an error', async () => {
  const { client, calls } = await connect();
  try {
    const result = await client.callTool({ name: 'no_such_tool', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /Unknown tool: no_such_tool/);
    assert.equal(calls.length, 0);
  } finally {
    await client.close();
  }
});

// Importing the library must never start the stdio transport. A child process
// is the only honest check: in this process the module is already cached.
// spawnSync closes stdin, so a stdio child would also exit; the stderr "ready"
// line is what detects a started stdio server.
function importInChild(file: string) {
  const abs = fileURLToPath(new URL(file, import.meta.url));
  return spawnSync(
    process.execPath,
    ['--import', 'tsx/esm', '--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(abs).href)})`],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, RARECLOUD_API_TOKEN: 'rc_pat_test' },
      timeout: 15000,
      encoding: 'utf8',
    },
  );
}

test('importing the library does not start stdio', () => {
  const r = importInChild('./lib.ts');
  assert.equal(r.status, 0, `child did not exit cleanly (status ${r.status}, signal ${r.signal})`);
  assert.doesNotMatch(r.stderr, /ready/);
});

test('instructions: override is served, default is SERVER_INSTRUCTIONS', async () => {
  for (const override of ['custom instructions', undefined]) {
    const server = createRareCloudMcpServer({
      endpoint: 'http://in-process/api',
      token: 'rc_oat_test',
      instructions: override,
      fetch: async () => new Response('{}'),
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try {
      assert.equal(client.getInstructions(), override ?? SERVER_INSTRUCTIONS);
    } finally {
      await client.close();
    }
  }
});

test('a trailing slash on the endpoint does not double the slash', async () => {
  const urls: string[] = [];
  const server = createRareCloudMcpServer({
    endpoint: 'http://in-process/api/',
    token: 'rc_oat_test',
    fetch: async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ok: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  try {
    await client.callTool({ name: 'list_services', arguments: {} });
    assert.equal(urls.length, 1);
    assert.doesNotMatch(urls[0].replace('http://', ''), /\/\//);
  } finally {
    await client.close();
  }
});

test('two servers built at once are isolated by token', async () => {
  const seen: Record<'a' | 'b', string[]> = { a: [], b: [] };
  const build = async (id: 'a' | 'b') => {
    const server = createRareCloudMcpServer({
      endpoint: 'http://in-process/api',
      token: `rc_oat_${id}`,
      fetch: async (_input, init) => {
        seen[id].push(new Headers(init?.headers).get('authorization') ?? '');
        return new Response(JSON.stringify({ ok: true, data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const client = new Client({ name: `c-${id}`, version: '0.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    return client;
  };
  const [ca, cb] = await Promise.all([build('a'), build('b')]);
  try {
    await Promise.all([
      ca.callTool({ name: 'list_services', arguments: {} }),
      cb.callTool({ name: 'list_services', arguments: {} }),
    ]);
    assert.deepEqual(seen.a, ['Bearer rc_oat_a']);
    assert.deepEqual(seen.b, ['Bearer rc_oat_b']);
  } finally {
    await ca.close();
    await cb.close();
  }
});
