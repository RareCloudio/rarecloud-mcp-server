// Credentials never reach the model in `link` and `file` mode. Every tool that
// returns one runs here through the real MCP server against a mocked API whose
// answers hold planted values; nothing planted may appear in any content block.
//
// The home directory is a temporary one, and no request leaves the process.

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRareCloudMcpServer, TOOLS, type CreateServerOptions } from '../src/lib.js';

type Mode = 'inline' | 'link' | 'file';

const LINK = 'https://console.example.com/some/page';
const ONE_TIME = 'https://console.example.com/secret/#one-time-token';
const HEADER = 'x-rarecloud-secret-delivery';

// --- a private home directory for every test ---------------------------------

let home: string;
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'rc-secret-delivery-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  assert.equal(homedir(), home, 'the tests must never write to the real home directory');
});

afterEach(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(home, { recursive: true, force: true });
});

const secretDir = () => join(home, '.rarecloud', 'secrets');

async function savedFiles(): Promise<string[]> {
  try {
    return (await readdir(secretDir())).map((f) => join(secretDir(), f));
  } catch {
    return [];
  }
}

// --- the mocked API ------------------------------------------------------------

interface Seen {
  method: string;
  path: string;
  headers: Headers;
}

interface Reply {
  status?: number;
  headers?: Record<string, string>;
  /** The envelope's data, or `raw` for a body sent as it is. */
  data?: unknown;
  raw?: string;
  /** Extra envelope keys next to data. */
  envelope?: Record<string, unknown>;
}

function response(r: Reply): Response {
  const body = r.raw ?? JSON.stringify({ ok: true, data: r.data, ...r.envelope });
  return new Response(body, { status: r.status ?? 200, headers: r.headers });
}

async function connect(
  secretDelivery: Mode | undefined,
  api: (req: Seen, nth: number) => Reply | Promise<Reply>,
): Promise<{ calls: Seen[]; call: (name: string, args: Record<string, unknown>) => Promise<ToolAnswer>; close: () => Promise<void> }> {
  const calls: Seen[] = [];
  const opts: CreateServerOptions = {
    endpoint: 'http://in-process/api',
    token: 'rc_pat_test',
    fetch: async (input, init) => {
      const seen = {
        method: init?.method ?? 'GET',
        path: String(input).replace('http://in-process/api', ''),
        headers: new Headers(init?.headers),
      };
      calls.push(seen);
      return response(await api(seen, calls.length));
    },
  };
  if (secretDelivery !== undefined) opts.secretDelivery = secretDelivery;
  const server = createRareCloudMcpServer(opts);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  return {
    calls,
    call: async (name, args) => answerOf(await client.callTool({ name, arguments: args })),
    close: () => client.close(),
  };
}

interface ToolAnswer {
  isError: boolean;
  /** Every content block, serialized: what the model can see. */
  all: string;
  texts: string[];
}

function answerOf(result: unknown): ToolAnswer {
  const r = result as { isError?: boolean; content: Array<{ type: string; text?: string }> };
  return { isError: r.isError === true, all: JSON.stringify(r), texts: r.content.map((c) => c.text ?? '') };
}

/** Runs one tool call against a fresh server and closes it. */
async function run(
  mode: Mode | undefined,
  name: string,
  args: Record<string, unknown>,
  api: (req: Seen, nth: number) => Reply | Promise<Reply>,
): Promise<{ answer: ToolAnswer; calls: Seen[] }> {
  const { calls, call, close } = await connect(mode, api);
  try {
    return { answer: await call(name, args), calls };
  } finally {
    await close();
  }
}

// --- the tools, each with an answer that holds planted values ----------------

const b64 = (s: string) => Buffer.from(s).toString('base64');
const yaml = (secret: string) => `apiVersion: v1\nkind: Config\nusers:\n- name: u\n  user:\n    token: ${secret}\n`;
const REGISTRY_SECRET = 'PLANTED-registry-robot';
const MANIFEST = `apiVersion: v1\nkind: Secret\ndata:\n  .dockerconfigjson: ${b64(`{"auth":"${b64(`h+n:${REGISTRY_SECRET}`)}"}`)}\n`;
const VPN = '[Interface]\nPrivateKey = PLANTED-vpn-key\n';

interface Case {
  args: Record<string, unknown>;
  /** The API's ordinary (inline) answer. */
  data?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  /** The declared fields, as the API declares them for the route. */
  fields: string[];
  planted: string[];
  kind: string;
  ext: string;
  /** Names the resource in the file name. */
  resource: string;
  /** The exact file, or a check on it. */
  file: string | ((content: string) => void);
  /** Values that are not secret and must stay visible, ids above all. */
  visible: string[];
  /** The credential exists only in this answer: the API sends a one-time link. */
  once?: boolean;
  /** What a next step must name. */
  next: RegExp;
}

const holdsJson = (planted: string[], visible: string[]) => (content: string) => {
  JSON.parse(content);
  for (const v of [...planted, ...visible]) assert.ok(content.includes(v), `the file must hold ${v}`);
};

const fiftyProxies = Array.from({ length: 50 }, (_, i) => ({
  ip: `203.0.113.${i + 1}`,
  port: 8000 + i,
  username: `user${i}`,
  password: `PLANTED-proxy-${i}-end`,
  rotationUrl: `https://rotate.example.com/PLANTED-rotate-${i}-end`,
  statusUrl: `https://rotate.example.com/status/PLANTED-status-${i}-end`,
}));
const fiftyPlanted = fiftyProxies.flatMap((p) => [
  p.password, `PLANTED-rotate-${p.port - 8000}-end`, `PLANTED-status-${p.port - 8000}-end`,
]);

const DEPLOY_FIELDS = ['consolePassword', 'appPassword', 'serverPassword'];
const LISTING = [{ sku: 'plan-a', apps: [{ name: 'some-app' }] }];

const CASES: Record<string, Case | Record<string, Case>> = {
  get_cluster_kubeconfig: {
    args: { service_id: 'k8s-1' },
    data: { kubeconfig: yaml('PLANTED-short-token'), expiresAt: '2030-01-01T00:00:00Z' },
    fields: ['kubeconfig'], planted: ['PLANTED-short-token'],
    kind: 'kubeconfig', ext: '.yaml', resource: 'k8s-1', file: yaml('PLANTED-short-token'),
    visible: ['k8s-1', '2030-01-01T00:00:00Z'], next: /kubeconfig/,
  },
  download_cluster_kubeconfig: {
    args: { service_id: 'k8s-1', credential_id: 'cred-1' },
    data: { id: 'cred-1', name: 'ci', kubeconfig: yaml('PLANTED-long-token') },
    fields: ['kubeconfig'], planted: ['PLANTED-long-token'],
    kind: 'kubeconfig', ext: '.yaml', resource: 'cred-1', file: yaml('PLANTED-long-token'),
    visible: ['k8s-1', 'cred-1'], next: /kubeconfig/,
  },
  create_cluster_kubeconfig: {
    args: { service_id: 'k8s-1', name: 'ci', role: 'view', confirm: true },
    data: { id: 'cred-2', name: 'ci', role: 'view', kubeconfig: yaml('PLANTED-new-token') },
    fields: ['kubeconfig'], planted: ['PLANTED-new-token'],
    kind: 'kubeconfig', ext: '.yaml', resource: 'k8s-1', file: yaml('PLANTED-new-token'),
    visible: ['k8s-1', 'cred-2'], next: /download_cluster_kubeconfig/,
  },
  get_proxy_list: {
    args: { id: 'px-1' },
    data: { proxies: fiftyProxies },
    fields: ['proxies[].password', 'proxies[].rotationUrl', 'proxies[].statusUrl'], planted: fiftyPlanted,
    kind: 'proxy-list', ext: '.json', resource: 'px-1', file: holdsJson(fiftyPlanted, ['203.0.113.50', 'user49']),
    visible: ['px-1', '203.0.113.50', 'user49'], next: /get_proxy_list/,
  },
  get_proxy_request_list: {
    args: { id: 'px-1', request_id: '7' },
    data: { proxies: [{ ip: '203.0.113.9', port: 9000, username: 'u9', password: 'PLANTED-gb-pass' }] },
    fields: ['proxies[].password'], planted: ['PLANTED-gb-pass'],
    kind: 'proxy-list', ext: '.json', resource: 'px-1', file: holdsJson(['PLANTED-gb-pass'], ['203.0.113.9', 'u9']),
    visible: ['px-1', '"request_id":"7"', '203.0.113.9'], next: /get_proxy_list/,
  },
  get_proxy_auth: {
    args: { id: 'px-1' },
    data: { method: 'password', credentials: { username: 'u1', password: 'PLANTED-auth-pass' }, whitelistedIps: [], yourIp: '198.51.100.7' },
    fields: ['credentials.password', 'password'], planted: ['PLANTED-auth-pass'],
    kind: 'proxy-credentials', ext: '.txt', resource: 'px-1', file: 'PLANTED-auth-pass',
    visible: ['px-1', 'u1', '198.51.100.7'], next: /get_proxy_auth/,
  },
  get_residential_global_credentials: {
    args: { id: 'px-1' },
    data: { host: 'gw.example.com', port: 7000, username: 'u1', password: 'PLANTED-gateway-pass' },
    fields: ['credentials.password', 'password'], planted: ['PLANTED-gateway-pass'],
    kind: 'proxy-credentials', ext: '.txt', resource: 'px-1', file: 'PLANTED-gateway-pass',
    visible: ['px-1', 'gw.example.com', 'u1'], next: /console/,
  },
  regenerate_proxy_credentials: {
    args: { id: 'px-1', confirm: true },
    data: { username: 'u2', password: 'PLANTED-regenerated' },
    fields: ['credentials.password', 'password'], planted: ['PLANTED-regenerated'],
    kind: 'proxy-credentials', ext: '.txt', resource: 'px-1', file: 'PLANTED-regenerated',
    visible: ['px-1', 'u2'], next: /get_proxy_auth/,
  },
  order_proxy: {
    args: { kind: 'residential-isp', ips: 3, cycle: 'month', locationId: '1', protocol: 'http', authType: 'password', confirm: true },
    data: { service: { id: 'px-9' }, invoiceId: 12, paid: true, proxies: fiftyProxies.slice(0, 3).map(({ rotationUrl: _r, statusUrl: _s, ...p }) => p) },
    fields: ['proxies[].password'], planted: fiftyProxies.slice(0, 3).map((p) => p.password),
    kind: 'proxy-list', ext: '.json', resource: 'px-9', file: holdsJson(fiftyProxies.slice(0, 3).map((p) => p.password), ['203.0.113.3']),
    visible: ['px-9', '203.0.113.3'], next: /get_proxy_list/,
  },
  get_proxy_vpn_config: {
    args: { id: 'px-1' },
    raw: VPN, headers: { 'content-disposition': 'attachment; filename="client.conf"' },
    fields: [''], planted: ['PLANTED-vpn-key'],
    kind: 'vpn-config', ext: '.conf', resource: 'px-1', file: VPN,
    visible: ['px-1'], next: /get_proxy_vpn_config/,
  },
  list_account_emails: {
    args: { id: '5' },
    data: { id: 5, date: '2030-01-01', subject: 'Your new server', html: '<p>Password: PLANTED-mail-pass</p>' },
    fields: ['html'], planted: ['PLANTED-mail-pass'],
    kind: 'email', ext: '.html', resource: '5', file: '<p>Password: PLANTED-mail-pass</p>',
    visible: ['Your new server', '2030-01-01'], next: /Emails page/,
  },
  create_object_storage_key: {
    args: { name: 'ci', buckets: '*', access: 'read', confirm: true },
    data: { id: 'key-1', name: 'ci', accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'PLANTED-s3-secret' },
    fields: ['secretAccessKey'], planted: ['PLANTED-s3-secret'],
    kind: 's3-key', ext: '.env', resource: 'key-1', once: true,
    file: 'AWS_ACCESS_KEY_ID=AKIAEXAMPLE\nAWS_SECRET_ACCESS_KEY=PLANTED-s3-secret\n',
    visible: ['key-1', 'AKIAEXAMPLE'], next: /create_object_storage_key/,
  },
  create_registry_credential: {
    args: { name: 'ci', scope: 'pull', confirm: true },
    data: { id: 'rc-1', name: 'ci', username: 'h+ci', secret: REGISTRY_SECRET },
    fields: ['secret'], planted: [REGISTRY_SECRET],
    kind: 'registry-credential', ext: '.txt', resource: 'rc-1', once: true, file: REGISTRY_SECRET,
    visible: ['rc-1', 'h+ci'], next: /create_registry_credential/,
  },
  create_registry_kubernetes_manifest: {
    args: { confirm: true },
    data: { credential: { id: 'rc-2', username: 'h+n' }, manifest: MANIFEST, secret: REGISTRY_SECRET },
    fields: ['manifest', 'secret'], planted: [REGISTRY_SECRET],
    kind: 'registry-manifest', ext: '.yaml', resource: 'rc-2', once: true, file: MANIFEST,
    visible: ['rc-2', 'h+n'], next: /create_registry_kubernetes_manifest/,
  },
  deploy_service: {
    'cloud VM': {
      args: { category: 'cloud-vm', productId: 'plan-a', confirm: true },
      data: { serviceId: 'vm-1', status: 'provisioning', consolePassword: 'PLANTED-console-pass' },
      fields: DEPLOY_FIELDS, planted: ['PLANTED-console-pass'],
      kind: 'vm-password', ext: '.txt', resource: 'vm-1', once: true, file: 'PLANTED-console-pass',
      visible: ['vm-1'], next: /console/,
    },
    'Windows VPS': {
      args: { category: 'server', productId: 'plan-a', confirm: true },
      data: { serviceId: '99', serverPassword: 'PLANTED-windows-pass', warning: 'built before the password was confirmed' },
      fields: DEPLOY_FIELDS, planted: ['PLANTED-windows-pass'],
      kind: 'server-password', ext: '.txt', resource: '99', once: true, file: 'PLANTED-windows-pass',
      visible: ['"99"', 'built before the password was confirmed'], next: /console/,
    },
    'one-click app': {
      args: { category: 'server', productId: 'plan-a', app: 'some-app', confirm: true },
      data: { serviceId: '98', appUrl: 'https://app.example.com', appLogin: 'admin', appPassword: 'PLANTED-app-pass' },
      fields: DEPLOY_FIELDS, planted: ['PLANTED-app-pass'],
      kind: 'app-password', ext: '.txt', resource: '98', once: true, file: 'PLANTED-app-pass',
      visible: ['98', 'https://app.example.com', 'first password of the app login'], next: /console/,
    },
  },
  reinstall_service: {
    args: { service_id: 'vm-1', imageId: 'some-image', confirm: true },
    data: { ok: true, action: 'reinstall', consolePassword: 'PLANTED-reinstall-pass' },
    fields: ['consolePassword'], planted: ['PLANTED-reinstall-pass'],
    kind: 'vm-password', ext: '.txt', resource: 'vm-1', once: true, file: 'PLANTED-reinstall-pass',
    visible: ['vm-1'], next: /console/,
  },
};

const isCase = (c: Case | Record<string, Case>): c is Case => Array.isArray((c as Case).fields);
const ALL: Array<{ title: string; name: string; c: Case }> = Object.entries(CASES).flatMap(([name, c]) =>
  isCase(c) ? [{ title: name, name, c }] : Object.entries(c).map(([what, one]) => ({ title: `${name} (${what})`, name, c: one })),
);

/** The planted value in any form it could travel in. */
function forms(value: string): string[] {
  const out = [value];
  for (const pad of ['', 'x', 'xx']) {
    // The base64 of a value inside a longer text, at each of the three alignments.
    const enc = b64(pad + value).replace(/=+$/, '');
    out.push(enc.slice(pad === '' ? 0 : 4, -2));
  }
  return out;
}

function assertNothingPlanted(answer: ToolAnswer, planted: string[]) {
  assert.ok(!answer.all.includes('PLANTED'), `a planted value is visible: ${answer.all}`);
  for (const p of planted) {
    for (const f of forms(p)) assert.ok(!answer.all.includes(f), `${p} is visible as ${f}`);
  }
  if (planted.includes(REGISTRY_SECRET)) assert.ok(!answer.all.includes('dockerconfigjson'), 'the manifest is visible');
}

const SECRET_KEYS = new Set([
  'kubeconfig', 'password', 'rotationUrl', 'statusUrl', 'html', 'secretAccessKey', 'secret', 'manifest',
  'consolePassword', 'appPassword', 'serverPassword',
]);

function nulled(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(nulled);
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEYS.has(k) ? null : nulled(x)]));
}

/** What the API answers when it honours the link header. */
function linkReply(c: Case, entry: Record<string, unknown> = {}): Reply {
  const where = c.once ? { oneTimeUrl: ONE_TIME, expiresAt: '2030-01-02T00:00:00Z', nextStep: 'API-NEXT-STEP' } : { url: LINK };
  const data = c.raw === undefined ? (nulled(c.data) as object) : {};
  return { data: { ...data, secretDelivery: [{ kind: c.kind, label: 'Some label', fields: c.fields, ...where, ...entry }] } };
}

const inlineReply = (c: Case): Reply => (c.raw === undefined ? { data: c.data } : { raw: c.raw, headers: c.headers });

/** Answers the plan card read that an app order makes first; everything else goes to `reply`. */
const api = (reply: () => Reply) => (req: Seen) => (req.path === '/v1/catalog/listings/server' ? { data: LISTING } : reply());

const jsonOf = (a: ToolAnswer): Record<string, unknown> => {
  const block = a.texts.find((t) => t.startsWith('{'));
  assert.ok(block, `no JSON block in ${a.all}`);
  return JSON.parse(block) as Record<string, unknown>;
};
type Entry = { kind: string; label: string; fields: string[]; savedTo?: string; url?: string; oneTimeUrl?: string; unavailable?: true; nextStep?: string };
const entriesOf = (a: ToolAnswer): Entry[] => jsonOf(a).secretDelivery as Entry[];

const assertVisible = (a: ToolAnswer, c: Case) => {
  const text = `${JSON.stringify(jsonOf(a))}\n${a.texts.join('\n')}`;
  for (const v of c.visible) assert.ok(text.includes(v), `${v} is missing from ${text}`);
};

// --- which tools --------------------------------------------------------------

test('every tool marked as returning a credential declares its fields and has a case here', () => {
  const declared = TOOLS.filter((t) => t.secretFields !== undefined || /SECURITY: the result contains/.test(t.description));
  assert.deepEqual(declared.map((t) => t.name).sort(), Object.keys(CASES).sort());
  for (const { name, c } of ALL) {
    assert.deepEqual(TOOLS.find((t) => t.name === name)!.secretFields, c.fields, name);
  }
});

test('tools/list does not carry the declaration to the client', async () => {
  const server = createRareCloudMcpServer({ endpoint: 'http://in-process/api', token: 't', fetch: async () => response({ data: {} }) });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  try {
    assert.ok(!JSON.stringify(await client.listTools()).includes('secretFields'));
  } finally {
    await client.close();
  }
});

// --- file mode ------------------------------------------------------------------

for (const { title, name, c } of ALL) {
  test(`file: ${title} saves the credential to one file and shows only its path`, async () => {
    const { answer, calls } = await run('file', name, c.args, api(() => inlineReply(c)));
    assert.equal(answer.isError, false, answer.all);
    assertNothingPlanted(answer, c.planted);
    assertVisible(answer, c);

    const files = await savedFiles();
    assert.equal(files.length, 1, 'one file per tool call');
    const [path] = files;
    assert.equal(extname(path), c.ext);
    assert.ok(path.startsWith(join(secretDir(), `${c.kind}-${c.resource}-`)), path);
    const content = await readFile(path, 'utf8');
    if (typeof c.file === 'string') assert.equal(content, c.file);
    else c.file(content);

    const entries = entriesOf(answer);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, c.kind);
    assert.equal(entries[0].savedTo, path);
    assert.ok(entries[0].label.length > 0);
    assert.ok(entries[0].fields.length > 0 && entries[0].fields.every((f) => c.fields.includes(f)));
    assert.ok(answer.texts.some((t) => t.includes(`Saved to ${path}. Use the path; do not print the file.`)), answer.all);
    assert.equal(answer.texts.some((t) => t.includes('kubectl --kubeconfig=') && t.includes(path)), c.kind === 'kubeconfig');
    for (const seen of calls) assert.equal(seen.headers.get(HEADER), null, 'file mode reads the value from the API');
  });
}

// --- link mode ------------------------------------------------------------------

for (const { title, name, c } of ALL) {
  test(`link: ${title} passes on the console link the API returned`, async () => {
    const { answer, calls } = await run('link', name, c.args, api(() => linkReply(c)));
    assert.equal(answer.isError, false, answer.all);
    assertNothingPlanted(answer, c.planted);
    assertVisible(answer, c);
    const link = c.once ? ONE_TIME : LINK;
    assert.equal(entriesOf(answer)[0][c.once ? 'oneTimeUrl' : 'url'], link);
    assert.ok(answer.texts.some((t) => !t.startsWith('{') && t.includes(link)), 'the note names the link');
    assert.ok(!/secret above|shown ONLY|give it to the user now/.test(answer.all), answer.all);
    for (const seen of calls) assert.equal(seen.headers.get(HEADER), 'link', seen.path);
    assert.deepEqual(await savedFiles(), []);
  });

  test(`link: ${title} shows nothing when the API ignored the header`, async () => {
    const { answer } = await run('link', name, c.args, api(() => inlineReply(c)));
    assert.equal(answer.isError, false, answer.all);
    assertNothingPlanted(answer, c.planted);
    assertVisible(answer, c);
    const [entry] = entriesOf(answer);
    assert.equal(entry.unavailable, true);
    assert.match(entry.nextStep ?? '', c.next);
    assert.deepEqual(await savedFiles(), []);
  });
}

test('link: a value the API sent next to its own link is still taken out', async () => {
  const c = CASES.create_object_storage_key as Case;
  const reply = linkReply(c);
  (reply.data as Record<string, unknown>).secretAccessKey = 'PLANTED-s3-secret';
  const { answer } = await run('link', 'create_object_storage_key', c.args, () => reply);
  assertNothingPlanted(answer, c.planted);
  assert.equal(entriesOf(answer)[0].oneTimeUrl, ONE_TIME);
});

test('link: the header goes on every request, also from a tool that declares no secret', async () => {
  const { calls } = await run('link', 'list_services', {}, () => ({ data: [] }));
  assert.equal(calls[0].headers.get(HEADER), 'link');
});

// An OAuth token always gets links, whatever this server asked for.
for (const mode of ['file', 'inline'] as const) {
  test(`${mode}: links from an API that forces them are passed on, and no file is written`, async () => {
    for (const { name, c } of ALL) {
      const { answer } = await run(mode, name, c.args, api(() => linkReply(c)));
      assert.equal(answer.isError, false, answer.all);
      assert.equal(entriesOf(answer)[0][c.once ? 'oneTimeUrl' : 'url'], c.once ? ONE_TIME : LINK, name);
      assertVisible(answer, c);
    }
    assert.deepEqual(await savedFiles(), []);
  });
}

// --- inline mode: 0.12.0 --------------------------------------------------------

for (const mode of ['inline', undefined] as const) {
  test(`${mode ?? 'no secretDelivery option'}: values are in the result, no header is sent and no file is written`, async () => {
    for (const { title, name, c } of ALL) {
      const { answer, calls } = await run(mode, name, c.args, api(() => inlineReply(c)));
      assert.equal(answer.isError, false, answer.all);
      for (const p of c.planted) assert.ok(answer.all.includes(p), `${title}: ${p}`);
      assert.ok(!answer.all.includes('secretDelivery'), title);
      for (const seen of calls) assert.equal(seen.headers.get(HEADER), null, title);
    }
    assert.deepEqual(await savedFiles(), []);
    assert.deepEqual(await readdir(home), []);
  });
}

// A new field in the API must not reach the chat because no tool here knows it yet.
for (const mode of ['file', 'link'] as const) {
  test(`${mode}: a credential that no tool declares is withheld by its field name`, async () => {
    const read = await run(mode, 'get_account', {}, () => ({ data: { email: 'a@example.com', nested: [{ token: 'PLANTED-1' }] } }));
    assertNothingPlanted(read.answer, ['PLANTED-1']);
    assert.match(read.answer.all, /a@example\.com/);
    const [entry] = entriesOf(read.answer);
    assert.deepEqual(entry.fields, ['nested[].token']);
    if (mode === 'file') assert.match(await readFile(entry.savedTo!, 'utf8'), /PLANTED-1/);
    else assert.equal(entry.unavailable, true);

    const c = CASES.create_object_storage_key as Case;
    const created = await run(mode, 'create_object_storage_key', c.args, () => ({
      data: { ...(c.data as object), password: 'PLANTED-2' },
    }));
    assertNothingPlanted(created.answer, [...c.planted, 'PLANTED-2']);
    if (mode === 'file') {
      const saved = await readFile(entriesOf(created.answer)[0].savedTo!, 'utf8');
      for (const value of [...c.planted, 'PLANTED-2']) assert.ok(saved.includes(value), value);
    }
  });

  test(`${mode}: a list keeps its rows when one holds a credential no tool declares`, async () => {
    const { answer } = await run(mode, 'list_account_ssh_keys', {}, () => ({ data: [{ id: 'k1', secret: 'PLANTED' }, { id: 'k2' }] }));
    assertNothingPlanted(answer, []);
    assert.match(answer.all, /k1/);
    assert.match(answer.all, /k2/);
  });
}

test('an unknown secretDelivery value is refused when the server is made', () => {
  assert.throws(
    () => createRareCloudMcpServer({ endpoint: 'http://x', token: 't', secretDelivery: 'files' as unknown as 'file' }),
    /secretDelivery/,
  );
});

// --- answers with nothing to hide ----------------------------------------------

for (const mode of ['link', 'file'] as const) {
  test(`${mode}: an answer without a credential stays as it is`, async () => {
    const cases: Array<[string, Record<string, unknown>, unknown]> = [
      ['list_account_emails', {}, { total: 1, emails: [{ id: 5, date: '2030-01-01', subject: 'Hello' }] }],
      ['get_proxy_auth', { id: 'px-1' }, { method: 'ip', credentials: null, whitelistedIps: ['198.51.100.7'], yourIp: '198.51.100.7' }],
      ['deploy_service', { category: 'cloud-vm', productId: 'plan-a', rootPassword: 'x', confirm: true }, { serviceId: 'vm-1' }],
      ['reinstall_service', { service_id: 'vm-1', imageId: 'i', confirm: true }, { ok: true, action: 'reinstall' }],
      ['get_proxy_list', { id: 'px-1' }, { proxies: [] }],
    ];
    for (const [name, args, data] of cases) {
      const { answer } = await run(mode, name, args, () => ({ data }));
      assert.equal(answer.isError, false, answer.all);
      assert.deepEqual(answer.texts, [JSON.stringify(data, null, 2)], name);
    }
    assert.deepEqual(await savedFiles(), []);
  });

  test(`${mode}: a kubeconfig answer with no kubeconfig at all is still an error`, async () => {
    const { answer } = await run(mode, 'get_cluster_kubeconfig', { service_id: 'k8s-1' }, () => ({ data: {} }));
    assert.equal(answer.isError, true);
    assert.match(answer.all, /API returned no kubeconfig/);
  });

  test(`${mode}: a sandbox log that looks like an envelope comes back as it is`, async () => {
    const log = '{"ok":true,"data":{"kubeconfig":"from the log","password":"p"}}';
    const { answer } = await run(mode, 'get_sandbox_logs', { id: 'sb-1' }, () => ({ raw: log }));
    assert.deepEqual(answer.texts, [log]);
  });

  // An answer in a shape nobody expects is withheld, never quoted.
  test(`${mode}: a declared field in an unexpected shape, or a body that is no envelope, shows nothing`, async () => {
    const shapes: Array<[string, Record<string, unknown>, Reply]> = [
      ['get_cluster_kubeconfig', { service_id: 'k' }, { raw: yaml('PLANTED-token') }],
      ['get_cluster_kubeconfig', { service_id: 'k' }, { raw: '{"ok":true,"data":{"kubeconfig":"PLANTED-tok' }],
      ['get_cluster_kubeconfig', { service_id: 'k' }, { status: 502, raw: '<html>PLANTED</html>' }],
      ['get_cluster_kubeconfig', { service_id: 'k' }, { data: { kubeconfig: { users: ['PLANTED-token'] } } }],
      ['get_cluster_kubeconfig', { service_id: 'k' }, { data: 'PLANTED-token' }],
      ['get_cluster_kubeconfig', { service_id: 'k' }, { data: [{ kubeconfig: 'PLANTED-token' }] }],
      ['get_proxy_auth', { id: 'p' }, { data: { credentials: 'u:PLANTED' } }],
      ['get_proxy_auth', { id: 'p' }, { data: { credentials: [{ password: 'PLANTED' }, { password: 'PLANTED2' }] } }],
      ['get_proxy_list', { id: 'p' }, { data: { proxies: { a: { password: 'PLANTED' } } } }],
      ['get_proxy_list', { id: 'p' }, { data: { proxies: ['1.2.3.4:80:u:PLANTED'] } }],
      ['get_proxy_list', { id: 'p' }, { data: { proxies: [[{ password: 'PLANTED' }]] } }],
      ['get_proxy_vpn_config', { id: 'p' }, { raw: '{"ok":true,"data":{"config":"PLANTED"}}' }],
      ['get_proxy_vpn_config', { id: 'p' }, { status: 502, raw: 'PLANTED' }],
    ];
    for (const [name, args, reply] of shapes) {
      const { answer } = await run(mode, name, args, () => reply);
      assert.ok(!answer.all.includes('PLANTED'), `${name}: ${JSON.stringify(reply)} gave ${answer.all}`);
    }
  });
}

test('an unreadable answer to a create says that the request may have gone through', async () => {
  const c = CASES.create_registry_kubernetes_manifest as Case;
  const { answer, calls } = await run('link', 'create_registry_kubernetes_manifest', c.args, () => ({ raw: MANIFEST }));
  assert.equal(answer.isError, true);
  assertNothingPlanted(answer, c.planted);
  assert.match(answer.all, /may have gone through/);
  assert.equal(calls.length, 1);
});

// --- shared client ----------------------------------------------------------------

for (const mode of ['link', 'file'] as const) {
  test(`${mode}: two calls at the same time on one client keep their own secret fields`, async () => {
    const s3 = CASES.create_object_storage_key as Case;
    const auth = CASES.get_proxy_auth as Case;
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const { call, close, calls } = await connect(mode, async (req) => {
      if (req.path === '/v1/object-storage/keys') {
        await first; // answered only after the other call was sent and answered
        return inlineReply(s3);
      }
      return inlineReply(auth);
    });
    try {
      const slow = call('create_object_storage_key', s3.args);
      const fast = await call('get_proxy_auth', auth.args);
      releaseFirst();
      const both = [await slow, fast];
      for (const a of both) assertNothingPlanted(a, [...s3.planted, ...auth.planted]);
      assert.deepEqual(entriesOf(both[0])[0].fields, ['secretAccessKey']);
      assert.deepEqual(entriesOf(both[1])[0].fields, ['credentials.password']);
      assert.equal(calls.length, 2);
    } finally {
      await close();
    }
    if (mode === 'file') {
      const byKind = Object.fromEntries(
        await Promise.all((await savedFiles()).map(async (f) => [/secrets.([a-z0-9]+-[a-z]+)-/.exec(f)![1], await readFile(f, 'utf8')])),
      );
      assert.deepEqual(byKind, { 's3-key': s3.file, 'proxy-credentials': auth.file });
    }
  });
}

test('file: two calls in the same second give two files', async () => {
  const c = CASES.get_cluster_kubeconfig as Case;
  const { call, close } = await connect('file', () => inlineReply(c));
  try {
    const answers = await Promise.all([call('get_cluster_kubeconfig', c.args), call('get_cluster_kubeconfig', c.args)]);
    assert.notEqual(entriesOf(answers[0])[0].savedTo, entriesOf(answers[1])[0].savedTo);
  } finally {
    await close();
  }
  assert.equal((await savedFiles()).length, 2);
});

// --- replays ------------------------------------------------------------------------

function without(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(without);
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !SECRET_KEYS.has(k)).map(([k, x]) => [k, without(x)]));
}

const IDEMPOTENT = ALL.filter(({ name }) => 'idempotency_key' in TOOLS.find((t) => t.name === name)!.inputSchema.properties);

test('the idempotent tools that return a credential are covered below', () => {
  assert.deepEqual([...new Set(IDEMPOTENT.map((i) => i.name))].sort(), [
    'create_cluster_kubeconfig', 'create_object_storage_key', 'create_registry_credential', 'deploy_service', 'order_proxy', 'reinstall_service',
  ]);
});

for (const { title, name, c } of IDEMPOTENT) {
  const omitted = [...new Set(c.fields.map((f) => f.split('.').pop()!))].filter((k) => JSON.stringify(c.data).includes(`"${k}"`));

  test(`file: ${title}, the first answer is lost and the retry gets a replay: no file, no value, the next step`, async () => {
    let posts = 0;
    const { answer } = await run('file', name, c.args, (req) => {
      if (req.path === '/v1/catalog/listings/server') return { data: LISTING };
      posts++;
      if (posts === 1) throw new Error('socket hang up');
      return { data: without(c.data), headers: { 'Idempotent-Replayed': 'true' }, envelope: { secretsOmittedOnReplay: omitted } };
    });
    assert.equal(posts, 2);
    assert.equal(answer.isError, false, answer.all);
    assertNothingPlanted(answer, c.planted);
    assertVisible(answer, c);
    assert.match(answer.texts[0], /^Note: idempotent replay/);
    assert.match(answer.texts[0], c.next);
    assert.ok(!/shown/.test(answer.texts[0]), answer.texts[0]);
    const [entry] = entriesOf(answer);
    assert.equal(entry.unavailable, true);
    assert.equal(entry.savedTo, undefined);
    assert.deepEqual(await savedFiles(), []);
  });

  test(`link: ${title}, a replay gives the next step of the API's entry`, async () => {
    const reply = linkReply(c, { oneTimeUrl: undefined, url: undefined, expiresAt: undefined, nextStep: 'API-NEXT-STEP' });
    const { answer } = await run('link', name, c.args, api(() => ({
      ...reply, headers: { 'Idempotent-Replayed': 'true' }, envelope: { secretsOmittedOnReplay: [...omitted, 'oneTimeUrl'] },
    })));
    assert.equal(answer.isError, false, answer.all);
    assert.match(answer.texts[0], /^Note: idempotent replay/);
    assert.match(answer.texts[0], /API-NEXT-STEP/);
    assert.ok(!/shown/.test(answer.texts[0]), answer.texts[0]);
    assert.ok(!answer.all.includes(ONE_TIME));
  });

  test(`file: ${title}, a replay that still holds the value goes to a file`, async () => {
    const { answer } = await run('file', name, c.args, api(() => ({ data: c.data, headers: { 'Idempotent-Replayed': 'true' } })));
    assertNothingPlanted(answer, c.planted);
    assert.equal((await savedFiles()).length, 1);
  });
}

// A new root password does not open an app that has its own web login, and that is said whenever the
// first password is gone: here the paid order went through and only its answer could not be saved.
test('a password of an app web login that could not be delivered comes with how to recover that login', async () => {
  const c = (CASES.deploy_service as Record<string, Case>)['one-click app'];
  const { answer } = await run('link', 'deploy_service', c.args, api(() => inlineReply(c)));
  assertNothingPlanted(answer, c.planted);
  assert.match(answer.all, /does not change that app login's password/);
  assert.match(answer.all, /recovered only on the server/);
  const delivered = await run('file', 'deploy_service', c.args, api(() => inlineReply(c)));
  assert.doesNotMatch(delivered.answer.all, /recovered only on the server/);
});

test('a VPN answer that holds both a link and a value shows the link only', async () => {
  for (const mode of ['link', 'file'] as const) {
    const { answer } = await run(mode, 'get_proxy_vpn_config', { id: 'px-1' }, () => ({
      data: { vpnConfig: 'PLANTED', secretDelivery: [{ kind: 'vpn-config', label: 'VPN', fields: [''], url: LINK }] },
    }));
    assertNothingPlanted(answer, []);
    assert.ok(answer.all.includes(LINK));
  }
});

test('replays: the web login of an app keeps its recovery note, once', async () => {
  const c = (CASES.deploy_service as Record<string, Case>)['one-click app'];
  const { answer } = await run('file', 'deploy_service', c.args, api(() => ({
    data: without(c.data), headers: { 'Idempotent-Replayed': 'true' }, envelope: { secretsOmittedOnReplay: ['appPassword'] },
  })));
  assert.equal(answer.all.split("does not change that app login's password").length, 2);
  assert.match(answer.all, /recovered only on the server/);
});

test('replays in link mode: a console link that carries no secret is passed on', async () => {
  const c = CASES.create_cluster_kubeconfig as Case;
  const { answer } = await run('link', 'create_cluster_kubeconfig', c.args, () => ({
    ...linkReply(c), headers: { 'Idempotent-Replayed': 'true' }, envelope: { secretsOmittedOnReplay: ['kubeconfig'] },
  }));
  assert.equal(entriesOf(answer)[0].url, LINK);
  assert.ok(answer.texts.some((t) => !t.startsWith('{') && t.includes(LINK)));
});

// --- the directory is bad, or the write fails ------------------------------------------

const CREATES = ALL.filter(({ name }) => TOOLS.find((t) => t.name === name)!.annotations.readOnlyHint === false);

test('file: a symlinked secrets directory stops every tool that creates something before its request', async () => {
  const elsewhere = await mkdtemp(join(tmpdir(), 'rc-elsewhere-'));
  try {
    await mkdir(join(home, '.rarecloud'));
    await symlink(elsewhere, secretDir(), 'junction');
    for (const { title, name, c } of CREATES) {
      const { answer, calls } = await run('file', name, c.args, api(() => inlineReply(c)));
      assert.equal(answer.isError, true, title);
      assert.match(answer.all, /symlink/, title);
      assert.match(answer.all, /[Nn]othing was sent/, title);
      assert.deepEqual(calls.filter((r) => r.method !== 'GET'), [], title);
    }
    assert.deepEqual(await readdir(elsewhere), []);
  } finally {
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test('file: a refused confirm touches neither the API nor the disk', async () => {
  const c = CASES.create_object_storage_key as Case;
  const { confirm: _c, ...args } = c.args;
  const { answer, calls } = await run('file', 'create_object_storage_key', args, () => inlineReply(c));
  assert.equal(answer.isError, true);
  assert.equal(calls.length, 0);
  assert.deepEqual(await readdir(home), []);
});

for (const { title, name, c } of ALL) {
  test(`file: ${title}, the write fails after the answer: the next step, not the value, and no second request`, async () => {
    const { answer, calls } = await run('file', name, c.args, async (req) => {
      if (req.path === '/v1/catalog/listings/server') return { data: LISTING };
      // The directory passed the check; it goes away while the API works.
      await rm(join(home, '.rarecloud'), { recursive: true, force: true });
      await writeFile(join(home, '.rarecloud'), 'in the way');
      return inlineReply(c);
    });
    assert.equal(answer.isError, false, answer.all);
    assertNothingPlanted(answer, c.planted);
    assertVisible(answer, c);
    const [entry] = entriesOf(answer);
    assert.equal(entry.unavailable, true);
    assert.equal(entry.savedTo, undefined);
    assert.match(entry.nextStep ?? '', c.next);
    assert.match(answer.texts.join('\n'), /could not be saved/);
    assert.equal(calls.filter((r) => r.path !== '/v1/catalog/listings/server').length, 1);
  });
}

test('file: hostile ids from the arguments stay inside the directory', async () => {
  const c = CASES.list_account_emails as Case;
  for (const id of ['../../x', 'CON', 'a'.repeat(300), '..\\..\\x']) {
    const { answer } = await run('file', 'list_account_emails', { id }, () => ({ data: { subject: 's', html: 'PLANTED' } }));
    const path = entriesOf(answer)[0].savedTo!;
    assert.equal(dirname(path), secretDir(), id);
    assert.equal(await readFile(path, 'utf8'), 'PLANTED');
  }
  assert.equal(c.kind, 'email');
  assert.deepEqual(await readdir(home), ['.rarecloud']);
});

test('file: the VPN file is .ovpn or .conf whatever Content-Disposition says', async () => {
  const cases: Array<[string | undefined, string]> = [
    ['attachment; filename="rarecloud-vpn.ovpn"', '.ovpn'],
    ['attachment; filename="rarecloud-vpn.conf"', '.conf'],
    ['attachment; filename=plain.conf', '.conf'],
    ["attachment; filename*=UTF-8''my%20vpn.conf", '.conf'],
    ['attachment; filename="rarecloud-vpn.CONF"', '.conf'],
    ['attachment; filename="run.bat"', '.ovpn'],
    ['attachment; filename="vpn.conf.sh"', '.ovpn'],
    ['attachment; filename="no-extension"', '.ovpn'],
    ['attachment; filename="x.conf/../../evil"', '.ovpn'],
    ['attachment', '.ovpn'],
    [undefined, '.ovpn'],
  ];
  for (const [header, ext] of cases) {
    const { answer } = await run('file', 'get_proxy_vpn_config', { id: 'px-1' }, () => ({
      raw: VPN, ...(header === undefined ? {} : { headers: { 'content-disposition': header } }),
    }));
    const path = entriesOf(answer)[0].savedTo!;
    assert.equal(extname(path), ext, String(header));
    assert.equal(dirname(path), secretDir());
  }
});

// --- the stdio entry -----------------------------------------------------------------------

async function overStdio(env: Record<string, string>): Promise<ToolAnswer> {
  const c = CASES.get_cluster_kubeconfig as Case;
  const stub = createServer((_req, res) => res.end(JSON.stringify({ ok: true, data: c.data })));
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const { RARECLOUD_MCP_INLINE_SECRETS: _i, ...parent } = process.env;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx/esm', fileURLToPath(new URL('../src/index.ts', import.meta.url))],
    env: {
      ...(parent as Record<string, string>),
      HOME: home,
      USERPROFILE: home,
      RARECLOUD_API_TOKEN: 'rc_pat_test',
      RARECLOUD_API_ENDPOINT: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`,
      ...env,
    },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  try {
    await client.connect(transport);
    return answerOf(await client.callTool({ name: 'get_cluster_kubeconfig', arguments: c.args }));
  } finally {
    await client.close();
    await new Promise((resolve) => stub.close(resolve));
  }
}

test('stdio: saves to a file by default', async () => {
  const answer = await overStdio({});
  assertNothingPlanted(answer, ['PLANTED-short-token']);
  const path = entriesOf(answer)[0].savedTo!;
  assert.equal(await readFile(path, 'utf8'), yaml('PLANTED-short-token'));
});

test('stdio: RARECLOUD_MCP_INLINE_SECRETS=1 gives the old behaviour back', async () => {
  const answer = await overStdio({ RARECLOUD_MCP_INLINE_SECRETS: '1' });
  assert.deepEqual(answer.texts, [yaml('PLANTED-short-token')]);
  assert.deepEqual(await savedFiles(), []);
});

test('stdio: any other value of the switch keeps files', async () => {
  for (const value of ['0', '', 'false']) {
    assertNothingPlanted(await overStdio({ RARECLOUD_MCP_INLINE_SECRETS: value }), ['PLANTED-short-token']);
  }
});
