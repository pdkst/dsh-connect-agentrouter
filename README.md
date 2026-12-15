# AgentRouter Connector (`dsh-connect-agentrouter`)

Bring [AgentRouter](https://agentrouter.org) into DeepSeek Harness: **daily credit from the login grant**, **automatic model key acquisition**, and **its models registered as a DSH LLM provider**. Failed model requests are retried up to 5 times so occasional upstream hiccups never reach your conversation.

## What it does

| Capability | Detail |
| --- | --- |
| Daily check-in | The site has no check-in button — the daily grant is issued by the login action itself. The plugin stores your site credentials, logs in once a day, and reads the result and balance |
| Automatic model key | No more pasting an API key: after login the plugin uses the site session (`session` cookie + user id; this site issues no `access_token`) to reuse or create a dedicated token named `dsh-connect-agentrouter` on the site's token page, and stores its key in the DSH credential store. The panel only ever shows a mask |
| Balance | The panel shows your balance (site quota ÷ `quota_per_unit`) and a history of attempts |
| Model provider | Pulls the model catalogue from `/api/pricing` and registers it as the `agentrouter` provider, so the models appear in DSH's model picker |
| Local forwarding | The site filters clients by User-Agent, so the plugin runs a loopback endpoint on `127.0.0.1` that rewrites the UA to one the site accepts |
| Automatic retries | Upstream 429/5xx, network errors, and "HTTP 200 carrying an error body" are all retried with backoff (up to 5 times). Only after that does the real reason reach DSH's chat UI |

## Install

```bash
dsh plugin add /path/to/dsh-connect-agentrouter
```

Or use **Plugins → Add plugin** in DSH and pick the local directory.

Then open **Plugins → AgentRouter Connector** and follow three steps:

1. **Site account** — your AgentRouter username and password → *Save account*.
2. **Model key** — click *Fetch model key*. The plugin logs in with that account, reuses or creates a dedicated token, and stores the key in the DSH credential store. (You can still create one on the [tokens page](https://agentrouter.org/console/token) and paste it as a fallback.)
3. **Verify** — click *Check in now*; seeing the balance means it works. That step also confirms the model key is usable.

Every successful login re-syncs the model key: keys you pasted yourself are never touched, while an auto-acquired key is probed first and only recreated when it stops working. In practice you only save the account and the plugin does the rest.

## Automatic retries for model requests

The forwarding layer retries before handing an error to DSH, because site-side 429/5xx responses usually clear up within seconds while DSH would surface them as a hard failure.

- **Retried**: `408 / 409 / 425 / 429 / 500 / 502 / 503 / 504 / 529`, plus connection resets, timeouts, and connect/DNS failures.
- **Not retried**: any other `4xx` (`400 / 401 / 403 / 404 / 422`, …) — those are key, model-name or quota problems; retrying only wastes time, so the site's original error is passed through unchanged.
- **Fake successes count as failures**: gateways occasionally answer `200` with `{"error":...}`, or start an SSE stream with `data: {"error":...}`. Both are retried as long as nothing has been written to the client yet.
- **Backoff**: starts at `retryBaseMs` (800 ms), doubles with ±10% jitter, capped by `retryMaxDelayMs` (8 s); an upstream `Retry-After` wins when present.
- **Budget**: 5 retries by default (6 attempts total). Once exhausted the endpoint answers HTTP 429/502 with `agentrouter_retry_exhausted`, whose `message` states the attempt count and the last real reason — DSH displays it in the conversation.
- **Streams are not retried mid-flight**: once bytes have been written to the client, retrying would splice two partial replies, so that response is simply aborted for you to resend.

The panel's *Advanced info* section shows the current policy and live counters (requests, retries triggered, exhausted after retries).

## Prerequisite: GitHub-only accounts need a password first

The site supports GitHub OAuth. If you have **only ever signed in with GitHub and never set a site password**, the plugin cannot log in. Set one under AgentRouter **Personal settings → Change password**, then use it here. The panel repeats this hint.

## Why local forwarding is required

AgentRouter inspects the User-Agent on `/v1/*`: only a few clients (`claude-cli`, `codex_cli_rs`, `cline`, …) are accepted. Everything else — including DSH's own `deepseek-harness/<version>` — gets

```json
{"error":{"message":"unauthorized client detected, contact support for assistance"},"type":"unauthorized_client_error"}
```

**This is unrelated to whether your API key is valid** — a different key behaves the same.

DSH forcibly stamps its own attribution User-Agent onto every provider request, and a profile's `headers` cannot override it. The plugin therefore runs a forwarding endpoint on `127.0.0.1`:

- bound to loopback only, unreachable from the network;
- the path carries a random per-launch token, so other local processes cannot borrow it;
- only `/v1/*` is forwarded, never other site APIs;
- `Authorization` passes through untouched, and SSE responses stream chunk by chunk without buffering.

The provider's `baseURL` points at that endpoint, which rewrites the UA and forwards.

**Risk note**: the allow-list is a server-side implementation detail and may change. If calls start returning `unauthorized client detected`, update `proxyUserAgent` to whatever client identifier the site accepts at that time.

## Configuration

Pass options to `dsh-connect-agentrouter` in `cordis.yml` (all optional):

| Key | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `https://agentrouter.org` | Site root |
| `proxyUserAgent` | `claude-cli/2.0.1 (external, cli)` | User-Agent used when forwarding |
| `timeZone` | `Asia/Shanghai` | Time zone that defines "today" |
| `enableProvider` | `true` | Register the model provider (off = check-in only) |
| `providerId` | `agentrouter` | Provider id in the model picker |
| `displayName` | `AgentRouter` | Provider display name |
| `apiKeyRef` | `AGENTROUTER_API_KEY` | Credential reference holding the API key |
| `retryMinutes` | `30` | Retry interval after a failed check-in |
| `tickMinutes` | `5` | Scheduler poll interval (requests only fire while today is unclaimed) |
| `defaultContextWindow` | `200000` | Model context window |
| `defaultMaxTokens` | `32000` | Model max output |
| `enableCheckIn` | `true` | Whether to check in automatically each day (the panel toggle overrides this) |
| `fallbackModels` | `[]` | Model ids used when the catalogue cannot be fetched |
| `retries` | `5` | Retries after a failed model request (0 disables retrying) |
| `retryBaseMs` | `800` | First retry delay in milliseconds; doubles afterwards |
| `retryMaxDelayMs` | `8000` | Cap on a single retry delay in milliseconds |
| `autoTokenName` | `dsh-connect-agentrouter` | Token name used on the site when fetching the model key automatically |

## What the panel does

- **① Site account** — site username and password. *Check in now* makes a manual attempt; *Pause auto check-in* stops only the scheduler, so manual attempts still work.
- **② Model key** — *Fetch model key* does login → token → credential store in one click; the badge marks whether the current key is *auto* or *manual*. The manual input stays as a fallback, and *Verify and save* probes the site before storing.
- **Model provider** — *Disable / enable* removes AgentRouter from DSH's model picker or puts it back, without touching check-in. A failed registration shows its reason and a *Re-register* button.
- **Advanced info** — provider id, forwarding URL, credential name, forwarding UA, retry policy, and forwarding counters live here, out of the way.

The panel distinguishes three states, so "logged in but the site did not confirm the grant" never reads as "checked in":

| State | Meaning |
| --- | --- |
| Checked in, credit received | The site returned a check-in flag, or the balance actually grew |
| Logged in, grant unconfirmed | Login worked, but no flag and no balance change — today may already be claimed |
| Not checked in yet | No successful login today |

## Data and privacy

- Credentials live in the **DSH credential store** (a `grant` record at `dsh-connect-agentrouter/account`), never in config files or logs.
- The model key is stored under the `AGENTROUTER_API_KEY` reference, so it also appears in DSH's own credential settings. When auto-acquired, the plugin creates a token named `dsh-connect-agentrouter` on your site account; uninstalling the plugin does not delete it — remove it from the site's token page if you want it gone.
- Check-in state and history live in `$DSH_HOME/connect-agentrouter/state.json` and contain only dates, balances, and result summaries — **no password, no key**.
- The plugin collects and reports nothing.

## Known limits

- Check-in relies on the site's "login implies check-in" behaviour. If the site adds a dedicated endpoint, the plugin must follow.
- The `checked_in` field in the login response is this site's addition on top of upstream new-api. The plugin reads both `data.checked_in` and `data.user.checked_in`, and falls back to comparing balances when neither exists.
- The login response carries **no `access_token`** (always `null`); the session is the `session` cookie, and user endpoints require the cookie plus a `New-Api-User: <user id>` header (either one alone is a 401). The plugin authenticates that way and still supports upstream deployments that do return `access_token` (Bearer).
- `quota` / `used_quota` in the login response are always 0 (sanitised); the real balance only exists on `/api/user/self`, which the Aliyun WAF often answers with an HTML challenge for non-browser clients. The plugin tries that endpoint once, falls back to the login values, so the panel may show 0 while the site's web page shows something else.
- The password is submitted as plaintext JSON (the site exposes no `/api/user/login/encryption-key`; it returns 404). The hop is HTTPS, but be aware.

## Development

```bash
node scripts/smoke.mjs        # drives the service and RPC routes with a fake ctx (incl. retry tests against a fake upstream)
node scripts/render-check.mjs # mounts the panel under jsdom and checks copy and interactions
```

## License

MIT
