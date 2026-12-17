# AgentRouter Connector (`dsh-connect-agentrouter`)

Bring [AgentRouter](https://agentrouter.org) into DeepSeek Harness: **daily credit from the login grant**, **automatic model key acquisition**, and **its models registered as a DSH LLM provider**. The panel also shows the site's **model status** dashboard (availability, latency, per-bucket heartbeats). Failed model requests are retried up to 5 times so occasional upstream hiccups never reach your conversation.

## What it does

| Capability | Detail |
| --- | --- |
| Daily check-in | The site has no check-in button — the daily grant is issued by the login action itself. The plugin stores your site credentials, logs in once a day, and reads the result and balance |
| Account pool | Support several site accounts: each has its own credentials, model key, check-in switch, balance and history. One account is the *current* account — only its model key is used for model requests. Only accounts with *Auto check-in (this account only)* ticked log in daily. Accounts are added and edited, and model keys configured, in a modal dialog |
| Automatic model key | Each account gets its own model key instead of sharing one global key. After login the plugin uses the site session (`session` cookie + user id; this site issues no `access_token`) to reuse or create a dedicated token named `dsh-connect-agentrouter` on the site's token page, and stores its key in the DSH credential store. You can also paste a key manually, verify and save it, or delete it; the panel only ever shows a mask |
| Balance | The panel shows the current account's balance (site quota ÷ `quota_per_unit`) and a history of attempts. **Opening the panel refreshes it immediately**, then every 3 minutes (configurable, 1–1440 minutes); **nothing is refreshed while the panel is closed** |
| Model provider | Pulls the model catalogue from `/api/pricing` and registers it as the `agentrouter` provider, so the models appear in DSH's model picker. A Host timer refreshes the catalogue every 5 hours (configurable, 1–168 hours) whether the panel is open or not |
| Model status | Reads the site's model status page (`/api/user/model-status`): 24-hour availability, P90 time-to-first-token, average latency, and a 20-minute heartbeat bucket per model. A Host timer refreshes it every 5 minutes and the panel also syncs its display every 30 seconds; it is refreshed after the daily check-in login too and can be refreshed on demand |
| User-Agent and reasoning effort | Settings offers 23 client User-Agent presets plus *Custom*, defaulting to Claude Code. DeepSeek Harness direct mode skips local forwarding, uses DSH's own UA and must be tested on your account. The default reasoning effort can be *not set*, `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`; DSH can also override it per model in the model picker |
| Local forwarding | By default the plugin runs a loopback endpoint on `127.0.0.1` and rewrites the UA to the chosen client identifier. Choosing DeepSeek Harness avoids the proxy and requests `/v1` directly instead |
| Automatic retries | Upstream 429/5xx, network errors, "HTTP 200 carrying an error body", and empty usage-only SSE streams are all retried with backoff (up to 5 times). Only after that does the real reason reach DSH's chat UI |

## Install

```bash
dsh plugin add /path/to/dsh-connect-agentrouter
```

Or use **Plugins → Add plugin** in DSH and pick the local directory.

Then open **Settings → AgentRouter** and follow three steps:

1. **Account pool** — in *① Account pool* click *Add account*, then enter the AgentRouter username and site password in the dialog and click *Confirm add*. The dialog then stays open in that account's edit state so you can continue with its model key. You can add several accounts; *Set as current* picks the one whose model key and model status are used. Tick *Auto check-in (this account only)* per account to let it log in daily. Editing uses the same dialog; leave the password empty to keep the existing one. Model-key settings live only in this dialog too.
2. **Model key** — open the account's *Add account* / *Edit account* dialog and click *Fetch model key* in its *Model key* section. The plugin logs in as that account, reuses or creates a dedicated token, and stores the key in the DSH credential store. (You can also create a key on the [tokens page](https://agentrouter.org/console/token), paste it into that account's dialog and click *Verify and save*.) A key action in a new-account dialog saves the account first and then continues. Each account's key is independent; only the current account's key is used for model requests.
3. **Verify** — click *Test connection* in the account dialog, or go back to **Plugins → AgentRouter Connector** and click *Check in now*; seeing the balance means it works. That step also confirms that account's model key is usable.

Every successful login re-syncs **that account's** model key: keys you saved manually are never touched, while an auto-acquired key is probed first and only recreated when it stops working. In practice you only save the account and the plugin does the rest.

## Automatic retries for model requests

The forwarding layer retries before handing an error to DSH, because site-side 429/5xx responses usually clear up within seconds while DSH would surface them as a hard failure.

- **Retried**: `408 / 409 / 425 / 429 / 500 / 502 / 503 / 504 / 529`, plus connection resets, timeouts, and connect/DNS failures.
- **Not retried**: any other `4xx` (`400 / 401 / 403 / 404 / 422`, …) — those are key, model-name or quota problems; retrying only wastes time, so the site's original error is passed through unchanged.
- **Fake successes count as failures**: gateways occasionally answer `200` with `{"error":...}`, or start an SSE stream with `data: {"error":...}`. Both are retried as long as nothing has been written to the client yet.
- **Empty streams are retried**: with `stream_options.include_usage` enabled, AgentRouter sometimes answers "successfully" with just a zero-usage chunk whose `choices` is `[]`, followed by `data: [DONE]`. Nothing is written to the client until the first delta with real content arrives, so such an empty stream is retried like any other transient failure.
- **Missing `finish_reason` is filled in**: AgentRouter's plain-text SSE often delivers content and `data: [DONE]` without any `finish_reason`. pi-ai then reports `Stream ended without finish_reason` and DSH wastes a retry on a perfectly good answer. The proxy inserts one closing chunk with `finish_reason: "stop"` before `[DONE]` (or `"tool_calls"` when the stream contained tool calls). Streams that already carry a `finish_reason` pass through byte-for-byte unchanged. A stream that ends without `[DONE]` is not patched — that is a real truncation.
- **Backoff**: starts at `retryBaseMs` (800 ms), doubles with ±10% jitter, capped by `retryMaxDelayMs` (8 s); an upstream `Retry-After` wins when present.
- **Budget**: 5 retries by default (6 attempts total). Once exhausted the endpoint answers HTTP 429/502 with `agentrouter_retry_exhausted`, whose `message` states the attempt count and the last real reason — DSH displays it in the conversation.
- **Commit point, then no retries**: the response starts flowing only once the first delta with real content (text, reasoning, or tool calls) is seen; after that no retry happens. Before it, empty streams and error chunks can still be retried safely.

The *Advanced info* section under *Settings → AgentRouter* shows the current policy and live counters (requests, retries triggered, exhausted after retries).

## Prerequisite: GitHub-only accounts need a password first

The site supports GitHub OAuth. If you have **only ever signed in with GitHub and never set a site password**, the plugin cannot log in. Set one under AgentRouter **Personal settings → Change password**, then use it here. The settings page repeats this hint.

## User-Agent and local forwarding

AgentRouter inspects the User-Agent on `/v1/*`: by default only a few clients (`claude-cli`, `codex_cli_rs`, `cline`, …) are accepted. Whether DSH's own `deepseek-harness/<version>` is allowed depends on the site's current policy; often it gets

```json
{"error":{"message":"unauthorized client detected, contact support for assistance"},"type":"unauthorized_client_error"}
```

**This is unrelated to whether your API key is valid** — a different key behaves the same.

DSH forcibly stamps its own attribution User-Agent onto every provider request, and a profile's `headers` cannot override it. The plugin therefore runs a forwarding endpoint on `127.0.0.1` by default:

- bound to loopback only, unreachable from the network;
- the path carries a random per-launch token, so other local processes cannot borrow it;
- only `/v1/*` is forwarded, never other site APIs;
- `Authorization` passes through untouched; SSE responses start flowing once the first delta with real content arrives and then stream chunk by chunk, with a single closing chunk inserted before `[DONE]` only when `finish_reason` is missing.

When a non-direct UA preset is selected, the provider's `baseURL` points at that endpoint, which rewrites the UA and forwards. The settings page offers 23 presets and *Custom*; saving a UA change rebuilds the model provider, and switching between proxy and direct mode starts or stops the loopback endpoint too.

Alternatively choose *DeepSeek Harness* as the User-Agent. This mode **does not go through local forwarding**: it requests the site's `/v1` directly with DSH's own User-Agent, and the settings page warns *direct mode needs a live test*. After saving, actually send a message in the model picker to verify it; if the site still answers `unauthorized client detected`, switch back to another preset or a custom UA.

**Risk note**: the allow-list is a server-side implementation detail and may change. If calls start returning `unauthorized client detected`, go to *Settings → AgentRouter → Model requests and refresh*, pick another UA preset (or *Custom*) and save. The old `proxyUserAgent` in `cordis.yml` is still read for compatibility, but new configuration should use `userAgent` / `customUserAgent`.

## Configuration

Pass options to `dsh-connect-agentrouter` in `cordis.yml` (all optional):

| Key | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `https://agentrouter.org` | Site root |
| `userAgent` | `claude-code` | User-Agent preset id for model requests; `deepseek-harness` means direct mode with DSH's own UA, `custom` reads `customUserAgent` |
| `customUserAgent` | `''` | Custom User-Agent used when `userAgent=custom`; 1–256 characters and no line breaks |
| `reasoningEffort` | `''` | Default reasoning effort: `''` (not set, chosen by the model picker), `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max` |
| `timeZone` | `Asia/Shanghai` | Time zone that defines "today" |
| `enableProvider` | `true` | Register the model provider (off = check-in only) |
| `providerId` | `agentrouter` | Provider id in the model picker |
| `displayName` | `AgentRouter` | Provider display name |
| `apiKeyRef` | `AGENTROUTER_API_KEY` | Prefix for the model key credential reference; each account uses `<apiKeyRef>_<ACCOUNT_ID>`. Without accounts the old global reference is still read |
| `retryMinutes` | `30` | Retry interval after a failed check-in |
| `tickMinutes` | `5` | Scheduler poll interval (requests only fire while today is unclaimed) |
| `defaultContextWindow` | `200000` | Model context window |
| `defaultMaxTokens` | `32000` | Model max output |
| `enableCheckIn` | `true` | Whether to check in automatically each day (the *Settings → AgentRouter* toggle overrides this initial value) |
| `balanceRefreshMinutes` | `3` | Balance refresh interval in minutes (1–1440) while the panel is open; a value saved in *Settings → AgentRouter* overrides it |
| `modelRefreshHours` | `5` | Host-side model catalogue refresh interval in hours (1–168), independent of whether the panel is open |
| `fallbackModels` | `[]` | Model ids used when the catalogue cannot be fetched |
| `retries` | `5` | Retries after a failed model request (0 disables retrying) |
| `retryBaseMs` | `800` | First retry delay in milliseconds; doubles afterwards |
| `retryMaxDelayMs` | `8000` | Cap on a single retry delay in milliseconds |
| `autoTokenName` | `dsh-connect-agentrouter` | Token name used on the site when fetching the model key automatically |

The old `proxyUserAgent` is still read for compatibility: a value matching a preset maps back to that `userAgent`, other strings migrate to `userAgent: 'custom'` plus `customUserAgent`. New configuration should not use it.

## What the plugin page does

**Plugins → AgentRouter Connector** shows status and everyday actions only; all configuration lives in *Settings → AgentRouter*:

- **Status** — today's check-in result, the current account's balance, the model key's source and mask, and whether the model provider is registered.
- **Account pool (read-only)** — one card per account: username, whether it is the current account, today's check-in status, balance and latest result. *Check in now* / *Refresh balance* apply to that single account; the top-level *Check in all* / *Refresh all balances* apply to the whole pool. Adding, editing, deleting, switching the current account and *Auto check-in (this account only)* all live in *Settings → AgentRouter*.
- **Refresh cadence** — entering the plugin page refreshes balances immediately, then repeats at the configured interval (default 3 minutes); **the timer stops when you leave the page, and no request is sent while it is closed**. The model catalogue is different: a Host timer refreshes it every 5 hours regardless of the page. Model status is also refreshed by the Host every 5 minutes regardless of the panel, while the panel syncs its display every 30 seconds.
- **Model status** — data from the site's [model status](https://agentrouter.org/console/model-status) page. The top shows 24-hour availability and how many models are up; each model row lists its overall status, availability, P90 time-to-first-token, average latency and a heartbeat strip (green = available, yellow = degraded, red = down, grey = no traffic; hover a cell for its time). Each bucket covers 20 minutes. If the last bucket is grey (no traffic), both the card's *Latest active heartbeat* and DSH's model switcher look backwards to the most recent non-grey bucket; only an all-grey or empty strip is shown as no traffic. It refreshes after the daily check-in login; *Refresh status* logs in with the saved account when no session is cached (logging in is the check-in itself, so no extra credit is granted). When it cannot be read, the page says why instead of inventing a state. A matching colour cell also appears next to each model in DSH's model switcher, showing the latest effective heartbeat (looking backwards when the last bucket is grey; hover for the time, tier and 24-hour availability); the model name in the composer stays clean.
- **Check-in history** — expand to see each attempt's result and balance.

## Settings → AgentRouter: all configuration lives here

The plugin registers **Settings → AgentRouter** as a standalone page (`settings.section` slot) with the account pool (including each account's model key), model provider, User-Agent and reasoning effort, refresh cadence and switches:

- **① Account pool** — one card per account with its username, balance, check-in state, model-key status and current-account marker; *Add account*, *Edit*, *Delete* (with a second confirmation), *Set as current* and a per-account *Auto check-in (this account only)* switch. Adding and editing both use a modal dialog; when editing, leave the password empty to keep the existing one. The same modal holds the model-key input and actions.
- **Model keys** — each account has its own key and state (unset, auto-acquired or manual), independent of the other accounts; the card only shows read-only status, and all key operations live in that account's Add/Edit dialog. In the dialog's *Model key* section, *Fetch model key* logs in → creates a token → stores the credential for that account; when an auto-acquired key already exists the button is *Fetch model key again*. You can also paste a key and *Save this key*; when no key is set, *Verify and save* probes the site before storing, and an existing key has *Test connection*. A passed test also saves the draft. Any of these key actions in a new-account dialog saves the account first and then continues. Deleting a key needs a second confirmation; deleting the current account's key makes its models unavailable.
- **Model provider** — switch AgentRouter in or out of DSH's model picker (check-in is unaffected); *Sync model list* pulls the catalogue again; *Advanced info* holds provider id, request URL, credential name, User-Agent, retry policy and forwarding counters, and *Show model list* expands the catalogue.
- **Model requests and refresh** — the request User-Agent can be one of 23 presets or *Custom* (1–256 characters, no line breaks), defaulting to Claude Code. Non-direct modes rewrite the UA through the local loopback endpoint; choosing DeepSeek Harness requests directly with DSH's own UA and carries a *direct mode needs a live test* warning. The default reasoning effort can be *not set* (left to the model picker), `off` (sends no reasoning parameters), or `minimal` through `max`; DSH can override it per model. Balance interval (minutes, 1–1440, default 3) and model catalogue interval (hours, 1–168, default 5) live here too. Click *Save settings* to apply them.
- **Switches** — *daily auto check-in* and *enable model provider*. These take effect immediately, independently of saving the refresh cadence.
- **Current configuration** — read-only facts such as site URL, time zone and the automatic token name.

Refresh intervals, User-Agent and the default reasoning effort all take effect after *Save settings*. Saving a UA rebuilds the model provider and switches between the loopback proxy and direct mode. The Host timers for the model catalogue and model status are unaffected by whether the panel is open; the balance timer exists only while the plugin page is mounted and is cleared when it closes.

The plugin page no longer carries configuration; it only shows status and everyday check-in/balance actions.

The panel distinguishes three states, so "logged in but the site did not confirm the grant" never reads as "checked in":

| State | Meaning |
| --- | --- |
| Checked in, credit received | The site returned a check-in flag, or the balance actually grew |
| Logged in, grant unconfirmed | Login worked, but no flag and no balance change — today may already be claimed |
| Not checked in yet | No successful login today |

## Data and privacy

- Each account's password lives in the **DSH credential store** (one `grant` record at `dsh-connect-agentrouter/account-<account id>`), never in config files or logs. The old single-account record `dsh-connect-agentrouter/account` is migrated into the account pool and removed the first time the plugin loads.
- Each account's model key is stored under its own DSH credential reference (`<apiKeyRef>_<ACCOUNT_ID>`, default prefix `AGENTROUTER_API_KEY`), so it also appears in DSH's own credential settings. The current account's reference is written to the provider's `apiKeyEnv` and updated when you switch accounts or delete a key. On upgrade, an old global `AGENTROUTER_API_KEY` is migrated to the account that owns it (or the current account if unowned) and the global reference is removed. When auto-acquired, the plugin creates a token named `dsh-connect-agentrouter` on your site account; uninstalling the plugin does not delete it — remove it from the site's token page if you want it gone.
- Check-in state, the account pool (`accounts`, `activeAccountId`, including per-account key masks and sources), the refresh interval, User-Agent and default reasoning-effort settings, history and the latest model status snapshot live in `$DSH_HOME/connect-agentrouter/state.json`. It stores dates, balances, result summaries, settings and dashboard data — **no password, no complete key, no session cookie** (the login session stays in memory only, so user endpoints can be read without logging in again). A v1 state file is upgraded to v2 automatically on first load.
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
