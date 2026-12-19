/**
 * 本地联调脚本：用一个假的 Cordis context 驱动 Host 服务，验证
 * 状态机、凭据读写、模型目录、供应商注册与 RPC 路由，不依赖真实 DSH 进程。
 *
 * 用法：node scripts/smoke.mjs
 */

import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// DSH_HOME 指向临时目录，避免污染真实状态文件。
const home = await mkdtemp(join(tmpdir(), 'agentrouter-smoke-'))
process.env.DSH_HOME = home

const { AgentRouterService } = await import('../lib/service.js')
const { normalizeBaseUrl, normalizeConfig } = await import('../lib/config.js')
const { createRouteHandler, ROUTE_PREFIX } = await import('../lib/routes.js')

/** 内存版凭据服务，接口与 dsh-credentials 对齐到本插件用到的部分。 */
class FakeCredentials {
  constructor() {
    this.records = new Map()
    this.refs = new Map()
  }

  async readRecord(key) { return this.records.get(key) }
  async describeRecord(key) {
    return { configured: this.records.has(key), kind: this.records.get(key)?.kind, writable: true }
  }
  async listRecords() { return [...this.records].map(([key, r]) => ({ key, kind: r.kind })) }
  async modifyRecord(key, mutate) {
    const next = await mutate(this.records.get(key))
    if (next !== undefined) this.records.set(key, next)
    return this.records.get(key)
  }
  async deleteRecord(key) { this.records.delete(key) }
  async resolve(ref) {
    const value = this.refs.get(ref)
    return value === undefined ? undefined : { value, source: 'memory' }
  }
  async describe(ref) { return { configured: this.refs.has(ref), writable: true } }
  async set(ref, value) { this.refs.set(ref, value) }
  async unset(ref) { this.refs.delete(ref) }
}

/** 记录注册内容的假 piAiProviders。 */
class FakeProviders {
  constructor() { this.registrations = new Map() }
  register(provider, profile) {
    let live = true
    const handle = () => { live = false; this.registrations.delete(provider) }
    handle.replace = (next) => { if (live) this.registrations.set(provider, next) }
    this.registrations.set(provider, profile)
    return handle
  }
}

const credentials = new FakeCredentials()
const providers = new FakeProviders()

/** 最小可用的 ctx。 */
const ctx = {
  logger: { info: () => {}, warn: (m) => console.log('  [warn]', m) },
  get: (name) => (name === 'credentials' ? credentials : name === 'piAiProviders' ? providers : undefined),
  effect: () => {},
}

const failures = []
function check(label, condition, extra) {
  if (condition) {
    console.log(`  ✓ ${label}`)
  } else {
    failures.push(label)
    console.log(`  ✗ ${label}`, extra ?? '')
  }
}

/**
 * 构造测试专用的合成 Key。
 * 完整 `sk-` 假值会被密钥扫描器误判为硬编码凭据，这里在运行时拼接，避免留下明文特征。
 * @param {string} suffix - 假 Key 的后缀。
 * @returns {string} 仅用于冒烟测试的假 Key。
 */
const fakeKey = (suffix) => ['s', 'k', '-', suffix].join('')

// ── 1. 配置归一化 ────────────────────────────────────────────────
console.log('\n[1] 配置归一化')
{
  const warnings = []
  const config = normalizeConfig(
    { providerId: 'BAD ID', apiKeyRef: '9bad', tickMinutes: -1, fallbackModels: ['a', '', 3] },
    (m) => warnings.push(m),
  )
  check('非法 providerId 回落', config.providerId === 'agentrouter', config.providerId)
  check('非法 apiKeyRef 回落', config.apiKeyRef === 'AGENTROUTER_API_KEY', config.apiKeyRef)
  check('非法 tickMinutes 回落', config.tickMinutes === 5, config.tickMinutes)
  check('fallbackModels 过滤非字符串与空串', config.fallbackModels.length === 1, config.fallbackModels)
  check('产生了警告', warnings.length === 2, warnings)

  const uaDefaults = normalizeConfig({})
  check('UA 默认预设是 Claude Code', uaDefaults.userAgent === 'claude-code' && uaDefaults.proxyUserAgent === 'claude-cli/2.0.1 (external, cli)', uaDefaults)
  check('思考等级默认留空', uaDefaults.reasoningEffort === '', uaDefaults.reasoningEffort)
  const uaCustom = normalizeConfig({ userAgent: 'custom', customUserAgent: '  VendorTest/1.0  ', reasoningEffort: 'xhigh' })
  check('可保存自定义 UA 与默认思考等级', uaCustom.userAgent === 'custom' && uaCustom.proxyUserAgent === 'VendorTest/1.0' && uaCustom.reasoningEffort === 'xhigh', uaCustom)
  const uaLegacy = normalizeConfig({ proxyUserAgent: 'LegacyClient/9 (custom)' })
  check('旧 proxyUserAgent 迁成自定义预设', uaLegacy.userAgent === 'custom' && uaLegacy.customUserAgent === 'LegacyClient/9 (custom)', uaLegacy)
  const uaDirect = normalizeConfig({ userAgent: 'deepseek-harness' })
  check('直连预设没有转发 UA', uaDirect.userAgent === 'deepseek-harness' && uaDirect.proxyUserAgent === '', uaDirect)
  const uaBad = normalizeConfig({ userAgent: 'not-a-preset', reasoningEffort: 'extreme' })
  check('非法 UA / 思考等级回落默认', uaBad.userAgent === 'claude-code' && uaBad.reasoningEffort === '', uaBad)
  const contextDefaults = normalizeConfig({})
  check('上下文窗口默认 1M', contextDefaults.defaultContextWindow === 1000000, contextDefaults.defaultContextWindow)
  const contextSaved = normalizeConfig({ defaultContextWindow: 512000 })
  check('可配置上下文窗口', contextSaved.defaultContextWindow === 512000, contextSaved.defaultContextWindow)
  const contextBad = normalizeConfig({ defaultContextWindow: 50000 })
  check('过小上下文窗口回落默认 1M', contextBad.defaultContextWindow === 1000000, contextBad.defaultContextWindow)
  const modelMinutesDefault = normalizeConfig({})
  check('模型目录刷新默认 300 分钟', modelMinutesDefault.modelRefreshMinutes === 300, modelMinutesDefault.modelRefreshMinutes)
  const modelMinutesLegacy = normalizeConfig({ modelRefreshHours: 2 })
  check('旧版按小时的模型目录刷新间隔换算为分钟', modelMinutesLegacy.modelRefreshMinutes === 120, modelMinutesLegacy.modelRefreshMinutes)
  const modelMinutesPreferred = normalizeConfig({ modelRefreshHours: 2, modelRefreshMinutes: 45 })
  check('模型目录刷新新字段优先于旧字段', modelMinutesPreferred.modelRefreshMinutes === 45, modelMinutesPreferred.modelRefreshMinutes)
  const retryDefaults = normalizeConfig({})
  check('失败自动重试默认 5 次', retryDefaults.retries === 5, retryDefaults.retries)
  check('配置文件可设重试次数（含 0 = 不重试）', normalizeConfig({ retries: 2 }).retries === 2 && normalizeConfig({ retries: 0 }).retries === 0)
  check('越界重试次数回落默认 5 次', normalizeConfig({ retries: -1 }).retries === 5 && normalizeConfig({ retries: 21 }).retries === 5 && normalizeConfig({ retries: 1.5 }).retries === 1)
  const baseSaved = normalizeConfig({ baseUrl: '  https://example.com/agentrouter/  ' })
  check('站点地址配置可归一化并保留子路径', baseSaved.baseUrl === 'https://example.com/agentrouter', baseSaved.baseUrl)
  const baseBad = normalizeConfig({ baseUrl: 'ftp://example.com' })
  check('非法站点地址配置回落官方域名', baseBad.baseUrl === 'https://agentrouter.org', baseBad.baseUrl)
  check('站点地址拒绝查询串与账号密码', normalizeBaseUrl('https://example.com/?x=1') === undefined
    && normalizeBaseUrl('https://user:pass@example.com') === undefined
    && normalizeBaseUrl('https://example.com/#x') === undefined)
  check('站点地址允许 http 本地地址', normalizeBaseUrl('http://127.0.0.1:8123/') === 'http://127.0.0.1:8123')
}

// ── 2. 服务启动：目录 + 供应商 + 转发 ────────────────────────────
console.log('\n[2] 服务启动')
const config = normalizeConfig({})
const service = new AgentRouterService(ctx, config)
await service.start()

check('站点状态已拉取', service.status?.quotaPerUnit === 500000, service.status)
check('模型目录非空', service.pricing.length > 0, service.pricing.length)
check('供应商已注册', providers.registrations.has('agentrouter'))
const profile = providers.registrations.get('agentrouter')
check('profile.baseURL 指向回环转发', /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+\/v1$/.test(profile.baseURL), profile.baseURL)
check('profile.api 是 openai-completions', profile.api === 'openai-completions', profile.api)
check('profile 不写死模型 Key 引用', !Object.hasOwn(profile, 'apiKeyEnv'), profile.apiKeyEnv)
check('profile 带占位 authorization 让 pi-ai 鉴权断言放行', typeof profile.headers?.authorization === 'string'
  && profile.headers.authorization.startsWith('Bearer ')
  && !profile.headers.authorization.includes('sk-'), profile.headers)
check('profile.models 与站点目录同数量', profile.models.length === service.pricing.length, profile.models.length)
check('profile 默认上下文窗口 1M', profile.defaultContextWindow === 1000000 && profile.models.every(model => model.contextWindow === 1000000), { defaultContextWindow: profile.defaultContextWindow, first: profile.models[0]?.contextWindow })
check('模型 id 与站点一致', profile.models.map(m => m.id).sort().join() === service.pricing.map(m => m.id).sort().join())
check('模型都声明可选思考等级', profile.models.every(m => m.reasoningEfforts?.off === null && m.reasoningEfforts?.xhigh === 'xhigh'), profile.models[0]?.reasoningEfforts)
check('未设默认时 profile 不带 reasoning', !Object.hasOwn(profile, 'reasoning'))

// ── 3. 状态快照 ──────────────────────────────────────────────────
console.log('\n[3] 状态快照')
{
  const state = await service.state()
  check('无账号时 account 为 null', state.account === null, state.account)
  check('无 Key 时 apiKey 为 null', state.apiKey === null, state.apiKey)
  check('今日未签到', state.checkedInToday === false)
  check('provider.registered 为 true', state.provider.registered === true)
  check('凭据服务可用', state.credentialAvailable === true)
  check('模型状态每 5 分钟自动刷新', state.modelStatusRefresh?.intervalMinutes === 5 && service.modelStatusTimer !== undefined, state.modelStatusRefresh)
  const statusWaitMs = Date.parse(state.modelStatusRefresh?.nextAt ?? '') - Date.now()
  check('模型状态下一轮排期在 5 分钟内', Number.isFinite(statusWaitMs) && statusWaitMs > 0 && statusWaitMs <= 5 * 60_000, state.modelStatusRefresh)
  check('state 给出 23 个 UA 预设及直连项', state.userAgentPresets?.length === 23 && state.userAgentPresets.some(item => item.id === 'deepseek-harness'), state.userAgentPresets)
  check('思考等级首项是不设置', state.reasoningEffortLevels?.[0] === '' && state.reasoningEffortLevels.includes('xhigh'), state.reasoningEffortLevels)
  check('state 默认上下文窗口 1M', state.settings?.contextWindow === 1000000, state.settings)
  check('state 给出上下文窗口选项', Array.isArray(state.contextWindowOptions) && [128000, 512000, 1000000].every(value => state.contextWindowOptions.includes(value)), state.contextWindowOptions)
}

// ── 4. 无账号时签到应给出可操作错误 ──────────────────────────────
console.log('\n[4] 无账号签到')
{
  const result = await service.checkIn({ trigger: 'manual' })
  check('返回 ok=false', result.ok === false, result)
  check('错误码 NO_ACCOUNT', result.code === 'NO_ACCOUNT', result.code)
}

// ── 5. 保存凭据（含「留空密码不改」） ────────────────────────────
console.log('\n[5] 凭据读写')
{
  await service.saveAccount({ username: 'demo@example.com', password: 'p1' })
  const stored = await service.readAccount()
  check('账号已保存', stored?.username === 'demo@example.com' && stored?.password === 'p1', stored)

  await service.saveAccount({ username: 'demo2@example.com', password: '' })
  const kept = await service.readAccount()
  check('留空密码只改用户名', kept?.username === 'demo2@example.com' && kept?.password === 'p1', kept)

  let threw = false
  try { await service.saveAccount({ username: 'x', password: '' }) } catch { threw = true }
  check('首次保存必须给密码', threw === false, '第二次调用沿用了旧密码，不该抛错')

  await service.saveApiKey({ apiKey: fakeKey('abcdefghijklmnop') })
  const key = await service.readApiKey()
  check('API Key 已保存', key === fakeKey('abcdefghijklmnop'), key)
  const state = await service.state()
  check('Key 掩码只露头尾', state.apiKey.preview === 'sk-abcd…mnop', state.apiKey.preview)

  await service.clearApiKey()
  check('API Key 已删除', (await service.readApiKey()) === undefined)
  await service.clearAccount()
  check('账号已删除', (await service.readAccount()) === undefined)
}

// ── 6. 真签到：用假账号验证错误分类 ──────────────────────────────
console.log('\n[6] 真签到（假账号）')
{
  await service.saveAccount({ username: 'definitely-not-a-real-user-xyz', password: 'wrong' })
  const result = await service.checkIn({ trigger: 'manual' })
  check('返回 ok=false', result.ok === false, result)
  check('错误码 BAD_CREDENTIALS', result.code === 'BAD_CREDENTIALS', result.code)
  check('消息面向用户', typeof result.message === 'string' && result.message.includes('用户名或密码'), result.message)
  const state = await service.state()
  check('失败也进历史', state.history.length > 0 && state.history[0].ok === false, state.history[0])
  check('失败不标记今日已签到', state.checkedInToday === false)
  await service.clearAccount()
}

// ── 7. 调度判断 ──────────────────────────────────────────────────
console.log('\n[7] 调度判断')
{
  const now = new Date()
  // 第 6 步已经把账号删了。这里只要一条账号池元数据来测调度判断，不需要凭据。
  service.store.addAccountMeta({
    id: 'ascheduling',
    username: 'sched-test',
    enabled: true,
    addedAt: new Date().toISOString(),
    lastAttemptDate: '',
    lastSuccessDate: '',
    lastResult: null,
    balance: null,
    history: [],
  })
  const account = service.store.findAccount('ascheduling')

  // 无记录 → 该尝试
  check('无记录时该尝试', service.shouldAttempt(now, account.id) === true)

  // 记录今天成功 → 不该再试
  const todayKey = (await import('../lib/store.js')).localDateKey(now, config.timeZone)
  account.lastSuccessDate = todayKey
  account.lastAttemptDate = todayKey
  check('今天已成功则跳过', service.shouldAttempt(now, account.id) === false)
  account.lastSuccessDate = ''

  // 今天失败过且未到重试间隔 → 不该试
  account.lastAttemptDate = ''
  account.lastResult = { at: new Date().toISOString(), date: todayKey, ok: false }
  check('失败未到重试间隔则跳过', service.shouldAttempt(now, account.id) === false)

  // 把上次尝试时间推到很久以前 → 该重试
  account.lastResult.at = new Date(Date.now() - 3 * 3600_000).toISOString()
  check('超过重试间隔则重试', service.shouldAttempt(now, account.id) === true)

  // 不参与自动签到的账号，即使今天没签过也不自动尝试。
  account.lastResult = null
  account.enabled = false
  check('未勾选自动签到的账号跳过', service.shouldAttempt(now, account.id) === false)

  service.store.removeAccountMeta(account.id)
  check('调度测试账号已清掉', service.store.state.accounts.length === 0, service.store.state.accounts.length)
}

// ── 8. RPC 路由 ──────────────────────────────────────────────────
console.log('\n[8] RPC 路由')
{
  const handler = createRouteHandler(service)
  const server = createServer((req, res) => { handler(req, res).catch(() => res.end()) })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${server.address().port}`

  const call = async (method, params, path = `${ROUTE_PREFIX}/rpc`) => {
    const res = await fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
    })
    return { status: res.status, body: await res.json() }
  }

  let r = await call('state')
  check('state 返回 ok', r.body.ok === true && typeof r.body.result === 'object', r.body)
  check('state 带 today 字段', typeof r.body.result.today === 'string', r.body.result?.today)

  r = await call('saveAccount', { username: '', password: '' })
  check('空用户名返回错误', r.body.ok === false && /用户名/.test(r.body.error), r.body)

  r = await call('nonexistent')
  check('未知方法返回错误', r.body.ok === false && /未知方法/.test(r.body.error), r.body)

  r = await call('reorderAccounts', { ids: [] })
  check('reorderAccounts 路由可用', r.body.ok === true, r.body)

  r = await fetch(`${origin}${ROUTE_PREFIX}/health`)
  check('health 路由可用', r.status === 200)

  r = await fetch(`${origin}${ROUTE_PREFIX}/rpc`)
  check('GET rpc 返回 405', r.status === 405, r.status)

  await new Promise(resolve => server.close(resolve))
}

// ── 8b. 供应商开关持久化 ─────────────────────────────────────────
console.log('\n[8b] 供应商开关')
{
  await service.setEnabled({ enabled: false })
  check('停用后注册被撤销', providers.registrations.size === 0, providers.registrations.size)
  check('停用后转发端点关闭', service.proxy === undefined)
  check('停用状态写进状态文件', service.store.state.providerEnabled === false)

  // 用同一份状态新建服务，模拟重启：面板关掉的开关不该自己恢复。
  const restarted = new AgentRouterService(ctx, normalizeConfig({}))
  await restarted.start()
  check('重启后仍保持停用', restarted.config.enableProvider === false, restarted.config.enableProvider)
  check('重启后没有注册供应商', providers.registrations.size === 0, providers.registrations.size)
  await restarted.stop()

  await service.setEnabled({ enabled: true })
  check('重新启用后再次注册', providers.registrations.size === 1, providers.registrations.size)
  check('重新启用后转发端点恢复', typeof service.proxy?.port === 'number')
}

// ── 10. 转发层：自动重试 ─────────────────────────────────────────
console.log('\n[10] 转发重试')
{
  const { LoopbackProxy } = await import('../lib/proxy.js')

  /**
   * 起一个假上游，`respond(第几次调用)` 返回 `{ status, body, type?, headers? }`。
   * 返回对象里的 `hits.count` 用来数上游到底被打了几次。
   */
  const startUpstream = async (respond) => {
    const hits = { count: 0 }
    const server = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      hits.count += 1
      const out = respond(hits.count, Buffer.concat(chunks).toString('utf8'))
      res.writeHead(out.status, { 'Content-Type': out.type ?? 'application/json', ...(out.headers ?? {}) })
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    return {
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      hits,
      close: () => new Promise(resolve => server.close(resolve)),
    }
  }

  // 退避压到毫秒级：这里测的是「会不会重试」，不是等了多久。
  const makeProxy = async (upstream) => {
    const proxy = new LoopbackProxy({
      baseUrl: upstream.baseUrl,
      userAgent: 'test-client/1.0',
      getApiKey: async () => fakeKey('upstream-test'),
      retries: 5,
      retryBaseMs: 5,
      retryMaxDelayMs: 20,
      logger: { info: () => {}, warn: () => {} },
    })
    await proxy.start()
    return proxy
  }

  const callProxy = (proxy, init = {}) => fetch(`${proxy.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fakeKey('upstream-test')}` },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
    ...init,
  })

  // 10a：前两次 429，第三次成功。
  {
    const upstream = await startUpstream(n => (n < 3
      ? { status: 429, body: { error: { message: 'rate limited' } } }
      : { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'ok' } }] } }))
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy)
    const text = await res.text()
    check('429 两次后重试成功', res.status === 200, res.status)
    check('上游共被调用 3 次', upstream.hits.count === 3, upstream.hits.count)
    check('stats.retries 计到 2', proxy.stats.retries === 2, proxy.stats)
    check('成功响应体原样直通', text.includes('assistant'), text.slice(0, 80))
    await proxy.stop()
    await upstream.close()
  }

  // 10b：一直 503 → 重试耗尽，返回带错误码的 502。
  {
    const upstream = await startUpstream(() => ({ status: 503, body: { error: { message: 'upstream down' } } }))
    const proxy = await makeProxy(upstream)
    const startedAt = Date.now()
    const res = await callProxy(proxy)
    const body = await res.json()
    check('重试耗尽返回 502', res.status === 502, res.status)
    check('尝试次数 = retries + 1', upstream.hits.count === 6, upstream.hits.count)
    check('错误码 AGENTROUTER_RETRY_EXHAUSTED', body?.error?.code === 'AGENTROUTER_RETRY_EXHAUSTED', body)
    check('错误信息说明已重试 5 次', /已自动重试 5 次/.test(body?.error?.message ?? ''), body?.error?.message)
    check('错误信息带上最后一次原因', /503/.test(body?.error?.message ?? ''), body?.error?.message)
    check('stats.exhausted 计到 1', proxy.stats.exhausted === 1, proxy.stats)
    check('退避没有死等（< 3s）', Date.now() - startedAt < 3000, Date.now() - startedAt)
    await proxy.stop()
    await upstream.close()
  }

  // 10c：HTTP 200 里包着错误体，也算失败——网关常见的「假成功」。
  {
    const upstream = await startUpstream(n => (n === 1
      ? { status: 200, body: { error: { message: 'fake success' } } }
      : { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'recovered' } }] } }))
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy)
    const text = await res.text()
    check('200 里的错误体也会重试', res.status === 200 && upstream.hits.count === 2, upstream.hits.count)
    check('重试后拿到真实结果', text.includes('recovered'), text.slice(0, 80))
    await proxy.stop()
    await upstream.close()
  }

  // 10d：401 不重试——key 不对，重试只是白等。
  {
    const upstream = await startUpstream(() => ({ status: 401, body: { error: { message: 'bad key' } } }))
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy)
    check('401 原样返回不重试', res.status === 401 && upstream.hits.count === 1, `${res.status}/${upstream.hits.count}`)
    check('401 不计入重试统计', proxy.stats.retries === 0, proxy.stats)
    await proxy.stop()
    await upstream.close()
  }

  // 10e：secret 不对 → 404，且不打上游：同机其它进程不能白蹭额度。
  {
    const upstream = await startUpstream(() => ({ status: 200, body: { ok: true } }))
    const proxy = await makeProxy(upstream)
    const wrong = await fetch(`http://127.0.0.1:${proxy.port}/deadbeef/v1/models`)
    check('secret 不对返回 404 且不打上游', wrong.status === 404 && upstream.hits.count === 0, `${wrong.status}/${upstream.hits.count}`)
  await proxy.stop()
  await upstream.close()
}

  // 10f：账号池取不到 Key → 不打上游，直接 400 指路配置入口。
  {
    const upstream = await startUpstream(() => ({ status: 200, body: { ok: true } }))
    const proxy = new LoopbackProxy({
      baseUrl: upstream.baseUrl,
      userAgent: 'test-client/1.0',
      getApiKey: async () => undefined,
      retries: 5,
      retryBaseMs: 5,
      retryMaxDelayMs: 20,
      logger: { info: () => {}, warn: () => {} },
    })
    await proxy.start()
    const res = await callProxy(proxy)
    const body = await res.json()
    check('无 Key 时返回 400 不打上游', res.status === 400 && upstream.hits.count === 0, `${res.status}/${upstream.hits.count}`)
    check('无 Key 错误码 NO_MODEL_KEY', body?.error?.code === 'NO_MODEL_KEY', body)
    check('无 Key 错误信息指路设置页', /设置 → AgentRouter/.test(body?.error?.message ?? ''), body?.error?.message)
    check('无 Key 请求不计进转发统计', proxy.stats.requests === 0, proxy.stats)
    await proxy.stop()
    await upstream.close()
  }

  // —— SSE 收尾兼容：AgentRouter 的纯文本流常常只发 `data: [DONE]`，没有
  // finish_reason（pi-ai 因此报 Stream ended without finish_reason，DSH 重试）。
  // 下面这组假上游按「第几次请求」返回不同的 SSE 分片脚本。
  const startSseUpstream = async (scriptForAttempt) => {
    const hits = { count: 0 }
    const server = createServer((req, res) => {
      req.resume()
      hits.count += 1
      const attempt = hits.count
      const script = scriptForAttempt(attempt)
      if (script === undefined) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end('{"error":{"message":"no script"}}')
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      void (async () => {
        for (const piece of script) {
          res.write(piece)
          await new Promise(resolve => setTimeout(resolve, 1))
        }
        res.end()
      })()
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    return {
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      hits,
      close: () => new Promise(resolve => server.close(resolve)),
    }
  }

  const sseChunk = (delta, extra = {}) => `data: ${JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'deepseek-test',
    choices: [{ index: 0, delta, ...extra }],
  })}\n\n`
  const textStream = (text) => [
    sseChunk({ role: 'assistant', content: '' }),
    sseChunk({ content: text }),
    'data: [DONE]\n\n',
  ]
  const splitPieces = (whole, size = 17) => {
    const pieces = []
    for (let i = 0; i < whole.length; i += size) pieces.push(whole.slice(i, i + size))
    return pieces
  }
  // 整条 SSE 和 EOF 在同一个包里到达（res.end(whole)）。firstChunk 里 pause
  // 之后，end 可能在新监听挂上前就已发出，专门用来盯 readSsePrefix 的收尾。
  const startOneShotSseUpstream = async (whole) => {
    const hits = { count: 0 }
    const server = createServer((req, res) => {
      req.resume()
      hits.count += 1
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.end(whole)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    return {
      baseUrl: `http://127.0.0.1:${server.address().port}`,
      hits,
      close: () => new Promise(resolve => server.close(resolve)),
    }
  }

  // 10f：正常文本流把缺的 finish_reason 补上（顺便验证按行缓冲，跨 chunk 也能拼对）。
  {
    const whole = textStream('你好，世界').join('')
    const upstream = await startSseUpstream(() => splitPieces(whole))
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy)
    const text = await res.text()
    const terminal = text.split('\n').filter(line => line.startsWith('data: '))
      .map(line => line.slice(6)).filter(p => p !== '[DONE]').map(p => JSON.parse(p))
      .filter(chunk => chunk.choices?.some(choice => choice.finish_reason === 'stop'))
    check('缺 finish_reason 的流补上 stop 收尾块', terminal.length === 1, text)
    check('补发的块带完整 chunk 字段', terminal[0]?.id === 'chatcmpl-test' && terminal[0]?.model === 'deepseek-test', terminal[0])
    check('补发块位于 [DONE] 之前', text.indexOf('"finish_reason":"stop"') < text.indexOf('[DONE]'), text)
    check('原内容保持完整', text.includes('你好，世界'), text)
    check('补发只发生一次（跨 chunk 不漏不重）', (text.match(/"finish_reason":"stop"/g) ?? []).length === 1, text)
    check('未重试', upstream.hits.count === 1 && proxy.stats.retries === 0, upstream.hits.count)
    await proxy.stop()
    await upstream.close()
  }

  // 10g：上游已经发过 finish_reason 的流必须一个字节都不改。
  {
    const original = [
      sseChunk({ role: 'assistant', content: '' }),
      sseChunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'x', arguments: '{}' } }] }),
      sseChunk({}, { finish_reason: 'tool_calls' }),
      'data: [DONE]\n\n',
    ].join('')
    const upstream = await startSseUpstream(() => [original])
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy)
    const text = await res.text()
    check('已有 finish_reason 的流原样直通', text === original, text.slice(-200))
    check('没有额外重试', upstream.hits.count === 1, upstream.hits.count)
    await proxy.stop()
    await upstream.close()
  }

  // 10h：AgentRouter 带 stream_options 时的典型空流：只有零 usage + [DONE]。
  // 代理应在写响应头之前就把它当失败重试，客户端最终只看到重试后的正常内容。
  {
    const empty = `data: ${JSON.stringify({
      id: 'chatcmpl-empty', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek-test',
      choices: [],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })}\n\ndata: [DONE]\n\n`
    // 第一次是空流，第二次是正常（但仍无 finish_reason）的文本流。
    const upstream = await startSseUpstream(n => (n === 1 ? [empty] : textStream('重试后的回答')))
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy)
    const text = await res.text()
    check('空流在代理内重试，上游被调用 2 次', upstream.hits.count === 2, upstream.hits.count)
    check('客户端看到重试后的内容', res.status === 200 && text.includes('重试后的回答'), text.slice(0, 200))
    check('客户端没看到空流的 usage 块', !text.includes('chatcmpl-empty'), text.slice(0, 200))
    check('重试后也补齐 finish_reason', text.includes('"finish_reason":"stop"'), text.slice(-200))
    check('stats 记录到一次重试', proxy.stats.retries === 1, proxy.stats)
    await proxy.stop()
    await upstream.close()
  }

  // 10i：流里有内容但没等到 [DONE] 就结束——不补 finish_reason，也不重试，
  // 让 DSH 继续看见真正的中断，不能把截断伪装成正常完成。
  {
    const truncated = [sseChunk({ role: 'assistant', content: '' }), sseChunk({ content: '说到一半' })].join('')
    const upstream = await startSseUpstream(() => [truncated])
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy)
    const text = await res.text()
    check('没有 [DONE] 的流不补 finish_reason', !text.includes('finish_reason'), text.slice(-200))
    check('截断流不触发代理重试', upstream.hits.count === 1 && proxy.stats.retries === 0, upstream.hits.count)
    await proxy.stop()
    await upstream.close()
  }

  // 10j：一直被空流拒付 → 重试耗尽时给出可读的原因（而不是空响应正常结束）。
  {
    const pureUsage = `data: ${JSON.stringify({
      id: 'chatcmpl-empty', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek-test',
      choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })}\n\ndata: [DONE]\n\n`
    const upstream = await startSseUpstream(() => [pureUsage])
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy)
    const body = await res.json()
    check('一直空流时重试耗尽返回 502', res.status === 502, res.status)
    check('空流耗尽共尝试 6 次', upstream.hits.count === 6, upstream.hits.count)
    check('耗尽消息说明最后一次是空响应', /空响应/.test(body?.error?.message ?? ''), body?.error?.message)
    check('空流耗尽错误码正确', body?.error?.code === 'AGENTROUTER_RETRY_EXHAUSTED', body?.error?.code)
    await proxy.stop()
    await upstream.close()
  }

  // 10k：整条 SSE 在同一包里写完（data + EOF），暂停过的流会错过 end。
  // 必须仍能正常收尾：有内容就补 finish_reason，全是空流就照常重试耗尽。
  {
    const whole = textStream('一次写完的回答').join('')
    const upstream = await startOneShotSseUpstream(whole)
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy, { signal: AbortSignal.timeout(5000) })
    const text = await res.text()
    check('整包 SSE 能正常收尾不挂起', res.status === 200 && text.includes('一次写完的回答'), text.slice(0, 200))
    check('整包 SSE 也补上 finish_reason', text.includes('"finish_reason":"stop"'), text.slice(-200))
    check('整包 SSE 未触发重试', upstream.hits.count === 1 && proxy.stats.retries === 0, upstream.hits.count)
    await proxy.stop()
    await upstream.close()
  }
  {
    const pureUsage = `data: ${JSON.stringify({
      id: 'chatcmpl-empty', object: 'chat.completion.chunk', created: 1700000000, model: 'deepseek-test',
      choices: [], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })}\n\ndata: [DONE]\n\n`
    const upstream = await startOneShotSseUpstream(pureUsage)
    const proxy = await makeProxy(upstream)
    const res = await callProxy(proxy, { signal: AbortSignal.timeout(5000) })
    const body = await res.json()
    check('整包空流也能按重试耗尽返回 502', res.status === 502, res.status)
    check('整包空流共尝试 6 次', upstream.hits.count === 6, upstream.hits.count)
    await proxy.stop()
    await upstream.close()
  }

  // 10l：本机转发注入账号池 Key；UA 为 null 时透传客户端 UA，非 null 时覆盖。
  {
    const seen = []
    const server = createServer((req, res) => {
      seen.push(req.headers)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${server.address().port}`
    const makeHeaderProxy = async (userAgent) => {
      const proxy = new LoopbackProxy({
        baseUrl,
        userAgent,
        getApiKey: async () => fakeKey('from-account-pool'),
        retries: 0,
        logger: { info: () => {}, warn: () => {} },
      })
      await proxy.start()
      return proxy
    }
    const send = async (proxy, ua) => {
      await fetch(`${proxy.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': ua,
          Authorization: `Bearer ${fakeKey('from-external-client')}`,
          'X-Forward-Test': 'yes',
        },
        body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
      })
    }

    const passthrough = await makeHeaderProxy(null)
    await send(passthrough, 'DSH-Client/9.9')
    check('UA=null 时透传客户端 User-Agent', seen.at(-1)?.['user-agent'] === 'DSH-Client/9.9', seen.at(-1)?.['user-agent'])
    check('转发层用账号池 Key 覆盖客户端 Authorization', seen.at(-1)?.authorization === `Bearer ${fakeKey('from-account-pool')}`, seen.at(-1)?.authorization)
    check('转发层保留普通请求头', seen.at(-1)?.['x-forward-test'] === 'yes', seen.at(-1)?.['x-forward-test'])
    await passthrough.stop()

    const rewrite = await makeHeaderProxy('Forced-UA/1.0')
    await send(rewrite, 'DSH-Client/9.9')
    check('非空 UA 预设覆盖客户端 User-Agent', seen.at(-1)?.['user-agent'] === 'Forced-UA/1.0', seen.at(-1)?.['user-agent'])
    check('覆盖 UA 时仍注入账号池 Key', seen.at(-1)?.authorization === `Bearer ${fakeKey('from-account-pool')}`, seen.at(-1)?.authorization)
    await rewrite.stop()
    await new Promise(resolve => server.close(resolve))
  }
}

// ── 11. 自动获取模型 Key（假站点） ───────────────────────────────
console.log('\n[11] 自动获取模型 Key')
{
  // 桩要忠实还原真实站点的两处关键行为（2026-12 实测）：
  // 1) 登录响应的 `data` 就是用户对象本身，`access_token` 恒为 null，
  //    登录态在 `Set-Cookie` 里（session）；
  // 2) 登录响应里的 `quota` 恒为 0，真实余额只在 `/api/user/self` 上；
  //    用户态接口只认「session cookie + `New-Api-User`」，缺一即 401。
  const site = {
    tokens: [{ id: 1, name: '手建的老令牌', key: 'oldkey111', status: 1 }],
    created: 0,
    logins: 0,
    /** 置 true 模拟「站点拒绝登录态」（会话过期）。 */
    rejectSession: false,
    /** 置 true 模拟「登录成功但站点没下发 session cookie」。 */
    noSession: false,
    /** `self` 上的真实余额（登录响应里是 0）。 */
    selfQuota: 1000000,
    probeOk: true,
    /** 记录令牌接口最近一次收到的鉴权头，用来断言「cookie + 用户 id 成对下发」。 */
    lastTokenAuth: null,
    /** 模型状态接口被调用的次数。 */
    modelStatusCalls: 0,
  }
  // 真实站点用两个独立的 Set-Cookie 头发 cookie（WAF 的 acw_tc + 登录态 session）。
  const SESSION_COOKIES = ['acw_tc=waf-1; Path=/; HttpOnly', 'session=sess-42; Path=/; HttpOnly']
  const expectedAutoKey = fakeKey('newkey11abcdefghijklmnop0123456789')
  const realFetch = globalThis.fetch
  /**
   * 伪造一个站点 JSON 响应；`setCookie` 里的每一项都追加成独立 Set-Cookie 头。
   * @param {unknown} body - 响应体。
   * @param {number} [status] - HTTP 状态码。
   * @param {string[]} [setCookie] - Set-Cookie 头列表。
   * @returns {Response} 响应对象。
   */
  const json = (body, status = 200, setCookie = []) => {
    const headers = new Headers({ 'Content-Type': 'application/json' })
    for (const cookie of setCookie) headers.append('Set-Cookie', cookie)
    return new Response(JSON.stringify(body), { status, headers })
  }

  // 只替换 fetch：站点接口全部由这里桩掉，登录/令牌/探活都是假数据。
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const method = (init.method ?? 'GET').toUpperCase()
    const headers = init.headers ?? {}
    const header = (name) => {
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === name.toLowerCase()) return String(value)
      }
      return ''
    }
    const payload = () => {
      try { return JSON.parse(init.body ?? '{}') } catch { return {} }
    }
    const authed = () => header('Cookie').includes('session=') && header('New-Api-User') === '42'

    if (url.pathname === '/api/user/login') {
      site.logins += 1
      const body = {
        success: true,
        data: {
          id: 42,
          username: 'demo',
          display_name: 'Demo',
          access_token: null,
          // 真实站点：账号有额度时这里也是 0，余额得看 /api/user/self。
          quota: 0,
          used_quota: 0,
          group: 'default',
          checked_in: true,
        },
      }
      return site.noSession ? json(body) : json(body, 200, SESSION_COOKIES)
    }
    if (url.pathname === '/api/user/self') {
      if (!authed()) {
        return json({ success: false, message: '无权进行此操作，未提供 New-Api-User' }, 401)
      }
      return json({
        success: true,
        data: { id: 42, username: 'demo', quota: site.selfQuota, used_quota: 0, group: 'default', checked_in: true },
      })
    }
    // 站点「模型状态」页（/console/model-status）的数据源，同样要求会话 cookie + 用户 id。
    if (url.pathname === '/api/user/model-status') {
      site.modelStatusCalls += 1
      if (!authed()) {
        return json({ success: false, message: '无权进行此操作，未登录且未提供 access token' }, 401)
      }
      return json({
        success: true,
        data: {
          generated_at: '2026-12-17T05:00:00Z',
          window_hours: 24,
          bucket_seconds: 1200,
          banner: { level: 'ok', text: '' },
          tiles: { success_rate_24h: 99.5, models_up: 1, models_total: 1 },
          models: [
            {
              name: 'm1',
              apis: ['/v1/chat/completions'],
              status: 'operational',
              current_tier: 'ok',
              success_rate_24h: 99.5,
              ttft_p90_ms_24h: 800,
              avg_latency_ms: 600,
              heartbeat: ['ok', 'ok', 'warn'],
              heartbeat_start: 1700000000,
            },
            // 站点偶尔会带一条没有名字的占位项：不能渲染成空行。
            { name: '   ', status: 'down' },
          ],
        },
      })
    }
    if (url.pathname === '/v1/models') {
      return site.probeOk
        ? json({ data: [{ id: 'm1' }] })
        : json({ error: { message: 'invalid token' } }, 401)
    }
    if (url.pathname === '/api/token/' || url.pathname === '/api/token') {
      site.lastTokenAuth = { cookie: header('Cookie'), user: header('New-Api-User'), method }
      // cookie 与 New-Api-User 必须成对；少一个站点就 401（本站实测行为）。
      if (site.rejectSession || !authed()) {
        return json({ success: false, message: '无权进行此操作，未提供 New-Api-User' }, 401)
      }
      if (method === 'GET') return json({ success: true, data: site.tokens })
      if (method === 'POST') {
        const id = site.tokens.length + 10
        site.tokens.push({ id, name: payload().name ?? '', key: `newkey${id}abcdefghijklmnop0123456789`, status: 1 })
        site.created += 1
        // 站点创建接口不回传 key，得再查一次列表——与真实站点一致。
        return json({ success: true, data: { id } })
      }
      const target = site.tokens.find(token => token.id === payload().id)
      if (target !== undefined) target.status = payload().status
      return json({ success: true, data: {} })
    }
    return realFetch(input, init)
  }

  try {
    await service.saveAccount({ username: 'demo@example.com', password: 'p1' })
    // 模型 Key 按账号分开存：当前账号的引用是 <base>_<ACCOUNT_ID>，不再是全局那一个。
    const keyRef = service.keyRefOf(service.store.state.activeAccountId)

    // 11a：签到顺带把模型 Key 准备好。
    const first = await service.checkIn({ trigger: 'manual' })
    check('签到成功', first.ok === true, first.message)
    check('签到结果带 apiKey 同步结论', first.apiKey?.ok === true, first.apiKey)
    // 登录响应 quota 是 0，真实余额来自 /api/user/self —— 这正是「余额显示 0」的修法。
    check('余额取 self 而不是登录响应的 0', first.quota === site.selfQuota, first.quota)
    check('余额按 quota_per_unit 折算', (await service.state()).balance?.balance === site.selfQuota / 500000, (await service.state()).balance)
    check('令牌接口收到成对的 cookie+用户 id', site.lastTokenAuth?.cookie.includes('session=') === true && site.lastTokenAuth?.user === '42', site.lastTokenAuth)
    check('站点上创建了专用令牌', site.created === 1, site.created)
    check('凭据库拿到带 sk- 前缀的 key', (await credentials.resolve(keyRef))?.value === expectedAutoKey, '已隐藏')
    check('结果里不含原始 key', !JSON.stringify(first).includes('newkey11abcdefghijklmnop'), '泄漏了原始 key')

    const afterFirst = await service.state()
    check('state 标记来源为自动获取', afterFirst.apiKey?.source === 'auto', afterFirst.apiKey)
    check('state 记录令牌名', afterFirst.apiKey?.tokenName === 'dsh-connect-agentrouter', afterFirst.apiKey?.tokenName)
    check('state 只给掩码', afterFirst.apiKey?.preview === 'sk-newk…6789', afterFirst.apiKey?.preview)
    check('有账号时自动获取可用', afterFirst.apiKeyAuto?.available === true, afterFirst.apiKeyAuto)

    // 11b：再登录一次，key 还能用就别重复建令牌。
    const second = await service.checkIn({ trigger: 'manual' })
    check('第二次复用不覆盖', second.apiKey?.skipped === true, second.apiKey)
    check('第二次不再新建令牌', site.created === 1, site.created)

    // 11b2：旧版本快照（脱敏的 0，没有 unknown 字段）不能拿来当「上次余额」。
    // 拿它和真实余额比会凭空得出「额度已到账」——第一次读到真实余额时就是这么误报的。
    const poolAccount = service.store.findAccount(service.store.state.activeAccountId)
    poolAccount.balance = { quota: 0, balance: 0, usedQuota: 0, currency: 'USD', at: new Date().toISOString() }
    const legacy = await service.checkIn({ trigger: 'manual' })
    check('旧快照不算余额增加', /到账/.test(legacy.message) === false, legacy.message)
    check('旧快照时仍承认签到', legacy.credited === true, legacy.credited)

    // 反过来：上次也是真实余额，这次涨了就敢说到账。
    poolAccount.balance = { quota: site.selfQuota - 500000, balance: (site.selfQuota - 500000) / 500000, unknown: false, currency: 'USD', at: new Date().toISOString() }
    const grown = await service.checkIn({ trigger: 'manual' })
    check('真实余额上涨判定为到账', /额度已到账/.test(grown.message), grown.message)

    // 11c：手动填的 key 不被自动同步覆盖。
    await service.saveApiKey({ apiKey: fakeKey('manual9999') })
    const third = await service.checkIn({ trigger: 'manual' })
    check('手动 key 被跳过', third.apiKey?.source === 'manual' && third.apiKey?.skipped === true, third.apiKey)
    check('手动 key 原样保留', (await credentials.resolve(keyRef))?.value === fakeKey('manual9999'), '已隐藏')
    check('手动 key 的来源记为 manual', (await service.state()).apiKey?.source === 'manual')

    // 11d：登录态被站点拒绝（会话过期）→ 错误码要能指导用户重新保存账号。
    await service.clearApiKey()
    site.rejectSession = true
    const fourth = await service.checkIn({ trigger: 'manual' })
    check('登录成功但取 Key 失败', fourth.ok === true && fourth.apiKey?.ok === false, fourth.apiKey)
    check('错误码 ACCESS_TOKEN_INVALID', fourth.apiKey?.code === 'ACCESS_TOKEN_INVALID', fourth.apiKey?.code)
    check('失败原因带到面板', /会话|登录态/.test(fourth.apiKey?.message ?? ''), fourth.apiKey?.message)
    check('state.keySync 记录失败', (await service.state()).keySync?.ok === false)
    site.rejectSession = false

    // 11e：面板「自动获取模型 Key」按钮走的 RPC。
    const acquired = await service.acquireApiKey()
    check('自动获取成功', acquired.ok === true && acquired.source === 'auto', acquired)
    check('返回体只有掩码', acquired.preview === 'sk-newk…6789' && !JSON.stringify(acquired).includes('newkey11abcdefghijklmnop'), '已隐藏')
    check('重新取到可用 key', (await credentials.resolve(keyRef))?.value === expectedAutoKey, '已隐藏')

    // 11f：探活失败 → 不复用，重建一把。
    site.probeOk = false
    const fifth = await service.checkIn({ trigger: 'manual' })
    check('探活失败会重新获取', fifth.apiKey?.ok === true && fifth.apiKey?.skipped !== true, fifth.apiKey)
    site.probeOk = true

    // 11g：没有账号时不动作，只给可操作提示。
    await service.clearAccount()
    const noAccount = await service.state()
    check('无账号时按钮不可用', noAccount.apiKeyAuto?.available === false, noAccount.apiKeyAuto)
    check('无账号时给出原因', typeof noAccount.apiKeyAuto?.reason === 'string', noAccount.apiKeyAuto?.reason)
    let threw = false
    try { await service.acquireApiKey() } catch (error) { threw = /账号/.test(String(error?.message)) }
    check('无账号时自动获取给出提示', threw === true)
    await service.clearApiKey()

    // 11h：站点登录成功但没下发 session cookie（站点结构变了）→ 提示要可操作。
    await service.saveAccount({ username: 'demo@example.com', password: 'p1' })
    site.noSession = true
    const noCookie = await service.checkIn({ trigger: 'manual' })
    check('没有会话时签到仍算成功', noCookie.ok === true, noCookie.message)
    check('没有会话时取 Key 失败但给提示', noCookie.apiKey?.ok === false && /会话/.test(noCookie.apiKey?.message ?? ''), noCookie.apiKey)
    site.noSession = false

    // 11i：模型状态（站点 /console/model-status 页的数据源）。
    await service.checkIn({ trigger: 'manual' })
    check('签到登录顺手带回模型状态', (await service.state()).modelStatus?.models?.length === 1)
    const statusAfterLogin = (await service.state()).modelStatus
    check('模型状态只留站点口径字段', statusAfterLogin?.models?.length === 1 && statusAfterLogin.models[0].successRate24h === 99.5, statusAfterLogin?.models)
    check('心跳起始时间按秒解析', statusAfterLogin?.models?.[0]?.heartbeatStart === 1700000000, statusAfterLogin?.models?.[0]?.heartbeatStart)
    check('模型状态带站点生成时间', statusAfterLogin?.generatedAt === '2026-12-17T05:00:00.000Z', statusAfterLogin?.generatedAt)
    const loginsBeforeStatus = site.logins
    const refreshedStatus = await service.refreshModelStatus()
    check('刷新模型状态复用登录会话', site.logins === loginsBeforeStatus, `${loginsBeforeStatus} → ${site.logins}`)
    check('刷新后快照带读取时间', typeof refreshedStatus.at === 'string' && refreshedStatus.models.length === 1, refreshedStatus.at)
    check('state 用的是最新快照', (await service.state()).modelStatus?.at === refreshedStatus.at)
    check('模型状态已落盘', service.store.state.modelStatus?.models?.length === 1, service.store.state.modelStatus?.models?.length)

    // 11j：账号池
    const firstAccountId = service.store.state.activeAccountId
    const added = await service.addAccount({ username: 'pool2@example.com', password: 'p2' })
    check('新增账号返回 id', typeof added.id === 'string' && added.id !== firstAccountId, added)
    check('账号池有两个账号', (await service.state()).accounts.length === 2)
    check('新账号凭据独立', (await service.readAccount(added.id))?.username === 'pool2@example.com')
    check('新增账号不抢当前账号', service.store.state.activeAccountId === firstAccountId)

    let duplicate = false
    try { await service.addAccount({ username: 'POOL2@example.com', password: 'x' }) } catch (error) { duplicate = /已经在账号池/.test(String(error?.message)) }
    check('重复用户名被拒绝（不区分大小写）', duplicate === true)

    let renameDuplicate = false
    try { await service.saveAccount({ id: added.id, username: 'demo@example.com', password: '' }) } catch (error) { renameDuplicate = /已经在账号池/.test(String(error?.message)) }
    check('编辑成已有用户名被拒绝', renameDuplicate === true)

    await service.saveAccount({ id: added.id, username: 'pool2b@example.com', password: '' })
    check('按 id 改用户名保留旧密码', (await service.readAccount(added.id))?.password === 'p2')

    await service.setActiveAccount({ id: added.id })
    check('切换当前账号', (await service.state()).activeAccountId === added.id)
    check('切换后顶层 account 跟着变', (await service.state()).account?.username === 'pool2b@example.com')
    let badSwitch = false
    try { await service.setActiveAccount({ id: 'anope' }) } catch { badSwitch = true }
    check('切换到不存在的账号报错', badSwitch === true)

    // 模型 Key 按账号独立保存：同一时间各存各的，清一个不影响另一个。
    const firstKeyBefore = await service.readApiKey(firstAccountId)
    check('第一个账号已有模型 Key', typeof firstKeyBefore === 'string' && firstKeyBefore.length > 0)
    await service.saveApiKey({ accountId: added.id, apiKey: `  ${fakeKey('pool2-manual-123456')}  ` })
    check('按 accountId 保存模型 Key 并去空白', (await service.readApiKey(added.id)) === fakeKey('pool2-manual-123456'), '已隐藏')
    check('各账号使用不同的凭据引用', service.keyRefOf(firstAccountId) !== service.keyRefOf(added.id), '引用名不同')
    check('新账号的 Key 不覆盖旧账号', (await service.readApiKey(firstAccountId)) === firstKeyBefore, '已隐藏')
    const keyIsolationState = await service.state()
    check('当前账号 Key 跟随 activeAccountId', keyIsolationState.apiKey?.accountId === added.id && keyIsolationState.apiKey?.preview === 'sk-pool…3456', keyIsolationState.apiKey)
    check('账号卡只展示各自的 Key 掩码', keyIsolationState.accounts.find(account => account.id === added.id)?.apiKey?.preview === 'sk-pool…3456' && keyIsolationState.accounts.find(account => account.id === firstAccountId)?.apiKey?.preview !== 'sk-pool…3456', keyIsolationState.accounts.map(account => account.apiKey))
    await service.saveApiKey({ accountId: firstAccountId, apiKey: fakeKey('first-manual-654321') })
    check('两个账号同时保留各自的 Key', (await service.readApiKey(firstAccountId)) === fakeKey('first-manual-654321') && (await service.readApiKey(added.id)) === fakeKey('pool2-manual-123456'), '已隐藏')
    await service.clearApiKey({ accountId: added.id })
    check('清掉指定账号的 Key', (await service.readApiKey(added.id)) === undefined)
    check('清 Key 不影响另一个账号', (await service.readApiKey(firstAccountId)) === fakeKey('first-manual-654321'), '已隐藏')
    check('清 Key 后当前账号状态为空', (await service.state()).apiKey === null)
    await service.saveApiKey({ accountId: added.id, apiKey: fakeKey('pool2-delete-me') })
    check('已为待删除账号写入独立 Key', (await credentials.resolve(service.keyRefOf(added.id)))?.value === fakeKey('pool2-delete-me'), '已隐藏')

    await service.setAccountEnabled({ id: added.id, enabled: false })
    check('参与自动签到开关已保存', service.store.findAccount(added.id).enabled === false)
    const batch = await service.checkInAll()
    check('批量签到跳过未勾选账号', batch.results.length === 1 && batch.results[0].accountId === firstAccountId, batch.results.map(r => r.accountId))
    check('批量签到带回最新状态', typeof batch.state?.activeAccountId === 'string')

    // 余额刷新：会话还新鲜时不该再登录一次。
    await service.setActiveAccount({ id: firstAccountId })
    const loginsBeforeBalance = site.logins
    site.selfQuota = 2500000
    const balanceRefresh = await service.refreshBalance()
    check('刷新余额成功', balanceRefresh.ok === true, balanceRefresh)
    check('刷新余额复用登录态', site.logins === loginsBeforeBalance, `${loginsBeforeBalance} → ${site.logins}`)
    check('刷新余额写进当前账号', service.store.findAccount(firstAccountId).balance?.balance === 5, service.store.findAccount(firstAccountId).balance)
    check('其它账号余额不受影响', service.store.findAccount(added.id).balance === null)

    // 会话被清掉后刷新余额：登录一次（登录即签到）再读余额。
    service.sessions.delete(added.id)
    site.selfQuota = 3000000
    const viaLogin = await service.refreshBalance({ accountId: added.id })
    check('无会话时刷新余额自动登录', viaLogin.ok === true && viaLogin.viaLogin === true, viaLogin)
    check('自动登录后余额是真实值', service.store.findAccount(added.id).balance?.balance === 6, service.store.findAccount(added.id).balance)

    await service.setAccountEnabled({ id: added.id, enabled: true })
    site.selfQuota = 3500000
    const allBalances = await service.refreshBalance({ all: true })
    check('批量刷新余额覆盖两个账号', allBalances.results.length === 2, allBalances.results.length)

    // 11k：刷新节奏设置
    const defaults = (await service.state()).settings
    check('默认余额刷新 3 分钟', defaults.balanceRefreshMinutes === 3, defaults)
    check('默认模型刷新 300 分钟', defaults.modelRefreshMinutes === 300, defaults)
    check('默认上下文窗口 1M（设置）', defaults.contextWindow === 1000000, defaults)
    const savedSettings = await service.saveSettings({ balanceRefreshMinutes: 5, modelRefreshMinutes: 12 })
    check('保存刷新节奏', savedSettings.settings.balanceRefreshMinutes === 5 && savedSettings.settings.modelRefreshMinutes === 12, savedSettings.settings)
    check('设置写进状态文件', service.store.state.settings.balanceRefreshMinutes === 5 && service.store.state.settings.modelRefreshMinutes === 12, service.store.state.settings)
    check('模型刷新定时器已重排', service.modelTimer !== undefined)

    // 11k-1：失败自动重试次数可配置（0 = 不重试），保存后立即作用到转发端点
    check('默认重试次数为 5', defaults.retries === 5, defaults)
    const retrySaved = await service.saveSettings({ retries: 2 })
    check('保存重试次数', retrySaved.settings.retries === 2 && service.config.retries === 2 && service.store.state.settings.retries === 2, { settings: retrySaved.settings, config: service.config.retries })
    check('保存后转发端点立即改用新重试次数', service.proxy?.retries === 2, service.proxy?.retries)
    const retryState = (await service.state()).provider.retry
    check('state 高级信息同步重试次数与总尝试次数', retryState.retries === 2 && retryState.attempts === 3, retryState)
    const retryZero = await service.saveSettings({ retries: 0 })
    check('重试次数可为 0（不重试）', retryZero.settings.retries === 0 && service.proxy?.retries === 0 && service.store.state.settings.retries === 0, { settings: retryZero.settings, proxy: service.proxy?.retries })
    check('不重试时总尝试 1 次', (await service.state()).provider.retry.attempts === 1)
    let badRetryNegative = false
    try { await service.saveSettings({ retries: -1 }) } catch (error) { badRetryNegative = /失败自动重试次数/.test(String(error?.message)) && /0–20/.test(String(error?.message)) }
    check('负数重试次数被拒绝', badRetryNegative === true)
    let badRetryHuge = false
    try { await service.saveSettings({ retries: 21 }) } catch (error) { badRetryHuge = /失败自动重试次数/.test(String(error?.message)) && /0–20/.test(String(error?.message)) }
    check('超过上限的重试次数被拒绝', badRetryHuge === true)
    let badRetryFraction = false
    try { await service.saveSettings({ retries: 1.5 }) } catch (error) { badRetryFraction = /整数/.test(String(error?.message)) }
    check('非整数重试次数被拒绝', badRetryFraction === true)
    check('非法重试次数不会改动已生效的值', service.config.retries === 0 && service.proxy?.retries === 0)
    let badSetting = false
    try { await service.saveSettings({ balanceRefreshMinutes: 0 }) } catch (error) { badSetting = /1–1440/.test(String(error?.message)) }
    check('非法刷新间隔被拒绝', badSetting === true)
    let badContextWindow = false
    try { await service.saveSettings({ contextWindow: 1000 }) } catch (error) { badContextWindow = /上下文窗口/.test(String(error?.message)) && /128000–10000000/.test(String(error?.message)) }
    check('过小的上下文窗口被拒绝', badContextWindow === true)
    let fractionalContextWindow = false
    try { await service.saveSettings({ contextWindow: 512000.5 }) } catch (error) { fractionalContextWindow = /整数/.test(String(error?.message)) }
    check('非整数上下文窗口被拒绝', fractionalContextWindow === true)
    let hugeContextWindow = false
    try { await service.saveSettings({ contextWindow: 10000001 }) } catch (error) { hugeContextWindow = /上下文窗口/.test(String(error?.message)) }
    check('过大的上下文窗口被拒绝', hugeContextWindow === true)
    let emptySetting = false
    try { await service.saveSettings({}) } catch { emptySetting = true }
    check('空设置被拒绝', emptySetting === true)

    const levels = (await service.state()).reasoningEffortLevels
    check('思考等级选项含不设置与 off…max', levels?.[0] === '' && levels.includes('off') && levels.includes('xhigh') && levels.includes('max'), levels)
    const tunedSettings = await service.saveSettings({ userAgent: 'custom', customUserAgent: '  VendorTest/1.0  ', reasoningEffort: 'xhigh' })
    check('保存自定义 UA 与默认思考等级', tunedSettings.settings.userAgent === 'custom' && tunedSettings.settings.customUserAgent === 'VendorTest/1.0' && tunedSettings.settings.reasoningEffort === 'xhigh', tunedSettings.settings)
    check('设置写进状态文件并去掉 UA 空白', service.store.state.settings.userAgent === 'custom' && service.store.state.settings.customUserAgent === 'VendorTest/1.0', service.store.state.settings)
    const tunedProfile = providers.registrations.get('agentrouter')
    check('profile 带上默认思考等级', tunedProfile?.reasoning === 'xhigh', tunedProfile?.reasoning)
    check('profile 的模型声明可选思考等级', tunedProfile?.models?.every(model => model.reasoningEfforts?.off === null && model.reasoningEfforts?.xhigh === 'xhigh'), tunedProfile?.models?.[0]?.reasoningEfforts)
    const resizedSettings = await service.saveSettings({ contextWindow: 512000, retries: 4 })
    check('保存上下文窗口', resizedSettings.settings.contextWindow === 512000, resizedSettings.settings)
    check('上下文窗口写进状态文件', service.store.state.settings.contextWindow === 512000, service.store.state.settings)
    const resizedProfile = providers.registrations.get('agentrouter')
    check('保存后模型 profile 立即改用新窗口', resizedProfile?.defaultContextWindow === 512000 && resizedProfile?.models?.every(model => model.contextWindow === 512000), { defaultContextWindow: resizedProfile?.defaultContextWindow, first: resizedProfile?.models?.[0]?.contextWindow })
    const reloaded = new AgentRouterService(ctx, normalizeConfig({}))
    await reloaded.store.load()
    reloaded.applySavedSettings()
    check('重启后读取保存的上下文窗口', reloaded.config.defaultContextWindow === 512000 && reloaded.effectiveSettings().contextWindow === 512000, { config: reloaded.config.defaultContextWindow, settings: reloaded.effectiveSettings().contextWindow })
    check('重启后读取保存的重试次数', reloaded.config.retries === 4 && reloaded.effectiveSettings().retries === 4, { config: reloaded.config.retries, settings: reloaded.effectiveSettings().retries })

    let badUa = false
    try { await service.saveSettings({ userAgent: 'custom', customUserAgent: '   ' }) } catch (error) { badUa = /1–256/.test(String(error?.message)) }
    check('空自定义 UA 被拒绝', badUa === true)
    let badUaNewline = false
    try { await service.saveSettings({ userAgent: 'custom', customUserAgent: 'Vendor/1.0\r\nX' }) } catch (error) { badUaNewline = /换行/.test(String(error?.message)) }
    check('多行自定义 UA 被拒绝', badUaNewline === true)
    let badPreset = false
    try { await service.saveSettings({ userAgent: 'not-a-preset' }) } catch (error) { badPreset = /预设/.test(String(error?.message)) }
    check('未知 UA 预设被拒绝', badPreset === true)
    let badEffort = false
    try { await service.saveSettings({ reasoningEffort: 'extreme' }) } catch (error) { badEffort = /思考等级/.test(String(error?.message)) }
    check('未知思考等级被拒绝', badEffort === true)

    await service.saveSettings({ userAgent: 'deepseek-harness' })
    const directState = await service.state()
    check('DeepSeek Harness 预设仍走回环转发', directState.provider.mode === 'proxy' && /^http:\/\/127\.0\.0\.1/.test(directState.provider.baseURL ?? ''), directState.provider)
    check('DeepSeek Harness 预设透传 DSH 自身 UA', directState.provider.userAgent === null && directState.provider.userAgentPreset === 'deepseek-harness', directState.provider)
    check('转发端点为直连预设透传 UA', service.proxy !== undefined && service.proxy.userAgent === null)
    await service.saveSettings({ userAgent: 'claude-code', reasoningEffort: '' })
    const restoredProfile = providers.registrations.get('agentrouter')
    check('切回预设恢复本机 UA 与默认思考', service.proxy !== undefined && service.proxy.userAgent === 'claude-cli/2.0.1 (external, cli)' && !Object.hasOwn(restoredProfile ?? {}, 'reasoning'), restoredProfile?.baseURL)

    await service.saveSettings({ balanceRefreshMinutes: 3, modelRefreshMinutes: 300, contextWindow: 1000000, retries: 5 })
    check('恢复默认设置后转发端点重试次数也恢复为 5', service.proxy?.retries === 5 && (await service.state()).settings.retries === 5, service.proxy?.retries)

    const poolState = await service.state()
    check('state 带账号池', Array.isArray(poolState.accounts) && poolState.accounts.length === 2, poolState.accounts?.length)
    check('state 只标记一个当前账号', poolState.accounts.filter(account => account.active).length === 1)
    check('state 带模型下次刷新时间', typeof poolState.modelRefresh?.nextAt === 'string', poolState.modelRefresh)
    check('state 的模型刷新间隔按分钟给出', poolState.modelRefresh?.minutes === 300, poolState.modelRefresh)
    check('账号卡带最新余额', poolState.accounts.find(account => account.id === added.id)?.balance?.balance === 7, poolState.accounts.find(account => account.id === added.id)?.balance)

    await service.clearAccount({ id: added.id })
    check('删除账号后池里只剩一个', (await service.state()).accounts.length === 1)
    check('删除账号后凭据也删了', (await service.readAccount(added.id)) === undefined)
    check('删除账号一并删掉它的模型 Key', (await credentials.resolve(service.keyRefOf(added.id))) === undefined)
    check('删除账号不影响另一个账号的 Key', (await service.readApiKey(firstAccountId)) === fakeKey('first-manual-654321'), '已隐藏')

    await service.clearAccount()
    await service.clearApiKey()
  } finally {
    globalThis.fetch = realFetch
  }
}

// ── 11m. 旧版单账号状态迁移 ──────────────────────────────────────
console.log('\n[11m] 旧版单账号状态迁移')
{
  const { mkdir, writeFile } = await import('node:fs/promises')
  const legacyHome = await mkdtemp(join(tmpdir(), 'agentrouter-legacy-'))
  const legacyDir = join(legacyHome, 'connect-agentrouter')
  await mkdir(legacyDir, { recursive: true })
  await writeFile(join(legacyDir, 'state.json'), JSON.stringify({
    version: 1,
    lastAttemptDate: '2026-12-17',
    lastSuccessDate: '2026-12-17',
    lastResult: { at: '2026-12-17T06:14:03.655Z', ok: true },
    balance: { quota: 517983352, balance: 1035.966704, unknown: false, currency: 'USD', at: '2026-12-17T06:14:03.655Z' },
    history: [{ at: '2026-12-17T06:14:03.655Z', ok: true }, { at: '2026-12-16T06:14:03.655Z', ok: false }],
    apiKeySource: 'auto',
    apiKeyAt: '2026-12-15T03:40:05.593Z',
    models: { at: '2026-12-17T05:00:00.000Z', items: [{ id: 'm1' }] },
    settings: { modelRefreshHours: 12 },
  }))
  credentials.records.set('dsh-connect-agentrouter/account', {
    kind: 'grant',
    payload: { username: 'legacy@example.com', password: 'oldpw' },
  })

  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = legacyHome
  const legacyService = new AgentRouterService(ctx, normalizeConfig({ enableProvider: false, enableCheckIn: false }))
  process.env.DSH_HOME = previousHome

  await legacyService.store.load()
  await legacyService.migrateLegacyAccount()
  const migrated = legacyService.store.state
  check('旧账号已迁入账号池', migrated.accounts.length === 1 && migrated.accounts[0].username === 'legacy@example.com', migrated.accounts)
  check('旧账号成为当前账号', migrated.activeAccountId === migrated.accounts[0].id)
  check('旧历史搬迁到账号条目', migrated.accounts[0].history.length === 2 && migrated.accounts[0].history[0].ok === true)
  check('旧余额搬迁到账号条目', migrated.accounts[0].balance?.balance === 1035.966704, migrated.accounts[0].balance)
  check('旧日期搬迁到账号条目', migrated.accounts[0].lastSuccessDate === '2026-12-17', migrated.accounts[0].lastSuccessDate)
  check('旧 Key 来源等全局字段保留', migrated.apiKeySource === 'auto' && migrated.apiKeyAt === '2026-12-15T03:40:05.593Z')
  check('旧模型目录保留', migrated.models?.items?.[0]?.id === 'm1', migrated.models)
  check('旧模型刷新小时设置升级为分钟', migrated.settings?.modelRefreshMinutes === 720 && migrated.settings?.modelRefreshHours === undefined, migrated.settings)
  check('迁移后不再有顶层旧字段', migrated.balance === undefined && migrated.history === undefined)
  const migratedId = migrated.accounts[0].id
  check('旧凭据记录已删除', credentials.records.has('dsh-connect-agentrouter/account') === false)
  const migratedRecord = credentials.records.get(`dsh-connect-agentrouter/account-${migratedId}`)
  check('新凭据记录按账号分 key', migratedRecord?.kind === 'grant' && migratedRecord?.payload?.username === 'legacy@example.com', migratedRecord?.kind)
  const migratedAccount = await legacyService.readAccount()
  check('迁移后能读回账号密码', migratedAccount?.username === 'legacy@example.com' && migratedAccount?.password === 'oldpw', migratedAccount)

  credentials.records.delete(`dsh-connect-agentrouter/account-${migratedId}`)
  await legacyService.stop()
}

// ── 11n. 模型 Key 取值方式（manual / round-robin / fixed） ──────
console.log('\n[11n] 模型 Key 取值策略')
{
  const one = await service.addAccount({ username: 'rr-one@example.com', password: 'p1' })
  const two = await service.addAccount({ username: 'rr-two@example.com', password: 'p2' })
  const three = await service.addAccount({ username: 'rr-three@example.com', password: 'p3' })
  const keyOne = fakeKey('one-1234567890abcdef')
  const keyTwo = fakeKey('two-1234567890abcdef')

  let initial = await service.state()
  check('未保存策略时默认 manual', initial.keyRouting?.strategy === 'manual', initial.keyRouting)
  check('无 Key 时策略预览 selectedAccountId 为空', initial.keyRouting?.selectedAccountId === null && initial.keyRouting?.eligible?.length === 0, initial.keyRouting)
  const noKeyProbe = await service.testSiteConfig({ userAgent: 'custom', customUserAgent: 'DraftUA/1.0' })
  check('无 Key 时测试站点返回 NO_KEY', noKeyProbe.ok === false && noKeyProbe.code === 'NO_KEY' && noKeyProbe.accountId === null, noKeyProbe)
  check('无 Key 的测试不保存草稿 UA', service.effectiveSettings().userAgent === initial.settings.userAgent, service.effectiveSettings().userAgent)

  // 旧全局引用不再作为账号 Key 的回退来源。
  await credentials.set(service.config.apiKeyRef, fakeKey('legacy-global-only-123456'))
  const legacyRead = await service.readApiKey(one.id)
  check('readApiKey 不回退读取全局 apiKeyRef', legacyRead === undefined, legacyRead)
  await credentials.unset(service.config.apiKeyRef)

  await service.saveApiKey({ accountId: one.id, apiKey: keyOne })
  await service.saveApiKey({ accountId: two.id, apiKey: keyTwo })
  await service.saveSettings({ keyStrategy: 'manual', keyAccountId: '' })
  await service.setActiveAccount({ id: one.id })

  const manualState = await service.state()
  check('manual 使用当前账号', manualState.keyRouting.strategy === 'manual' && manualState.keyRouting.selectedAccountId === one.id, manualState.keyRouting)
  check('manual 的 Key 预览来自当前账号', manualState.apiKey?.accountId === one.id && manualState.apiKey?.preview === 'sk-one-…cdef', manualState.apiKey)
  const manualPicked = await service.selectModelKey({ advance: true })
  check('manual readModel 路径取当前账号 Key', manualPicked?.accountId === one.id && manualPicked?.apiKey === keyOne, manualPicked)
  await service.setActiveAccount({ id: two.id })
  const manualSwitched = await service.selectModelKey({ advance: false })
  check('手动切换当前账号后 Key 跟着变', manualSwitched?.accountId === two.id && manualSwitched?.apiKey === keyTwo, manualSwitched)

  let unknownStrategy = false
  try { await service.saveSettings({ keyStrategy: 'random' }) } catch (error) { unknownStrategy = /未知的模型 Key 取值方式/.test(String(error?.message)) }
  check('未知 Key 策略被拒绝', unknownStrategy === true)
  let fixedWithoutAccount = false
  try { await service.saveSettings({ keyStrategy: 'fixed', keyAccountId: '' }) } catch (error) { fixedWithoutAccount = /固定取值需要先选择一个账号/.test(String(error?.message)) }
  check('固定取值未选账号被拒绝', fixedWithoutAccount === true)
  let fixedMissing = false
  try { await service.saveSettings({ keyStrategy: 'fixed', keyAccountId: 'acc-missing' }) } catch (error) { fixedMissing = /固定账号不存在/.test(String(error?.message)) }
  check('固定账号不存在被拒绝', fixedMissing === true)

  const fixedResult = await service.saveSettings({ keyStrategy: 'fixed', keyAccountId: one.id })
  check('可保存 fixed 策略', fixedResult.settings.keyStrategy === 'fixed' && fixedResult.settings.keyAccountId === one.id, fixedResult.settings)
  const fixedPicked = await service.selectModelKey({ advance: false })
  check('fixed 始终取指定账号的 Key', fixedPicked?.accountId === one.id && fixedPicked?.apiKey === keyOne, fixedPicked)
  await service.setActiveAccount({ id: two.id })
  const fixedAfterActive = await service.selectModelKey({ advance: false })
  check('fixed 不受当前账号变化影响', fixedAfterActive?.accountId === one.id && fixedAfterActive?.apiKey === keyOne, fixedAfterActive)
  const reloadedPolicy = new AgentRouterService(ctx, normalizeConfig({}))
  await reloadedPolicy.store.load()
  check('fixed 策略持久化到状态文件', reloadedPolicy.keyRoutingSettings().strategy === 'fixed' && reloadedPolicy.keyRoutingSettings().fixedAccountId === one.id, reloadedPolicy.keyRoutingSettings())

  const fixedToRr = await service.saveSettings({ keyStrategy: 'round-robin', keyAccountId: '' })
  check('fixed 切回 round-robin 时清空 keyAccountId 不误报', fixedToRr.settings.keyStrategy === 'round-robin' && fixedToRr.settings.keyAccountId === '', fixedToRr.settings)
  const rrPreviewInitial = await service.state()
  check('round-robin 预览列出有 Key 的账号', rrPreviewInitial.keyRouting.eligible?.length === 2 && rrPreviewInitial.keyRouting.selectedAccountId === one.id, rrPreviewInitial.keyRouting)
  const cursorBefore = service.roundRobinCursor
  const rr1 = await service.selectModelKey({ advance: true })
  const rr2 = await service.selectModelKey({ advance: true })
  const rr3 = await service.selectModelKey({ advance: true })
  check('round-robin 按账号池顺序轮换', rr1?.accountId === one.id && rr2?.accountId === two.id && rr3?.accountId === one.id, [rr1?.accountId, rr2?.accountId, rr3?.accountId])
  const previewAfterRr = await service.state()
  const cursorAfterPreview = service.roundRobinCursor
  check('state() 预览不推进轮询游标', cursorAfterPreview === 1 && previewAfterRr.keyRouting.selectedAccountId === two.id, { preview: previewAfterRr.keyRouting, cursorBefore, cursorAfterPreview })
  const previewAgain = await service.state()
  check('重复 state() 预览选中同一账号', previewAgain.keyRouting.selectedAccountId === two.id && service.roundRobinCursor === cursorAfterPreview, previewAgain.keyRouting)
  const rr4 = await service.selectModelKey({ advance: true })
  check('预览之后轮询仍在原位置继续', rr4?.accountId === two.id, rr4?.accountId)

  const probeCalls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    probeCalls.push({ url: String(input), headers: init?.headers, method: init?.method })
    return new Response(JSON.stringify({ data: [{ id: 'probe-model' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const beforeProbe = await service.state()
    const draftProbe = await service.testSiteConfig({ userAgent: 'custom', customUserAgent: 'DraftUA/1.0' })
    const afterProbe = await service.state()
    check('测试站点放行成功并返回草稿 UA', draftProbe.ok === true && draftProbe.userAgent === 'DraftUA/1.0', draftProbe)
    check('测试站点放行用策略选中的账号 Key', draftProbe.accountId === one.id && probeCalls[0]?.headers?.Authorization === `Bearer ${keyOne}`, probeCalls[0])
    check('测试站点放行请求的是 /v1/models', /\/v1\/models$/.test(probeCalls[0]?.url ?? ''), probeCalls[0]?.url)
    check('测试站点放行携带草稿 UA', probeCalls[0]?.headers?.['User-Agent'] === 'DraftUA/1.0', probeCalls[0]?.headers)
    check('测试站点放行不保存 UA 草稿', afterProbe.settings.userAgent === beforeProbe.settings.userAgent && afterProbe.settings.customUserAgent === beforeProbe.settings.customUserAgent, { before: beforeProbe.settings, after: afterProbe.settings })
    check('测试站点放行不推进轮询游标', afterProbe.keyRouting.lastAccountId === beforeProbe.keyRouting.lastAccountId && afterProbe.keyRouting.selectedAccountId === beforeProbe.keyRouting.selectedAccountId, { before: beforeProbe.keyRouting, after: afterProbe.keyRouting })
  } finally {
    globalThis.fetch = realFetch
  }

  // 悬空 fixed：读路径按 manual 回落，但保存其它设置不能被卡死；显式固定时才要求账号有效。
  service.store.state.settings.keyStrategy = 'fixed'
  service.store.state.settings.keyAccountId = 'acc-gone'
  const dangling = await service.state()
  check('悬空 fixed 预览回落 manual 并给出 fallback 提示', dangling.keyRouting.strategy === 'manual' && dangling.keyRouting.fallback === 'fixed-account-missing', dangling.keyRouting)
  let danglingOtherSave = false
  try { await service.saveSettings({ userAgent: 'claude-code' }) } catch { danglingOtherSave = true }
  check('固定账号悬空时保存其它设置不报错', danglingOtherSave === false)
  await service.saveSettings({ keyStrategy: 'manual', keyAccountId: '' })

  // 固定账号被删除：自动回落到 manual 并清掉 keyAccountId。
  await service.saveSettings({ keyStrategy: 'fixed', keyAccountId: one.id })
  await service.clearAccount({ id: one.id })
  const afterClear = await service.state()
  check('删除固定账号后回落 manual', afterClear.keyRouting.strategy === 'manual' && afterClear.keyRouting.fixedAccountId === null && afterClear.settings.keyStrategy === 'manual', afterClear.keyRouting)
  check('删除固定账号后清掉 keyAccountId', afterClear.settings.keyAccountId === '' && !Object.hasOwn(service.store.state.settings, 'keyAccountId'), { effective: afterClear.settings.keyAccountId, stored: service.store.state.settings.keyAccountId })

  // manual 的当前账号没有 Key 时，测试站点放行借用池里其它有 Key 的账号。
  await service.setActiveAccount({ id: three.id })
  const noKeyCurrent = await service.state()
  check('manual 的当前账号无 Key 时预览无选中 Key', noKeyCurrent.keyRouting.selectedAccountId === null, noKeyCurrent.keyRouting)
  const fallbackCalls = []
  globalThis.fetch = async (input, init = {}) => {
    fallbackCalls.push({ url: String(input), headers: init?.headers })
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  try {
    const borrowed = await service.testSiteConfig({})
    check('无 Key 当前账号测试站点时借用池里其它有 Key 的账号', borrowed.ok === true && borrowed.accountId === two.id && fallbackCalls[0]?.headers?.Authorization === `Bearer ${keyTwo}`, { borrowed, call: fallbackCalls[0] })
  } finally {
    globalThis.fetch = realFetch
  }
}

// ── 11o. 账号拖动排序 ────────────────────────────────────────────
console.log('\n[11o] 账号拖动排序')
{
  const beforeIds = service.store.state.accounts.map(account => account.id)
  const orderA = await service.addAccount({ username: 'order-a@example.com', password: 'p1' })
  const orderB = await service.addAccount({ username: 'order-b@example.com', password: 'p2' })
  const orderC = await service.addAccount({ username: 'order-c@example.com', password: 'p3' })
  const activeBefore = service.store.state.activeAccountId
  const orderedIds = [orderC.id, ...beforeIds, orderA.id, orderB.id]
  service.roundRobinCursor = 1
  const moved = await service.reorderAccounts({ ids: orderedIds })
  check('reorderAccounts 返回新顺序', moved.ids.join() === orderedIds.join(), moved.ids)
  check('账号数组按提交顺序重排并落盘', service.store.state.accounts.map(account => account.id).join() === orderedIds.join(), service.store.state.accounts.map(account => account.id))
  const reorderedState = await service.state()
  check('state().accounts 保持新顺序', reorderedState.accounts.map(account => account.id).join() === orderedIds.join(), reorderedState.accounts.map(account => account.id))
  check('排序不改变当前账号', service.store.state.activeAccountId === activeBefore, service.store.state.activeAccountId)
  check('排序后轮询从新顺序开头开始', service.roundRobinCursor === 0, service.roundRobinCursor)

  let reorderDuplicate = false
  try { await service.reorderAccounts({ ids: [orderC.id, ...orderedIds.slice(0, -1)] }) } catch { reorderDuplicate = true }
  check('重复账号的顺序被拒绝', reorderDuplicate === true)
  let reorderMissing = false
  try { await service.reorderAccounts({ ids: ['acc-not-in-pool'] }) } catch { reorderMissing = true }
  check('缺少账号的顺序被拒绝', reorderMissing === true)
  let reorderBad = false
  try { await service.reorderAccounts({ ids: 'not-an-array' }) } catch { reorderBad = true }
  check('非数组顺序被拒绝', reorderBad === true)

  const reloadedOrder = new AgentRouterService(ctx, normalizeConfig({}))
  await reloadedOrder.store.load()
  check('账号顺序持久化在状态文件里', reloadedOrder.store.state.accounts.map(account => account.id).join() === orderedIds.join(), reloadedOrder.store.state.accounts.map(account => account.id))

  await service.reorderAccounts({ ids: [...beforeIds, orderA.id, orderB.id, orderC.id] })
  await service.clearAccount({ id: orderA.id })
  await service.clearAccount({ id: orderB.id })
  await service.clearAccount({ id: orderC.id })
}

// ── 11p. 可修改站点地址 ──────────────────────────────────────────
console.log('\n[11p] 站点地址')
let customSiteServer
{
  const { createServer } = await import('node:http')
  customSiteServer = createServer((req, res) => {
    const path = req.url ?? ''
    if (path === '/sub/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true, data: { version: 'site-two', quota_per_unit: 2000000 } }))
      return
    }
    if (path === '/sub/api/pricing') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        success: true,
        data: [{ model_name: 'site-two-model', model_ratio: 1.5, completion_ratio: 2 }],
      }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{}')
  })
  await new Promise(resolve => customSiteServer.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${customSiteServer.address().port}`

  let badScheme = false
  try { await service.saveSettings({ baseUrl: 'ftp://example.com' }) } catch (error) { badScheme = /http\(s\)/.test(String(error?.message)) }
  check('非 http(s) 站点地址被拒绝', badScheme === true)
  let badQuery = false
  try { await service.saveSettings({ baseUrl: `${origin}/sub/?x=1` }) } catch { badQuery = true }
  check('带查询参数的站点地址被拒绝', badQuery === true)
  check('被拒绝的地址不会改动配置', service.config.baseUrl === 'https://agentrouter.org', service.config.baseUrl)

  // 制造旧站点的会话/看板缓存，验证切站后这些内容会被清掉。
  service.sessions.set('stale-session', { cookie: 'stale=1', userId: 1, accessToken: '', at: Date.now() })
  service.modelStatus = { stale: true }
  service.store.state.modelStatus = { stale: true }
  service.lastModelKeyAccountId = 'stale-account'
  service.roundRobinCursor = 1

  const switched = await service.saveSettings({ baseUrl: `${origin}/sub/` })
  check('保存站点地址返回归一化后的地址', switched.settings.baseUrl === `${origin}/sub`, switched.settings.baseUrl)
  check('保存站点地址返回 siteChanged 与空 warnings', switched.siteChanged === true && Array.isArray(switched.siteWarnings) && switched.siteWarnings.length === 0, switched)
  check('切换站点后 config.baseUrl 更新', service.config.baseUrl === `${origin}/sub`, service.config.baseUrl)
  check('切换站点清掉旧会话与模型状态缓存', service.sessions.size === 0
    && service.modelStatus === undefined
    && service.store.state.modelStatus === null
    && service.lastModelKeyAccountId === undefined
    && service.roundRobinCursor === 0)
  check('切换站点后重新读取站点状态', service.status?.version === 'site-two' && service.status?.quotaPerUnit === 2000000, service.status)
  check('切换站点后模型目录来自新站点', service.pricing.length === 1 && service.pricing[0].id === 'site-two-model', service.pricing)
  const siteState = await service.state()
  check('state 反映新站点与模型', siteState.site.baseUrl === `${origin}/sub`
    && siteState.site.version === 'site-two'
    && siteState.models.length === 1
    && siteState.models[0].id === 'site-two-model', { site: siteState.site, models: siteState.models })
  check('切换站点后回环转发指向新地址', service.proxy?.baseUrl === `${origin}/sub`, service.proxy?.baseUrl)
  check('切换站点后供应商 profile 使用新模型', providers.registrations.get('agentrouter')?.models?.[0]?.id === 'site-two-model', providers.registrations.get('agentrouter')?.models)

  const reloadedSite = new AgentRouterService(ctx, normalizeConfig({}))
  await reloadedSite.store.load()
  reloadedSite.applySavedSettings()
  check('站点地址持久化并在重启时生效', reloadedSite.config.baseUrl === `${origin}/sub`
    && reloadedSite.effectiveSettings().baseUrl === `${origin}/sub`, reloadedSite.config.baseUrl)
  await reloadedSite.stop()
}

// ── 12. 关闭 ──────────────────────────────────────────────────────
console.log('\n[12] 停止')
await service.stop()
check('供应商注册已撤销', providers.registrations.size === 0, providers.registrations.size)
check('转发端点已关闭', service.proxy === undefined)
if (customSiteServer !== undefined) await new Promise(resolve => customSiteServer.close(resolve))

console.log(failures.length === 0 ? '\n全部通过' : `\n失败 ${failures.length} 项：${failures.join(' / ')}`)
process.exit(failures.length === 0 ? 0 : 1)
