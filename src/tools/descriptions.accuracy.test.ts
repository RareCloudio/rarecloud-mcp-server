// Tool descriptions are public documentation: an agent acts on them. These pin
// the sentences found false or stale against the API on 2026-11-03.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, findTool } from './index.js';

function description(name: string): string {
  const tool = findTool(name);
  assert.ok(tool, `no tool ${name}`);
  return tool.description;
}

const MUST_SAY: Array<[string, RegExp]> = [
  ['renew_proxy', /ISP and GB plans/],
  ['renew_proxy', /bandwidth is used up/],
  ['set_proxy_auto_renew', /ISP and mobile/],
  ['renew_service', /paid/],
  ['redeem_voucher', /bonus/],
  ['get_bonus_ledger', /voucher/],
  ['get_billing_state', /ok or suspended/],
  ['create_load_balancer', /public IP included/],
  ['cancel_service', /Legacy services only/],
  ['apply_service_ssh_key_library', /empty list changes nothing/],
  ['apply_service_ssh_key_library', /stopped and started/],
  ['apply_service_ssh_key_library', /Keys already installed stay/],
  ['add_service_ssh_key', /stopped and started/],
  ['get_account_limits', /get_quota_limits/],
  ['request_quota_increase', /opens a support ticket/],
  ['create_sandbox', /default size/],
  ['list_ssh_keys', /list_account_ssh_keys/],
  ['add_firewall_rule', /SMTP_EGRESS_NOT_APPROVED/],
  ['attach_firewall', /SMTP_EGRESS_NOT_APPROVED/],
  ['attach_network_vm', /SMTP_EGRESS_NOT_APPROVED/],
  ['deploy_service', /SMTP_EGRESS_NOT_APPROVED/],
  ['get_proxy', /closedReason/],
  ['get_proxy_bandwidth', /exhausted/],
  ['list_proxy_requests', /bandwidth is used up/],
  ['create_proxy_request', /bandwidth is used up/],
  ['cancel_proxy', /bandwidth is used up/],
  ['list_proxies', /mobile/],
  ['list_proxies', /isp-global/],
  ['list_proxies', /residential-global/],
  ['list_proxies', /apiAccess/],
  ['get_proxy', /isp-global/],
  ['get_proxy', /residential-global/],
  ['get_proxy_catalog', /get_isp_global_catalog/],
  ['get_proxy_catalog', /get_residential_global_catalog/],
  ['get_proxy_catalog', /get_mobile_proxy_prices/],
  ['get_proxy_bandwidth', /residential-global/],
  ['get_proxy_bandwidth', /residential-gb/],
  ['get_residential_global_credentials', /Password rotation is not supported/],
  ['get_proxy_vpn_config', /OpenVPN/],
  ['get_proxy_vpn_config', /WireGuard/],
  ['order_proxy', /isp-global/],
  ['order_proxy', /residential-global/],
  ['order_proxy', /mobile-4g/],
  ['order_proxy', /mobile-multisim/],
  ['order_proxy', /test24h/],
  ['renew_proxy', /months/],
  ['renew_proxy', /test24h/],
  ['renew_proxy', /1 period \(1 month\) at a time with no multi-period bulk discount/],
  ['list_proxy_ips', /proxyId.*username.*country.*region.*city.*isp.*asn.*changesLeft/],
  ['get_isp_global_catalog', /planSizes.*cycle.*maxChangesPerIp.*endpoint.*availability/],
  ['top_up_proxy', /Idempotency-Key/],
  ['top_up_proxy', /get_residential_global_catalog/],
  ['upgrade_service', /change_billing_cycle/],
  ['list_upgrade_options', /list_billing_cycle_options/],
  ['list_catalog_listings', /apps/],
  ['list_catalog_listings', /minVcpu, minRamMb, minDiskGb, login\?/],
  ['list_catalog_listings', /what to send as app/],
  ['list_catalog_listings', /\{email\}/],
  ['list_catalog_listings', /SSH as root/],
  ['list_catalog_listings', /username to sign in with \(for example admin\)/],
  ['list_catalog_listings', /minRamMb is in MB while the card's specs\.ram_gb is in GB/],
  ['get_service', /app\.status/],
  ['get_service', /server is not active yet/],
  ['get_service', /any other or missing status as unknown/],
  ['get_service', /installing, ready/],
  ['get_service', /app\.step/],
  ['get_service', /45 minutes/],
  ['get_service', /same step for 3 minutes/],
  ['get_service', /10 minutes after the server is active/],
  ['get_service', /every 10 to 15 s/],
  ['get_service', /at most 50 minutes after the server is active/],
  ['deploy_service', /appUrl/],
  ['deploy_service', /serverPassword/],
  ['deploy_service', /set_service_password/],
  ['check_order', /app/],
  ['list_services', /include="power"/],
  ['list_services', /up to 30 seconds old/],
  ['list_services', /unknown never means running/],
  ['get_provisioning_state', /"pending"/],
  ['get_provisioning_state', /"building"/],
  ['get_provisioning_state', /stopped making progress/],
  ['get_provisioning_state', /running server past the 90-minute limit counts as "ready"/],
  ['get_provisioning_state', /"ready"/],
  ['get_provisioning_state', /"failed"/],
  ['get_provisioning_state', /"unknown"/],
  ['get_provisioning_state', /90 minutes/],
  ['get_provisioning_state', /30 seconds/],
  ['get_service_rdns', /legacy VPS/],
  ['set_service_rdns', /legacy VPS/],
  ['delete_service_rdns', /legacy VPS/],
  ['get_proxy_ip_schedule', /lastChangeBatch/],
  ['get_proxy_ip_schedule', /nextChangeBatch/],
  ['get_proxy_ip_schedule', /409 CONFLICT/],
  ['get_proxy_ip_schedule', /unprovisioned/],
  ['get_proxy_ip_schedule', /null/],
  ['set_proxy_ip_schedule', /managed/],
  ['set_proxy_ip_schedule', /30 minutes apart/],
  ['set_proxy_ip_schedule', /account batches/],
  ['set_proxy_ip_schedule', /replaces the whole saved schedule/],
  ['set_proxy_ip_schedule', /including when pausing with enabled:false/],
  ['get_proxy_auto_rotation', /Deprecated.*2026-12-10 10:00 UTC.*get_proxy_ip_schedule/],
  ['set_proxy_auto_rotation', /Deprecated.*2026-12-10 10:00 UTC.*set_proxy_ip_schedule/],
  ['rotate_proxy', /instant on-demand IP rotation/i],
  ['rotate_proxy', /60-second minimum cooldown/],
  ['rotate_proxy', /Only new connections switch to the fresh IP/],
  ['rotate_proxy', /previousIp.*newIp.*cooldownSeconds.*nextAllowedAt/],
  ['rotate_proxy', /409 ROTATION_MANAGED/],
  ['rotate_proxy', /409 CONFLICT/],
  ['rotate_proxy', /503 BACKEND_UNAVAILABLE.*502 BACKEND_BAD_RESPONSE/],
  ['rotate_proxy', /may be null/],
  ['get_proxy_list', /rotationUrl/],
  ['get_proxy_list', /do not fetch it yourself, call rotate_proxy to rotate/],
  ['get_proxy_list', /rotationUrl \/ statusUrl bearer links/],
  ['get_proxy_list', /60-second minimum cooldown/],
  ['get_proxy_list', /statusUrl/],
  ['get_proxy_list', /VPN config file/],
  ['get_proxy_ip_schedule', /rotate_proxy/],
  ['set_proxy_ip_schedule', /rotate_proxy/],
];

const MUST_NOT_SAY: Array<[string, RegExp]> = [
  ['renew_proxy', /ISP proxy services only/],
  ['set_proxy_auto_renew', /ISP proxy services only/],
  ['renew_service', /settles it from the account balance/],
  ['redeem_voucher', /adding credit/],
  ['get_credit_ledger', /voucher/],
  ['get_billing_state', /grace-period/],
  ['create_load_balancer', /each billed hourly/],
  ['request_proxy_replacement', /support ticket/],
  ['request_proxy_replacement', /from the provider/],
  ['create_load_balancer', /EUR 9/],
  ['list_payment_methods', /WHMCS/],
  ['get_bonus_balance', /WHMCS/],
  ['get_bonus_ledger', /WHMCS/],
  ['cancel_service', /stops it now/],
  ['apply_service_ssh_key_library', /replac/],
  ['apply_service_ssh_key_library', /removes them all/],
  ['add_service_ssh_key', /running service/],
  ['get_account_limits', /DNS zones/],
  ['request_quota_increase', /a large one/],
  ['create_sandbox', /picks size and price/],
  ['list_ssh_keys', /not account-wide/],
  ['get_credit_balance', /Pattern A/],
  ['cancel_proxy', /upstream teardown/],
  ['list_proxy_replacement_locations', /proxy provider/],
  ['list_registry_tiers', /before launch/],
  ['list_billing_cycle_options', /WHMCS/],
  ['change_billing_cycle', /WHMCS/],
  ['get_provisioning_state', /Virtualizor|WHMCS/],
  ['list_services', /Virtualizor|WHMCS/],
  ['order_proxy', /Mobile lines cannot be ordered/],
  ['get_isp_global_catalog', /bulk period discounts/],
  ['rotate_proxy', /Deprecated/i],
  ['rotate_proxy', /2026-12-10/],
  ['rotate_proxy', /open connections drop/i],
  ['get_proxy_list', /legacy rotationUrl retires/i],
  ['get_proxy_list', /2026-12-10/],
];

test('descriptions: say what the API does', () => {
  for (const [name, re] of MUST_SAY) {
    assert.match(description(name), re, `${name} should match ${re}`);
  }
});

test('descriptions: no longer say what the API does not do', () => {
  for (const [name, re] of MUST_NOT_SAY) {
    assert.doesNotMatch(description(name), re, `${name} should not match ${re}`);
  }
});

test('descriptions: the registry launched, so no tool says "until the registry launches"', () => {
  for (const t of TOOLS) {
    assert.doesNotMatch(t.description, /Until the registry launches/, t.name);
  }
});

test('list_catalog_products: kind offers every kind the API filter accepts for sale', () => {
  const kind = findTool('list_catalog_products')!.inputSchema.properties.kind as { enum: string[] };
  for (const k of ['cloud_loadbalancer', 'cloud_reserved_ip', 'cloud_object_storage', 'legacy_vps', 'cloud_compute']) {
    assert.ok(kind.enum.includes(k), `kind enum should include ${k}`);
  }
});
