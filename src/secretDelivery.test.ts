// The rules that take a credential out of an answer. How each tool uses them is
// tested end to end in test/secret-delivery.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RareCloudClient } from './client.js';
import { deliveryNote, secretDeliveryOption, stdioSecretDelivery, takeSecrets } from './secretDelivery.js';

test('takeSecrets nulls each declared path in a copy and leaves the answer itself alone', () => {
  const data = {
    id: 'a',
    credentials: { username: 'u', password: 'p1' },
    proxies: [{ ip: '192.0.2.1', password: 'p2' }, { ip: '192.0.2.2', password: 'p3' }],
  };
  const before = structuredClone(data);
  const r = takeSecrets(data, ['credentials.password', 'proxies[].password']);
  assert.deepEqual(r.data, {
    id: 'a',
    credentials: { username: 'u', password: null },
    proxies: [{ ip: '192.0.2.1', password: null }, { ip: '192.0.2.2', password: null }],
  });
  assert.deepEqual(r.taken, [
    { field: 'credentials.password', value: 'p1' },
    { field: 'proxies[].password', value: 'p2' },
    { field: 'proxies[].password', value: 'p3' },
  ]);
  assert.deepEqual(data, before);
});

test('takeSecrets also takes what no tool declared, by the name of the field, at any depth', () => {
  const data = {
    id: 'a',
    credentials: { password: 'p1' },
    'example.com/x': { list: [{ token: 't1', name: 'n' }, [{ private_key: 'k1' }]] },
    backupCodes: ['c1', 'c2'],
    secret: false,
    password: '',
  };
  const r = takeSecrets(data, ['credentials.password']);
  assert.deepEqual(r.data, {
    id: 'a',
    credentials: { password: null },
    'example.com/x': { list: [{ token: null, name: 'n' }, [{ private_key: null }]] },
    backupCodes: null,
    secret: false,
    password: '',
  });
  assert.deepEqual(r.taken, [
    { field: 'credentials.password', value: 'p1' },
    { field: 'example.com/x.list[].token', value: 't1' },
    { field: 'example.com/x.list[][].private_key', value: 'k1' },
    { field: 'backupCodes', value: ['c1', 'c2'] },
  ]);
});

test('takeSecrets leaves sandbox labels alone: the customer names them', () => {
  const data = { sandboxes: [{ id: 's1', labels: { token: 'job-7', manifest: 'v2' } }] };
  assert.deepEqual(takeSecrets(data, []), { data, taken: [] });
  assert.deepEqual(takeSecrets({ labels: { token: 'job-7' }, token: 't1' }, []).data, { labels: { token: 'job-7' }, token: null });
});

test('takeSecrets finds nothing in null, missing and empty values', () => {
  for (const data of [{ a: null }, { a: '' }, {}, null, undefined, '', { a: undefined }]) {
    assert.deepEqual(takeSecrets(data, ['a', 'a.b', 'a[].b']), { data, taken: [] });
  }
});

test('takeSecrets takes the whole of what a path did not expect', () => {
  const cases: Array<[unknown, string, unknown]> = [
    ['text', 'a', null],
    [{ a: 'text' }, 'a.b', { a: null }],
    [{ a: { x: { b: 's' } } }, 'a[].b', { a: null }],
    [{ a: ['text', { b: 's' }] }, 'a[].b', { a: [null, { b: null }] }],
    [{ a: [{ b: 's' }] }, 'a.b', { a: [{ b: null }] }],
    [{ a: { deep: 's' } }, 'a', { a: null }],
    ['raw text', '', null],
  ];
  for (const [data, field, clean] of cases) {
    const r = takeSecrets(data, [field]);
    assert.deepEqual(r.data, clean, JSON.stringify(data));
    assert.ok(r.taken.length > 0);
  }
});

test('the option defaults to inline and refuses anything it does not know', () => {
  assert.equal(secretDeliveryOption(undefined), 'inline');
  assert.equal(secretDeliveryOption('link'), 'link');
  assert.throws(() => secretDeliveryOption('Link' as 'link'), /inline, link, file/);
  assert.throws(() => new RareCloudClient({ endpoint: 'http://x', token: 't', secretDelivery: '' as 'file' }), /secretDelivery/);
});

test('the stdio server saves to files unless the switch is exactly 1', () => {
  assert.equal(stdioSecretDelivery({}), 'file');
  assert.equal(stdioSecretDelivery({ RARECLOUD_MCP_INLINE_SECRETS: '1' }), 'inline');
  for (const v of ['0', 'true', '', ' 1']) assert.equal(stdioSecretDelivery({ RARECLOUD_MCP_INLINE_SECRETS: v }), 'file');
});

test('the note quotes a kubeconfig path only when a shell needs it', () => {
  const note = (savedTo: string) => deliveryNote([{ kind: 'kubeconfig', label: 'Kubeconfig', fields: ['kubeconfig'], savedTo }]);
  // --kubeconfig works in every shell; a KUBECONFIG= prefix is an error in PowerShell and cmd.
  assert.ok(note('/home/u/.rarecloud/secrets/a.yaml').endsWith(' kubectl --kubeconfig=/home/u/.rarecloud/secrets/a.yaml'));
  assert.ok(note('C:\\Users\\Some One\\a.yaml').endsWith(' kubectl --kubeconfig="C:\\Users\\Some One\\a.yaml"'));
  // With another credential next to it the file is the whole answer as JSON, which kubectl does not read.
  assert.doesNotMatch(note('/home/u/.rarecloud/secrets/a.json'), /kubectl/);
});

test('no method returns a credential, declared or not', async () => {
  const client = new RareCloudClient({
    endpoint: 'http://in-process',
    token: 't',
    secretDelivery: 'link',
    fetch: async () => new Response(JSON.stringify({ ok: true, data: { password: 'PLANTED' } })),
  });
  const secret = { fields: ['password'] };
  for (const data of [
    await client.put('/v1/x', {}),
    await client.patch('/v1/x', {}),
    await client.delete('/v1/x'),
    await client.post('/v1/x', {}, { secret }),
    await client.get('/v1/x', undefined, undefined, secret),
  ]) {
    assert.ok(!JSON.stringify(data).includes('PLANTED'));
  }
});
