// Unit tests for the tiny HTTP client. We stub the global `fetch` so no
// network is touched: each test installs a fake, asserts on the captured
// request (URL, method, headers, body) and/or the parsed result, then
// restores the original fetch.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RareCloudClient, APIError } from './client.js';
import { SERVER_VERSION } from './version.js';

interface CapturedRequest {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body?: string;
}

interface FakeResponse {
  status?: number;
  body: unknown;
}

// Install a fake global.fetch that records every request and replies with
// `reply` (a fixed envelope, or a function of the captured request).
function stubFetch(reply: FakeResponse | ((req: CapturedRequest) => FakeResponse)) {
  const calls: CapturedRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req: CapturedRequest = {
      url: String(input),
      method: init?.method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body as string | undefined,
    };
    calls.push(req);
    const r = typeof reply === 'function' ? reply(req) : reply;
    return {
      status: r.status ?? 200,
      async text() {
        return JSON.stringify(r.body);
      },
    } as unknown as Response;
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

const ok = (data: unknown): FakeResponse => ({ body: { ok: true, data } });

test('get() joins endpoint + path into the request URL', async () => {
  const stub = stubFetch(ok({ hello: 'world' }));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    const data = await client.get('/v1/volumes');
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].url, 'https://example.com/v1/volumes');
    assert.deepEqual(data, { hello: 'world' });
  } finally {
    stub.restore();
  }
});

test('get() appends and URL-encodes query params, skipping empty ones', async () => {
  const stub = stubFetch(ok([]));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await client.get('/v1/catalog/products', { kind: 'cloud compute', backend: undefined, category: '' });
    // undefined + '' are dropped; the space in the value is percent-encoded.
    assert.equal(stub.calls[0].url, 'https://example.com/v1/catalog/products?kind=cloud+compute');
  } finally {
    stub.restore();
  }
});

test('injects Authorization: Bearer <token> header', async () => {
  const stub = stubFetch(ok({}));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 'svc-123' });
    await client.get('/v1/account');
    assert.equal(stub.calls[0].headers.Authorization, 'Bearer svc-123');
  } finally {
    stub.restore();
  }
});

test('sets a versioned default User-Agent from SERVER_VERSION', async () => {
  const stub = stubFetch(ok({}));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await client.get('/v1/account');
    assert.equal(stub.calls[0].headers['User-Agent'], `rarecloud-mcp/${SERVER_VERSION}`);
  } finally {
    stub.restore();
  }
});

test('honours an explicit userAgent override', async () => {
  const stub = stubFetch(ok({}));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't', userAgent: 'custom/9.9' });
    await client.get('/v1/account');
    assert.equal(stub.calls[0].headers['User-Agent'], 'custom/9.9');
  } finally {
    stub.restore();
  }
});

test('throws APIError carrying the API error code + message', async () => {
  const stub = stubFetch({
    status: 404,
    body: { ok: false, error: { code: 'NOT_FOUND', message: 'volume svc-123 not found' } },
  });
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await assert.rejects(
      () => client.get('/v1/volumes/svc-123'),
      (err: unknown) => {
        assert.ok(err instanceof APIError, 'expected an APIError');
        assert.equal(err.code, 'NOT_FOUND');
        assert.match(err.message, /volume svc-123 not found/);
        return true;
      },
    );
  } finally {
    stub.restore();
  }
});

test('APIError keeps the API error details (field + message pairs) when the envelope carries them', async () => {
  const details = [{ field: 'size', message: 'size_unavailable' }];
  const stub = stubFetch({
    status: 409,
    body: { ok: false, error: { code: 'CONFLICT', message: 'Size l is not available yet.', details } },
  });
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await assert.rejects(
      () => client.post('/v1/sandboxes', { size: 'l' }),
      (err: unknown) => {
        assert.ok(err instanceof APIError, 'expected an APIError');
        assert.equal(err.code, 'CONFLICT');
        assert.equal(err.status, 409);
        assert.deepEqual(err.details, details);
        assert.equal(err.message, '[CONFLICT] Size l is not available yet.', 'details do not change the message');
        return true;
      },
    );
  } finally {
    stub.restore();
  }
});

test('APIError details are undefined when the envelope has none', async () => {
  const stub = stubFetch({ status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'gone' } } });
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await assert.rejects(
      () => client.get('/v1/sandboxes/x'),
      (err: unknown) => err instanceof APIError && err.details === undefined,
    );
  } finally {
    stub.restore();
  }
});

test('put() sends PUT with a JSON body and returns the data envelope', async () => {
  const stub = stubFetch(ok({ id: 'svc-123', name: 'renamed' }));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    const data = await client.put('/v1/volumes/svc-123', { name: 'renamed' });
    const req = stub.calls[0];
    assert.equal(req.url, 'https://example.com/v1/volumes/svc-123');
    assert.equal(req.method, 'PUT');
    assert.equal(req.body, JSON.stringify({ name: 'renamed' }));
    assert.equal(req.headers['Content-Type'], 'application/json');
    assert.deepEqual(data, { id: 'svc-123', name: 'renamed' });
  } finally {
    stub.restore();
  }
});

test('post() accepts an extra-headers overlay without dropping Authorization/User-Agent', async () => {
  const stub = stubFetch(ok({ minted: true }));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await client.post('/v1/registry/docker-credentials/kubernetes', undefined, { headers: { Accept: 'application/json' } });
    const req = stub.calls[0];
    assert.equal(req.headers.Accept, 'application/json');
    assert.equal(req.headers.Authorization, 'Bearer t');
    assert.equal(req.headers['User-Agent'], `rarecloud-mcp/${SERVER_VERSION}`);
    // No body was passed, so no Content-Type is set (matches the plain post()
    // behaviour: this endpoint's real request carries query params, no body).
    assert.equal(req.headers['Content-Type'], undefined);
    assert.equal(req.body, undefined);
  } finally {
    stub.restore();
  }
});

test('post() without a headers overlay behaves exactly as before (no Accept header)', async () => {
  const stub = stubFetch(ok({ id: 'x' }));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await client.post('/v1/volumes', { name: 'v' });
    const req = stub.calls[0];
    assert.equal(req.headers.Accept, undefined);
    assert.equal(req.headers['Content-Type'], 'application/json');
  } finally {
    stub.restore();
  }
});

test('patch() sends PATCH with a JSON body and returns the data envelope', async () => {
  const stub = stubFetch(ok({ id: 'svc-123', auto_renew: false }));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    const data = await client.patch('/v1/domains/svc-123', { auto_renew: false });
    const req = stub.calls[0];
    assert.equal(req.url, 'https://example.com/v1/domains/svc-123');
    assert.equal(req.method, 'PATCH');
    assert.equal(req.body, JSON.stringify({ auto_renew: false }));
    assert.equal(req.headers['Content-Type'], 'application/json');
    assert.deepEqual(data, { id: 'svc-123', auto_renew: false });
  } finally {
    stub.restore();
  }
});

// --- Fix round 1: empty-body responses (a bare 204 from a DELETE route) ----
//
// Bug: do() called JSON.parse on the response text unconditionally. A real
// 204 No Content response (revoke_registry_credential, delete_registry_tag,
// and any future DELETE route with no body) has an EMPTY text body, and
// JSON.parse('') throws, which the old code mapped to a false
// INVALID_RESPONSE error on every successful call. None of the tool tests
// caught this because they fake the client at the RareCloudClient level, so
// this real fetch is never exercised there; these two tests stub global
// fetch with genuine `Response` objects (not the fakeWriteClient/stubFetch
// shape) so do()'s actual resp.ok / resp.status handling is exercised.

function stubRealFetch(response: Response): { restore: () => void } {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => response) as typeof fetch;
  return { restore: () => { globalThis.fetch = original; } };
}

test('delete() treats an empty 204 No Content body as a success, not INVALID_RESPONSE', async () => {
  const stub = stubRealFetch(new Response(null, { status: 204 }));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    const data = await client.delete('/v1/registry/credentials/cred-1');
    assert.deepEqual(data, {});
  } finally {
    stub.restore();
  }
});

test('delete() with an empty body on a NON-2xx status still throws an APIError', async () => {
  const stub = stubRealFetch(new Response(null, { status: 500 }));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await assert.rejects(
      () => client.delete('/v1/registry/credentials/cred-1'),
      (err: unknown) => {
        assert.ok(err instanceof APIError, 'expected an APIError');
        assert.equal(err.code, 'HTTP_500');
        return true;
      },
    );
  } finally {
    stub.restore();
  }
});

test('post() with an empty 2xx body (no Content-Length case) is also a success', async () => {
  const stub = stubRealFetch(new Response(null, { status: 200 }));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    const data = await client.post('/v1/some/action');
    assert.deepEqual(data, {});
  } finally {
    stub.restore();
  }
});

test('client: get exposes the X-Partial-Results header through meta', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ ok: true, data: [] }), {
      headers: { 'X-Partial-Results': 'cloud-vm, cloud-k8s' },
    })) as typeof fetch;
  try {
    const client = new RareCloudClient({ endpoint: 'https://x.test', token: 't' });
    const meta: { partialResults?: string[] } = {};
    await client.get('/v1/services', undefined, meta);
    assert.deepEqual(meta.partialResults, ['cloud-vm', 'cloud-k8s']);
    const none: { partialResults?: string[] } = {};
    globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true, data: [] }))) as typeof fetch;
    await client.get('/v1/services', undefined, none);
    assert.equal(none.partialResults, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

// getText(): the plain-text endpoints (sandbox logs). A 2xx body is returned
// verbatim (never JSON-parsed); a failure still carries the JSON envelope and
// becomes the usual APIError with its HTTP status.
function stubRawFetch(status: number, text: string) {
  const calls: CapturedRequest[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method, headers: (init?.headers ?? {}) as Record<string, string> });
    return { status, headers: new Headers(), async text() { return text; } } as unknown as Response;
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

test('getText() GETs with the bearer token and returns a 2xx body verbatim', async () => {
  const stub = stubRawFetch(200, '{"looks":"like json"}\nline 2\n');
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 'svc-1' });
    const text = await client.getText('/v1/sandboxes/sbx-1/logs?tail=5');
    assert.equal(text, '{"looks":"like json"}\nline 2\n');
    assert.equal(stub.calls[0].url, 'https://example.com/v1/sandboxes/sbx-1/logs?tail=5');
    assert.equal(stub.calls[0].method, 'GET');
    assert.equal(stub.calls[0].headers.Authorization, 'Bearer svc-1');
  } finally {
    stub.restore();
  }
});

test('getText() returns an empty 200 body as an empty string', async () => {
  const stub = stubRawFetch(200, '');
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    assert.equal(await client.getText('/v1/sandboxes/sbx-1/logs'), '');
  } finally {
    stub.restore();
  }
});

test('getText() turns an error envelope into an APIError with code, message and status', async () => {
  const stub = stubRawFetch(503, JSON.stringify({ ok: false, error: { code: 'BACKEND_UNAVAILABLE', message: 'Logs are not available yet.' } }));
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await assert.rejects(client.getText('/v1/sandboxes/sbx-1/logs'), (e: unknown) => {
      assert.ok(e instanceof APIError);
      assert.equal(e.code, 'BACKEND_UNAVAILABLE');
      assert.equal(e.status, 503);
      assert.equal(e.message, '[BACKEND_UNAVAILABLE] Logs are not available yet.');
      return true;
    });
  } finally {
    stub.restore();
  }
});

test('getText() maps a non-JSON error page to INVALID_RESPONSE with the status', async () => {
  const stub = stubRawFetch(502, '<html>bad gateway</html>');
  try {
    const client = new RareCloudClient({ endpoint: 'https://example.com', token: 't' });
    await assert.rejects(client.getText('/v1/x'), (e: unknown) => {
      assert.ok(e instanceof APIError);
      assert.equal(e.code, 'INVALID_RESPONSE');
      assert.equal(e.status, 502);
      return true;
    });
  } finally {
    stub.restore();
  }
});

test('uses the injected fetch for get', async () => {
  const seen: { url: string; init?: RequestInit }[] = [];
  const stub = async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), init });
    return new Response(JSON.stringify({ ok: true, data: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const c = new RareCloudClient({ endpoint: 'http://in-process/api', token: 'rc_oat_x', fetch: stub });
  const data = await c.get('/v1/services');
  assert.deepEqual(data, []);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://in-process/api/v1/services');
  assert.equal((seen[0].init?.headers as Record<string, string>).Authorization, 'Bearer rc_oat_x');
});

test('uses the injected fetch for getText', async () => {
  const seen: string[] = [];
  const stub = async (input: string | URL | Request) => {
    seen.push(String(input));
    return new Response('line1', { status: 200 });
  };
  const c = new RareCloudClient({ endpoint: 'http://in-process/api', token: 'rc_oat_x', fetch: stub });
  assert.equal(await c.getText('/v1/sandboxes/abc/logs'), 'line1');
  assert.deepEqual(seen, ['http://in-process/api/v1/sandboxes/abc/logs']);
});

test('falls back to the global fetch when none is given', async () => {
  const original = globalThis.fetch;
  let called = 0;
  globalThis.fetch = (async () => {
    called++;
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as typeof fetch;
  try {
    await new RareCloudClient({ endpoint: 'http://x', token: 't' }).get('/v1/services');
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(called, 1);
});
