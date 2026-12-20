# Changelog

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

## 0.9.0

- Added official Codex synchronization for eligible subscription accounts.
- Kept free-image and unknown accounts in the local image pool.
- Reused existing OAuth credentials through a temporary `auth.json` and removed it after import.
- Removed successfully migrated subscription accounts from the local text-routing provider.
