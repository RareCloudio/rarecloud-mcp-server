// The library entry is what the RareCloud API imports to serve MCP remotely.
// These tests run the real MCP handshake over an in-memory transport with an
// injected fetch, so no network is touched.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRareCloudMcpServer, TOOLS } from './lib.js';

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
      return new Response(JSON.stringify({ data: [] }), {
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
    await client.callTool({ name: 'list_services', arguments: {} });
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

test('importing the library does not start stdio', async () => {
  const before = process.stdin.listenerCount('data');
  await import('./lib.js');
  assert.equal(process.stdin.listenerCount('data'), before);
});
