# Changelog

## 0.14.0

- Manage all ten Codex routing strategies and move enabled accounts up or down from Exit Management. Pro Lite accounts can move directly to the last enabled slot. Scheduling uses the local Magpie Web API.
- Support configurable Mihomo state paths and listener owners while retaining the legacy system catalog, fallback groups and three-account limit.
- Identify the managed service with the ChatGPT icon in the plugin list, sidebar and dashboard. The plugin is independently developed.

## 0.13.1

- Fix Mihomo exit health reporting to use the current proxy-group state instead of stale provider-node health.

## 0.13.0

- Show ordered Mihomo groups with one primary and three backups. Reserve their individual listeners for the group.
- Show proxy occupancy and reject a fourth Codex account when saving through the plugin.

## 0.12.0

- Added searchable per-account Mihomo exits with dedicated loopback listeners and local health snapshots.
- Added encrypted lifetime usage snapshots to the graveyard, with token counts, cache-inclusive totals, estimated USD and unpriced calls.

## 0.11.0

- Added per-account Codex exit settings, cached quota windows and manual exit tests.
- Added a local encrypted graveyard with explicit confirmation and undo. Disabling an account in Magpie never marks it as invalid.
- Kept subscription sign-in and import in Magpie's Codex Provider. Limited local image routing to confirmed Free accounts and kept archived accounts out of import and refresh.

## 0.10.0

- Added a wbkit-inspired read-only official Codex Provider status card.
- Displayed official accounts, plans, model count, quota windows, refresh-token completeness, and read time without exposing credentials.
- Matched local subscription accounts to the official Provider by a private identity key.
- Treated Plus, Team, Pro, and ProLite plans as official Provider candidates while keeping free-image accounts local.
- Preserved the local encrypted account pool and authenticated four-field view.

## 0.8.0

- Renamed the distribution to `magpie-openai-pool`.
- Added explicit `subscription`, `free-image`, and `unknown` account classes.
- Restricted ChatGPT/Codex text routing to accounts verified by the Codex models endpoint.
- Kept ChatGPT Web image quota separate from ChatGPT/Codex subscription usage.
- Redesigned the dashboard around account pools, capability status, quota checks, and failure states.
- Documented that OpenAI does not provide a public third-party endpoint for ChatGPT/Codex remaining usage.

This release is a second-party development based on
[`yang0/magpie-gptfree`](https://github.com/yang0/magpie-gptfree), with the
upstream MIT license and attribution preserved.

## 0.9.3

- Added an authenticated local-details view for the stored email, password, TOTP secret, and mailbox URL.
- Kept the four fields hidden from account lists, logs, previews, and initial page HTML.
- Added per-field copy controls and a copy-all action for manual account handling.

## 0.9.0

- Added official Codex synchronization for eligible subscription accounts.
- Kept free-image and unknown accounts in the local image pool.
- Reused existing OAuth credentials through a temporary `auth.json` and removed it after import.
- Kept successfully imported accounts in the local encrypted pool and local routing provider.

## 0.9.1

- Added a `plus-image` class for ChatGPT Plus accounts with Web image access but no Codex OAuth.
- Added direct JSON import for native Codex, CodexBar, Cockpit Tools, CLIProxyAPI, and Sub2API credential shapes.
- Preserved local email, password, TOTP secret, and mailbox URL when OAuth credentials are imported or synced for the same account.
- Saved refresh and ID tokens returned by the HTTP login adapter.
- Positioned the project as an enhancement layer for the official Provider. Only Free image accounts use local image routing. Plus accounts are official Provider candidates and stay out of local image dispatch.

## 0.9.2

- Corrected Plus routing so `plus-image` accounts are candidates for the official Provider and never enter local image dispatch.
- Kept only explicitly classified `free-image` accounts in the local image pool.
- Preserved compatibility for legacy records without a stored account class.
