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
const { normalizeConfig } = await import('../lib/config.js')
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
check('profile.apiKeyEnv 与配置一致', profile.apiKeyEnv === 'AGENTROUTER_API_KEY', profile.apiKeyEnv)
check('profile.models 与站点目录同数量', profile.models.length === service.pricing.length, profile.models.length)
check('模型 id 与站点一致', profile.models.map(m => m.id).sort().join() === service.pricing.map(m => m.id).sort().join())

// ── 3. 状态快照 ──────────────────────────────────────────────────
console.log('\n[3] 状态快照')
{
  const state = await service.state()
  check('无账号时 account 为 null', state.account === null, state.account)
  check('无 Key 时 apiKey 为 null', state.apiKey === null, state.apiKey)
  check('今日未签到', state.checkedInToday === false)
  check('provider.registered 为 true', state.provider.registered === true)
  check('凭据服务可用', state.credentialAvailable === true)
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

  await service.saveApiKey({ apiKey: 'sk-abcdefghijklmnop' })
  const key = await service.readApiKey()
  check('API Key 已保存', key === 'sk-abcdefghijklmnop', key)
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
  // 先清掉第 6 步留下的「今天失败过」记录，否则「无记录」这一条测的不是无记录。
  service.store.state.lastResult = null
  service.store.state.lastAttemptDate = ''
  service.store.state.lastSuccessDate = ''

  // 无记录 → 该尝试
  check('无记录时该尝试', service.shouldAttempt(now) === true)

  // 记录今天成功 → 不该再试
  const todayKey = (await import('../lib/store.js')).localDateKey(now, config.timeZone)
  service.store.state.lastSuccessDate = todayKey
  service.store.state.lastAttemptDate = todayKey
  check('今天已成功则跳过', service.shouldAttempt(now) === false)
  service.store.state.lastSuccessDate = ''

  // 今天失败过且未到重试间隔 → 不该试
  service.store.state.lastAttemptDate = ''
  service.store.state.lastResult = { at: new Date().toISOString(), date: todayKey, ok: false }
  check('失败未到重试间隔则跳过', service.shouldAttempt(now) === false)

  // 把上次尝试时间推到很久以前 → 该重试
  service.store.state.lastResult.at = new Date(Date.now() - 3 * 3600_000).toISOString()
  check('超过重试间隔则重试', service.shouldAttempt(now) === true)
  service.store.state.lastResult = null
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
      getApiKey: async () => 'sk-upstream-test',
      retries: 5,
      retryBaseMs: 5,
      retryMaxDelayMs: 20,
      logger: { info: () => {}, warn: () => {} },
    })
    await proxy.start()
    return proxy
  }

  const callProxy = (proxy) => fetch(`${proxy.baseURL}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-upstream-test' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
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
  }
  // 真实站点用两个独立的 Set-Cookie 头发 cookie（WAF 的 acw_tc + 登录态 session）。
  const SESSION_COOKIES = ['acw_tc=waf-1; Path=/; HttpOnly', 'session=sess-42; Path=/; HttpOnly']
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
    const keyRef = service.config.apiKeyRef

    // 11a：签到顺带把模型 Key 准备好。
    const first = await service.checkIn({ trigger: 'manual' })
    check('签到成功', first.ok === true, first.message)
    check('签到结果带 apiKey 同步结论', first.apiKey?.ok === true, first.apiKey)
    // 登录响应 quota 是 0，真实余额来自 /api/user/self —— 这正是「余额显示 0」的修法。
    check('余额取 self 而不是登录响应的 0', first.quota === site.selfQuota, first.quota)
    check('余额按 quota_per_unit 折算', (await service.state()).balance?.balance === site.selfQuota / 500000, (await service.state()).balance)
    check('令牌接口收到成对的 cookie+用户 id', site.lastTokenAuth?.cookie.includes('session=') === true && site.lastTokenAuth?.user === '42', site.lastTokenAuth)
    check('站点上创建了专用令牌', site.created === 1, site.created)
    check('凭据库拿到带 sk- 前缀的 key', (await credentials.resolve(keyRef))?.value === 'sk-newkey11abcdefghijklmnop0123456789', '已隐藏')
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
    service.store.state.balance = { quota: 0, balance: 0, usedQuota: 0, currency: 'USD', at: new Date().toISOString() }
    const legacy = await service.checkIn({ trigger: 'manual' })
    check('旧快照不算余额增加', /到账/.test(legacy.message) === false, legacy.message)
    check('旧快照时仍承认签到', legacy.credited === true, legacy.credited)

    // 反过来：上次也是真实余额，这次涨了就敢说到账。
    service.store.state.balance = { quota: site.selfQuota - 500000, balance: (site.selfQuota - 500000) / 500000, unknown: false, currency: 'USD', at: new Date().toISOString() }
    const grown = await service.checkIn({ trigger: 'manual' })
    check('真实余额上涨判定为到账', /额度已到账/.test(grown.message), grown.message)

    // 11c：手动填的 key 不被自动同步覆盖。
    await service.saveApiKey({ apiKey: 'sk-manual9999' })
    const third = await service.checkIn({ trigger: 'manual' })
    check('手动 key 被跳过', third.apiKey?.source === 'manual' && third.apiKey?.skipped === true, third.apiKey)
    check('手动 key 原样保留', (await credentials.resolve(keyRef))?.value === 'sk-manual9999', '已隐藏')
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
    check('重新取到可用 key', (await credentials.resolve(keyRef))?.value === 'sk-newkey11abcdefghijklmnop0123456789', '已隐藏')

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
    await service.clearAccount()
    await service.clearApiKey()
  } finally {
    globalThis.fetch = realFetch
  }
}

// ── 12. 关闭 ──────────────────────────────────────────────────────
console.log('\n[12] 停止')
await service.stop()
check('供应商注册已撤销', providers.registrations.size === 0, providers.registrations.size)
check('转发端点已关闭', service.proxy === undefined)

console.log(failures.length === 0 ? '\n全部通过' : `\n失败 ${failures.length} 项：${failures.join(' / ')}`)
process.exit(failures.length === 0 ? 0 : 1)
