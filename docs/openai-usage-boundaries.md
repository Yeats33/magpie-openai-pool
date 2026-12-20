# OpenAI usage boundaries

This project distinguishes three kinds of state.

| State | What it proves | What it does not prove |
| --- | --- | --- |
| `imageQuota` | A ChatGPT Web image-capability probe returned a remaining image value | ChatGPT/Codex text allowance |
| `codexAccessStatus=verified` | The account token passed the official Codex models endpoint probe | Remaining ChatGPT/Codex usage |
| API billing or balance | OpenAI API billing data, when separately configured | ChatGPT subscription entitlement |

OpenAI's current Help Center says ChatGPT and Codex can share a plan allowance and that
remaining allowance and reset times are checked in ChatGPT Settings → Usage. It also
states that the allowance is task and model dependent, and is not a fixed number of
messages or images.

The official sources consulted are:

- https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits
- https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan
- https://help.openai.com/en/articles/6950777-what-is-chatgpt-plus
- https://help.openai.com/en/articles/20001478-reviewing-work-and-codex-usage-and-using-personal-analytics-in-chatgpt-desktop

## Supported synchronization

The plugin can safely synchronize these values:

- OAuth claims such as plan type and account ID as identity evidence.
- The result and timestamp of the Codex models endpoint probe.
- ChatGPT Web image quota, probe timestamp, reset time and error state.
- Local request counts and route failures.

The plugin must not scrape or infer a remaining ChatGPT/Codex allowance from image
quota, JWT expiry, model count, request count or plan name. No public third-party
ChatGPT/Codex remaining-allowance endpoint is documented in the official sources
above. A future official API or approved workspace Compliance API integration would
need explicit scopes, tenant authorization and terms review before implementation.

## Routing boundary

`subscription` accounts are eligible for `/backend-api/codex/responses` after a
successful model probe. `free-image` accounts are eligible for image routes only.
`unknown` accounts remain visible for diagnosis and are excluded from automatic
text routing until a capability probe establishes their class.
