# Changelog

All notable changes to `@rarecloudio/mcp-server` are recorded here.

## 0.13.0 (2026-12-22)

Totals: **259 tools** (unchanged): **133 reads**, **126 writes** (**97 gated**, 29 plain), 53 take `idempotency_key`. No tool, input or scope was renamed or removed.

### Changed: credentials no longer appear in the chat

- The local (stdio) server saves each credential to a file in `~/.rarecloud/secrets` (directory `0700`, file `0600`) and returns its path. This covers kubeconfigs, S3 keys, registry credentials and manifests, generated server and app passwords, proxy logins and lists, VPN configs, and the body of an account email. One tool call writes one file: the value itself (`.yaml`, `.ovpn`, `.conf`, `.txt`, `.html`), a `.env` for an S3 key, or JSON for a proxy list.
- `RARECLOUD_MCP_INLINE_SECRETS=1` in the server's environment gives the previous behaviour back.
- If a file cannot be written, the result says how to get the credential again, or a new one. It never falls back to showing the value. A directory that cannot be used stops a tool that creates something before anything is sent.
- A credential that no tool declares is withheld too, by the name of its field (`password`, `token`, `secretAccessKey` and the like), so a new field in an API answer cannot reach the chat first.
- `list_account_emails` treats the HTML body of an email as a credential, because the delivery email of a server holds its password.
- The note on an idempotent replay gives the next step for a credential that was lost with the first answer.
- `deploy_service`, `reinstall_service`, `set_service_password`, `reset_service_password` and `set_proxy_credentials` tell the agent never to make up a password and never to ask for one in the chat. `deploy_service` no longer suggests sending your own `rootPassword`.

### Added: `secretDelivery` for library callers

- `createRareCloudMcpServer({ secretDelivery })` takes `inline` (the default, as in 0.12.0), `link` (asks the API for console links with `X-RareCloud-Secret-Delivery: link` and shows no value even when the API ignores it) or `file`.
- Each tool that returns a credential declares where it is in `TOOLS[].secretFields`. A tool marked as returning one cannot be made without it.

## 0.12.0 (2026-12-20)

Totals: **259 tools** (was 231): **133 reads** (+18), **126 writes** (+10: **97 gated**, 29 plain), 53 take `idempotency_key` (54 mirrored covered POST routes). No tool was renamed or removed.

### Added: ISP Proxies Global (9 tools)

- Reads (`services:read`): `get_isp_global_catalog` (`GET /v1/proxies/isp-global/catalog`), `list_isp_global_countries` (`GET /v1/proxies/isp-global/location-countries`), `list_isp_global_locations` (`GET /v1/proxies/isp-global/locations`, filterable by `country`, `region`, `city`, `q`, `page`), `list_proxy_locations` (`GET /v1/proxies/{id}/locations`), `list_proxy_ips` (`GET /v1/proxies/{id}/ips`, per-IP list with `proxyId` and `changesLeft`, no passwords), and `get_proxy_usage` (`GET /v1/proxies/{id}/usage?days=7|30|90`).
- Writes (`services:write`, disruptive, gated with `confirm:true`, idempotent): `place_isp_global_ips` (`POST /v1/proxies/{id}/ips/place`), `move_isp_global_ip` (`POST /v1/proxies/{id}/ips/{proxyId}/location`), and `move_isp_global_ips` (`POST /v1/proxies/{id}/ips/location`, supports `dryRun:true`).

### Added: Residential Proxies Global (12 tools)

- Reads (`services:read`): `get_residential_global_catalog` (`GET /v1/proxies/residential-global/catalog`), `list_residential_global_countries` (`GET /v1/proxies/residential-global/geo/countries`), `list_residential_global_regions` (`GET /v1/proxies/residential-global/geo/regions`), `list_residential_global_cities` (`GET /v1/proxies/residential-global/geo/cities`), `list_residential_global_asns` (`GET /v1/proxies/residential-global/geo/asns`), `get_residential_global_credentials` (`GET /v1/proxies/{id}/credentials`, **live secret**), `get_proxy_auto_top_up` (`GET /v1/proxies/{id}/auto-top-up`), and `list_proxy_presets` (`GET /v1/proxies/{id}/presets`).
- Writes (`services:write`): `top_up_proxy` (`POST /v1/proxies/{id}/top-up`, spends, gated, idempotent), `set_proxy_auto_top_up` (`PUT /v1/proxies/{id}/auto-top-up`, spends, gated), `create_proxy_preset` (`POST /v1/proxies/{id}/presets`, plain, idempotent, validates sticky/bulk/sid/geo rules locally), and `delete_proxy_preset` (`DELETE /v1/proxies/{id}/presets/{presetId}`, destructive, gated).

### Added: mobile pricing, VPN config, tags, protocol switch, credential regeneration, and per-request live check (7 tools)

- Reads (`services:read`): `get_mobile_proxy_prices` (`GET /v1/proxies/mobile/prices`), `get_proxy_vpn_config` (`GET /v1/proxies/{id}/vpn-config`, plain text via `getText`, **live secret**), `list_proxy_tags` (`GET /v1/proxies/tags`), and `check_proxy_request` (`POST /v1/proxies/{id}/proxy-requests/{reqId}/check`, read-only live check of one legacy GB proxy-request).
- Writes (`services:write`): `set_proxy_tags` (`PUT /v1/proxies/{id}/tags`, plain), `set_proxy_format` (`POST /v1/proxies/{id}/format`, disruptive, gated, US ISP HTTP/SOCKS switch), and `regenerate_proxy_credentials` (`POST /v1/proxies/{id}/auth/credentials/regenerate`, disruptive, gated, **live secret**).

### Updated: existing proxy tools

- `order_proxy` now supports all 5 proxy families: `isp-global`, `residential-global`, `mobile-4g` / `mobile-multisim` (including 1-day `test24h` trials; `mobile-vpn` and Austria `at` are retired for new orders), legacy `residential-isp` (default when `kind` is omitted, plus optional `replacements`), and legacy `residential-gb` (plus optional `payg`).
- `renew_proxy` now supports `months` (`1`, `2`, `3`, `6`, or `12`) for mobile renewals and upgrading 1-day `test24h` mobile lines to a full term, alongside `periods` (`1`, `3`, `6`, or `12`) for ISP, ISP Global, and GB plans (Residential Global renews 1 period at a time with no multi-period bulk discount; passing both `periods` and `months` is rejected locally).
- `list_proxies` accepts an optional `tag` filter (`?tag=...`, backward-compatible with `{}`) and lists all 7 proxy kinds plus `apiAccess`.
- Updated descriptions on `get_proxy_catalog`, `get_proxy`, `get_proxy_list`, `get_proxy_bandwidth`, `check_proxy`, `set_proxy_auto_renew`, and `cancel_proxy` to reflect full proxy product parity.

## 0.11.0 (2026-12-08)

Totals: **231 tools** (was 229): **115 reads** (+1), **116 writes** (+1: **89 gated**, 27 plain), 48 take `idempotency_key`. No tool was renamed or removed.

### Added: mobile proxy IP schedules

- `get_proxy_ip_schedule` (`GET /v1/proxies/{id}/ip-schedule`, read): inspect a 4G mobile (`mobile-4g`) or legacy mobile VPN (`mobile-vpn`) line's IP change mode (`managed` or `times`), whether a custom daily schedule is `enabled` or paused, its IANA `timeZone`, named `batches`, daily `times`, and `lastChange` / `lastChangeBatch` and `nextChange` / `nextChangeBatch`. Multi-SIM (`mobile-multisim`) rotates automatically from a pool and answers `409 CONFLICT`.
- `set_proxy_ip_schedule` (`PUT /v1/proxies/{id}/ip-schedule`, disruptive write, `services:write`, requires `confirm:true`): switch between `mode: "managed"` (network-managed IP changes; preserves saved batch times) and `mode: "times"` (1 to 24 exact daily 24-hour `HH:MM` change times spaced at least 30 minutes apart including across midnight, assigned to named account batches in an IANA `timeZone`, with `enabled: false` to pause without losing saved times). Canonicalizes IANA time zones and validates all bounds locally before hitting the API.

### Updated: mobile rotation cutover (2026-12-10 10:00 UTC)

- `get_proxy_auto_rotation`, `set_proxy_auto_rotation`, and `rotate_proxy` remain registered for backward compatibility and are now marked deprecated: they retire on `2026-12-10 10:00 UTC` (returning `409 ROTATION_MANAGED` after cutover) and point agents to `get_proxy_ip_schedule` / `set_proxy_ip_schedule` (or Multi-SIM for constant IP changes).
- `get_proxy_list` now documents mobile proxy endpoints, the optional branded `statusUrl` (current IP check link), and the retirement of legacy `rotationUrl` on `2026-12-10 10:00 UTC`.

## 0.10.1 (2026-12-04)

Totals unchanged: 229 tools, 114 reads, 115 writes (88 gated, 27 plain), 48 take
`idempotency_key`. No tool was added, renamed or removed.

### Fixed: what the order password opens on a one-click app

- The `rootPassword` rules now list every rule the API checks: besides one
  uppercase letter and one digit, a lowercase letter or one of
  `! # $ % * ? @ ^ _`. Before, an agent could make up a password that met every
  stated rule and still got a 400.
- The replay note for an app order now names `set_service_password`, the
  tool that sets a legacy VPS root password (`reset_service_password` is for
  cloud VMs and refused a VPS), and also covers an app ordered by raw
  `configOptions` without `app`.
- A missing `appLogin` is described as "usually no app login", with the plan
  card's `apps[].login` or `get_service` `app.login` as the way to be sure.
- `deploy_service` no longer calls the order password "the app's admin
  password". It is the server's root password; for an app with a web login of
  its own (`appLogin` a username or an email) it is also that login's first
  password; for an app whose `appLogin` is `root` (GitHub Runner, GitLab Runner,
  Qdrant, PostgreSQL) it opens a page on the server, and the app's own secret (such as
  Qdrant's API key) is made on the server and shown on that page, never
  returned by the API. The tool description, the `rootPassword` and `app` field
  descriptions and the README say so, as the API contract and the CLI do.
- When an app order returns a generated `appPassword`, the result now adds a
  short note after the order answer that follows `appLogin` (web login, `root`,
  or no login), the way `rarecloud server create` prints it. An answer without
  `appLogin` gets the root password text only.
- The replay note for an app order whose `appPassword` was omitted now follows
  the replayed answer's `appLogin`: a web login cannot get its first password
  back from a root password reset, while a `root` login's page takes the current
  root password. Without `appLogin` the note covers both cases.

### Updated: legacy VPS API parity (1 Dec release)

- `get_service_rdns`, `set_service_rdns`, and `delete_service_rdns` now document
  legacy VPS (numeric service ID) support alongside cloud VMs (UUID), explain
  `BACKEND_UNAVAILABLE` (503) busy/lock vs other 503/502 responses (read
  `get_service_rdns` before retrying), and surface `Retry-After` seconds on
  error.
- `list_services` now accepts optional `include: "power"` to load live
  `powerStatus` (`running`, `stopped`, `unknown`) on active legacy VPS rows.
- `get_provisioning_state` documents the legacy VPS `build` states (`pending`,
  `building`, `ready`, `failed`, `unknown`) and the stricter `provisioned`
  ("built") meaning.
- `deploy_service` and `check_order` document legacy VPS OS validation rules on
  `imageId` and custom-field filtering on `customFields`.
- `deploy_service` documents one-time `serverPassword` handling (with a one-time
  note, `warning` caveat, and `set_service_password` replay guidance) for plain
  Windows VPS orders without `rootPassword`.

## 0.10.0 (2026-11-30)

Totals unchanged: 229 tools, 114 reads, 115 writes (88 gated, 27 plain), 48 take
`idempotency_key`. No tool was added, renamed or removed, and the stdio binary
(`rarecloud-mcp`, `dist/index.js`) behaves as before.

### Added: library entry

- The package now exports `createRareCloudMcpServer`,
  `CreateServerOptions`, `TOOLS`, `findTool`, `SERVER_NAME`, `SERVER_VERSION`
  and `SERVER_INSTRUCTIONS` from `@rarecloudio/mcp-server`, so a host such as
  the RareCloud API can serve the same tools over another transport.
- `RareCloudClient` accepts an injectable `fetch`, so a host can route requests
  through its own HTTP layer. The default is the global `fetch`.
- `package.json` gains an `exports` map (`.` points at `dist/lib.js` with types
  in `dist/lib.d.ts`, plus `./package.json`), `main` and `types`.

### Changed

- `@modelcontextprotocol/sdk` is pinned to exactly `1.29.0` (was `^1.0.0`).
- A bare `import '@rarecloudio/mcp-server'` now loads the library instead of
  starting the stdio server. To start the stdio server use the `rarecloud-mcp`
  bin or `@rarecloudio/mcp-server/stdio`. Deep imports such as
  `@rarecloudio/mcp-server/dist/client.js` keep resolving.

## 0.9.0 (2026-11-29)

Totals unchanged: 229 tools, 114 reads, 115 writes (88 gated, 27 plain), 48 take
`idempotency_key`. No tool was added, renamed or removed; one optional input was
added to two tools.

### Added: order a one-click app on a legacy VPS by name

- `deploy_service` and `check_order` take an optional `app` (string, at most 64
  characters), sent to `POST /v1/services` and `POST /v1/services/preflight`
  unchanged. It is for a legacy VPS (category `server`) only: the app the
  server installs at first boot, named by `apps[].name` from
  `list_catalog_listings` for that plan (e.g. `nextcloud`, `n8n-pro`); the
  label or slug also work. The server gets its own name and HTTPS address, so
  no hostname is needed, and the app installs on the plan's Ubuntu 24.04. A
  name the plan does not offer is refused with `INVALID_PARAM` (field `app`)
  listing the plan's app names, and so are a plan below the app's minimums and
  a `rootPassword` the app would refuse; `check_order` runs the same checks and
  orders nothing (the OS is checked only when the order is placed). The schema
  stays closed: any other unknown property is still refused before a request.
- A guard for an API that does not take `app` yet (it would drop the field and
  charge a plain VPS): before an order or a preflight that sends `app`, both
  tools read `GET /v1/catalog/listings/server` and find the card whose `sku` is
  the `productId` (or `plan`). With no such card, a card with no `apps`, or
  `apps` without a `name`, they refuse with an error result and send no order
  and no preflight. Otherwise the order goes to the API unchanged; the tool
  never matches the app name itself. As a second line of defence, an order
  with `app` whose answer has no `appUrl` comes back as an error result saying
  the service was ordered and charged without the app, not to order again, and
  to reinstall or cancel it with the user's approval. An order without `app`
  makes no extra call.
- `deploy_service` explains the app flow: the result carries `hostname`,
  `appUrl`, `appLogin` and, when the order generated the password, a one-time
  `appPassword`; then poll `get_service` for `app.status`. `appPassword` is
  the only copy of the app's admin password, so the description tells the
  agent to give it to the user once, with `appUrl` and `appLogin`, and write it
  nowhere else; its SECURITY sentence names `appPassword` next to the
  console/root password. The `app` description prefers the agent's own
  `rootPassword` (given to the user the same way), because a replay with the
  same `Idempotency-Key` never returns a generated password. The replay note of
  an app order says that resetting the root password does not change the app's
  admin password, except for an app whose login is `root`. `rootPassword`
  lists the password rules for an app order (printable ASCII only).
- `list_catalog_listings` describes the `apps` a legacy VPS card carries
  (`name`, `label`, `slug`, `minVcpu`, `minRamMb`, `minDiskGb`, `login`):
  `minRamMb` is in MB while the card's `specs.ram_gb` is in GB, and `login` is
  the username to sign in with (for example `admin`), where `{email}` is the
  account email, `root` is a page on the server that takes the server's root
  password, and no login (e.g. Docker) means SSH as root.
- `get_service` describes `app` (`name`, `slug`, `label`, `url`, `login`,
  `status`, `step`) and how to read `app.status` (`installing`, `ready`,
  `failed` with `step`, `unknown`, which also covers a server that is not
  active yet; any other or missing status reads as `unknown`), how often to
  poll and when to give up.
- Publish this version after the API's app-by-name release reaches production.
  Publishing earlier is safe, because of the guard, but app orders are then
  refused.

## 0.8.0 (2026-11-28)

Totals: 229 tools, 114 reads, 115 writes (88 gated, 27 plain), 48 take
`idempotency_key`. Four tools were added; no tool was renamed or removed, and no
existing input changed. `register_domain` stays the single-domain tool.

### Added: price and register several domains at once

- `quote_domains` (`POST /v1/domains/quote`, scope `domains:read`): a read tool.
  For 1 to 20 domains, with an optional `type` (`register` or `transfer`) and
  `years` (1-10), it answers each domain's `status` (`available`,
  `unavailable`, `premium`, `invalid`, `no_pricing`, `error`), `orderable`,
  `perYearCents`, `netCents` and `message`, plus `subtotalCents`, `vatCents`,
  `totalCents` (VAT included), `currency`, `taxRatePercent`, `realCreditCents`,
  `shortfallCents` and `affordable`. Money is integer cents. It places nothing
  and sends no `Idempotency-Key`. A malformed name is sent as is: the API
  answers it as an `invalid` item. The description tells the agent that
  availability checks share a per-minute budget per account with
  `register_domains`, so it should not re-quote the same names in a loop.
- `register_domains` (`POST /v1/domains/bulk`, scope `domains:write`): registers
  1 to 20 domains in one order and one invoice, paid from real credit only,
  never promotional bonus. Optional `years`, `nameservers` (up to 5),
  `idProtection` and `dnsManagement` apply to every domain. It spends money, so
  it refuses without `confirm:true` and makes no API call; the description tells
  the agent to quote with `quote_domains` first and confirm only after the user
  approved the total. It takes an optional `idempotency_key` like the other
  order tools, and `/v1/domains/bulk` joins the mirrored list of routes that
  honour `Idempotency-Key`. A refusal (a domain that is not orderable, already
  in the account or on an open order, or not enough real credit) comes back as
  the API's `INVALID_PARAM` message naming each refused domain; nothing is
  ordered. A retry refused with "You already have an order for <domain>" means
  the earlier attempt went through, and the description tells the agent to
  check `list_orders` or `list_invoices` before reporting a failure.

### Added: change a legacy VPS to a longer billing cycle

- `list_billing_cycle_options` (`GET /v1/services/{id}/billing-cycle`, scope
  `services:read`): a read tool. For a legacy VPS service it answers
  `productName`, `currentCycle`, `currentNextDueDate` and `options`, the longer
  cycles its own plan offers, each with `cycle`, `amount` (the full list price
  of the plan plus its priced options, excluding VAT, which is added on the
  invoice) and `newNextDueDate` (the current next due date plus the new cycle).
  It places nothing.
- `change_billing_cycle` (`POST /v1/services/{id}/billing-cycle`, scope
  `services:write`): takes `service_id`, `cycle` (`quarterly`, `semiannually`,
  `annually`, `biennially` or `triennially`) and a required `expected_amount`
  (at least 0.01), sent as `expectedAmount`, so every order follows a preview. It
  creates one invoice for the new cycle's full list price and emails it to the
  user. Nothing changes before that invoice is paid, and until then (or until
  support cancels it) the service cannot be upgraded; once it is paid, the
  service moves to the new cycle and its next due date moves forward by the new cycle
  from the current one, so no paid day is lost and no credit is created. It
  spends money, so it refuses without `confirm:true` and makes no API call; like
  `upgrade_service` it never asks the API for a quote, and
  `list_billing_cycle_options` is the preview. The description tells the agent
  to show the user the amount and the new due date first, to pass that amount as
  `expected_amount`, that it cannot pay the invoice itself, and how to read the
  main `INVALID_PARAM` refusals (a cycle that is not longer, a changed price, an
  open plan upgrade invoice or an earlier change still open; the list is not
  exhaustive). It takes an
  optional `idempotency_key`, and `/v1/services/{id}/billing-cycle` joins the
  mirrored list of routes that honour `Idempotency-Key`.
- `upgrade_service` and `list_upgrade_options` now say that changing only the
  billing cycle of the same plan is `list_billing_cycle_options` and
  `change_billing_cycle`: `upgrade_service` refuses a longer cycle of the same
  plan.

## 0.7.0 (2026-11-13)

Totals: 225 tools, 112 reads, 113 writes (86 gated, 27 plain), 46 take
`idempotency_key`.

### Added: sandbox sizes

- `list_sandbox_sizes` (`GET /v1/sandboxes/sizes`, scope `services:read`):
  the sizes `xs` to `2xl` with `vcpu`, `ramGb`, `diskGb`, the hourly price
  (`hourlyCents`, `accountCurrency`, `accountHourlyCents`), `default` and
  `available`, plus the `custom` block (vCPU and RAM bounds, per-unit rates,
  `maxAvailableVcpu`, `maxAvailableRamGb`). Today only `xs` and `s` are
  available.
- `create_sandbox` takes an optional `size` (`xs`, `s`, `m`, `l`, `xl`,
  `2xl`) or a custom shape, `vcpu` (1-8) with `ramGb` (1-32, 1 to 8 GB per
  vCPU). Send either `size` or both `vcpu` and `ramGb`: mixing them, or one
  of the pair alone, is refused locally with no request. Without either the
  sandbox gets its template's default size, as before.
- A `409` whose details name `size_unavailable` now tells the agent that
  nothing was created and to call `list_sandbox_sizes` for an available size.
- `APIError` keeps the error envelope's `details` (additive).

### Added: a pointer to the Agent Skills

The server now sends `instructions` when a client connects. They name
RareCloud's open-source Agent Skills, `devops` and `rarecloud`, and the install
command `npx skills add RareCloudio/skills`, and tell the agent to suggest it
to the person rather than run it alone. The server makes no new network call.

## 0.6.0 (2026-11-05)

Totals are unchanged: 224 tools, 111 reads, 113 writes (86 gated, 27 plain), 46
take `idempotency_key`. No tool was added, renamed or removed, and the only input
change is the new optional field below.

### Added: `userData` on cloud VMs

`deploy_service`, `check_order` and `reinstall_service` take an optional `userData`:
a cloud-config or a script that cloud-init runs at first boot of a cloud VM.

- It is plain text, the first line must start with `#cloud-config` or `#!`, and the
  limit is 32 KiB measured as UTF-8. The API checks this and answers `400` with its
  reason; this server adds no format check.
- Any local process inside the VM can read it, so it must not hold secrets.
- A snapshot needs cloud-init for it to run.
- It is not stored and not returned, so a reinstall needs it again.
- This server does not log it or repeat it in a tool result or an error it writes
  itself.

## 0.5.1 (2026-11-03)

Totals are unchanged: 224 tools, 111 reads, 113 writes (86 gated, 27 plain), 46
take `idempotency_key`. No tool was added, renamed or removed, and no input
changed except the addition under Added.

### Fixed: descriptions that did not match the API

- `update_bucket`: public delivery is not available yet, `public:true` answers 503
  `BACKEND_UNAVAILABLE`.
- `list_images`: no Windows Server image is offered.
- `renew_proxy`: covers ISP and GB plans, and a mobile line for one month. It
  said ISP only.
- `set_proxy_auto_renew`: covers ISP and mobile. It said ISP only.
- `renew_service`: returns or creates the renewal invoice and pays nothing. It
  said the invoice is settled from the balance.
- `redeem_voucher`, `get_credit_ledger`, `get_bonus_ledger`: a voucher grants
  bonus balance, not credit.
- `get_billing_state`: the state is ok or suspended, with the open invoice,
  suspension schedule and runway. There is no grace period.
- `create_load_balancer`: billed hourly up to its monthly price, with the public
  IP included. It said the load balancer and its IP were each billed hourly.
- `request_proxy_replacement`: the replacement is requested at once; no support
  ticket is opened.
- `cancel_service`: legacy services only, and `immediate` files a request. It
  said `immediate` stops the service now.
- `apply_service_ssh_key_library`: keys already installed stay, an empty list
  changes nothing, and keys take effect after a stop and start. It said the set
  replaced the installed keys and an empty list removed them all.
- `add_service_ssh_key`: on a legacy VPS the key takes effect after a stop and
  start.
- `get_account_limits`: active services, API tokens and sub-users. For cloud
  quotas use `get_quota_limits`.
- `request_quota_increase`: every request opens a support ticket, not only a
  large one.
- `create_sandbox`, `list_sandbox_templates`: the template sets the default size;
  this tool cannot choose a size yet.
- `list_ssh_keys`: account-wide keys exist (`list_account_ssh_keys`).
- `list_proxies`, `get_proxy`: name the real fields, `kind` instead of `flavor`,
  and the mobile kinds.
- README: an under-scoped token gets `[PERMISSION_DENIED]`, not `[FORBIDDEN]`.

### Added to the descriptions

- Outbound port 25: `add_firewall_rule`, `attach_firewall`, `attach_network_vm`
  and `deploy_service` describe `409 SMTP_EGRESS_NOT_APPROVED`.
- Used-up GB plans: `get_proxy` (`closedReason`), `get_proxy_bandwidth`
  (`state: exhausted`), `renew_proxy`, `cancel_proxy`, `list_proxy_requests` and
  `create_proxy_request`.
- README: the capabilities the console and the CLI have and these tools do not.

### Added

- `list_catalog_products`: `kind` also accepts `cloud_loadbalancer`,
  `cloud_reserved_ip` and `cloud_object_storage`, which the API already filters on.

### Changed

- Registry tools no longer speak of a launch that has happened: they say what the
  API answers if the registry is paused.
- `package.json` description: agents can manage the account, not only read it.
- Removed internal wording from `get_credit_balance`, `cancel_proxy` and
  `list_proxy_replacement_locations`, and backend names from the
  `list_payment_methods`, `get_bonus_balance` and `get_bonus_ledger` prose.

## 0.5.0 (2026-11-03)

Totals with every entry below: 224 tools, 111 reads, 113 writes (86 gated,
27 plain), 46 take `idempotency_key`.

### Added: outbound email (SMTP port 25) tools

Outbound email on TCP port 25 is blocked on new cloud VMs; ports 465 and 587
to a mail provider stay open. These tools need an API release that has the
`/v1/services/{id}/smtp` routes; an older API answers 404.

- `get_service_smtp` (read, `services:read`): the VM's state (open, blocked,
  pending, approved or rejected), the latest unblock request, and
  `canRequestAfter` after a rejection or a revoked approval.
- `request_smtp_unblock` (sensitive, `services:write`): sends the answers the
  API asks for (purpose, software, domains, SPF/DKIM/DMARC, rdns, recipients,
  messagesPerDay, acceptPolicy) with the same conditional rules, so a bad
  answer is refused without a request. It opens a support ticket and a human
  operator decides; after a rejection or a revoke a new request waits 7 days
  (409 CONFLICT). No `idempotency_key`: the API exempts the route, and a repeat
  answers CONFLICT instead of opening a second ticket.

### Fixed

- `request_quota_increase` and its docs no longer promise automatic approval: every request opens a
  support ticket and a person from our team decides.

## 0.4.0 (2026-10-17)

Container Registry and AI Sandboxes tools are included ahead of each product's launch: until then registry writes answer 503 and `get_registry` 404 "not enabled"; sandbox tools answer 503.

Totals with every entry below: 222 tools, 110 reads, 112 writes (85 gated,
27 plain), 46 take `idempotency_key`.

### Added: Container Registry tools

20 tools for the private OCI registry (`/v1/registry*`), all under
`services:read` / `services:write` (there is no separate registry scope).
Until the registry launches every registry write answers `503
BACKEND_UNAVAILABLE` and changes nothing; each write's description says so.

- Reads: `get_registry` (usage is the hourly metering sample; `push.reason`
  explains a refusal, including the repository cap `repo_limit`, which counts
  the repository index), `list_registry_tiers`, `suggest_registry_handle`,
  `list_registry_credentials` (optional `status: "active"`),
  `list_registry_repositories` (`lastPush` is the newest image's build time),
  `get_registry_repository` (`createdAt` is the build time; `pushedAt` is a
  deprecated alias of it), `list_registry_tag_vulnerabilities`,
  `list_registry_clusters`.
- Writes: `enable_registry` and `set_registry_tier` (spends),
  `close_registry`, `revoke_registry_credential`, `delete_registry_repository`
  (an empty repository answers `deleted: 0`), `delete_registry_tag` (404 for a
  missing tag), `delete_registry_manifest` (by digest; `confirm_multiple_tags`
  sends the API's `confirm=true`, without which a digest more than one tag
  points at answers 409), `unlink_registry_cluster` (destructive),
  `rotate_registry_cluster_link` (disruptive), `create_registry_credential`,
  `create_registry_kubernetes_manifest` and `link_registry_cluster` (sensitive; the
  first two return a live secret once).
- `enable_registry`, `create_registry_credential` and `link_registry_cluster`
  take `idempotency_key`.
- The client treats an empty 2xx body (a bare 204) as a success instead of
  `INVALID_RESPONSE`, and `post()` takes an optional `headers` overlay (used to
  ask the Kubernetes manifest endpoint for JSON).

### Changed: Private network firewall and load balancer members

- `list_firewalls` / `get_firewall` describe `isPrivateNetwork` and
  `remoteFirewallId`; `list_firewalls` no longer mentions a status field.
- `attach_firewall`, `detach_firewall` and `delete_firewall` say the Private
  network firewall answers 409; `add_firewall_rule` says an inbound rule on it
  needs a private source range (400 otherwise) and that `rarecloud:`
  descriptions are reserved.
- `create_load_balancer` caps `memberServerIds` at 50 (as the API does) and
  describes the managed rule on the Private network firewall.
- `add_load_balancer_member` / `remove_load_balancer_member` describe the 409
  while a load balancer is being set up or deleted and the two kinds of 503.

### Added: proxy extras (6 tools)

Six proxy tools:

- Reads (scope `services:read`): `get_proxy_bandwidth`
  (`GET /v1/proxies/{id}/bandwidth`, GB Residential only),
  `list_proxy_replacement_locations`
  (`GET /v1/proxies/{id}/replacements/locations`, ISP only),
  `get_proxy_auto_rotation` (`GET /v1/proxies/{id}/auto-rotation`, mobile
  only), and `check_proxy` (`POST /v1/proxies/{id}/check`). `check_proxy` is a
  POST but a read tool: the API scopes it `services:read`, exempts it from
  Idempotency-Key as a read-only check. Its description says it sends a small
  amount of traffic through each proxy and refreshes the location the API
  shows for the service.
- Writes (scope `services:write`, both **disruptive** and gated, mobile only):
  `set_proxy_auto_rotation` (`PUT /v1/proxies/{id}/auto-rotation`, `enabled`
  plus `intervalMinutes` 5 to 1440, both required) and `rotate_proxy`
  (`POST /v1/proxies/{id}/rotate`, no body, no `idempotency_key` because the
  API exempts the route).
- `request_proxy_replacement` takes optional `locationId` (min 1 char) and
  `locationLabel` (1 to 120 chars), as the API route accepts them: pick a
  location from `list_proxy_replacement_locations` to move the new IP there.
  Without them the request has no body, as before.

### Added: AI Sandboxes tools

Ten tools for AI Sandboxes (`/v1/sandboxes`), five of them reads:

- Reads (scope `services:read`): `list_sandboxes` (`GET /v1/sandboxes`),
  `get_sandbox` (`GET /v1/sandboxes/{id}`), `list_sandbox_templates`
  (`GET /v1/sandboxes/templates`, size and hourly price), `read_sandbox_file`
  (`GET /v1/sandboxes/{id}/files?path=`), and `get_sandbox_logs`
  (`GET /v1/sandboxes/{id}/logs?tail=`, plain text returned verbatim; a 503
  passes the API message through and says logs are not available yet, a 404
  says the logs are gone).
- Writes (scope `services:write`): `create_sandbox` (`POST /v1/sandboxes`,
  **spends**, gated, takes `idempotency_key`; template, image, timeoutMs, name,
  env, labels, networkBlocked and run mode with entrypoint/command; env values
  are marked as secret input, refused entries are named by position, and an
  `env` field is stripped from the result), `delete_sandbox`
  (`DELETE /v1/sandboxes/{id}`, **destructive**, gated), and the plain
  `run_sandbox_code` (`POST /run_code`), `run_sandbox_command`
  (`POST /commands`) and `write_sandbox_file` (`PUT /files`).
- No tool for `POST /v1/sandboxes/{id}/ports/{port}`: the API answers 501 by
  product decision.
- `RareCloudClient.getText` reads a plain-text endpoint; an error still maps to
  the usual `APIError` with its HTTP status.

### Added: snapshots, quotas and reverse DNS (13 tools)

- VM snapshots: `list_snapshots`, `list_service_snapshots`, `get_snapshot`
  (reads); `create_snapshot` (spends, takes `idempotency_key`),
  `delete_snapshot` and `restore_snapshot` (destructive; restore replaces the
  root disk). The descriptions tell an agent to snapshot before
  `reinstall_service` or `resize_service` and that `restore_snapshot` is the
  undo; those two tools now say so too.
- Quotas: `get_quota_limits` (`GET /v1/limits`, effective limits with live
  usage), `estimate_limits` (read, `POST /v1/limits/estimate`, creates and
  reserves nothing), `list_quota_requests`, and `request_quota_increase`
  (sensitive like `create_ticket`: a large request opens a support ticket in
  the user's name and replaces any pending one; takes `idempotency_key`).
- Reverse DNS: `get_service_rdns`; `set_service_rdns` and
  `delete_service_rdns` (disruptive, like `set_domain_dns`).

## 0.3.0 (2026-10-08)

### Changed

- Descriptions for asynchronous load balancer create and delete, partial lists,
  hibernated clusters, deployable images only: `create_load_balancer` (returns
  `pending`, poll until `active`, never retry create), `delete_load_balancer`
  (`deleted` or `deleting`), `deploy_service` and `destroy_service` (load
  balancer results), `list_services` (X-Partial-Results), `get_service` and
  `list_services` (status vocabulary), `list_images` (deployable only).
- `list_services` puts a first text block "Note: partial results, missing:
  cloud-vm" in the result when the API sends an `X-Partial-Results` header;
  `RareCloudClient.get` takes an optional `meta` object that receives it.

### Added: `check_order`

- `check_order` (read, `POST /v1/services/preflight`, scope `services:write`):
  would `deploy_service` be accepted for this account right now? It takes the
  same body as `deploy_service` (without `confirm` and `idempotency_key`),
  validated by the same per-category rules, and creates or reserves nothing.
  The answer is `{ allowed, reason, neededCents?, availableCents?,
  missingCents?, currency?, addFundsUrl?, invoiceId?, payInvoiceUrl?, message?
  }`; when `allowed` is false the agent shows the human the message and the
  Add funds or Pay invoice link, since an agent cannot pay. `checked_at_order`
  means a VPS, hosting, proxy or domain order is checked by billing only when
  it is placed. It is a POST that changes nothing, so it carries the read
  annotations, no confirm gate and no idempotency key. `deploy_service`'s
  description now says to call it first. 173 tools, 86 of them reads.

### Fixed: `deploy_service` refused load balancers, volumes and networks

`deploy_service` required `productId` (or `plan`) for every body, so
`category: cloud-loadbalancer`, `cloud-volume` and `cloud-network`, which the
API creates without a catalog SKU, were refused before any request ("productId
(or its alias plan) is required"). The requirement is now per category, as the
API has it: `cloud-loadbalancer` needs `memberServerIds` (at least one VM;
`port` defaults to 80, `name` to "load-balancer"), `cloud-volume` needs
`sizeGb` (1 to 2048), `cloud-network` needs `name` (or `hostname`) with at least
one letter or digit, and every other category, or a body with no category,
needs `productId` (or `plan`). `port` (1 to 65535) and `sizeGb` (1 to 2048) are
bounded in both the zod input and the advertised schema, and `port`,
`memberServerIds`, `healthCheck`, `sizeGb` and `name` now describe what each
family needs.

### Added: safe retries with idempotency keys

The 40 write tools that map to a POST route where the API honours an
`Idempotency-Key` now take an optional `idempotency_key` input (1 to 255
printable ASCII characters; reuse the same value if you retry this exact
request). It is sent as the `Idempotency-Key` header, so the API runs the
request at most once per key. Without it the server makes one UUIDv4 key per
call and retries once, with that key, when the connection drops or times out
(a gateway 502/503/504 page counts as a dropped answer). `409
IDEMPOTENCY_IN_PROGRESS` is waited out (`Retry-After`, capped at 10 seconds, at
most 3 times); `422 IDEMPOTENCY_KEY_REUSED` and every other error are final. A
replayed answer starts with a note that says so and passes on
`secretsOmittedOnReplay`. The confirm gate still runs first. The header and the
retry live in the client, once, and are never used on any other POST. Tools:
`add_account_ssh_key`, `add_cluster_pool`, `add_firewall_rule`,
`add_load_balancer_member`, `add_proxy_whitelisted_ip`, `add_service_ssh_key`,
`add_service_ssh_key_to_library`, `cancel_service`, `create_bucket`,
`create_cluster_kubeconfig`, `create_firewall`, `create_load_balancer`,
`create_network`, `create_object_storage_key`, `create_proxy_request`,
`create_service_backup`, `create_ticket`, `create_volume`, `deploy_service`,
`enable_cluster_ha`, `enable_object_storage`, `manage_account_contact`,
`order_proxy`, `reboot_service`, `redeem_voucher`, `register_domain`,
`reinstall_service`, `renew_domain`, `renew_proxy`, `renew_service`,
`reply_ticket`, `request_proxy_replacement`, `reserve_ip`,
`reset_service_password`, `resize_service`, `set_cluster_scale`,
`start_service`, `stop_service`, `transfer_domain`, `upgrade_service`.

### Added: resources the user made read-only for agents

- `list_api_access` (read, `GET /v1/api-access`): the services and domains the
  user made read-only for agents and API tokens, to check before planning
  changes.
- A `403 RESOURCE_PROTECTED` refusal is turned, in one place, into an error that
  tells the agent the user made the resource read-only, that it must not retry
  or work around it, and to ask the user to turn API access on in the console at
  the link the API gives, if the change is really wanted.
- The switch endpoints (`PUT /v1/services/{id}/api-access`,
  `PUT /v1/domains/{id}/api-access`) have no tool: only a console session can
  change API access. The registry exclusion test pins it.

### Added: `set_service_tags`

`set_service_tags` (plain, `PUT /v1/services/{id}/tags`) replaces a cloud VM's
whole tag set; `[]` clears it. At most 50 tags, each 1 to 60 characters, no
comma, slash or control character, and no tag starting with `managed:`, `k8s:`
or `rarecloud` (any case).

### Changed

- `deploy_service`: `tags` (cloud VM) now enforces the same tag limits.
- `list_services`, `get_service`, `list_domains`, `get_domain` describe the
  `apiAccess` field (`"full"` or `"read_only"`, missing means full);
  `get_service` also describes a cloud VM's `tags` and `bandwidthUsage`
  (`usedGb`, `includedGb`, `periodStart`, `measuredThrough`, present while
  egress metering is on).
- The server now exposes 172 tools: 85 reads and 87 writes, 63 of them gated.

### Added: Object Storage tools

Object Storage (S3-compatible buckets with optional CDN delivery) had no MCP
coverage. 14 new tools cover every customer route under `/v1/object-storage`
(scopes `services:read` / `services:write`):

- Reads: `get_object_storage`, `list_object_storage_regions`,
  `get_object_storage_usage`, `list_buckets`, `get_bucket`, `get_bucket_usage`,
  `list_object_storage_keys`.
- Writes, all gated: `enable_object_storage` (spends), `create_bucket`
  (spends: the first bucket starts the base fee), `update_bucket` (sensitive:
  `public:true` makes every object readable by anyone over the CDN),
  `delete_bucket` (destructive), `disable_object_storage` (destructive),
  `create_object_storage_key` (sensitive, returns the secret access key once,
  marked with the SECURITY sentence), `delete_object_storage_key`
  (destructive).

The server now exposes 170 tools: 84 reads and 86 writes, 63 of them gated.

### BREAKING: 23 more write tools now require `confirm: true`

These tools ran without confirmation in 0.2.0. They now refuse, making no API
call, unless the call passes `confirm: true`. A caller that invokes them without
it gets an error that says what the tool would have done; re-call with
`confirm: true` once the user has approved.

- **disruptive** (interrupts something running or locks someone out):
  `stop_service`, `reboot_service`, `detach_volume`, `detach_firewall`,
  `detach_reserved_ip`, `set_domain_nameservers`, `set_domain_dns`,
  `set_proxy_credentials`, `set_proxy_auth_method`, `request_proxy_replacement`,
  `apply_service_ssh_key_library`, `set_cluster_scale`, `update_cluster_pool`,
  `rename_cluster_pool` (it replaces every worker node in the pool),
  `attach_network_vm` (it cuts the VM's existing private connections)
- **sensitive** (grants access, changes ownership or legal data, or speaks for
  the user): `set_domain_contacts`, `manage_domain`, `create_cluster_kubeconfig`,
  `add_service_ssh_key`, `create_ticket`, `reply_ticket`, `update_account`,
  `manage_account_contact`

### Safety model

- Every write tool now has exactly one safety kind: plain, spends, destructive,
  disruptive or sensitive. The confirm gate, the refusal message, the `confirm`
  parameter description, a standard trailing `Safety:` sentence in the
  description, and the MCP annotations are all derived from it in the
  `writeTool` factory. 56 write tools are gated, 23 are plain.
- The refusal message and the `confirm` description now name the tool-specific
  consequence instead of the generic "spends from your account balance and/or is
  irreversible" text.
- Every tool now carries MCP annotations. All 77 read tools set
  `readOnlyHint: true` (plus `idempotentHint: true`, `destructiveHint: false`,
  `openWorldHint: true`), so clients can auto-approve reads. All write tools set
  `readOnlyHint: false` and `openWorldHint: true`; `destructiveHint` is true for
  destructive and disruptive tools. In 0.2.0 only 19 tools had annotations and
  the 14 money-spending tools had none.
- `set_service_password` and `reset_service_password` are classified disruptive
  (they were marked destructive); they stay gated.
- Removed the hand-written and partly false safety phrases ("Plain write, not
  destructive", "not gated", "not exposed as an MCP tool") from the
  descriptions. `stop_service`, for example, claimed to be "not destructive".

### Secret handling

- Tools whose result contains a live credential carry one standard SECURITY
  sentence: `deploy_service` (one-time console password), `reinstall_service`
  (one-time console password), `order_proxy` (an ISP plan's proxy list),
  `create_cluster_kubeconfig`, `get_cluster_kubeconfig`,
  `download_cluster_kubeconfig`, `get_proxy_list`, `get_proxy_auth`,
  `get_proxy_request_list`. `deploy_service` and `order_proxy` had no guidance
  before.
- Tools that take a secret as input (`set_service_password`,
  `reset_service_password`, `set_proxy_credentials`) tell the agent never to echo
  the value back.

### Descriptions

- `list_os_templates` no longer claims the reinstall is not exposed; it points at
  `reinstall_service`, and covers cloud VMs as well as legacy VPS.
- `get_provisioning_state` documents legacy VPS ids and cloud VM ids (UUID).
- `set_service_hostname` documents that for a cloud VM it renames the server; the
  hostname inside the running OS is not changed.
- Every `serverId` parameter now says it is the same value as the cloud VM
  `service_id` from `list_services`, and id parameters name the list tool they
  come from.
- Read tools that pointed at writes "not exposed yet" now name the write tool.
- Proxy credential and whitelist tools document that they work for ISP and GB
  Residential services, not ISP only.

### README

- Fixed the `claude mcp add` example (`-e` goes before `--`).
- Node.js requirement is 21+, matching `engines`.
- New "Safety model" section; the write-tool table lists each tool's kind.
