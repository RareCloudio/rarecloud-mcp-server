// Registry invariants. These pin the shape of the exposed tool surface so a
// later parity task can't silently break naming, drop a schema, or register a
// duplicate. The count is bumped intentionally by each task that adds tools.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, findTool } from './index.js';
import type { RareCloudClient, PostOptions } from '../client.js';
import { isIdempotentPostPath } from '../idempotency.js';

// Bump this in the same commit that adds/removes tools. A mismatch means the
// registry changed without the test acknowledging it.
const EXPECTED_TOOL_COUNT = 259;

test('registry: tool count matches the expected total', () => {
  assert.equal(TOOLS.length, EXPECTED_TOOL_COUNT);
});

test('registry: every tool name is unique', () => {
  const names = TOOLS.map((t) => t.name);
  const unique = new Set(names);
  assert.equal(unique.size, names.length, `duplicate tool name(s): ${names.filter((n, i) => names.indexOf(n) !== i).join(', ')}`);
});

test('registry: every tool has a non-empty name and description', () => {
  for (const t of TOOLS) {
    assert.equal(typeof t.name, 'string');
    assert.ok(t.name.length > 0, 'empty tool name');
    assert.equal(typeof t.description, 'string');
    assert.ok(t.description.trim().length > 0, `empty description for ${t.name}`);
  }
});

test('registry: every tool has a well-formed object inputSchema', () => {
  for (const t of TOOLS) {
    assert.ok(t.inputSchema, `missing inputSchema for ${t.name}`);
    assert.equal(t.inputSchema.type, 'object', `inputSchema.type must be "object" for ${t.name}`);
    assert.equal(typeof t.inputSchema.properties, 'object', `inputSchema.properties must be an object for ${t.name}`);
  }
});

test('registry: every JSON Schema property (recursively) uses a scalar string type (never an array)', () => {
  function walk(node: unknown, path: string): void {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const obj = node as Record<string, unknown>;
    if ('type' in obj && obj.type !== undefined) {
      assert.equal(typeof obj.type, 'string', `${path}.type must be a scalar string, got ${JSON.stringify(obj.type)}`);
    }
    if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
      for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
        walk(v, `${path}.properties.${k}`);
      }
    }
    if (obj.items) walk(obj.items, `${path}.items`);
    if (obj.additionalProperties && typeof obj.additionalProperties === 'object') {
      walk(obj.additionalProperties, `${path}.additionalProperties`);
    }
    for (const combinator of ['anyOf', 'oneOf', 'allOf'] as const) {
      if (Array.isArray(obj[combinator])) {
        (obj[combinator] as unknown[]).forEach((entry, i) => walk(entry, `${path}.${combinator}[${i}]`));
      }
    }
  }
  for (const t of TOOLS) {
    walk(t.inputSchema, t.name);
  }
});

test('registry: findTool resolves a known tool and misses an unknown one', () => {
  assert.equal(findTool('list_services')?.name, 'list_services');
  assert.equal(findTool('definitely_not_a_tool'), undefined);
});

// ---------------------------------------------------------------------------
// Task 8 EXCLUSION GUARD (security-critical).
//
// Policy: an agent PAT manages INFRASTRUCTURE — never identity, credentials, or
// raw money movement. This guard proves the forbidden identity/credential/money
// operations have NO tool, and pins the exact safe account/billing/tickets
// write surface so a future task can't quietly add a forbidden one.
//
// STRENGTHENING (deviation from the brief's name-only check, reported in the
// Task-8 report): the factory's buildPath is a closure that is NOT exposed on
// ToolDefinition, and every write tool uses a .strict() zod input — which makes
// a runtime kitchen-sink path-probe vacuous (strict rejects the probe → no path
// is ever emitted). So instead of (only) a name blocklist, the guard ALSO pins
// the EXACT set of tools carrying each write scope by scanning the advertised
// description surface: if anyone later registers, say, a `top_up_credit` tool
// as billing:write, the billing:write set stops matching and this test fails.
// ---------------------------------------------------------------------------

// Comprehensive blocklist: no tool for any of these forbidden operations may
// exist. Names are a superset of the brief's list (several plausible aliases per
// operation) so a differently-named forbidden tool is still caught. Verified at
// authoring time to contain NO legitimately-registered tool name (e.g. the
// allowed reset_service_password / set_service_password / revoke_cluster_kubeconfig
// are deliberately NOT here — those manage a VM, not the account identity).
const FORBIDDEN_TOOL_NAMES = [
  // sub-user invite (POST /account/clients [+ /resend])
  'invite_account_client', 'invite_sub_user', 'add_account_client', 'create_account_client',
  'resend_account_client_invite', 'resend_sub_user_invite', 'resend_client_invite',
  // account password (POST /account/password)
  'change_account_password', 'set_account_password', 'update_account_password', 'change_password',
  // two-factor (POST /account/two-factor)
  'disable_two_factor', 'enable_two_factor', 'setup_two_factor', 'manage_two_factor', 'set_two_factor',
  'disable_2fa', 'enable_2fa', 'configure_2fa',
  // affiliate activate / withdraw (POST /account/affiliate/activate|withdraw)
  'activate_affiliate', 'enable_affiliate', 'withdraw_affiliate', 'request_affiliate_withdrawal', 'affiliate_withdraw',
  // credit top-up (POST /billing/credit/top-up)
  'top_up_credit', 'topup_credit', 'add_credit', 'credit_top_up',
  // pay invoice (POST /billing/invoices/{id}/pay)
  'pay_invoice', 'pay_bill', 'pay_invoices',
  // payment methods (POST/DELETE /billing/payment-methods[/{id}])
  'add_payment_method', 'create_payment_method', 'delete_payment_method', 'remove_payment_method',
  // API tokens (POST/DELETE /tokens — cookie-only anyway)
  'create_token', 'create_api_token', 'add_token', 'delete_token', 'revoke_token', 'delete_api_token', 'revoke_api_token',
  // vpanel act / SSO / checkout-url (browser-only / zero agent value)
  'vpanel_act', 'service_vpanel_action', 'vpanel_action', 'panel_sso', 'renew_sso', 'get_checkout_url', 'checkout_url',
  // per-resource API access switch (PUT /services/{id}/api-access, PUT /domains/{id}/api-access):
  // only a console session can change API access; an agent that could flip it could
  // turn a read-only resource writable and then change it.
  'set_api_access', 'set_service_api_access', 'set_domain_api_access', 'update_api_access',
  'enable_api_access', 'disable_api_access', 'set_resource_api_access', 'toggle_api_access',
] as const;

test('exclusion guard: no forbidden identity/credential/money tool is registered', () => {
  const names = new Set(TOOLS.map((t) => t.name));
  const present = FORBIDDEN_TOOL_NAMES.filter((n) => names.has(n));
  assert.deepEqual(present, [], `forbidden tool(s) registered: ${present.join(', ')}`);
});

// The five write scopes below are named as an exact sorted set each. This
// rests on a convention enforced separately (see the invariant test further
// down): every write tool names its exact scope literal in its description,
// so scanning `description.includes(scope)` is a reliable proxy for "which
// tools carry this scope" — and any future tool quietly added under (or
// removed from) one of these scopes breaks the corresponding assertion here.
const withScope = (scope: string) =>
  TOOLS.filter((t) => t.description.includes(scope)).map((t) => t.name).sort();

test('exclusion guard: the account/billing/tickets write surface is EXACTLY the safe set', () => {
  // Scan the advertised description surface for the scope string. These three
  // write scopes are introduced by Task 8, so the matching set must equal the
  // 12 intended tools — nothing more. Adding any forbidden write tool under one
  // of these scopes (e.g. top_up_credit as billing:write) breaks this test.
  assert.deepEqual(withScope('account:write'), [
    'add_account_ssh_key',
    'create_affiliate_link',
    'delete_account_ssh_key',
    'manage_account_contact',
    'resend_email_verification',
    'update_account',
  ]);
  assert.deepEqual(withScope('billing:write'), ['delete_billing_alert', 'redeem_voucher', 'set_billing_alert']);
  assert.deepEqual(withScope('tickets:write'), ['close_ticket', 'create_ticket', 'reply_ticket']);
});

// ---------------------------------------------------------------------------
// Task 10 EXTENSION: now that the registry is final (156; 170 with Object Storage), pin the two
// remaining write-scope surfaces (services:write, domains:write) as exact
// sorted sets too — same rationale as the account/billing/tickets pin above.
// services:write is the big one: it covers services-write.ts + k8s-write.ts +
// infra-write.ts + firewall-lb-write.ts + object-storage-write.ts + proxies-write.ts +
// sandboxes-write.ts + snapshots-write.ts + limits-write.ts + rdns-write.ts, plus the
// read-only check_order (82 tools); the README's "services:write covers IaaS AND proxies" note names this exact
// sharing. domains:write is domains-write.ts (8 tools).
//
// Plan 4 Task 5 EXTENSION: registry-write.ts's 12 tools also carry
// services:write (96 in the pinned set below, with request_smtp_unblock and change_billing_cycle). There is no separate registry scope, the same sharing
// services:write already does for k8s/infra/object storage/proxies above. See
// the CR-12 policy-ruling test further below for why registry robot
// credentials get a tool at all despite superficially looking like the
// "credential" operations the identity exclusion above forbids.
// ---------------------------------------------------------------------------

test('exclusion guard: the services:write surface is EXACTLY the safe set (IaaS + k8s + object storage + proxies + sandboxes + snapshots + quotas + rDNS + registry)', () => {
  assert.deepEqual(withScope('services:write'), [
    'add_cluster_pool',
    'add_firewall_rule',
    'add_load_balancer_member',
    'add_proxy_whitelisted_ip',
    'add_service_ssh_key',
    'add_service_ssh_key_to_library',
    'apply_service_ssh_key_library',
    'attach_firewall',
    'attach_network_vm',
    'attach_reserved_ip',
    'attach_volume',
    'cancel_proxy',
    'cancel_service',
    'change_billing_cycle',
    'check_order',
    'close_registry',
    'create_bucket',
    'create_cluster_kubeconfig',
    'create_firewall',
    'create_load_balancer',
    'create_network',
    'create_object_storage_key',
    'create_proxy_preset',
    'create_proxy_request',
    'create_registry_credential',
    'create_registry_kubernetes_manifest',
    'create_sandbox',
    'create_service_backup',
    'create_snapshot',
    'create_volume',
    'delete_bucket',
    'delete_cluster_pool',
    'delete_firewall',
    'delete_firewall_rule',
    'delete_load_balancer',
    'delete_network',
    'delete_object_storage_key',
    'delete_proxy_preset',
    'delete_proxy_request',
    'delete_registry_manifest',
    'delete_registry_repository',
    'delete_registry_tag',
    'delete_sandbox',
    'delete_service_rdns',
    'delete_snapshot',
    'delete_volume',
    'deploy_service',
    'destroy_service',
    'detach_firewall',
    'detach_reserved_ip',
    'detach_volume',
    'disable_object_storage',
    'enable_cluster_ha',
    'enable_object_storage',
    'enable_registry',
    'link_registry_cluster',
    'mount_service_iso',
    'move_isp_global_ip',
    'move_isp_global_ips',
    'order_proxy',
    'place_isp_global_ips',
    'reboot_service',
    'regenerate_proxy_credentials',
    'reinstall_service',
    'release_reserved_ip',
    'remove_load_balancer_member',
    'remove_proxy_whitelisted_ip',
    'rename_cluster_pool',
    'renew_proxy',
    'renew_service',
    'request_proxy_replacement',
    'request_quota_increase',
    'request_smtp_unblock',
    'reserve_ip',
    'reset_service_password',
    'resize_service',
    'restore_snapshot',
    'revoke_cluster_kubeconfig',
    'revoke_registry_credential',
    'rotate_proxy',
    'rotate_registry_cluster_link',
    'run_sandbox_code',
    'run_sandbox_command',
    'set_cluster_scale',
    'set_proxy_auth_method',
    'set_proxy_auto_renew',
    'set_proxy_auto_rotation',
    'set_proxy_auto_top_up',
    'set_proxy_credentials',
    'set_proxy_format',
    'set_proxy_ip_schedule',
    'set_proxy_tags',
    'set_registry_tier',
    'set_service_autorenew',
    'set_service_hostname',
    'set_service_password',
    'set_service_rdns',
    'set_service_tags',
    'start_service',
    'stop_service',
    'top_up_proxy',
    'unlink_registry_cluster',
    'unmount_service_iso',
    'update_bucket',
    'update_cluster_pool',
    'upgrade_service',
    'write_sandbox_file',
  ]);
});

// check_order is the one READ tool in the services:write set above: it needs the
// scope (the API answers "can THIS token order this"), but it creates nothing.
test('check_order: classified as a read (not gated, not plain, no idempotency_key) and pinned in services:write', () => {
  const t = findTool('check_order')!;
  assert.ok(readTools().some((r) => r.name === 'check_order'));
  assert.ok(!(t.name in GATED_TOOLS));
  assert.ok(!PLAIN_TOOLS.includes(t.name));
  assert.ok(!IDEMPOTENT_TOOLS.includes(t.name));
  assert.ok(!('confirm' in t.inputSchema.properties));
  assert.ok(!('idempotency_key' in t.inputSchema.properties));
});

test('exclusion guard: the domains:write surface is EXACTLY the safe set', () => {
  assert.deepEqual(withScope('domains:write'), [
    'manage_domain',
    'register_domain',
    'register_domains',
    'renew_domain',
    'set_domain_contacts',
    'set_domain_dns',
    'set_domain_nameservers',
    'transfer_domain',
  ]);
});

// ---------------------------------------------------------------------------
// Convention invariant: every tool that names a `:write` scope literal names
// EXACTLY ONE (never two) — so no tool can appear in two of the exact-set
// pins above. NOTE the division of labor: this test can only see tools whose
// description already matches SOME scope literal (membership is derived via
// withScope), so it structurally CANNOT catch a write tool that drops its
// scope literal entirely. That "never zero" case is owned by the hardcoded
// exact-set pin arrays above: a pinned tool losing its literal falls out of
// withScope()'s output and breaks the deepEqual against the pinned list.
// Do NOT "simplify" the suite by dropping those hardcoded arrays in favor of
// this invariant — they are the only guard for the zero-literal case.
// ---------------------------------------------------------------------------

test('exclusion guard convention: every write-scope tool names EXACTLY ONE :write scope literal', () => {
  const WRITE_SCOPES = ['account:write', 'billing:write', 'tickets:write', 'services:write', 'domains:write'];
  const allWriteToolNames = new Set(WRITE_SCOPES.flatMap((s) => withScope(s)));
  for (const t of TOOLS) {
    if (!allWriteToolNames.has(t.name)) continue;
    const matches = WRITE_SCOPES.filter((s) => t.description.includes(s));
    assert.equal(
      matches.length,
      1,
      `${t.name} must name exactly one :write scope literal, found: ${matches.join(', ') || '(none)'}`,
    );
  }
});

// ---------------------------------------------------------------------------
// Plan 4 Task 5 REGISTRY-LEVEL EXCLUSION GUARD EXTENSION (policy ruling,
// binding; see registry-write.ts's header for the full text).
//
// The Task 8 exclusion guard above proves account IDENTITY operations
// (password, 2FA, sub-user invites, affiliate activate/withdraw) have NO
// tool. Registry ROBOT credentials (docker login / pull / push) and the BYO
// Kubernetes manifest are a DIFFERENT class: infrastructure ACCESS
// material, the same category add_account_ssh_key and
// create_cluster_kubeconfig already occupy, not identity. Spec CR-12
// explicitly allows them behind an agent PAT, gated by confirm:true, with
// the minted secret shown exactly once. This guard proves BOTH halves at
// once: the identity list is untouched (still zero matches) AND the
// registry credential-minting tools ARE registered.
// ---------------------------------------------------------------------------

test('registry policy (CR-12): identity exclusion still holds, no forbidden identity tool exists', () => {
  // Re-run the Task 8 blocklist check explicitly in this section too, so a
  // regression here is caught by a test whose name and comment point
  // straight at the registry policy ruling, not just the older Task 8 one.
  const names = new Set(TOOLS.map((t) => t.name));
  const present = FORBIDDEN_TOOL_NAMES.filter((n) => names.has(n));
  assert.deepEqual(present, [], `forbidden identity tool(s) registered: ${present.join(', ')}`);
});

test('registry policy (CR-12): robot/infra credential-minting tools ARE registered, gated by confirm', () => {
  const byName = new Map(TOOLS.map((t) => [t.name, t]));
  // These three mint a live secret (robot credential secret, or a BYO
  // manifest's embedded secret) and MUST require confirm:true.
  for (const name of ['create_registry_credential', 'create_registry_kubernetes_manifest']) {
    const tool = byName.get(name);
    assert.ok(tool, `${name} must be registered per CR-12`);
    assert.ok(
      (tool!.inputSchema.required ?? []).includes('confirm'),
      `${name} must require confirm:true (it mints a live secret)`,
    );
  }
  // revoke_registry_credential does not mint anything, but it is the other
  // half of the robot-credential lifecycle this ruling covers. Confirm it
  // exists too (gated as destructive, checked in registry-write.test.ts).
  assert.ok(byName.has('revoke_registry_credential'), 'revoke_registry_credential must be registered');
});

test('registry policy (CR-12): the full registry surface is EXACTLY 20 tools, verb-first *_registry* names', () => {
  const registryTools = TOOLS.filter((t) => /(^|_)registry(_|$)/.test(t.name)).map((t) => t.name).sort();
  assert.deepEqual(registryTools, [
    'close_registry',
    'create_registry_credential',
    'create_registry_kubernetes_manifest',
    'delete_registry_manifest',
    'delete_registry_repository',
    'delete_registry_tag',
    'enable_registry',
    'get_registry',
    'get_registry_repository',
    'link_registry_cluster',
    'list_registry_clusters',
    'list_registry_credentials',
    'list_registry_repositories',
    'list_registry_tag_vulnerabilities',
    'list_registry_tiers',
    'revoke_registry_credential',
    'rotate_registry_cluster_link',
    'set_registry_tier',
    'suggest_registry_handle',
    'unlink_registry_cluster',
  ]);
});

// SAFETY MODEL (tool-safety-metadata). Every tool carries MCP annotations;
// every write tool has exactly one safety kind, derived by the factory into
// the confirm gate, the refusal text, a single trailing "Safety:" sentence,
// and destructiveHint. The exact gated and plain sets are pinned below, each
// with its kind, so a reclassification is always a deliberate test change.
// ---------------------------------------------------------------------------

type Kind = 'plain' | 'spends' | 'destructive' | 'disruptive' | 'sensitive';

const GATED_TOOLS: Record<string, Exclude<Kind, 'plain'>> = {
  add_cluster_pool: 'spends',
  add_service_ssh_key: 'sensitive',
  apply_service_ssh_key_library: 'disruptive',
  attach_network_vm: 'disruptive',
  cancel_proxy: 'destructive',
  cancel_service: 'destructive',
  change_billing_cycle: 'spends',
  close_registry: 'destructive',
  create_bucket: 'spends',
  create_cluster_kubeconfig: 'sensitive',
  create_load_balancer: 'spends',
  create_object_storage_key: 'sensitive',
  create_registry_credential: 'sensitive',
  create_registry_kubernetes_manifest: 'sensitive',
  create_sandbox: 'spends',
  create_snapshot: 'spends',
  create_ticket: 'sensitive',
  create_volume: 'spends',
  delete_account_ssh_key: 'destructive',
  delete_billing_alert: 'destructive',
  delete_bucket: 'destructive',
  delete_cluster_pool: 'destructive',
  delete_firewall: 'destructive',
  delete_firewall_rule: 'destructive',
  delete_load_balancer: 'destructive',
  delete_network: 'destructive',
  delete_object_storage_key: 'destructive',
  delete_proxy_preset: 'destructive',
  delete_proxy_request: 'destructive',
  delete_registry_manifest: 'destructive',
  delete_registry_repository: 'destructive',
  delete_registry_tag: 'destructive',
  delete_sandbox: 'destructive',
  delete_service_rdns: 'disruptive',
  delete_snapshot: 'destructive',
  delete_volume: 'destructive',
  deploy_service: 'spends',
  destroy_service: 'destructive',
  detach_firewall: 'disruptive',
  detach_reserved_ip: 'disruptive',
  detach_volume: 'disruptive',
  disable_object_storage: 'destructive',
  enable_cluster_ha: 'spends',
  enable_object_storage: 'spends',
  enable_registry: 'spends',
  link_registry_cluster: 'sensitive',
  manage_account_contact: 'sensitive',
  manage_domain: 'sensitive',
  move_isp_global_ip: 'disruptive',
  move_isp_global_ips: 'disruptive',
  order_proxy: 'spends',
  place_isp_global_ips: 'disruptive',
  reboot_service: 'disruptive',
  regenerate_proxy_credentials: 'disruptive',
  register_domain: 'spends',
  register_domains: 'spends',
  reinstall_service: 'destructive',
  release_reserved_ip: 'destructive',
  remove_load_balancer_member: 'destructive',
  remove_proxy_whitelisted_ip: 'destructive',
  rename_cluster_pool: 'disruptive',
  renew_domain: 'spends',
  renew_proxy: 'spends',
  renew_service: 'spends',
  reply_ticket: 'sensitive',
  request_proxy_replacement: 'disruptive',
  request_quota_increase: 'sensitive',
  request_smtp_unblock: 'sensitive',
  reserve_ip: 'spends',
  reset_service_password: 'disruptive',
  resize_service: 'spends',
  restore_snapshot: 'destructive',
  revoke_cluster_kubeconfig: 'destructive',
  revoke_registry_credential: 'destructive',
  rotate_proxy: 'disruptive',
  rotate_registry_cluster_link: 'disruptive',
  set_cluster_scale: 'disruptive',
  set_domain_contacts: 'sensitive',
  set_domain_dns: 'disruptive',
  set_domain_nameservers: 'disruptive',
  set_proxy_auth_method: 'disruptive',
  set_proxy_auto_rotation: 'disruptive',
  set_proxy_auto_top_up: 'spends',
  set_proxy_credentials: 'disruptive',
  set_proxy_format: 'disruptive',
  set_proxy_ip_schedule: 'disruptive',
  set_registry_tier: 'spends',
  set_service_password: 'disruptive',
  set_service_rdns: 'disruptive',
  stop_service: 'disruptive',
  top_up_proxy: 'spends',
  transfer_domain: 'spends',
  unlink_registry_cluster: 'destructive',
  update_account: 'sensitive',
  update_bucket: 'sensitive',
  update_cluster_pool: 'disruptive',
  upgrade_service: 'spends',
};

const PLAIN_TOOLS = [
  'add_account_ssh_key',
  'add_firewall_rule',
  'add_load_balancer_member',
  'add_proxy_whitelisted_ip',
  'add_service_ssh_key_to_library',
  'attach_firewall',
  'attach_reserved_ip',
  'attach_volume',
  'close_ticket',
  'create_affiliate_link',
  'create_firewall',
  'create_network',
  'create_proxy_preset',
  'create_proxy_request',
  'create_service_backup',
  'mount_service_iso',
  'redeem_voucher',
  'resend_email_verification',
  'run_sandbox_code',
  'run_sandbox_command',
  'set_billing_alert',
  'set_proxy_auto_renew',
  'set_proxy_tags',
  'set_service_autorenew',
  'set_service_hostname',
  'set_service_tags',
  'start_service',
  'unmount_service_iso',
  'write_sandbox_file',
];

const SAFETY_TAG: Record<Kind, string> = {
  plain: 'Safety: plain write;',
  spends: 'Safety: SPENDS MONEY;',
  destructive: 'Safety: IRREVERSIBLE;',
  disruptive: 'Safety: DISRUPTIVE;',
  sensitive: 'Safety: SECURITY-SENSITIVE;',
};

// A write tool is any tool whose annotations say it is not read-only.
const writeTools = () => TOOLS.filter((t) => t.annotations.readOnlyHint === false);
const readTools = () => TOOLS.filter((t) => t.annotations.readOnlyHint === true);

// The tool-specific reason, as the factory embedded it in the Safety sentence.
function reasonOf(description: string): string {
  const m = /Safety: [A-Z -]+; this (.*)\. Requires confirm:true/.exec(description);
  assert.ok(m, `no gated Safety sentence in: ${description}`);
  return m[1];
}

test('safety: every tool (all 259) carries annotations; reads are readOnly, writes are not', () => {
  assert.equal(readTools().length + writeTools().length, TOOLS.length, 'every tool sets readOnlyHint');
  assert.equal(readTools().length, 133);
  assert.equal(writeTools().length, 126);
  for (const t of readTools()) {
    assert.deepEqual(
      t.annotations,
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      `${t.name} read annotations`,
    );
  }
});

test('safety: the gated set (97) and the plain set (29) are exactly the pinned ones', () => {
  const gated = writeTools().filter((t) => 'confirm' in t.inputSchema.properties).map((t) => t.name).sort();
  const plain = writeTools().filter((t) => !('confirm' in t.inputSchema.properties)).map((t) => t.name).sort();
  assert.deepEqual(gated, Object.keys(GATED_TOOLS).sort());
  assert.deepEqual(plain, [...PLAIN_TOOLS].sort());
  assert.equal(gated.length, 97);
  assert.equal(plain.length, 29);
});

test('safety: each write tool carries its kind (Safety tag + destructiveHint + openWorldHint)', () => {
  for (const t of writeTools()) {
    const kind: Kind = GATED_TOOLS[t.name] ?? 'plain';
    assert.ok(t.description.includes(SAFETY_TAG[kind]), `${t.name} must carry "${SAFETY_TAG[kind]}"`);
    assert.deepEqual(
      t.annotations,
      { readOnlyHint: false, destructiveHint: kind === 'destructive' || kind === 'disruptive', openWorldHint: true },
      `${t.name} write annotations for kind=${kind}`,
    );
  }
});

test('safety: every write description ends with exactly one "Safety:" sentence', () => {
  for (const t of writeTools()) {
    assert.equal(t.description.split('Safety:').length - 1, 1, `${t.name} must have exactly one Safety sentence`);
    const tail = t.description.slice(t.description.indexOf('Safety:'));
    assert.ok(
      tail === 'Safety: plain write; no charge, nothing torn down, runs without confirmation.' ||
        /^Safety: [A-Z -]+; this [^]*\. Requires confirm:true, only after the user [^]*\.$/.test(tail),
      `${t.name} Safety sentence must be the last sentence: ${tail}`,
    );
  }
  for (const t of readTools()) {
    assert.ok(!t.description.includes('Safety:'), `${t.name} is a read and carries no Safety sentence`);
  }
});

test('safety: no description carries stale hand-written safety phrasing', () => {
  for (const t of TOOLS) {
    for (const phrase of [/Plain write/, /not destructive/i, /not gated/i, /not exposed/i, /and\/or is irreversible/i]) {
      assert.doesNotMatch(t.description, phrase, `${t.name} description must not say ${phrase}`);
    }
    assert.ok(!t.description.includes('—'), `${t.name} description must not contain an em dash`);
  }
});

test('safety: every gated confirm property names the tool-specific reason', () => {
  for (const name of Object.keys(GATED_TOOLS)) {
    const t = findTool(name)!;
    const confirm = t.inputSchema.properties.confirm as { type: string; description: string };
    assert.equal(confirm.type, 'boolean', `${name} confirm type`);
    assert.ok(t.inputSchema.required?.includes('confirm'), `${name} must require confirm`);
    assert.ok(confirm.description.includes(reasonOf(t.description)), `${name} confirm description must name the reason`);
  }
});

// Minimal VALID domain args per gated tool (validation runs before the gate,
// so the refusal can only be observed with otherwise-valid input).
const ID = { id: 'res-1' };
const SVC = { service_id: 'svc-1' };
const GATED_ARGS: Record<string, Record<string, unknown>> = {
  add_cluster_pool: { ...SVC, name: 'workers', minimum: 1, maximum: 2 },
  add_service_ssh_key: { ...SVC, public_key: 'ssh-ed25519 AAAA' },
  apply_service_ssh_key_library: { ...SVC },
  attach_network_vm: { ...ID, serverId: 'vm-1' },
  cancel_proxy: { ...ID },
  cancel_service: { ...SVC },
  change_billing_cycle: { ...SVC, cycle: 'annually', expected_amount: 59.4 },
  close_registry: { handle: 'acme' },
  create_bucket: { name: 'assets', region: 'eu-central-1' },
  create_cluster_kubeconfig: { ...SVC, name: 'ci', role: 'view' },
  create_load_balancer: { name: 'lb', port: 80, memberServerIds: ['vm-1'] },
  create_object_storage_key: { name: 'ci', buckets: '*', access: 'read' },
  create_registry_credential: { name: 'ci', scope: 'pull' },
  create_registry_kubernetes_manifest: {},
  create_sandbox: {},
  create_snapshot: { ...SVC, name: 'before-upgrade' },
  create_ticket: { subject: 's', department: '1', priority: 'low', body: 'b' },
  create_volume: { sizeGb: 10 },
  delete_account_ssh_key: { ...ID },
  delete_billing_alert: {},
  delete_bucket: { ...ID, bucket_name: 'acme-assets' },
  delete_cluster_pool: { ...SVC, pool: 'workers' },
  delete_firewall: { ...ID },
  delete_firewall_rule: { ...ID, ruleId: 'r-1' },
  delete_load_balancer: { ...ID },
  delete_network: { ...ID },
  delete_object_storage_key: { ...ID },
  delete_proxy_preset: { ...ID, presetId: 'preset-1' },
  delete_proxy_request: { ...ID, reqId: 'q-1' },
  delete_registry_manifest: { repo: 'app', digest: `sha256:${'a'.repeat(64)}` },
  delete_registry_repository: { repo: 'app' },
  delete_registry_tag: { repo: 'app', tag: '1.0' },
  delete_sandbox: { id: 'sbx-1' },
  delete_service_rdns: { ...SVC },
  delete_snapshot: { ...ID },
  delete_volume: { ...ID },
  deploy_service: { productId: 'sku-1' },
  destroy_service: { ...SVC },
  detach_firewall: { ...ID, serverId: 'vm-1' },
  detach_reserved_ip: { ...ID },
  detach_volume: { ...ID, serverId: 'vm-1' },
  disable_object_storage: {},
  enable_cluster_ha: { ...SVC },
  enable_object_storage: {},
  enable_registry: { handle: 'acme', tier: 'free' },
  link_registry_cluster: { ...SVC },
  manage_account_contact: { action: 'delete', id: 1 },
  manage_domain: { ...ID, action: 'epp' },
  move_isp_global_ip: { ...ID, proxyId: 1, locationId: 10 },
  move_isp_global_ips: { ...ID, moves: [{ proxyId: 1, locationId: 10 }] },
  order_proxy: { kind: 'residential-gb', gb: 1 },
  place_isp_global_ips: { ...ID, placements: [{ locationId: 10, count: 1 }] },
  reboot_service: { ...SVC },
  regenerate_proxy_credentials: { ...ID },
  register_domain: { domain: 'example.com' },
  register_domains: { domains: ['example.com', 'example.net'] },
  reinstall_service: { ...SVC, imageId: 'ubuntu-24.04' },
  release_reserved_ip: { ...ID },
  remove_load_balancer_member: { ...ID, memberId: 'm-1' },
  remove_proxy_whitelisted_ip: { ...ID, ip: '203.0.113.5' },
  rename_cluster_pool: { ...SVC, pool: 'workers', name: 'pool2' },
  renew_domain: { ...ID },
  renew_proxy: { ...ID },
  renew_service: { ...SVC },
  reply_ticket: { ...ID, body: 'b' },
  request_proxy_replacement: { ...ID },
  request_quota_increase: { requested: { cores: 16 }, reason: 'scaling the prod cluster' },
  request_smtp_unblock: {
    ...SVC, purpose: 'transactional', software: 'Postfix', domains: ['example.com'], spf: true, dkim: true,
    dmarc: true, recipients: 'own_users', messagesPerDay: 100, acceptPolicy: true,
  },
  reserve_ip: {},
  reset_service_password: { ...SVC, password: 'supersecret1' },
  resize_service: { ...SVC, flavor: 'c-2vcpu-4gb' },
  restore_snapshot: { ...SVC, snapshotId: '0b6f1c2e-6d1a-4f43-9c3e-2a7d9e8f1b20' },
  revoke_cluster_kubeconfig: { ...SVC, credential_id: 'c-1' },
  revoke_registry_credential: { id: '11111111-1111-1111-1111-111111111111' },
  rotate_proxy: { ...ID },
  rotate_registry_cluster_link: { ...SVC },
  set_cluster_scale: { ...SVC, minimum: 1, maximum: 2 },
  set_domain_contacts: { ...ID, contact: { city: 'X' } },
  set_domain_dns: { ...ID, records: [] },
  set_domain_nameservers: { ...ID, nameservers: ['ns1.example.com', 'ns2.example.com'] },
  set_proxy_auth_method: { ...ID, method: 'password' },
  set_proxy_auto_rotation: { ...ID, enabled: true, intervalMinutes: 30 },
  set_proxy_auto_top_up: { ...ID, enabled: true, thresholdGb: 2, packageGb: 10, monthlyMax: 3 },
  set_proxy_credentials: { ...ID, username: 'u', password: 'p' },
  set_proxy_format: { ...ID, protocol: 'socks' },
  set_proxy_ip_schedule: { ...ID, mode: 'managed' },
  set_registry_tier: { tier: 'starter' },
  set_service_password: { ...SVC, password: 'supersecret1' },
  set_service_rdns: { ...SVC, hostname: 'mail.example.com' },
  stop_service: { ...SVC },
  top_up_proxy: { ...ID, gb: 10 },
  transfer_domain: { domain: 'example.com', epp: 'code' },
  unlink_registry_cluster: { ...SVC },
  update_account: { city: 'X' },
  update_bucket: { ...ID, public: true },
  update_cluster_pool: { ...SVC, pool: 'workers', maximum: 3 },
  upgrade_service: { ...SVC, newProductId: 'p2', cycle: 'monthly' },
};

function recordingClient(): { client: RareCloudClient; calls: string[] } {
  const calls: string[] = [];
  const rec = (m: string) => async (path: string) => {
    calls.push(`${m} ${path}`);
    return { ok: true };
  };
  const client = { get: rec('GET'), post: rec('POST'), put: rec('PUT'), patch: rec('PATCH'), delete: rec('DELETE') };
  return { client: client as unknown as RareCloudClient, calls };
}

test('safety: every gated tool refuses without confirm, names its reason, and makes NO request', async () => {
  assert.deepEqual(Object.keys(GATED_ARGS).sort(), Object.keys(GATED_TOOLS).sort(), 'args table covers every gated tool');
  for (const [name, args] of Object.entries(GATED_ARGS)) {
    const t = findTool(name)!;
    for (const confirm of [undefined, false]) {
      const { client, calls } = recordingClient();
      const result = await t.handler(client, confirm === undefined ? { ...args } : { ...args, confirm });
      const text = result.content[0].type === 'text' ? result.content[0].text : '';
      assert.equal(result.isError, true, `${name} must refuse without confirm`);
      assert.ok(text.startsWith(`Error: ${name} was NOT executed because it `), `${name} refusal: ${text}`);
      assert.ok(text.includes(`: it ${reasonOf(t.description)}.`), `${name} refusal must name the reason: ${text}`);
      assert.deepEqual(calls, [], `${name} must make no request without confirm`);
    }
    // ...and the same args with confirm:true do reach the API (the args are valid).
    const { client, calls } = recordingClient();
    await t.handler(client, { ...args, confirm: true });
    assert.equal(calls.length, 1, `${name} must dispatch exactly one request with confirm:true`);
  }
});

// Tools whose RESULT holds a live credential carry the standard SECURITY
// sentence exactly once; no other tool carries it.
const RETURNS_SECRET = [
  'create_cluster_kubeconfig',
  'create_object_storage_key',
  'create_registry_credential',
  'create_registry_kubernetes_manifest',
  'deploy_service',
  'download_cluster_kubeconfig',
  'get_cluster_kubeconfig',
  'get_proxy_auth',
  'get_proxy_list',
  'get_proxy_request_list',
  'get_proxy_vpn_config',
  'get_residential_global_credentials',
  'list_account_emails',
  'order_proxy',
  'regenerate_proxy_credentials',
  'reinstall_service',
];

test('safety: exactly the credential-returning tools carry the standard SECURITY sentence, once', () => {
  const RESULT_SECRET = /SECURITY: the result contains [^]*?, a live credential\. Treat it as a secret\. When the result has secretDelivery, the value is not in it: [^]*? Only with inline delivery is the value itself in the result: do not repeat it to the user, or write it to files or logs, unless the user explicitly asks; pass it straight to whatever needs it\./g;
  for (const t of TOOLS) {
    const n = (t.description.match(RESULT_SECRET) ?? []).length;
    assert.equal(n, RETURNS_SECRET.includes(t.name) ? 1 : 0, `${t.name}: SECURITY result sentence count`);
  }
});

test('safety: tools that take a secret as input carry the never-echo sentence', () => {
  for (const name of ['set_service_password', 'reset_service_password', 'set_proxy_credentials', 'create_sandbox']) {
    assert.match(findTool(name)!.description, /SECURITY: treat .* you pass in as a secret \(a live credential\): never echo the value back/, name);
  }
});

test('safety: every serverId parameter says it is the cloud VM service_id from list_services', () => {
  for (const t of TOOLS) {
    for (const key of ['serverId', 'memberServerIds']) {
      const prop = t.inputSchema.properties[key] as { description?: string } | undefined;
      if (!prop) continue;
      assert.match(prop.description ?? '', /service_id from list_services/, `${t.name}.${key}`);
    }
  }
});

test('descriptions: every id parameter names the specific tool its value comes from', () => {
  // Caller-chosen ids (not looked up anywhere) are exempt.
  const CALLER_CHOSEN = new Set(['add_service_ssh_key.id']);
  for (const t of TOOLS) {
    for (const [key, prop] of Object.entries(t.inputSchema.properties)) {
      if (!/(^id$|Id$|_id$|Ids$)/.test(key) || key === 'taxId' || CALLER_CHOSEN.has(`${t.name}.${key}`)) continue;
      const d = (prop as { description?: string }).description ?? '';
      assert.match(d, /\b(list|get)_[a-z_]+[a-z]\b/, `${t.name}.${key} must name its source tool: "${d}"`);
      assert.ok(!d.includes('list_*'), `${t.name}.${key} must name a concrete tool, not list_*: "${d}"`);
    }
  }
});

// ---------------------------------------------------------------------------
// IDEMPOTENCY KEYS. A write tool takes `idempotency_key` exactly when it POSTs
// to a route the API covers (idempotency.ts mirrors the API's list). Proven by
// running every write tool with valid args against a recording client and
// matching the request it actually makes, so a new POST tool on a covered route
// that forgets `idempotent: true` (or a flag on an exempt route) fails here.
// ---------------------------------------------------------------------------

const PLAIN_ARGS: Record<string, Record<string, unknown>> = {
  add_account_ssh_key: { name: 'laptop', publicKey: 'ssh-ed25519 AAAA' },
  add_firewall_rule: { ...ID, direction: 'inbound', protocol: 'tcp' },
  add_load_balancer_member: { ...ID, serverId: 'vm-1', port: 80 },
  add_proxy_whitelisted_ip: { ...ID, ip: '203.0.113.5' },
  add_service_ssh_key_to_library: { ...SVC, name: 'k', key: 'ssh-ed25519 AAAA' },
  attach_firewall: { ...ID, serverId: 'vm-1' },
  attach_reserved_ip: { ...ID, serverId: 'vm-1' },
  attach_volume: { ...ID, serverId: 'vm-1' },
  close_ticket: { ...ID },
  create_affiliate_link: { destination: 'https://rarecloud.io/' },
  create_firewall: { name: 'web' },
  create_network: { name: 'vpc' },
  create_proxy_preset: { ...ID, name: 'us-sticky' },
  create_proxy_request: { ...ID, countryId: 1, proxyCount: 1, rotationInterval: 'all' },
  create_service_backup: { ...SVC },
  mount_service_iso: { ...SVC, iso_url: 'https://example.com/a.iso' },
  redeem_voucher: { code: 'CODE' },
  resend_email_verification: {},
  run_sandbox_code: { id: 'sbx-1', language: 'python', code: 'print(1)' },
  run_sandbox_command: { id: 'sbx-1', cmd: 'ls' },
  set_billing_alert: { thresholdCents: 1000 },
  set_proxy_auto_renew: { ...ID, enabled: true },
  set_proxy_tags: { ...ID, tags: ['scraping'] },
  set_service_autorenew: { ...SVC, enabled: true },
  set_service_hostname: { ...SVC, hostname: 'web-1' },
  set_service_tags: { ...SVC, tags: ['web'] },
  start_service: { ...SVC },
  unmount_service_iso: { ...SVC },
  write_sandbox_file: { id: 'sbx-1', path: '/tmp/a.txt', content: 'x' },
};

// The tools that take idempotency_key, pinned by name (the README lists them).
const IDEMPOTENT_TOOLS = [
  'add_account_ssh_key',
  'add_cluster_pool',
  'add_firewall_rule',
  'add_load_balancer_member',
  'add_proxy_whitelisted_ip',
  'add_service_ssh_key',
  'add_service_ssh_key_to_library',
  'cancel_service',
  'change_billing_cycle',
  'create_bucket',
  'create_cluster_kubeconfig',
  'create_firewall',
  'create_load_balancer',
  'create_network',
  'create_object_storage_key',
  'create_proxy_preset',
  'create_proxy_request',
  'create_registry_credential',
  'create_sandbox',
  'create_service_backup',
  'create_snapshot',
  'create_ticket',
  'create_volume',
  'deploy_service',
  'enable_cluster_ha',
  'enable_object_storage',
  'enable_registry',
  'link_registry_cluster',
  'manage_account_contact',
  'move_isp_global_ip',
  'move_isp_global_ips',
  'order_proxy',
  'place_isp_global_ips',
  'reboot_service',
  'redeem_voucher',
  'register_domain',
  'register_domains',
  'reinstall_service',
  'renew_domain',
  'renew_proxy',
  'renew_service',
  'reply_ticket',
  'request_proxy_replacement',
  'request_quota_increase',
  'reserve_ip',
  'reset_service_password',
  'resize_service',
  'set_cluster_scale',
  'start_service',
  'stop_service',
  'top_up_proxy',
  'transfer_domain',
  'upgrade_service',
];

function recordingClientWithOpts() {
  const calls: Array<{ method: string; path: string; idempotent: boolean }> = [];
  const rec = (method: string) => async (path: string, _body?: unknown, opts?: PostOptions) => {
    calls.push({ method, path, idempotent: Boolean(opts?.idempotent) });
    return { ok: true };
  };
  const client = { get: rec('GET'), post: rec('POST'), put: rec('PUT'), patch: rec('PATCH'), delete: rec('DELETE') };
  return { client: client as unknown as RareCloudClient, calls };
}

test('idempotency: idempotency_key is offered exactly by the tools that POST to a covered route', async () => {
  const ARGS = { ...GATED_ARGS, ...PLAIN_ARGS };
  assert.deepEqual(Object.keys(ARGS).sort(), writeTools().map((t) => t.name).sort(), 'args table covers every write tool');
  const offered: string[] = [];
  for (const t of writeTools()) {
    const { client, calls } = recordingClientWithOpts();
    const r = await t.handler(client, { ...ARGS[t.name], confirm: true });
    // (a result formatter may still reject the canned answer; the request is what counts)
    assert.equal(calls.length, 1, `${t.name} args must be valid and make one request: ${JSON.stringify(r.content)}`);
    const covered = calls[0].method === 'POST' && isIdempotentPostPath(calls[0].path);
    const hasKey = 'idempotency_key' in t.inputSchema.properties;
    assert.equal(hasKey, covered, `${t.name} (${calls[0].method} ${calls[0].path}): idempotency_key offered=${hasKey}, route covered=${covered}`);
    assert.equal(calls[0].idempotent, covered, `${t.name} must use the idempotent POST path exactly when covered`);
    if (hasKey) offered.push(t.name);
  }
  assert.deepEqual(offered.sort(), [...IDEMPOTENT_TOOLS].sort());
});

test('idempotency: no read tool and no non-POST tool offers idempotency_key', () => {
  for (const t of TOOLS) {
    if (!('idempotency_key' in t.inputSchema.properties)) continue;
    assert.ok(IDEMPOTENT_TOOLS.includes(t.name), `${t.name} offers idempotency_key but is not pinned`);
    assert.equal(t.annotations.readOnlyHint, false, `${t.name} is a read`);
  }
});

// ---------------------------------------------------------------------------
// PER-RESOURCE API ACCESS. The switch endpoints have NO tool: only a console
// session can change API access. Proven on the requests the write tools
// actually make (not only on names), plus the read tool that lists the state.
// ---------------------------------------------------------------------------

test('api access: no tool ever calls the api-access switch endpoints (only a console session can change API access)', async () => {
  const ARGS = { ...GATED_ARGS, ...PLAIN_ARGS };
  for (const t of writeTools()) {
    const { client, calls } = recordingClientWithOpts();
    await t.handler(client, { ...ARGS[t.name], confirm: true });
    for (const c of calls) {
      assert.doesNotMatch(c.path, /\/api-access(\?|$)/, `${t.name} must not reach ${c.method} ${c.path}`);
    }
  }
  for (const t of TOOLS) {
    assert.ok(t.name === 'list_api_access' || !/api_access/.test(t.name), `${t.name}: only list_api_access may exist`);
  }
});

test('api access: list_api_access is a read of GET /v1/api-access', async () => {
  const t = findTool('list_api_access')!;
  assert.equal(t.annotations.readOnlyHint, true);
  assert.match(t.description, /^Resources the user made read-only for agents and API tokens\. Check before planning changes; these cannot be changed by any tool\./);
  const { client, calls } = recordingClient();
  await t.handler(client, {});
  assert.deepEqual(calls, ['GET /v1/api-access']);
});

test('api access: the service and domain reads mention apiAccess', () => {
  for (const name of ['list_services', 'get_service', 'list_domains', 'get_domain']) {
    assert.match(findTool(name)!.description, /apiAccess \("full", or "read_only"/, name);
  }
});
