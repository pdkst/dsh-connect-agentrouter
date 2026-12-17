/**
 * AgentRouter 站点客户端：纯 HTTP，不依赖浏览器。
 *
 * 站点是 New API（QuantumNous/new-api）的二次开发版本，实测要点：
 *
 * 1. **没有独立签到接口**。`/api/user/checkin` 返回 404，每日额度由
 *    「登录」这个动作本身触发：`POST /api/user/login` 成功后，响应里的
 *    `data.checked_in` 为 true 表示这次登录同时完成了当日签到。
 * 2. **登录响应的 `data` 就是用户对象本身**（`id` / `username` / `quota` /
 *    `used_quota` / `group` / `checked_in` 都平铺在 `data` 上），不是上游
 *    new-api 的 `{ access_token, user }` 包装。实测 `data.access_token` 恒为
 *    `null`：本站不给 access token，用户态接口（令牌列表/创建）改用
 *    「登录下发的 `session` cookie + `New-Api-User: <id>` 请求头」鉴权。
 *    为兼容上游部署，两种形态都读（`data.user ?? data`），Bearer 也保留兜底。
 * 2b. 只带 cookie 不带 `New-Api-User` 会 401「无权进行此操作，未提供 New-Api-User」；
 *    只带 `New-Api-User` 不带 cookie 会 401「未登录且未提供 access token」——
 *    两者必须成对出现。
 * 3. 密码明文提交（站点未暴露 `/api/user/login/encryption-key`），
 *    `?turnstile=` 留空即可（`turnstile_check: false`）。
 * 4. `/api/pricing` 无需鉴权，返回模型目录；`/api/status` 提供 `quota_per_unit`
 *    （本站为 500000，即 500000 quota = 1 美元）。
 * 5. `/api/user/self` 走阿里云 WAF，脚本直连容易被返回 HTML 挑战页；余额/用户
 *    信息优先用登录响应里的 `data.quota`，不要依赖 self。
 *
 * @module dsh-connect-agentrouter/site
 */

/** 站点请求超时。登录要建会话，比读目录慢，给 20 秒。 */
const REQUEST_TIMEOUT_MS = 20000

/** 错误分类：UI 按 code 给出可操作的提示，而不是把原始报文甩给用户。 */
export const ERROR_CODES = {
  /** 用户名或密码错误（站点明确返回）。 */
  BAD_CREDENTIALS: 'BAD_CREDENTIALS',
  /** 站点返回了「密码登录不可用」一类的拒绝，通常意味着该账号只有 GitHub 登录方式。 */
  NO_SITE_PASSWORD: 'NO_SITE_PASSWORD',
  /** 网络层失败（DNS、超时、连接被重置）。 */
  NETWORK: 'NETWORK',
  /** 被限流。 */
  RATE_LIMITED: 'RATE_LIMITED',
  /** 站点返回了非 2xx 或非预期结构。 */
  SITE_ERROR: 'SITE_ERROR',
  /** 登录拿到的登录态（session cookie 或 access token）缺失/无效（自动获取模型 Key 时出现）。 */
  ACCESS_TOKEN_INVALID: 'ACCESS_TOKEN_INVALID',
  /** 登录成功但站点没下发会话 cookie，无法调用户态接口。 */
  SESSION_INVALID: 'SESSION_INVALID',
  /** 站点令牌接口本身报错（创建被拒、列表读不到等）。 */
  TOKEN_API: 'TOKEN_API',
}

/** 带分类的站点错误。 */
export class SiteError extends Error {
  /**
   * @param {string} code - {@link ERROR_CODES} 之一。
   * @param {string} message - 面向用户的说明。
   * @param {{ status?: number, detail?: string }} [extra] - 诊断信息。
   */
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'SiteError'
    this.code = code
    this.status = extra.status
    this.detail = extra.detail
  }
}

/** 站点返回的「账号密码不对」文案，用来区分于其它失败。 */
const CREDENTIAL_MESSAGE = /用户名或密码错误|username or password|incorrect|invalid password/i

/** 站点返回的「密码登录不可用」文案。 */
const NO_PASSWORD_MESSAGE = /密码登录|password login|not set.*password|未设置密码|第三方|third-party|github/i

/**
 * 发一个站点请求并解析 JSON。
 * @param {string} url - 完整地址。
 * @param {RequestInit} init - fetch 参数。
 * @returns {Promise<any>} 解析后的 JSON。
 */
async function requestJson(url, init) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let response
  try {
    response = await fetch(url, { ...init, signal: controller.signal })
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError'
    throw new SiteError(
      ERROR_CODES.NETWORK,
      aborted ? '连接 AgentRouter 超时，请检查网络后重试' : '无法连接 AgentRouter，请检查网络或代理设置',
      { detail: error instanceof Error ? error.message : String(error) },
    )
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text().catch(() => '')
  let body
  try {
    body = text === '' ? {} : JSON.parse(text)
  } catch {
    throw new SiteError(ERROR_CODES.SITE_ERROR, `AgentRouter 返回了非 JSON 响应（HTTP ${response.status}）`, {
      status: response.status,
      detail: text.slice(0, 200),
    })
  }

  if (response.status === 429) {
    throw new SiteError(ERROR_CODES.RATE_LIMITED, '请求过于频繁，请稍后再试', { status: 429 })
  }
  if (response.status >= 500) {
    throw new SiteError(ERROR_CODES.SITE_ERROR, `AgentRouter 服务异常（HTTP ${response.status}）`, {
      status: response.status,
      detail: typeof body?.message === 'string' ? body.message : undefined,
    })
  }
  return { status: response.status, body, setCookie: readSetCookie(response) }
}

/**
 * 取出响应里的 `Set-Cookie` 列表（Node 20+ 有 `getSetCookie()`，旧实现退回单头）。
 * @param {Response} response - fetch 响应。
 * @returns {string[]} 原始 Set-Cookie 字符串。
 */
function readSetCookie(response) {
  const list = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  if (list.length > 0) return list
  const single = response.headers.get('set-cookie')
  return typeof single === 'string' && single !== '' ? [single] : []
}

/**
 * 把 `Set-Cookie` 列表压成一条 `Cookie` 请求头值。
 *
 * 站点登录会下发两个 cookie：`acw_tc`（WAF 用）和 `session`（真正的登录态）。
 * 两个都要带，缺 `acw_tc` 可能被 WAF 拦成 HTML 挑战页。
 *
 * @param {string[]} setCookie - `Set-Cookie` 原始值列表。
 * @returns {string} 形如 `acw_tc=…; session=…` 的请求头值；空列表返回 `''`。
 */
export function toCookieHeader(setCookie) {
  const jar = new Map()
  for (const item of Array.isArray(setCookie) ? setCookie : []) {
    const pair = String(item).split(';')[0]
    const index = pair.indexOf('=')
    if (index <= 0) continue
    jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim())
  }
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

/**
 * 站点元信息：版本、额度单位、登录方式开关。
 * @param {string} baseUrl - 站点根地址。
 * @returns {Promise<{ version: string, quotaPerUnit: number, price: number, checkin: unknown }>}
 */
export async function fetchStatus(baseUrl) {
  const { body } = await requestJson(`${baseUrl}/api/status`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  })
  const data = body?.data ?? {}
  const quotaPerUnit = Number(data.quota_per_unit)
  return {
    version: typeof data.version === 'string' ? data.version : '',
    // 缺失时按上游默认 500000 兜底，避免余额显示成天文数字。
    quotaPerUnit: Number.isFinite(quotaPerUnit) && quotaPerUnit > 0 ? quotaPerUnit : 500000,
    price: Number.isFinite(Number(data.price)) ? Number(data.price) : 1,
    checkin: data.checkin ?? null,
  }
}

/**
 * 用站点账号密码登录；登录动作本身即触发当日签到。
 *
 * @param {string} baseUrl - 站点根地址。
 * @param {{ username: string, password: string }} account - 站点账号。
 * @returns {Promise<{
 *   checkedIn: boolean | null,
 *   checkedInSource: 'data' | 'user' | 'self' | 'absent',
 *   user: { id: number|null, username: string, displayName: string, group: string, quota: number, usedQuota: number, hasPassword: boolean },
 *   accessToken: string,
 *   session: { cookie: string, userId: number|null },
 * }>} 登录结果。`checkedIn` 为 null 表示站点没给标记（老版本或字段改名），调用方用余额变化兜底。
 */
export async function loginAndCheckIn(baseUrl, account) {
  const { status, body, setCookie } = await requestJson(`${baseUrl}/api/user/login?turnstile=`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      // 站点对写操作校验来源；带上与实际调用一致的来源信息更稳。
      Origin: baseUrl,
      Referer: `${baseUrl}/login`,
    },
    body: JSON.stringify({ username: account.username, password: account.password }),
  })

  const success = body?.success === true
  if (!success) {
    const message = typeof body?.message === 'string' ? body.message : ''
    if (status === 401 || CREDENTIAL_MESSAGE.test(message)) {
      throw new SiteError(ERROR_CODES.BAD_CREDENTIALS, 'AgentRouter 用户名或密码不正确', { status, detail: message })
    }
    if (NO_PASSWORD_MESSAGE.test(message)) {
      throw new SiteError(
        ERROR_CODES.NO_SITE_PASSWORD,
        '该账号无法用密码登录。若你一直用 GitHub 登录，请先到站点「个人设置 → 修改密码」设置一个密码',
        { status, detail: message },
      )
    }
    throw new SiteError(ERROR_CODES.SITE_ERROR, message === '' ? '登录失败' : message, { status, detail: message })
  }

  const data = body?.data ?? {}
  // 本站把用户字段平铺在 data 上；上游 new-api 包在 data.user 里。两种都读。
  const rawUser = data?.user ?? data
  const quota = Number(rawUser.quota)
  const usedQuota = Number(rawUser.used_quota)
  const userId = Number.isFinite(Number(rawUser.id)) ? Number(rawUser.id) : null

  // 两种形态都读：本站 fork 写在顶层，上游 new-api 写在 user 上（当前没有）。
  let checkedIn = null
  let checkedInSource = 'absent'
  if (typeof data?.checked_in === 'boolean') {
    checkedIn = data.checked_in
    checkedInSource = 'data'
  } else if (typeof rawUser?.checked_in === 'boolean') {
    checkedIn = rawUser.checked_in
    checkedInSource = 'user'
  }

  const session = { cookie: toCookieHeader(setCookie), userId }
  const result = {
    checkedIn,
    checkedInSource,
    user: {
      id: userId,
      username: typeof rawUser.username === 'string' ? rawUser.username : account.username,
      displayName: typeof rawUser.display_name === 'string' ? rawUser.display_name : '',
      group: typeof rawUser.group === 'string' ? rawUser.group : '',
      quota: Number.isFinite(quota) ? quota : 0,
      usedQuota: Number.isFinite(usedQuota) ? usedQuota : 0,
      hasPassword: rawUser.has_password === true,
      // 登录响应里的 quota 是脱敏值（本站恒 0，实测账号有消费也返回 0），
      // 只有从 `/api/user/self` 读到的才算真实余额。
      quotaKnown: false,
    },
    accessToken: typeof data?.access_token === 'string' ? data.access_token : '',
    // 本站真正的登录态：登录响应的 Set-Cookie。用户态接口靠
    // 「Cookie + New-Api-User: <id>」鉴权，缺一不可（见模块注释 2b）。
    session,
    // 秒级时间戳；站点没给就是 null（此时只能按失败重登录兜底）。
    accessExpiresAt: Number.isFinite(Number(data?.access_expires_at)) ? Number(data.access_expires_at) : null,
  }

  // 本站登录响应里的 `quota` 恒为 0（实测账号有额度也返回 0，疑似脱敏），
  // 真实余额只在 `/api/user/self` 上。self 走阿里云 WAF，直连可能拿到 HTML
  // 挑战页，因此**尽力而为**：成功就覆盖余额，失败就保留登录响应里的值，
  // 绝不能让「读余额失败」把签到判成失败。
  if (session.cookie !== '' && session.userId !== null) {
    try {
      const self = await fetchSelf(baseUrl, session)
      const live = self?.user ?? self
      if (live !== null && typeof live === 'object') {
        if (Number.isFinite(Number(live.quota))) result.user.quota = Number(live.quota)
        if (Number.isFinite(Number(live.quota))) result.user.quotaKnown = true
        if (Number.isFinite(Number(live.used_quota))) result.user.usedQuota = Number(live.used_quota)
        if (typeof live.group === 'string' && live.group !== '') result.user.group = live.group
        if (typeof live.display_name === 'string' && live.display_name !== '') result.user.displayName = live.display_name
        if (typeof live.checked_in === 'boolean') {
          result.checkedIn = live.checked_in
          result.checkedInSource = 'self'
        }
      }
    } catch {
      // 静默：签到结论只看登录响应，余额用登录值兜底。
    }
  }

  return result
}

/**
 * 拉取模型目录。`/api/pricing` 无需鉴权，因此未配 API Key 时也能展示可用模型。
 * @param {string} baseUrl - 站点根地址。
 * @returns {Promise<Array<{ id: string, ratio: number, completionRatio: number, groups: string[], endpoints: string[] }>>}
 */
export async function fetchPricing(baseUrl) {
  const { body } = await requestJson(`${baseUrl}/api/pricing`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  })
  const list = Array.isArray(body?.data) ? body.data : []
  const models = []
  for (const item of list) {
    const id = typeof item?.model_name === 'string' ? item.model_name.trim() : ''
    if (id === '') continue
    models.push({
      id,
      ratio: Number.isFinite(Number(item.model_ratio)) ? Number(item.model_ratio) : 0,
      completionRatio: Number.isFinite(Number(item.completion_ratio)) ? Number(item.completion_ratio) : 1,
      groups: Array.isArray(item.enable_groups) ? item.enable_groups.filter(g => typeof g === 'string') : [],
      endpoints: Array.isArray(item.supported_endpoint_types)
        ? item.supported_endpoint_types.filter(e => typeof e === 'string')
        : [],
    })
  }
  return models
}

/**
 * 用 API Key 探一次 `/v1/models`，确认 key 在站点侧可用。
 *
 * 注意：站点对 `/v1/*` 有客户端检测，必须带站点放行的 User-Agent，
 * 否则任何 key 都会拿到 `unauthorized client detected`。这里和回环转发
 * 用同一个 UA，保证「测试通过」与「实际调用通过」是同一条件。
 *
 * @param {string} baseUrl - 站点根地址。
 * @param {string} apiKey - 待验证的 key。
 * @param {string} userAgent - 站点放行的 User-Agent。
 * @returns {Promise<{ ok: boolean, code?: string, message: string, models: string[] }>}
 */
export async function probeApiKey(baseUrl, apiKey, userAgent) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  let response
  try {
    response = await fetch(`${baseUrl}/v1/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', 'User-Agent': userAgent },
      signal: controller.signal,
    })
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError'
    return {
      ok: false,
      code: ERROR_CODES.NETWORK,
      message: aborted ? '验证超时' : '无法连接 AgentRouter',
      models: [],
    }
  } finally {
    clearTimeout(timer)
  }

  const text = await response.text().catch(() => '')
  let body = {}
  try {
    body = text === '' ? {} : JSON.parse(text)
  } catch {
    return { ok: false, code: ERROR_CODES.SITE_ERROR, message: `站点返回了非 JSON 响应（HTTP ${response.status}）`, models: [] }
  }

  if (response.ok) {
    const list = Array.isArray(body?.data) ? body.data : []
    const models = list.map(item => (typeof item?.id === 'string' ? item.id : '')).filter(id => id !== '')
    return { ok: true, message: `API Key 可用，站点返回 ${models.length} 个模型`, models }
  }

  const message = typeof body?.error?.message === 'string'
    ? body.error.message
    : typeof body?.message === 'string' ? body.message : `HTTP ${response.status}`

  // 这个报错与 key 无关，是客户端检测：提示用户换 UA 而不是换 key。
  if (/unauthorized client detected/i.test(message)) {
    return {
      ok: false,
      code: ERROR_CODES.SITE_ERROR,
      message: `站点拒绝了当前 User-Agent（与 API Key 无关）。当前转发 UA 为「${userAgent}」，请换一个站点放行的客户端标识`,
      models: [],
    }
  }
  return { ok: false, code: ERROR_CODES.BAD_CREDENTIALS, message, models: [] }
}

// ── 令牌（自动获取模型 Key） ──────────────────────────────────────
//
// 站点是 New API 的二次开发：API Key 就是「令牌」的 key。令牌列表接口
// `GET /api/token/` 直接返回完整 key（前端渲染时补上 `sk-` 前缀），所以
// 登录后可以自己建一个专用令牌并把 key 拿回来，用户不用再手贴。
//
// 鉴权用的是**登录下发的 session cookie + `New-Api-User: <id>` 头**：
// 本站登录响应的 `data.access_token` 恒为 null（不给 access token），
// 只带 cookie 会 401「未提供 New-Api-User」，只带 header 会 401「未登录且
// 未提供 access token」——两者成对才通。上游 new-api 部署仍可能给
// access_token，因此 Bearer 作为兜底保留。

/** 站点令牌 key 的前缀（列表接口返回的是不带前缀的裸 key）。 */
const SK_PREFIX = 'sk-'

/**
 * 给裸 key 补上 `sk-` 前缀；已经带了就不重复加。
 * @param {unknown} raw - 站点返回的 key。
 * @returns {string} 可直接当模型调用凭据的 key。
 */
export function toApiKey(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (trimmed === '') return ''
  return trimmed.startsWith(SK_PREFIX) ? trimmed : `${SK_PREFIX}${trimmed}`
}

/**
 * 调需要登录态的站点接口（令牌相关）。
 *
 * @param {string} baseUrl - 站点根地址。
 * @param {string} path - 以 `/api/` 开头的路径。
 * @param {{ cookie?: string, userId?: number | null, accessToken?: string, method?: string, body?: unknown, referer?: string }} options - 请求参数（`cookie`+`userId` 优先，`accessToken` 兜底）。
 * @returns {Promise<any>} 响应里的 `data`。
 */
async function userApiRequest(baseUrl, path, options) {
  const cookie = typeof options?.cookie === 'string' ? options.cookie : ''
  const accessToken = typeof options?.accessToken === 'string' ? options.accessToken : ''
  if (cookie === '' && accessToken === '') {
    throw new SiteError(
      ERROR_CODES.SESSION_INVALID,
      '站点没有下发登录会话（session cookie），插件无法自动获取模型 Key；可在面板里手动粘贴一个 Key',
    )
  }
  const headers = {
    Accept: 'application/json',
    // 站点对写操作校验来源，带上与实际调用一致的来源信息更稳。
    Origin: baseUrl,
    Referer: `${baseUrl}${options.referer ?? '/console/token'}`,
  }
  if (cookie !== '') headers.Cookie = cookie
  // 本站用户态接口按这个头取用户 id：cookie 里有会话、头里给 id，两者必须成对。
  const userId = Number(options?.userId)
  if (Number.isFinite(userId)) headers['New-Api-User'] = String(userId)
  // 上游 new-api 部署仍然用 Bearer access token；有就带上，多一个通道不影响本站。
  if (accessToken !== '') headers.Authorization = `Bearer ${accessToken}`

  /** @type {RequestInit} */
  const init = { method: options?.method ?? 'GET', headers }
  if (options?.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }

  const { status, body: payload } = await requestJson(`${baseUrl}${path}`, init)
  if (payload?.success !== true) {
    const message = typeof payload?.message === 'string' ? payload.message : `HTTP ${status}`
    // 401 是登录态问题（cookie 过期 / 缺 New-Api-User / access token 无效），
    // 与模型 API Key 无关：让用户重新保存账号密码再点一次，别让他去换 Key。
    if (status === 401 || /access token 无效|无权进行此操作|未登录|无效的令牌|New-Api-User/i.test(message)) {
      throw new SiteError(
        ERROR_CODES.ACCESS_TOKEN_INVALID,
        '站点拒绝了登录态（会话已过期或无效），请重新保存账号密码后再点「自动获取模型 Key」',
        { status, detail: message },
      )
    }
    throw new SiteError(ERROR_CODES.TOKEN_API, message === '' ? '站点拒绝了令牌接口请求' : message, { status, detail: message })
  }
  return payload.data
}

/**
 * 读当前账号的用户信息（真实余额在这里）。
 *
 * 站点会把用户字段平铺在 `data` 上；上游 new-api 包在 `data.user` 里，两种都认。
 *
 * @param {string} baseUrl - 站点根地址。
 * @param {{ cookie: string, userId: number | null }} session - 登录态。
 * @returns {Promise<any>} `data`（用户对象或 `{ user }`）。
 */
export async function fetchSelf(baseUrl, session) {
  return userApiRequest(baseUrl, '/api/user/self', {
    cookie: session?.cookie,
    userId: session?.userId,
    referer: '/console/personal',
  })
}

// ── 模型状态看板 ────────────────────────────────────────────────
//
// 站点 `/console/model-status` 页面（React 懒加载 chunk index-BTuoOJNO.js）
// 调 `GET /api/user/model-status`，走的是与令牌列表同一套登录态
// （session cookie + New-Api-User）。响应大致是：
//
//   { success, message, data: {
//       generated_at, window_hours, bucket_seconds,
//       banner: { level: 'ok'|'warn'|'bad', text },
//       tiles: { success_rate_24h, models_up, models_total },
//       models: [{ name, apis, status, current_tier, success_rate_24h,
//                  ttft_p90_ms_24h, avg_latency_ms,
//                  heartbeat: ['ok'|'warn'|...], heartbeat_start }]
//   } }
//
// `heartbeat_start` 是**秒级**时间戳，第 i 格对应
// `(heartbeat_start + i * bucket_seconds) * 1000`。这里统一转成 ISO 字符串
// 与秒级的 `heartbeatStart`，前端只管渲染、不用猜单位。

/** 站点 tier（单格心跳等级）。 */
const MODEL_TIERS = new Set(['ok', 'warn', 'degraded', 'severe', 'bad', 'none'])
/** 站点 status（模型整体状态）。 */
const MODEL_STATUSES = new Set(['operational', 'degraded', 'down', 'no_traffic'])
/** 站点 banner 等级。 */
const BANNER_LEVELS = new Set(['ok', 'warn', 'bad'])

/**
 * 把站点时间（ISO 串 / 秒 / 毫秒）统一成 ISO 字符串。
 * @param {unknown} value - 原始时间。
 * @returns {string | null} ISO 时间，读不出就是 null。
 */
function toIsoTime(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value * 1000
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return null
}

/**
 * 有限数字（或 null）。
 * @param {unknown} value - 原始值。
 * @returns {number | null}
 */
function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * 把 `/api/user/model-status` 的 `data` 归一化成面板能直接用的形状。
 *
 * 站点是第三方页面，字段可能增删：这里对每个字段都做类型校验，宁可显示
 * 「—」也不把 undefined 透到界面上。
 *
 * @param {unknown} data - 接口返回的 `data`。
 * @returns {{ generatedAt: string | null, windowHours: number | null, bucketSeconds: number,
 *   banner: { level: string, text: string } | null,
 *   tiles: { successRate24h: number | null, modelsUp: number | null, modelsTotal: number | null } | null,
 *   models: Array<Record<string, any>> }}
 */
export function normalizeModelStatus(data) {
  const source = data !== null && typeof data === 'object' ? data : {}
  const bucket = finiteOrNull(source.bucket_seconds)
  const bucketSeconds = bucket !== null && bucket > 0 ? bucket : 1200

  const rawBanner = source.banner
  const banner = rawBanner !== null && typeof rawBanner === 'object'
    && BANNER_LEVELS.has(rawBanner.level)
    ? { level: rawBanner.level, text: typeof rawBanner.text === 'string' ? rawBanner.text : '' }
    : null

  const rawTiles = source.tiles
  const tiles = rawTiles !== null && typeof rawTiles === 'object'
    ? {
      successRate24h: finiteOrNull(rawTiles.success_rate_24h),
      modelsUp: finiteOrNull(rawTiles.models_up),
      modelsTotal: finiteOrNull(rawTiles.models_total),
    }
    : null

  const models = []
  for (const item of Array.isArray(source.models) ? source.models : []) {
    const name = typeof item?.name === 'string' ? item.name.trim() : ''
    if (name === '') continue
    const status = MODEL_STATUSES.has(item.status) ? item.status : null
    const tier = MODEL_TIERS.has(item.current_tier) ? item.current_tier : null
    const heartbeat = Array.isArray(item.heartbeat)
      ? item.heartbeat.map(t => (MODEL_TIERS.has(t) ? t : 'none'))
      : []
    let heartbeatStart = finiteOrNull(item.heartbeat_start)
    if (heartbeatStart !== null && heartbeatStart > 1e12) heartbeatStart = Math.floor(heartbeatStart / 1000)
    models.push({
      name,
      apis: Array.isArray(item.apis) ? item.apis.filter(api => typeof api === 'string') : [],
      status,
      currentTier: tier,
      successRate24h: finiteOrNull(item.success_rate_24h),
      ttftP90Ms24h: finiteOrNull(item.ttft_p90_ms_24h),
      avgLatencyMs: finiteOrNull(item.avg_latency_ms),
      heartbeat,
      heartbeatStart,
    })
  }

  return {
    generatedAt: toIsoTime(source.generated_at),
    windowHours: finiteOrNull(source.window_hours),
    bucketSeconds,
    banner,
    tiles,
    models,
  }
}

/**
 * 读站点的「模型状态」看板（对应 /console/model-status 页）。
 *
 * 需要登录态：`session.cookie` + `session.userId`（站点用户态接口的口径，
 * 见模块注释 2b）。未登录时站点返回 401，这里按 `ACCESS_TOKEN_INVALID`
 * 抛出，让面板提示重新保存账号密码。
 *
 * @param {string} baseUrl - 站点根地址。
 * @param {{ cookie?: string, userId?: number | null, accessToken?: string }} session - 登录态。
 * @returns {Promise<ReturnType<typeof normalizeModelStatus>>} 归一化后的状态。
 */
export async function fetchModelStatus(baseUrl, session) {
  const data = await userApiRequest(baseUrl, '/api/user/model-status', {
    cookie: session?.cookie,
    userId: session?.userId,
    accessToken: session?.accessToken,
    referer: '/console/model-status',
  })
  return normalizeModelStatus(data)
}

/**
 * 读取当前用户的令牌列表。
 *
 * 注意：列表接口返回的是**完整 key**，调用方不要打日志、不要回传前端，
 * 只能落进凭据库。
 *
 * @param {string} baseUrl - 站点根地址。
 * @param {{ cookie?: string, userId?: number | null, accessToken?: string }} auth - 登录态。
 * @returns {Promise<Array<{ id: number, name: string, key: string, status: number, unlimitedQuota: boolean, remainQuota: number }>>}
 */
export async function listTokens(baseUrl, auth) {
  const data = await userApiRequest(baseUrl, '/api/token/?p=1&size=100', auth)
  const items = Array.isArray(data)
    ? data
    : Array.isArray(data?.items) ? data.items : Array.isArray(data?.data) ? data.data : []
  return items
    .map((item) => ({
      id: Number.isFinite(Number(item?.id)) ? Number(item.id) : null,
      name: typeof item?.name === 'string' ? item.name : '',
      key: typeof item?.key === 'string' ? item.key.trim() : '',
      status: Number.isFinite(Number(item?.status)) ? Number(item.status) : 1,
      unlimitedQuota: item?.unlimited_quota === true,
      remainQuota: Number.isFinite(Number(item?.remain_quota)) ? Number(item.remain_quota) : 0,
    }))
    .filter(item => item.id !== null)
}

/**
 * 创建一个令牌。
 *
 * 报文字段对齐站点前端：`remaining_quota` 不设上限（真正的上限是账号余额，
 * 否则令牌额度用尽后模型调用会突然 401），永不过期，不限制模型。
 *
 * @param {string} baseUrl - 站点根地址。
 * @param {{ cookie?: string, userId?: number | null, accessToken?: string }} auth - 登录态。
 * @param {{ name: string }} options - 令牌名。
 * @returns {Promise<{ id: number | null, key: string }>} 创建结果；多数版本不回传 key，需再查列表。
 */
export async function createToken(baseUrl, auth, options) {
  const name = typeof options?.name === 'string' && options.name.trim() !== '' ? options.name.trim() : 'dsh-connect-agentrouter'
  const data = await userApiRequest(baseUrl, '/api/token/', {
    ...auth,
    method: 'POST',
    body: {
      name,
      remain_quota: 500000,
      unlimited_quota: true,
      expired_time: -1,
      model_limits_enabled: false,
      model_limits: '',
      allow_ips: '',
      group: '',
    },
  })
  return {
    id: Number.isFinite(Number(data?.id)) ? Number(data.id) : null,
    key: typeof data?.key === 'string' ? data.key.trim() : '',
  }
}

/**
 * 启用/停用令牌。复用旧令牌时如果它被停用过，把它重新启用。
 * @param {string} baseUrl - 站点根地址。
 * @param {{ cookie?: string, userId?: number | null, accessToken?: string }} auth - 登录态。
 * @param {{ id: number, status: number }} options - 令牌 id 与目标状态。
 * @returns {Promise<void>}
 */
export async function setTokenStatus(baseUrl, auth, options) {
  await userApiRequest(baseUrl, '/api/token/?status_only=true', {
    ...auth,
    method: 'PUT',
    body: { id: options.id, status: options.status },
  })
}

/**
 * 确保站点上有一个可用的专用令牌，并返回它的 key。
 *
 * 策略：按名字找 → 没有就创建 → 创建后重新查列表拿 key（创建接口不回传 key）
 * → 令牌被停用就重新启用。
 *
 * @param {string} baseUrl - 站点根地址。
 * @param {{ cookie?: string, userId?: number | null, accessToken?: string, tokenName?: string }} options - 登录态与令牌名。
 * @returns {Promise<{ key: string, tokenName: string, tokenId: number | null, created: boolean }>}
 */
export async function acquireApiKey(baseUrl, options) {
  const name = typeof options?.tokenName === 'string' && options.tokenName.trim() !== ''
    ? options.tokenName.trim()
    : 'dsh-connect-agentrouter'
  const auth = { cookie: options?.cookie, userId: options?.userId, accessToken: options?.accessToken }
  /** @param {Array<{ id: number, name: string, key: string, status: number }>} tokens - 令牌列表。 */
  const pick = tokens => tokens.find(token => token.name === name && token.key !== '') ?? null

  let tokens = await listTokens(baseUrl, auth)
  let mine = pick(tokens)
  let created = false

  if (mine === null) {
    const result = await createToken(baseUrl, auth, { name })
    created = true
    if (result.key !== '') {
      // 少数版本会在创建响应里直接给 key，能省一次列表请求。
      return { key: toApiKey(result.key), tokenName: name, tokenId: result.id, created }
    }
    tokens = await listTokens(baseUrl, auth)
    mine = pick(tokens)
    if (mine === null) {
      throw new SiteError(
        ERROR_CODES.TOKEN_API,
        `站点上找不到刚创建的令牌「${name}」，请到站点「令牌」页确认后手动粘贴 Key`,
      )
    }
  }

  // 停用（status 2）、过期（3）、额度耗尽（4）都重新启用；额度耗尽的令牌
  // 启用后仍是 0 额度，所以创建时就设了不限额度，这里只处理被手动停用的情况。
  if (mine.status !== 1) {
    await setTokenStatus(baseUrl, auth, { id: mine.id, status: 1 })
    tokens = await listTokens(baseUrl, auth)
    mine = pick(tokens) ?? mine
  }

  if (mine.key === '') {
    throw new SiteError(ERROR_CODES.TOKEN_API, `站点令牌「${name}」没有返回 key，请到站点「令牌」页复制后手动粘贴`)
  }
  return { key: toApiKey(mine.key), tokenName: mine.name, tokenId: mine.id, created }
}
