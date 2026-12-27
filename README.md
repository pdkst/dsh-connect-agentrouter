**English** | [简体中文](README.zh.md)

# AgentRouter Connector (`dsh-connect-agentrouter`)

Bring [AgentRouter](https://agentrouter.org) into DeepSeek Harness: **daily credit from the login grant**, **automatic model key acquisition**, and **its models registered as a DSH LLM provider**. The settings page also shows the site's **model status** dashboard (availability, latency, per-bucket heartbeats). Failed model requests are retried up to 5 times by default (0–20, adjustable in the settings page) so occasional upstream hiccups never reach your conversation.

## What it does

| Capability | Detail |
| --- | --- |
| Daily check-in | The site has no check-in button — the daily grant is issued by the login action itself. The plugin stores your site credentials, logs in once a day, and reads the result and balance |
| Account pool | Support several site accounts: each has its own credentials, model key, check-in switch, balance and history. One account is the *current* account, which owns check-in, balance, model status and login tokens. Which key model requests use is chosen by the *Model key selection* control in the account pool: *Manual (current account)*, *Round-robin (switch account per request)* or *Fixed account*; in *Manual* mode the current account can be switched right next to the selection. Only accounts with *Auto check-in (this account only)* ticked log in daily. Accounts are added and edited, and model keys configured, in a modal dialog. Drag the ⋮⋮ handle on a card's left (or focus it and press ↑/↓) to reorder accounts; the order is persisted and round-robin starts from the new order |
| Automatic model key | Each account gets its own model key instead of sharing one global key, and keys from external/global configuration are no longer read. After login the plugin uses the site session (`session` cookie + user id; this site issues no `access_token`) to reuse or create a dedicated token named `dsh-connect-agentrouter` on the site's token page, and stores its key in the DSH credential store. You can also paste a key manually, verify and save it, or delete it; the settings page only ever shows a mask |
| Balance | The settings page shows the current account's balance (site quota ÷ `quota_per_unit`) and a history of attempts. **Opening the settings page refreshes it immediately**, then every 3 minutes (configurable, 1–1440 minutes); it stops when the page closes. While the current session selects an AgentRouter model, the model picker also shows a balance readout on its left: it belongs to the account whose key the next model request will use, and clicking it refreshes that account's balance once (which may log in to the site and complete the daily check-in on the way) |
| Model provider | Pulls the model catalogue from `/api/pricing` and registers it as the `agentrouter` provider, so the models appear in DSH's model picker. A Host timer refreshes the catalogue every 300 minutes (configurable, 1–10080 minutes) whether the settings page is open or not |
| Model status | Reads the site's model status page (`/api/user/model-status`): 24-hour availability, P90 time-to-first-token, average latency, and a 20-minute heartbeat bucket per model. A Host timer refreshes it every 5 minutes and the settings page also syncs its display every 30 seconds; it is refreshed after the daily check-in login too and can be refreshed on demand |
| User-Agent, reasoning effort and context window | Settings offers 23 client User-Agent presets plus *Custom*, defaulting to Claude Code. The *DeepSeek Harness* preset still goes through local loopback forwarding, but passes DSH's own UA through unchanged; *Test site access* uses the UA draft currently in the form to check whether the site accepts it, without saving settings. The default reasoning effort can be *not set*, `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`; DSH can also override it per model in the model picker. The context window can be 128K, 200K, 256K, 512K or 1M tokens, defaulting to 1M; a larger window delays DSH auto-compaction (under DSH's default policy, 1M compacts at about 800K tokens while 200K compacts at about 100K) |
| Local forwarding | The plugin always runs a loopback endpoint on `127.0.0.1`; every model request, including with the DeepSeek Harness preset, goes through it. The forwarding layer injects the selected model key per request according to the account-pool selection. By default it rewrites the UA to the chosen client identifier; *DeepSeek Harness* passes DSH's own UA through unchanged |
| Automatic retries | Upstream 429/5xx, network errors, "HTTP 200 carrying an error body", and empty usage-only SSE streams are all retried with backoff, up to 5 times by default (adjustable from 0 to 20 in *Model requests and refresh* on the settings page, 0 disables retrying). Only after that does the real reason reach DSH's chat UI |

## Install

Install from [npm](https://www.npmjs.com/package/dsh-connect-agentrouter) (requires DSH `0.3.0-rc.1` or later within `0.3.x` or `0.4.x`):

```bash
dsh plugin add dsh-connect-agentrouter
```

For local development you can also link a checkout directly:

```bash
dsh plugin add /path/to/dsh-connect-agentrouter
```

Or use **Plugins → Add plugin** in DSH and pick the local directory.

Then open **Settings → AgentRouter** and follow three steps:

1. **Account pool** — in *Account pool* click *Add account*, then enter the AgentRouter username and site password in the dialog and click *Confirm add*. The dialog then stays open in that account's edit state so you can continue with its model key. You can add several accounts; *Set as current* picks the one that owns check-in, balance, model status and login tokens. Tick *Auto check-in (this account only)* per account to let it log in daily. Editing uses the same dialog; leave the password empty to keep the existing one. Model-key settings live only in this dialog too.
2. **Model key and selection** — open the account's *Add account* / *Edit account* dialog and click *Fetch model key* in its *Model key* section. The plugin logs in as that account, reuses or creates a dedicated token, and stores the key in the DSH credential store. (You can also create a key on the [tokens page](https://agentrouter.org/console/token), paste it into that account's dialog and click *Verify and save*.) A key action in a new-account dialog saves the account first and then continues. Then pick **Manual (current account)**, **Round-robin (switch account per request)** or **Fixed account** under *Model key selection* above the account pool.
3. **Verify** — click *Test connection* in the account dialog, or click that account's *Check in now*; seeing the balance means it works. That step also confirms that account's model key is usable.

Every successful login re-syncs **that account's** model key: keys you saved manually are never touched, while an auto-acquired key is probed first and only recreated when it stops working. In practice you only save the account and the plugin does the rest.

The three selection modes differ as follows:

- **Manual (current account)** (default) — always uses the current account's key. Switch the current account in the dropdown next to *Model key selection*, click *Set as current* on a card, or edit a key — all take effect from the next model request; the policy itself never switches accounts automatically.
- **Round-robin (switch account per request)** — walks the account pool in order for each model HTTP request and rotates through accounts that have a key. Retries within the same request reuse the same key. The rotation cursor lives in memory only and restarts from the beginning of the pool on restart. It affects model keys only; check-in, balance and model status still belong to the current account.
- **Fixed account** — always uses the selected account's key, regardless of changes to the current account. Deleting the fixed account falls back to *Manual (current account)* and clears the fixed selection; if the recorded account no longer exists, the page shows a notice and temporarily falls back to the current account.

## Automatic retries for model requests

The forwarding layer retries before handing an error to DSH, because site-side 429/5xx responses usually clear up within seconds while DSH would surface them as a hard failure.

- **Retried**: `408 / 409 / 425 / 429 / 500 / 502 / 503 / 504 / 529`, plus connection resets, timeouts, and connect/DNS failures.
- **Not retried**: any other `4xx` (`400 / 401 / 403 / 404 / 422`, …) — those are key, model-name or quota problems; retrying only wastes time, so the site's original error is passed through unchanged.
- **Fake successes count as failures**: gateways occasionally answer `200` with `{"error":...}`, or start an SSE stream with `data: {"error":...}`. Both are retried as long as nothing has been written to the client yet.
- **Empty streams are retried**: with `stream_options.include_usage` enabled, AgentRouter sometimes answers "successfully" with just a zero-usage chunk whose `choices` is `[]`, followed by `data: [DONE]`. Nothing is written to the client until the first delta with real content arrives, so such an empty stream is retried like any other transient failure.
- **Missing `finish_reason` is filled in**: AgentRouter's plain-text SSE often delivers content and `data: [DONE]` without any `finish_reason`. pi-ai then reports `Stream ended without finish_reason` and DSH wastes a retry on a perfectly good answer. The proxy inserts one closing chunk with `finish_reason: "stop"` before `[DONE]` (or `"tool_calls"` when the stream contained tool calls). Streams that already carry a `finish_reason` pass through byte-for-byte unchanged. A stream that ends without `[DONE]` is not patched — that is a real truncation.
- **Backoff**: starts at `retryBaseMs` (800 ms), doubles with ±10% jitter, capped by `retryMaxDelayMs` (8 s); an upstream `Retry-After` wins when present.
- **Budget**: 5 retries by default (6 attempts total), adjustable under *Settings → AgentRouter → Model requests and refresh* (0–20; 0 disables retrying; a saved value applies to the next model request immediately). Once exhausted the endpoint answers HTTP 429/502 with `agentrouter_retry_exhausted`, whose `message` states the attempt count and the last real reason — DSH displays it in the conversation.
- **Commit point, then no retries**: the response starts flowing only once the first delta with real content (text, reasoning, or tool calls) is seen; after that no retry happens. Before it, empty streams and error chunks can still be retried safely.

The *Advanced info* toggle at the bottom of *Settings → AgentRouter* (inside *Current configuration*) shows the current policy and live counters (requests, retries triggered, exhausted after retries).

## Prerequisite: GitHub-only accounts need a password first

The site supports GitHub OAuth. If you have **only ever signed in with GitHub and never set a site password**, the plugin cannot log in. Set one under AgentRouter **Personal settings → Change password**, then use it here. The settings page repeats this hint.

## User-Agent and local forwarding

AgentRouter inspects the User-Agent on `/v1/*`: by default only a few clients (`claude-cli`, `codex_cli_rs`, `cline`, …) are accepted. Whether DSH's own `deepseek-harness/<version>` is allowed depends on the site's current policy; often it gets

```json
{"error":{"message":"unauthorized client detected, contact support for assistance"},"type":"unauthorized_client_error"}
```

**This is unrelated to whether your API key is valid** — a different key behaves the same.

DSH forcibly stamps its own attribution User-Agent onto every provider request, and a profile's `headers` cannot override it. The plugin therefore runs a forwarding endpoint on `127.0.0.1`, and **every model request goes through it**, including those using the DeepSeek Harness preset:

- bound to loopback only, unreachable from the network;
- the path carries a random per-launch token, so other local processes cannot borrow it;
- only `/v1/*` is forwarded, never other site APIs;
- the incoming `Authorization` header is dropped and rewritten by the forwarding layer: the provider profile carries only a placeholder (pi-ai built into DSH asserts request auth before a request leaves, and without it the request never reaches the forwarding endpoint), and the key actually sent to the site is the one picked from the account pool; when the pool has no usable key the endpoint answers 400 (`NO_MODEL_KEY`) pointing at *Settings → AgentRouter* without touching the site or the retry budget;
- SSE responses start flowing once the first delta with real content arrives and then stream chunk by chunk, with a single closing chunk inserted before `[DONE]` only when `finish_reason` is missing.

The provider's `baseURL` always points at that endpoint, which rewrites the UA and forwards; the same forwarding layer injects the model key per request according to the account-pool selection. The settings page offers 23 presets and *Custom*; saving a UA change rebuilds the model provider and the loopback endpoint.

You can also choose *DeepSeek Harness* as the User-Agent. This mode **still goes through local loopback forwarding**; the endpoint simply does not replace the UA and passes DSH's own User-Agent through unchanged. Whether the site accepts it depends on its current policy. Before saving, click *Test site access*: the plugin sends the UA draft currently in the form (including a custom value) to the site's model-list endpoint once, without saving settings or advancing the key rotation cursor. If the test or a real request still returns `unauthorized client detected`, switch back to another preset or a custom UA.

**Risk note**: the allow-list is a server-side implementation detail and may change. If calls start returning `unauthorized client detected`, go to *Settings → AgentRouter → Model requests and refresh*, pick another UA preset (or *Custom*), click *Test site access* to confirm, and save. The old `proxyUserAgent` in `cordis.yml` is still read for compatibility, but new configuration should use `userAgent` / `customUserAgent`.

## Configuration

Pass options to `dsh-connect-agentrouter` in `cordis.yml` (all optional):

| Key | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `https://agentrouter.org` | Site root. A value saved in the settings page's *Site address* field takes precedence over this; it must be http/https, may include a deployment subpath, and must not contain credentials, a query string or a `#` fragment |
| `userAgent` | `claude-code` | User-Agent preset id for model requests; `deepseek-harness` still uses loopback forwarding but passes DSH's own UA through, `custom` reads `customUserAgent` |
| `customUserAgent` | `''` | Custom User-Agent used when `userAgent=custom`; 1–256 characters and no line breaks |
| `reasoningEffort` | `''` | Default reasoning effort: `''` (not set, chosen by the model picker), `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max` |
| `timeZone` | `Asia/Shanghai` | Time zone that defines "today" |
| `enableProvider` | `true` | Register the model provider (off = check-in only) |
| `providerId` | `agentrouter` | Provider id in the model picker |
| `displayName` | `AgentRouter` | Provider display name |
| `apiKeyRef` | `AGENTROUTER_API_KEY` | Prefix for per-account model-key credential references (each account uses `<apiKeyRef>_<ACCOUNT_ID>`), also used to recognise the old global reference during upgrade. Model requests only pick keys from the account pool and no longer fall back to the old global reference |
| `retryMinutes` | `30` | Retry interval after a failed check-in |
| `tickMinutes` | `5` | Scheduler poll interval (requests only fire while today is unclaimed) |
| `defaultContextWindow` | `1000000` | Model context window in tokens, range 128000–10000000; `contextWindow` saved in *Settings → AgentRouter* overrides it |
| `defaultMaxTokens` | `32000` | Model max output |
| `enableCheckIn` | `true` | Whether to check in automatically each day (the *Settings → AgentRouter* toggle overrides this initial value) |
| `balanceRefreshMinutes` | `3` | Balance refresh interval in minutes (1–1440) while the settings page is open; a value saved in *Settings → AgentRouter* overrides it |
| `modelRefreshMinutes` | `300` | Host-side model catalogue refresh interval in minutes (1–10080), independent of whether the settings page is open. Legacy `modelRefreshHours` values are converted to minutes on load |
| `fallbackModels` | `[]` | Model ids used when the catalogue cannot be fetched |
| `retries` | `5` | Retries after a failed model request (0–20, 0 disables retrying); a `retries` value saved in *Settings → AgentRouter* overrides it |
| `retryBaseMs` | `800` | First retry delay in milliseconds; doubles afterwards |
| `retryMaxDelayMs` | `8000` | Cap on a single retry delay in milliseconds |
| `autoTokenName` | `dsh-connect-agentrouter` | Token name used on the site when fetching the model key automatically |

The old `proxyUserAgent` is still read for compatibility: a value matching a preset maps back to that `userAgent`, other strings migrate to `userAgent: 'custom'` plus `customUserAgent`. New configuration should not use it.

## The plugin detail page only points to Settings

The **Plugins → AgentRouter Connector** detail page no longer displays or operates check-in, model keys, model status, check-in history, the account pool or the refresh cadence. It only says these have moved to **Settings → AgentRouter**.

## Settings → AgentRouter: status, check-in and all configuration

The plugin registers **Settings → AgentRouter** as a standalone page (`settings.section` slot) split into three tabs, showing one group at a time: **Account pool** (account pool and model-key selection, check-in history, switches), **Models** (model provider and status, model requests and refresh), and **Diagnostics** (site address, current configuration and advanced info). The Account pool tab opens by default. There is no separate *Model keys* section: keys are still configured in account dialogs, the key-selection policy sits with the account pool, and *Model provider* and *Model status* are merged into one section:

- **Diagnostics tab · Site address** — the *Site* card has an editable root address prefilled with the effective value. Saving validates http/https and drops a trailing slash. Changing it clears login sessions and model-status cache from the old site, reloads site status and the model catalogue from the new address, and rebuilds the provider and loopback forwarder. Account credentials, model keys and existing balance/history are kept; the next login or balance refresh overwrites the cached figures from the new site.
- **Account pool tab · Account pool and model-key selection** — one card per account with its username, balance (or *—* and *site did not return a balance* when unavailable), check-in state and check-in date, model-key source (auto-acquired or manual) and mask, and current-account marker; *Add account*, *Edit*, *Delete* (with a second confirmation), *Set as current* and a per-account *Auto check-in (this account only)* switch. Each card has a ⋮⋮ drag handle on its left: drop it on the upper or lower half of another card to insert before or after it; focus the handle and press ↑/↓ to move one step. The order is written to the state file, and after saving round-robin restarts from the first account with a key in the new order. Adding and editing both use a modal dialog; when editing, leave the password empty to keep the existing one. The same modal holds the model-key input and actions. Above the cards, *Model key selection* offers (in *Manual* mode a *Current account* dropdown sits right next to it and saves immediately):
  - **Manual (current account)** (default) — always uses the current account's key; *Set as current* or editing a key takes effect from the next model request, and the policy itself never switches accounts.
  - **Round-robin (switch account per request)** — walks the account pool in order for each model HTTP request and rotates through accounts that have a key; retries within the same request reuse the same key. The cursor lives in memory only and restarts from the first account with a key on restart. The page only previews who *Next up* would pick and never advances the rotation; check-in, balance and model status still use the current account.
  - **Fixed account** — always uses the key of the account chosen in the dropdown, regardless of changes to the current account. Deleting the fixed account automatically falls back to *Manual (current account)* and clears the selection; if the fixed account no longer exists, the section shows a notice explaining which key is used as the fallback.
  A policy takes effect from the next model request after saving and never changes the current account. Key operations stay in the account's Add/Edit dialog: *Fetch model key* logs in → creates a token → stores the credential for that account; when an auto-acquired key already exists the button is *Fetch model key again*. You can also paste a key and *Save this key*; when no key is set, *Verify and save* probes the site before storing, and an existing key has *Test connection*. A passed test also saves the draft. Any of these key actions in a new-account dialog saves the account first and then continues. Deleting a key needs a second confirmation; if the account selected by the policy has no key, model requests fail and the policy section tells you to configure one first.
- **Account pool tab · Check-in history** — lives inside the Account pool tab; expand to see each attempt's result and balance.
- **Models tab · Model provider and status** — merges the provider switch and model status; the status tiles, heartbeat cards and timestamps now sit inside the same section box. The switch puts AgentRouter in or out of DSH's model picker (check-in is unaffected); *Sync model list* pulls the catalogue again; *Show model list* expands the catalogue. Model status shows data from the site's [model status](https://agentrouter.org/console/model-status) page: the top shows 24-hour availability and how many models are up; each model row lists its overall status, availability, P90 time-to-first-token, average latency and a heartbeat strip (green = available, yellow = degraded, red = down, grey = no traffic; hover a cell for its time). Each bucket covers 20 minutes. If the last bucket is grey (no traffic), both the card's *Latest active heartbeat* and DSH's model switcher look backwards to the most recent non-grey bucket; only an all-grey or empty strip is shown as no traffic. The Host refreshes it every 5 minutes and the settings page syncs its display every 30 seconds while open; it also refreshes after the daily check-in login, and *Refresh status* can be used on demand (with no cached session it logs in with the saved account; logging in is the check-in itself, so no extra credit is granted). When it cannot be read, the page says why instead of inventing a state. A matching colour cell also appears next to each model in DSH's model switcher, showing the latest effective heartbeat (looking backwards when the last bucket is grey; hover for the time, tier and 24-hour availability); the model name in the composer stays clean.
- **Models tab · Model requests and refresh** — the request User-Agent can be one of 23 presets or *Custom* (1–256 characters, no line breaks), defaulting to Claude Code. Every preset goes out through the local loopback endpoint and rewrites the UA; choosing DeepSeek Harness still uses the loopback endpoint but passes DSH's own UA through unchanged. *Test site access* next to the field sends the UA draft currently in the form (including a custom value) to the site's model-list endpoint once to check whether the site accepts it, without saving settings; it uses the key selected by the policy (or any account with a key), never advances the rotation cursor and never starts a model conversation. The default reasoning effort can be *not set* (left to the model picker), `off` (sends no reasoning parameters), or `minimal` through `max`; DSH can override it per model. The context window can be 128K, 200K, 256K, 512K or 1M tokens (default 1M). A larger window delays auto-compaction: under DSH's default compaction policy, 1M compacts at about 800K tokens while 200K compacts at about 100K, so a smaller window compacts earlier. This only sets DSH's context budget and does not change what the model can actually handle — choose a length your model supports, since an oversized value may be rejected by the site. Balance interval (minutes, 1–1440, default 3) and model catalogue interval (minutes, 1–10080, default 300) live here too. Click *Save settings* to apply them.
- **Account pool tab · Switches** — *daily auto check-in* and *enable model provider*, at the bottom of the Account pool tab. These take effect immediately, independently of saving the refresh cadence.
- **Diagnostics tab · Current configuration / Advanced info** — the read-only card in the Diagnostics tab defaults to the site, current account, model-provider id, auto-token name, account count, site version and balance conversion. Click *Advanced info* at its top-right to expand connection mode, request URL (always the local loopback endpoint), User-Agent, automatic retry policy and forwarding counters in the same table. There is no separate *Diagnostic info* section or duplicated provider-id row any more.
- **Balance beside the model picker** — while the current session selects an AgentRouter model, the composer shows `Balance $…` immediately to the left of the model picker (the `conversation.input.right` slot, following the `modelSelection` projection). The figure belongs to the account whose key the next model request will use, so manual, fixed-account and round-robin selections all line up; when no usable key can be selected it falls back to the current account and says so in the tooltip. The readout only reads the cached local state; clicking it refreshes that account once (which may log in and complete the daily check-in), and it never contacts the site automatically. With any other provider's model selected it does not take up space.

Refresh intervals, User-Agent, the default reasoning effort, the context window and the automatic retry count (0–20) take effect after *Save settings*. The model-key selection is saved immediately when chosen in the account pool and does not need *Save settings*; the site address has its own *Save site address* button and switches immediately. Saving a UA rebuilds the model provider and loopback endpoint (switching between a rewrite preset and pass-through only changes whether the UA is rewritten). Changing only the reasoning effort or context window replaces the provider profile; the new `contextWindow` applies to every model right away, and already-open sessions pick up the new window on their next compaction check. Changing the retry count only updates the loopback endpoint's counter; the next model request uses the new value immediately without rebuilding the provider. The Host timers for the model catalogue and model status are unaffected by whether the settings page is open; the balance timer exists only while the settings page is mounted and is cleared when it closes.

The settings page distinguishes three states, so "logged in but the site did not confirm the grant" never reads as "checked in":

| State | Meaning |
| --- | --- |
| Checked in, credit received | The site returned a check-in flag, or the balance actually grew |
| Logged in, grant unconfirmed | Login worked, but no flag and no balance change — today may already be claimed |
| Not checked in yet | No successful login today |

## Data and privacy

- Each account's password lives in the **DSH credential store** (one `grant` record at `dsh-connect-agentrouter/account-<account id>`), never in config files or logs. The old single-account record `dsh-connect-agentrouter/account` is migrated into the account pool and removed the first time the plugin loads.
- Each account's model key is stored under its own DSH credential reference (`<apiKeyRef>_<ACCOUNT_ID>`, default prefix `AGENTROUTER_API_KEY`), so it also appears in DSH's own credential settings. The provider profile no longer sets `apiKeyEnv`: model keys are read only from these per-account references by the loopback forwarding layer according to the account-pool selection, and keys from external/global configuration no longer take effect. On upgrade, an old global `AGENTROUTER_API_KEY` is migrated to the account that owns it (or the current account if unowned) and the global reference is removed. When auto-acquired, the plugin creates a token named `dsh-connect-agentrouter` on your site account; uninstalling the plugin does not delete it — remove it from the site's token page if you want it gone.
- Check-in state, the account pool (the `accounts` array order is the order after dragging; `activeAccountId` is stored separately; each account includes its key mask and source), the model-key selection (`keyStrategy` is `manual` / `round-robin` / `fixed`; `keyAccountId` is only used by fixed mode), the site address (`settings.baseUrl`, overriding `baseUrl` from `cordis.yml`), the refresh intervals, User-Agent/default reasoning-effort/context-window settings, history and the latest model status snapshot live in `$DSH_HOME/connect-agentrouter/state.json`. It stores dates, balances, result summaries, settings and dashboard data — **no password, no complete key, no session cookie** (the login session stays in memory only, so user endpoints can be read without logging in again). A v1 state file is upgraded to v2 automatically on first load.
- The plugin collects and reports nothing.

## Known limits

- Check-in relies on the site's "login implies check-in" behaviour. If the site adds a dedicated endpoint, the plugin must follow.
- The `checked_in` field in the login response is this site's addition on top of upstream new-api. The plugin reads both `data.checked_in` and `data.user.checked_in`, and falls back to comparing balances when neither exists.
- The login response carries **no `access_token`** (always `null`); the session is the `session` cookie, and user endpoints require the cookie plus a `New-Api-User: <user id>` header (either one alone is a 401). The plugin authenticates that way and still supports upstream deployments that do return `access_token` (Bearer).
- `quota` / `used_quota` in the login response are always 0 (sanitised); the real balance only exists on `/api/user/self`, which the Aliyun WAF often answers with an HTML challenge for non-browser clients. The plugin tries that endpoint once, falls back to the login values, so the settings page may show 0 while the site's web page shows something else.
- The password is submitted as plaintext JSON (the site exposes no `/api/user/login/encryption-key`; it returns 404). The hop is HTTPS, but be aware.

## Development

```bash
node scripts/smoke.mjs        # drives the service and RPC routes with a fake ctx (incl. retry tests against a fake upstream)
node scripts/render-check.mjs # mounts the settings page and plugin detail page under jsdom and checks copy and interactions
```

## License

MIT
