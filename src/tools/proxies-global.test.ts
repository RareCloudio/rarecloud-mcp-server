// Unit tests for full proxy parity: ISP Proxies Global, Residential Proxies
// Global, mobile ordering/pricing/VPN config, proxy tags, US ISP protocol
// switch, mobile credential regeneration, and per-request live checks.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getIspGlobalCatalog,
  listIspGlobalCountries,
  listIspGlobalLocations,
  listProxyLocations,
  listProxyIps,
  getProxyUsage,
  getResidentialGlobalCatalog,
  listResidentialGlobalCountries,
  listResidentialGlobalRegions,
  listResidentialGlobalCities,
  listResidentialGlobalAsns,
  getResidentialGlobalCredentials,
  getProxyAutoTopUp,
  listProxyPresets,
  getMobileProxyPrices,
  getProxyVpnConfig,
  listProxyTags,
  checkProxyRequest,
} from './proxies-global.js';
import {
  placeIspGlobalIps,
  moveIspGlobalIp,
  moveIspGlobalIps,
  topUpProxy,
  setProxyAutoTopUp,
  createProxyPreset,
  deleteProxyPreset,
  setProxyTags,
  setProxyFormat,
  regenerateProxyCredentials,
} from './proxies-global-write.js';
import { orderProxy } from './proxies-write.js';
import { TOOLS } from './index.js';
import { APIError, type RareCloudClient, type PostOptions } from '../client.js';
import type { ToolCallResult, ToolDefinition } from './types.js';

type Call = { method: string; path: string; body?: unknown; idempotent: boolean };

function fakeClient(
  impl: (m: string, p: string, b?: unknown) => unknown = () => ({ ok: true }),
  textImpl: (p: string) => string = () => '[Interface]\nPrivateKey = secret\n',
) {
  const calls: Call[] = [];
  const rec = (method: string) => async (path: string, body?: unknown, opts?: PostOptions) => {
    calls.push({ method, path, body, idempotent: Boolean(opts?.idempotent) });
    return impl(method, path, body);
  };
  const client = {
    get: async (path: string) => {
      calls.push({ method: 'GET', path, idempotent: false });
      return impl('GET', path);
    },
    getText: async (path: string) => {
      calls.push({ method: 'GET_TEXT', path, idempotent: false });
      return textImpl(path);
    },
    getSecretText: async (path: string) => {
      calls.push({ method: 'GET_SECRET_TEXT', path, idempotent: false });
      return { text: textImpl(path) };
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

const PX = 'px-global-1';
const READ_ANN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

// ===========================================================================
// 1. Fixed no-input read tools (5)
// ===========================================================================

const FIXED_READS: Array<[ToolDefinition, string, string]> = [
  [getIspGlobalCatalog, 'get_isp_global_catalog', '/v1/proxies/isp-global/catalog'],
  [listIspGlobalCountries, 'list_isp_global_countries', '/v1/proxies/isp-global/location-countries'],
  [getResidentialGlobalCatalog, 'get_residential_global_catalog', '/v1/proxies/residential-global/catalog'],
  [getMobileProxyPrices, 'get_mobile_proxy_prices', '/v1/proxies/mobile/prices'],
  [listProxyTags, 'list_proxy_tags', '/v1/proxies/tags'],
];

for (const [tool, name, path] of FIXED_READS) {
  test(`proxies-global: ${name} GETs ${path} with empty closed schema and read annotations`, async () => {
    assert.equal(tool.name, name);
    assert.deepEqual(tool.annotations, READ_ANN);
    assert.deepEqual(tool.inputSchema, { type: 'object', properties: {}, additionalProperties: false });
    assert.doesNotMatch(tool.description, /SECURITY:/);
    const { client, calls } = fakeClient(() => ({ ok: true }));
    const res = await tool.handler(client, {});
    assert.equal(res.isError, undefined);
    assert.deepEqual(calls, [{ method: 'GET', path, idempotent: false }]);
    assert.deepEqual(JSON.parse(textOf(res)), { ok: true });
  });

  test(`proxies-global: ${name} maps APIError to errorResult`, async () => {
    const { client } = fakeClient(() => {
      throw new APIError({ code: 'FORBIDDEN', message: 'services:read required' });
    });
    const res = await tool.handler(client, {});
    assert.equal(res.isError, true);
    assert.equal(textOf(res), 'Error: [FORBIDDEN] services:read required');
  });
}

// ===========================================================================
// 2. ISP Proxies Global filtered & per-id read tools
// ===========================================================================

test('list_isp_global_locations: builds query string from optional filters and validates bounds', async () => {
  assert.deepEqual(listIspGlobalLocations.annotations, READ_ANN);

  const r1 = fakeClient(() => ({ locations: [] }));
  await listIspGlobalLocations.handler(r1.client, {});
  assert.deepEqual(r1.calls, [{ method: 'GET', path: '/v1/proxies/isp-global/locations', idempotent: false }]);

  const r2 = fakeClient(() => ({ locations: [{ locationId: 42 }] }));
  const res2 = await listIspGlobalLocations.handler(r2.client, {
    country: 'DE',
    region: 'Hesse',
    city: 'Frankfurt',
    q: 'frank',
    page: 2,
  });
  assert.equal(res2.isError, undefined);
  assert.deepEqual(r2.calls, [
    {
      method: 'GET',
      path: '/v1/proxies/isp-global/locations?country=DE&region=Hesse&city=Frankfurt&q=frank&page=2',
      idempotent: false,
    },
  ]);

  for (const bad of [
    { country: 'USA' },
    { country: '1A' },
    { region: 'x'.repeat(65) },
    { city: 'x'.repeat(65) },
    { q: 'x'.repeat(65) },
    { page: 0 },
    { page: 1.5 },
    { unknown: 1 },
  ]) {
    const { client, calls } = fakeClient();
    const res = await listIspGlobalLocations.handler(client, bad);
    assert.equal(res.isError, true, JSON.stringify(bad));
    assert.deepEqual(calls, []);
  }
});

test('list_proxy_locations: encodes id + optional filters and rejects traversal', async () => {
  const r1 = fakeClient(() => ({ locations: [] }));
  await listProxyLocations.handler(r1.client, { id: 'px 1/2', country: 'US', page: 3 });
  assert.deepEqual(r1.calls, [
    { method: 'GET', path: '/v1/proxies/px%201%2F2/locations?country=US&page=3', idempotent: false },
  ]);

  for (const id of ['..', '.', '']) {
    const { client, calls } = fakeClient();
    const res = await listProxyLocations.handler(client, { id });
    assert.equal(res.isError, true);
    assert.deepEqual(calls, []);
  }
});

test('list_proxy_ips: GETs /v1/proxies/{id}/ips without secret sentence', async () => {
  assert.doesNotMatch(listProxyIps.description, /SECURITY:/);
  const { client, calls } = fakeClient(() => ({ ips: [{ proxyId: 101, changesLeft: 2 }] }));
  const res = await listProxyIps.handler(client, { id: PX });
  assert.deepEqual(calls, [{ method: 'GET', path: `/v1/proxies/${PX}/ips`, idempotent: false }]);
  assert.deepEqual(JSON.parse(textOf(res)), { ips: [{ proxyId: 101, changesLeft: 2 }] });

  const bad = fakeClient();
  const err = await listProxyIps.handler(bad.client, { id: '..' });
  assert.equal(err.isError, true);
  assert.deepEqual(bad.calls, []);
});

test('get_proxy_usage: supports optional days (7, 30, 90) and rejects invalid values', async () => {
  const rDefault = fakeClient(() => ({ days: 30 }));
  await getProxyUsage.handler(rDefault.client, { id: PX });
  assert.deepEqual(rDefault.calls, [{ method: 'GET', path: `/v1/proxies/${PX}/usage`, idempotent: false }]);

  for (const days of [7, 30, 90]) {
    const r = fakeClient(() => ({ days }));
    const res = await getProxyUsage.handler(r.client, { id: PX, days });
    assert.equal(res.isError, undefined);
    assert.deepEqual(r.calls, [{ method: 'GET', path: `/v1/proxies/${PX}/usage?days=${days}`, idempotent: false }]);
  }

  for (const bad of [{ id: PX, days: 14 }, { id: PX, days: 0 }, { id: '..', days: 7 }]) {
    const { client, calls } = fakeClient();
    const res = await getProxyUsage.handler(client, bad);
    assert.equal(res.isError, true);
    assert.deepEqual(calls, []);
  }
});

// ===========================================================================
// 3. Residential Proxies Global geo & per-id read tools
// ===========================================================================

test('Residential Global geo tools build exact paths and validate tier + filters', async () => {
  const rCountries = fakeClient(() => [{ code: 'us' }]);
  await listResidentialGlobalCountries.handler(rCountries.client, { tier: 'country' });
  assert.deepEqual(rCountries.calls, [
    { method: 'GET', path: '/v1/proxies/residential-global/geo/countries?tier=country', idempotent: false },
  ]);

  const rRegions = fakeClient(() => [{ slug: 'california' }]);
  await listResidentialGlobalRegions.handler(rRegions.client, { tier: 'full-geo', country: 'us' });
  assert.deepEqual(rRegions.calls, [
    { method: 'GET', path: '/v1/proxies/residential-global/geo/regions?tier=full-geo&country=us', idempotent: false },
  ]);

  const rCities = fakeClient(() => [{ slug: 'los_angeles' }]);
  await listResidentialGlobalCities.handler(rCities.client, {
    tier: 'full-geo',
    country: 'us',
    region: 'california',
  });
  assert.deepEqual(rCities.calls, [
    {
      method: 'GET',
      path: '/v1/proxies/residential-global/geo/cities?tier=full-geo&country=us&region=california',
      idempotent: false,
    },
  ]);

  const rAsns = fakeClient(() => [{ asn: 7922 }]);
  await listResidentialGlobalAsns.handler(rAsns.client, {
    tier: 'full-geo',
    country: 'us',
    region: 'california',
    city: 'los_angeles',
  });
  assert.deepEqual(rAsns.calls, [
    {
      method: 'GET',
      path: '/v1/proxies/residential-global/geo/asns?tier=full-geo&country=us&region=california&city=los_angeles',
      idempotent: false,
    },
  ]);

  // Invalid tier, country, or geo slug rejected before any HTTP call
  for (const [tool, bad] of [
    [listResidentialGlobalCountries, { tier: 'invalid' }],
    [listResidentialGlobalCountries, { tier: 'non-geo' }],
    [listResidentialGlobalRegions, { tier: 'non-geo' }],
    [listResidentialGlobalRegions, { tier: 'country' }],
    [listResidentialGlobalRegions, { tier: 'full-geo', country: 'usa' }],
    [listResidentialGlobalCities, { tier: 'country', country: 'us' }],
    [listResidentialGlobalCities, { tier: 'full-geo', region: '' }],
    [listResidentialGlobalCities, { tier: 'full-geo', region: 'bad slug!' }],
    [listResidentialGlobalCities, { tier: 'full-geo', region: '../etc' }],
    [listResidentialGlobalAsns, { tier: 'country', country: 'us' }],
    [listResidentialGlobalAsns, { tier: 'non-geo' }],
    [listResidentialGlobalAsns, { tier: 'full-geo', region: 'bad-region' }],
    [listResidentialGlobalAsns, { tier: 'full-geo', city: 'new york!' }],
    [listResidentialGlobalAsns, { tier: 'full-geo', city: 'x'.repeat(65) }],
  ] as Array<[ToolDefinition, Record<string, unknown>]>) {
    const { client, calls } = fakeClient();
    const res = await tool.handler(client, bad);
    assert.equal(res.isError, true, `${tool.name} should reject ${JSON.stringify(bad)}`);
    assert.deepEqual(calls, []);
  }
});

test('get_residential_global_credentials: GETs /credentials and carries SECURITY sentence', async () => {
  assert.match(getResidentialGlobalCredentials.description, /SECURITY: the result contains .*?, a live credential\./);
  assert.match(getResidentialGlobalCredentials.description, /Password rotation is not supported/);
  const { client, calls } = fakeClient(() => ({ host: 'gw.example', username: 'u', password: 'p' }));
  const res = await getResidentialGlobalCredentials.handler(client, { id: PX });
  assert.deepEqual(calls, [{ method: 'GET', path: `/v1/proxies/${PX}/credentials`, idempotent: false }]);
  assert.deepEqual(JSON.parse(textOf(res)), { host: 'gw.example', username: 'u', password: 'p' });
});

test('get_proxy_auto_top_up & list_proxy_presets: GET paths and traversal guards', async () => {
  for (const [tool, suffix] of [
    [getProxyAutoTopUp, '/auto-top-up'],
    [listProxyPresets, '/presets'],
  ] as Array<[ToolDefinition, string]>) {
    assert.doesNotMatch(tool.description, /SECURITY:/);
    const { client, calls } = fakeClient(() => ({ ok: true }));
    await tool.handler(client, { id: PX });
    assert.deepEqual(calls, [{ method: 'GET', path: `/v1/proxies/${PX}${suffix}`, idempotent: false }]);

    const bad = fakeClient();
    const err = await tool.handler(bad.client, { id: '..' });
    assert.equal(err.isError, true);
    assert.deepEqual(bad.calls, []);
  }
});

// ===========================================================================
// 4. get_proxy_vpn_config & check_proxy_request
// ===========================================================================

test('get_proxy_vpn_config: calls getSecretText, returns plain inline text verbatim, and carries SECURITY sentence', async () => {
  assert.deepEqual(getProxyVpnConfig.annotations, READ_ANN);
  assert.match(getProxyVpnConfig.description, /SECURITY: the result contains .*?, a live credential\./);
  const rawConf = '[Interface]\nPrivateKey = abc123\n[Peer]\nEndpoint = vpn.rarecloud.io:51820\n';
  const { client, calls } = fakeClient(undefined, () => rawConf);
  const res = await getProxyVpnConfig.handler(client, { id: 'vpn-1' });
  assert.equal(res.isError, undefined);
  assert.deepEqual(calls, [{ method: 'GET_SECRET_TEXT', path: '/v1/proxies/vpn-1/vpn-config', idempotent: false }]);
  assert.equal(textOf(res), rawConf);

  const bad = fakeClient();
  assert.equal((await getProxyVpnConfig.handler(bad.client, { id: '..' })).isError, true);
  assert.equal((await getProxyVpnConfig.handler(bad.client, { id: 'vpn-1', extra: 1 })).isError, true);
  assert.deepEqual(bad.calls, []);

  const errClient = fakeClient(undefined, () => {
    throw new APIError({ code: 'NOT_FOUND', message: 'Your VPN config is being prepared' });
  });
  const errRes = await getProxyVpnConfig.handler(errClient.client, { id: 'vpn-1' });
  assert.equal(errRes.isError, true);
  assert.equal(textOf(errRes), 'Error: [NOT_FOUND] Your VPN config is being prepared');
});

test('check_proxy_request: read tool POSTing to /v1/proxies/{id}/proxy-requests/{reqId}/check', async () => {
  assert.deepEqual(checkProxyRequest.annotations, READ_ANN);
  assert.ok(!checkProxyRequest.description.includes('Safety:'));
  assert.ok(!('confirm' in checkProxyRequest.inputSchema.properties));
  assert.ok(!('idempotency_key' in checkProxyRequest.inputSchema.properties));

  const { client, calls } = fakeClient(() => ({ results: [{ up: true }] }));
  const res = await checkProxyRequest.handler(client, { id: 'px 1/2', reqId: 'req a/b' });
  assert.equal(res.isError, undefined);
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/v1/proxies/px%201%2F2/proxy-requests/req%20a%2Fb/check',
      body: undefined,
      idempotent: false,
    },
  ]);

  for (const bad of [
    { id: '..', reqId: 'req-1' },
    { id: 'px-1', reqId: '..' },
    { id: 'px-1', reqId: 'req-1', extra: true },
  ]) {
    const r = fakeClient();
    assert.equal((await checkProxyRequest.handler(r.client, bad)).isError, true);
    assert.deepEqual(r.calls, []);
  }
});

// ===========================================================================
// 5. order_proxy upgraded 5-family union
// ===========================================================================

test('order_proxy: accepts isp-global, residential-global, mobile-4g, mobile-multisim, and optional fields on legacy', async () => {
  const cases: Array<Record<string, unknown>> = [
    {
      kind: 'isp-global',
      ips: 10,
      placements: [{ locationId: 12, count: 10 }],
      periods: 3,
      tags: ['prod'],
    },
    {
      kind: 'residential-global',
      tier: 'full-geo',
      gb: 50,
      autoRenew: true,
      tags: ['scrape'],
    },
    {
      kind: 'mobile-4g',
      quantity: 2,
      location: 'us',
      months: 3,
      carrier: 'att',
      platform: 'instagram',
    },
    {
      kind: 'mobile-multisim',
      quantity: 1,
      location: 'de',
      term: 'test24h',
    },
    {
      kind: 'residential-isp',
      ips: 5,
      cycle: 'month',
      locationId: 'us-east',
      protocol: 'http',
      authType: 'combined',
      replacements: 2,
    },
    {
      kind: 'residential-gb',
      gb: 10,
      payg: true,
    },
  ];

  for (const payload of cases) {
    const { client, calls } = fakeClient(() => ({ service: { id: 'new-1' } }));
    const res = await orderProxy.handler(client, { ...payload, confirm: true });
    assert.equal(res.isError, undefined, `expected valid payload: ${JSON.stringify(payload)} -> ${textOf(res)}`);
    assert.deepEqual(calls, [{ method: 'POST', path: '/v1/proxies', body: payload, idempotent: true }]);
  }
});

test('order_proxy: rejects retired mobile-vpn, retired Austria location, mobile protocol, test24h conflicts, and invalid RG GB sizes', async () => {
  const badPayloads: Array<Record<string, unknown>> = [
    { kind: 'mobile-vpn', quantity: 1, location: 'us' },
    { kind: 'mobile-4g', quantity: 1, location: 'at' },
    { kind: 'mobile-4g', quantity: 1, protocol: 'openvpn' },
    { kind: 'mobile-4g', quantity: 1, protocol: 'wireguard' },
    { kind: 'mobile-multisim', quantity: 1, protocol: 'openvpn' },
    { kind: 'mobile-multisim', quantity: 1, protocol: 'wireguard' },
    { kind: 'mobile-4g', quantity: 1, term: 'test24h', months: 1 },
    { kind: 'mobile-4g', quantity: 2, term: 'test24h' },
    { kind: 'mobile-4g', quantity: 11 },
    { kind: 'residential-global', tier: 'country', gb: 15 },
    { kind: 'isp-global', ips: 5, periods: 2 },
    { kind: 'isp-global', ips: 5, placements: Array.from({ length: 201 }, () => ({ locationId: 1, count: 1 })) },
    {
      kind: 'residential-isp',
      ips: 5,
      cycle: 'month',
      locationId: 'us-east',
      protocol: 'http',
      authType: 'password',
      replacements: 3,
    },
  ];

  for (const bad of badPayloads) {
    const { client, calls } = fakeClient();
    const res = await orderProxy.handler(client, { ...bad, confirm: true });
    assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(bad)}`);
    assert.deepEqual(calls, []);
  }
});

// ===========================================================================
// 6. New write tools (10)
// ===========================================================================

test('place_isp_global_ips: idempotent disruptive POST with placements bounds', async () => {
  const { client, calls } = fakeClient(() => ({ placed: 5 }));
  const res = await placeIspGlobalIps.handler(client, {
    id: PX,
    placements: [{ locationId: 7, count: 5 }],
    confirm: true,
  });
  assert.equal(res.isError, undefined);
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: `/v1/proxies/${PX}/ips/place`,
      body: { placements: [{ locationId: 7, count: 5 }] },
      idempotent: true,
    },
  ]);

  for (const bad of [
    { id: PX, placements: [] },
    { id: PX, placements: [{ locationId: 0, count: 1 }] },
    { id: '..', placements: [{ locationId: 1, count: 1 }] },
  ]) {
    const r = fakeClient();
    assert.equal((await placeIspGlobalIps.handler(r.client, { ...bad, confirm: true })).isError, true);
    assert.deepEqual(r.calls, []);
  }
});

test('move_isp_global_ip: idempotent disruptive POST to /ips/{proxyId}/location', async () => {
  const { client, calls } = fakeClient(() => ({ moved: true }));
  const res = await moveIspGlobalIp.handler(client, {
    id: PX,
    proxyId: 42,
    locationId: 99,
    confirm: true,
  });
  assert.equal(res.isError, undefined);
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: `/v1/proxies/${PX}/ips/42/location`,
      body: { locationId: 99 },
      idempotent: true,
    },
  ]);

  for (const bad of [
    { id: PX, proxyId: 0, locationId: 99 },
    { id: PX, proxyId: 42, locationId: -1 },
    { id: '..', proxyId: 42, locationId: 99 },
  ]) {
    const r = fakeClient();
    assert.equal((await moveIspGlobalIp.handler(r.client, { ...bad, confirm: true })).isError, true);
    assert.deepEqual(r.calls, []);
  }
});

test('move_isp_global_ips: idempotent disruptive POST with optional dryRun', async () => {
  const r1 = fakeClient(() => ({ results: [] }));
  await moveIspGlobalIps.handler(r1.client, {
    id: PX,
    moves: [{ proxyId: 1, locationId: 2 }],
    confirm: true,
  });
  assert.deepEqual(r1.calls, [
    {
      method: 'POST',
      path: `/v1/proxies/${PX}/ips/location`,
      body: { moves: [{ proxyId: 1, locationId: 2 }] },
      idempotent: true,
    },
  ]);

  const r2 = fakeClient(() => ({ dryRun: true }));
  await moveIspGlobalIps.handler(r2.client, {
    id: PX,
    moves: [{ proxyId: 1, locationId: 2 }],
    dryRun: true,
    confirm: true,
  });
  assert.deepEqual(r2.calls, [
    {
      method: 'POST',
      path: `/v1/proxies/${PX}/ips/location`,
      body: { moves: [{ proxyId: 1, locationId: 2 }], dryRun: true },
      idempotent: true,
    },
  ]);

  const rBad = fakeClient();
  assert.equal((await moveIspGlobalIps.handler(rBad.client, { id: PX, moves: [], confirm: true })).isError, true);
  assert.deepEqual(rBad.calls, []);
});

test('top_up_proxy: idempotent spends POST with package GB enum', async () => {
  const { client, calls } = fakeClient(() => ({ invoiceId: 100 }));
  const res = await topUpProxy.handler(client, { id: PX, gb: 50, confirm: true });
  assert.equal(res.isError, undefined);
  assert.deepEqual(calls, [{ method: 'POST', path: `/v1/proxies/${PX}/top-up`, body: { gb: 50 }, idempotent: true }]);

  for (const gb of [0, 3, 25, 2000]) {
    const r = fakeClient();
    assert.equal((await topUpProxy.handler(r.client, { id: PX, gb, confirm: true })).isError, true);
    assert.deepEqual(r.calls, []);
  }
});

test('set_proxy_auto_top_up: non-idempotent spends PUT with full bounds', async () => {
  const { client, calls } = fakeClient(() => ({ enabled: true }));
  const res = await setProxyAutoTopUp.handler(client, {
    id: PX,
    enabled: true,
    thresholdGb: 5,
    packageGb: 10,
    monthlyMax: 4,
    confirm: true,
  });
  assert.equal(res.isError, undefined);
  assert.deepEqual(calls, [
    {
      method: 'PUT',
      path: `/v1/proxies/${PX}/auto-top-up`,
      body: { enabled: true, thresholdGb: 5, packageGb: 10, monthlyMax: 4 },
      idempotent: false,
    },
  ]);

  for (const bad of [
    { enabled: true, thresholdGb: 0, packageGb: 10, monthlyMax: 3 },
    { enabled: true, thresholdGb: 1001, packageGb: 10, monthlyMax: 3 },
    { enabled: true, thresholdGb: 5, packageGb: 15, monthlyMax: 3 },
    { enabled: true, thresholdGb: 5, packageGb: 10, monthlyMax: 11 },
    { enabled: true, thresholdGb: 5, packageGb: 10, monthlyMax: 0 },
  ]) {
    const r = fakeClient();
    assert.equal((await setProxyAutoTopUp.handler(r.client, { id: PX, ...bad, confirm: true })).isError, true);
    assert.deepEqual(r.calls, []);
  }
});

test('create_proxy_preset: plain idempotent POST with cross-field validation', async () => {
  // Minimal valid (no confirm required)
  const r1 = fakeClient(() => ({ preset: { id: 'p-1' } }));
  const res1 = await createProxyPreset.handler(r1.client, { id: PX, name: 'Default Rotating' });
  assert.equal(res1.isError, undefined);
  assert.deepEqual(r1.calls, [
    { method: 'POST', path: `/v1/proxies/${PX}/presets`, body: { name: 'Default Rotating' }, idempotent: true },
  ]);

  // Full geo single sticky with sid
  const r2 = fakeClient(() => ({ preset: { id: 'p-2' } }));
  const res2 = await createProxyPreset.handler(r2.client, {
    id: PX,
    name: 'US Sticky',
    protocol: 'socks5',
    format: 'host-port-user-pass',
    sticky: true,
    minutes: 15,
    quantity: 1,
    sid: 'session_1',
    country: 'us',
    region: 'california',
    city: 'los_angeles',
    asn: 7922,
    strict: true,
  });
  assert.equal(res2.isError, undefined);
  assert.equal(r2.calls.length, 1);

  // Bulk sticky (quantity 25) with null sid
  const r3 = fakeClient(() => ({ preset: { id: 'p-3' } }));
  const res3 = await createProxyPreset.handler(r3.client, {
    id: PX,
    name: 'Bulk 25',
    sticky: true,
    quantity: 25,
    sid: null,
    country: null,
  });
  assert.equal(res3.isError, undefined);
  assert.equal(r3.calls.length, 1);

  // Cross-field & bound rejections
  const badCases: Array<Record<string, unknown>> = [
    { name: '   ' }, // empty after trim
    { name: 'bad\nname' }, // control character
    { name: 'x'.repeat(61) }, // too long
    { name: 'Bulk No Sticky', sticky: false, quantity: 10 }, // bulk without sticky
    { name: 'Bulk Default Sticky', quantity: 10 }, // sticky defaults false
    { name: 'Sid No Sticky', sid: 'abc1' }, // sid without sticky
    { name: 'Sid Bulk', sticky: true, quantity: 10, sid: 'abc1' }, // sid with quantity > 1
    { name: 'Region No Country', region: 'california' },
    { name: 'City No Country', city: 'miami' },
    { name: 'Asn No Country', asn: 7922 },
    { name: 'Bad Region', country: 'us', region: 'California!' },
    { name: 'Bad Minutes', sticky: true, minutes: 31 },
    { name: 'Bad Quantity', sticky: true, quantity: 5 },
    { name: 'Bad Asn', country: 'us', asn: 0 },
  ];
  for (const bad of badCases) {
    const r = fakeClient();
    const res = await createProxyPreset.handler(r.client, { id: PX, ...bad });
    assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(bad)}`);
    assert.deepEqual(r.calls, []);
  }
});

test('delete_proxy_preset: destructive DELETE with traversal guards on id and presetId', async () => {
  const { client, calls } = fakeClient(() => ({ deleted: true, id: 'pre-1' }));
  const res = await deleteProxyPreset.handler(client, { id: PX, presetId: 'pre-1', confirm: true });
  assert.equal(res.isError, undefined);
  assert.deepEqual(calls, [{ method: 'DELETE', path: `/v1/proxies/${PX}/presets/pre-1`, idempotent: false }]);

  for (const bad of [
    { id: '..', presetId: 'pre-1' },
    { id: PX, presetId: '..' },
  ]) {
    const r = fakeClient();
    assert.equal((await deleteProxyPreset.handler(r.client, { ...bad, confirm: true })).isError, true);
    assert.deepEqual(r.calls, []);
  }
});

test('set_proxy_tags: plain PUT supporting empty array clear and bounds', async () => {
  const r1 = fakeClient(() => ({ tags: ['Prod', 'US'] }));
  const res1 = await setProxyTags.handler(r1.client, { id: PX, tags: ['Prod', 'US'] });
  assert.equal(res1.isError, undefined);
  assert.deepEqual(r1.calls, [{ method: 'PUT', path: `/v1/proxies/${PX}/tags`, body: { tags: ['Prod', 'US'] }, idempotent: false }]);

  const r2 = fakeClient(() => ({ tags: [] }));
  await setProxyTags.handler(r2.client, { id: PX, tags: [] });
  assert.deepEqual(r2.calls, [{ method: 'PUT', path: `/v1/proxies/${PX}/tags`, body: { tags: [] }, idempotent: false }]);

  for (const bad of [
    { id: PX, tags: Array.from({ length: 101 }, (_, i) => `t${i}`) },
    { id: PX, tags: ['x'.repeat(201)] },
    { id: '..', tags: [] },
  ]) {
    const r = fakeClient();
    assert.equal((await setProxyTags.handler(r.client, bad)).isError, true);
    assert.deepEqual(r.calls, []);
  }
});

test('set_proxy_format: non-idempotent disruptive POST switching http/socks', async () => {
  for (const protocol of ['http', 'socks'] as const) {
    const { client, calls } = fakeClient(() => ({ protocol }));
    const res = await setProxyFormat.handler(client, { id: PX, protocol, confirm: true });
    assert.equal(res.isError, undefined);
    assert.deepEqual(calls, [
      { method: 'POST', path: `/v1/proxies/${PX}/format`, body: { protocol }, idempotent: false },
    ]);
  }

  for (const bad of [{ id: PX, protocol: 'socks5' }, { id: '..', protocol: 'http' }]) {
    const r = fakeClient();
    assert.equal((await setProxyFormat.handler(r.client, { ...bad, confirm: true })).isError, true);
    assert.deepEqual(r.calls, []);
  }
});

test('regenerate_proxy_credentials: non-idempotent disruptive POST with SECURITY sentence and no body', async () => {
  assert.match(regenerateProxyCredentials.description, /SECURITY: the result contains .*?, a live credential\./);
  assert.ok(!('idempotency_key' in regenerateProxyCredentials.inputSchema.properties));

  const { client, calls } = fakeClient(() => ({ username: 'u2', password: 'p2' }));
  const res = await regenerateProxyCredentials.handler(client, { id: 'mob-1', confirm: true });
  assert.equal(res.isError, undefined);
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/v1/proxies/mob-1/auth/credentials/regenerate',
      body: undefined,
      idempotent: false,
    },
  ]);

  const bad = fakeClient();
  assert.equal((await regenerateProxyCredentials.handler(bad.client, { id: '..', confirm: true })).isError, true);
  assert.deepEqual(bad.calls, []);
});

// ===========================================================================
// 7. Whitelabel invariant: zero upstream vendor names in any proxy tool
// ===========================================================================

test('whitelabel: no proxy tool description or schema leaks upstream vendor names', () => {
  const VENDOR_RE = /\b(shifter|ace|aceproxies|ace_code|trump|trumpproxies|packetstream)\b/i;
  for (const t of TOOLS) {
    assert.doesNotMatch(t.description, VENDOR_RE, `${t.name} description leaked vendor name`);
    assert.doesNotMatch(JSON.stringify(t.inputSchema), VENDOR_RE, `${t.name} schema leaked vendor name`);
  }
});
