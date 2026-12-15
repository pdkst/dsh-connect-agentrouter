# AgentRouter 连接器（`dsh-connect-agentrouter`）

把 [AgentRouter](https://agentrouter.org) 接进 DeepSeek Harness：**登录领取每日免费额度**、**自动获取模型 Key**，并把它的模型注册成 DSH 的 LLM 供应商。模型请求失败还会自动重试 5 次，不把偶发故障甩给你。

## 它做什么

| 能力 | 说明 |
| --- | --- |
| 每日签到 | 站点没有签到按钮，每日额度由「登录」动作本身发放。插件保存站点账号密码，每天自动登录一次，读出余额与签到结果 |
| 自动获取模型 Key | 不再需要手贴 API Key：登录拿到站点会话（`session` cookie + 用户 id，本站不发 `access_token`）后，插件在站点「令牌」页复用或创建名为 `dsh-connect-agentrouter` 的专用令牌，把它的 key 写进 DSH 凭据库，面板只显示掩码 |
| 余额展示 | 插件面板显示当前余额（站点 quota ÷ `quota_per_unit`）与历史 |
| 模型供应商 | 从站点 `/api/pricing` 拉模型目录，注册成 DSH 的 `agentrouter` 供应商，出现在模型选择器里 |
| 本机转发 | 站点按 User-Agent 拦截客户端，插件在 `127.0.0.1` 起一个只供本机使用的转发端点，转发时换成站点放行的 UA |
| 自动重试 | 上游 429/5xx、网络错误、以及「HTTP 200 里包着错误体」的假成功，都会自动退避重试，最多 5 次；仍失败才把真实原因报给 DSH 的对话界面 |

## 安装

```bash
# 本地目录安装（把路径换成你的实际位置）
dsh plugin add /path/to/dsh-connect-agentrouter
```

或在 DSH 的 **Plugins → Add plugin** 里选择本地目录。

装好后打开 **Plugins → AgentRouter 连接器**，按三步走：

1. **站点账号**：AgentRouter 的用户名 + 密码 → 点「保存账号」。
2. **模型 Key**：点「自动获取模型 Key」——插件用这个账号登录站点、复用或创建一个专用令牌，把 key 存进 DSH 凭据库。（也可以到[令牌页](https://agentrouter.org/console/token)手动建一个粘进来兜底。）
3. **验证**：点「立即签到」，看到余额就算通了；这一步会顺手确认模型 Key 是否可用。

每次登录成功后插件都会自动同步一次模型 Key：手动贴的 key 一律不动，只有自己获取的 key 会先探活、失效才重建。所以正常情况下你只需要保存账号密码，别的事插件会自己做。

## 模型请求自动重试

转发层在把错误交给 DSH 之前会自己重试，因为站点侧的 429/5xx 往往几秒后就恢复，而 DSH 只会把它当成一次真实失败显示给你。

- **重试条件**：`408 / 409 / 425 / 429 / 500 / 502 / 503 / 504 / 529`，以及连接被重置、超时、DNS/连接失败等网络错误。
- **不重试**：其它 `4xx`（`400 / 401 / 403 / 404 / 422`…）——那是 key、模型名或额度问题，重试只会让你多等，站点原始报错会原样显示。
- **假成功也算失败**：网关偶尔用 `200` 包一个 `{"error":...}`，或 SSE 首片就是 `data: {"error":...}`。这两种在还没向你吐数据前都会重试。
- **退避**：间隔从 `retryBaseMs`（默认 800ms）开始翻倍、带 ±10% 抖动，上限 `retryMaxDelayMs`（默认 8s）；上游给了 `Retry-After` 就按它来。
- **额度**：默认重试 5 次（共 6 次尝试）。用尽后返回 HTTP 429/502 + `agentrouter_retry_exhausted`，`message` 里写明尝试次数和最后一次的真实原因，DSH 会把它显示在对话里。
- **已经开始下发的内容不重试**：流式回复一旦开始向客户端写字节就不再重试（否则会拼出两个半截回复），只能中断本次响应让你重发。

面板「高级信息」里能看到当前策略和运行统计（请求数、触发重试数、重试后仍失败数）。

## 重要前提：GitHub 注册的账号要先设密码

站点支持 GitHub OAuth 登录。如果你**一直只用 GitHub 登录、从没设过站点密码**，插件无法用密码登录——请先到 AgentRouter **个人设置 → 修改密码**设置一个密码，再用它填进插件。插件面板上也有这条提示。

## 为什么需要本机转发

AgentRouter 对 `/v1/*` 做了客户端检测：只放行 `claude-cli`、`codex_cli_rs`、`cline` 等特定客户端的 User-Agent，其余（包括 DSH 自己的 `deepseek-harness/<version>`）一律返回

```json
{"error":{"message":"unauthorized client detected, contact support for assistance"},"type":"unauthorized_client_error"}
```

**这个报错与 API Key 是否正确无关**——换个 key 也一样。

而 DSH 会在每个 provider 请求上强制写入自己的 attribution User-Agent，profile 的 `headers` 改不掉它。所以插件在 `127.0.0.1` 上起了一个转发端点：

- 只监听回环地址，外网访问不到；
- 路径里带一段启动时随机生成的 token，同机其它进程猜不到；
- 只放行 `/v1/*`，不转发站内其它接口；
- 请求体的 `Authorization` 原样保留，SSE 流式响应逐块直通、不缓冲。

供应商的 `baseURL` 指向这个端点，由它补上站点放行的 UA 再发出去。

**风险提示**：这份白名单是站点侧的实现细节，随时可能变。若某天调用开始返回 `unauthorized client detected`，请更新插件配置里的 `proxyUserAgent` 为当时被放行的客户端标识。

## 配置项

在 `cordis.yml` 里给 `dsh-connect-agentrouter` 传参数（全部可选）：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `baseUrl` | `https://agentrouter.org` | 站点根地址 |
| `proxyUserAgent` | `claude-cli/2.0.1 (external, cli)` | 转发时携带的 User-Agent |
| `timeZone` | `Asia/Shanghai` | 判断「今天」用的时区 |
| `enableProvider` | `true` | 是否注册模型供应商（关掉则只签到） |
| `providerId` | `agentrouter` | 模型选择器里的 provider id |
| `displayName` | `AgentRouter` | 供应商展示名 |
| `apiKeyRef` | `AGENTROUTER_API_KEY` | API Key 在凭据库里的引用名 |
| `retryMinutes` | `30` | 签到失败后的重试间隔 |
| `tickMinutes` | `5` | 调度轮询间隔（只在今天还没签成功时才真的请求） |
| `defaultContextWindow` | `200000` | 模型上下文窗口 |
| `defaultMaxTokens` | `32000` | 模型最大输出 |
| `enableCheckIn` | `true` | 是否每天自动签到（面板上的开关会覆盖这个初始值） |
| `fallbackModels` | `[]` | 站点目录拉不到时的兜底模型 id 列表 |
| `retries` | `5` | 模型请求失败后的自动重试次数（0 = 不重试） |
| `retryBaseMs` | `800` | 首次重试间隔（毫秒），之后指数增长 |
| `retryMaxDelayMs` | `8000` | 单次重试等待上限（毫秒） |
| `autoTokenName` | `dsh-connect-agentrouter` | 自动获取模型 Key 时在站点「令牌」页使用的令牌名 |

## 面板上能做什么

- **① 站点账号**：填站点用户名密码。旁边的「立即签到」手动补跑一次登录；「暂停自动签到」只停自动调度，手动登录仍然可用。
- **② 模型 Key**：「自动获取模型 Key」一键完成登录 → 建令牌 → 存凭据；标签上会标出当前 key 是「自动获取」还是「手动填写」。手动输入框保留为兜底，「验证并保存」会先探一次站点再落库。
- **模型供应商**：「停用 / 启用供应商」把 AgentRouter 从 DSH 模型选择里摘掉或接回来（不影响签到）。注册失败时这里会显示原因，并给「重新注册」。
- **高级信息**：供应商 ID、转发地址、凭据名、转发 UA、重试策略与转发统计都折在这里，日常不用看。

面板会区分三种状态，不会把「登录了但站点没确认到账」说成「已签到」：

| 状态 | 含义 |
| --- | --- |
| 今日已签到 | 站点明确返回了签到标记（`checked_in: true`），或余额确实增加了 |
| 今日已登录，站点未确认签到 | 登录成功，但站点没给签到标记、余额也没变——可能今天已经签过 |
| 今日尚未签到 | 今天还没成功登录过 |

本站「登录即签到」：站点把「今天签过」和「这次刚发放额度」合并成同一个 `checked_in` 标记，且登录响应里的 `quota` 恒为 0（脱敏），所以插件只说「已签到」，不替站点保证额度到账；只有余额确实变多时，历史里才写「签到成功，额度已到账」。

## 数据与隐私

- 账号密码存在 **DSH 凭据库**（`grant` 记录，key = `dsh-connect-agentrouter/account`），不写配置文件、不进日志。
- 模型 Key 存在 DSH 凭据库的 `AGENTROUTER_API_KEY` 引用下，因此也能在 DSH 的凭据设置里看到与清除。自动获取时插件会在你站点账号下建一个名为 `dsh-connect-agentrouter` 的令牌，删掉插件不会自动删这个令牌，需要时到站点「令牌」页自行删除。
- 签到状态与历史存在 `$DSH_HOME/connect-agentrouter/state.json`，只有日期、余额、结果摘要，**不含密码与 Key**。
- 插件不收集、不上报任何数据。

## 已知限制

- 签到依赖「登录即签到」这一站点行为。若站点改成独立的签到接口，插件需要跟着改。
- 登录响应里的 `checked_in` 字段是本站在上游 new-api 之上加的。插件同时兼容 `data.checked_in` 与 `data.user.checked_in`；两者都没有时，用余额是否增加兜底判断。
- 本站登录响应**不返回 `access_token`**（恒为 `null`），登录态是响应里的 `session` cookie；用户态接口（令牌列表 / 创建令牌）要求「cookie + `New-Api-User: <用户 id>`」成对出现，缺一个就是 401。插件按这个方式鉴权，同时也兼容仍发 `access_token` 的上游部署（改用 Bearer）。
- 登录响应的 `quota` / `used_quota` 实测恒为 0（脱敏），**真实余额只在 `/api/user/self` 上**，而该接口对非浏览器请求常被阿里云 WAF 拦成 HTML 挑战页。插件会尽力读一次 self（成功就用它的余额），失败则退回登录响应里的值，所以面板余额可能显示 0 而站点网页里显示别的数字。
- 密码以明文 JSON body 提交（站点未提供登录加密公钥接口，`/api/user/login/encryption-key` 返回 404）。这条链路是 HTTPS，但请知悉。

## 开发

```bash
node scripts/smoke.mjs        # 用假 ctx 跑一遍服务层与 RPC 路由（含假上游的重试测试）
node scripts/render-check.mjs # 用 jsdom 真挂载面板，检查文案与交互
```

## License

MIT
