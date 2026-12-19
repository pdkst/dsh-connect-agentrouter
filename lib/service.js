/**
 * 插件服务：签到调度、凭据存取、模型目录、供应商注册、回环转发。
 *
 * 设计要点：
 *
 * 1. **签到靠登录触发**。站点没有独立签到接口，`POST /api/user/login`
 *    成功即完成当日签到（响应里的 `checked_in` 只是结果标记）。所以「签到」
 *    就是「每天用账号密码登录一次」。
 * 2. **一天只成功一次**。按 `timeZone` 的自然日判断；失败按 `retryMinutes`
 *    重试，成功后当日不再发请求。
 * 3. **凭据分开存**：账号密码存 grant 记录（签到用），API Key 按账号各存
 *    一份 credential ref（模型调用用，同时能被 DSH 的凭据页看到）；切了
 *    「当前账号」，模型供应商就用那个账号的 Key。
 * 4. **供应商始终指向本机回环转发**，因为站点按 User-Agent 拦截客户端，
 *    而 DSH 会强制覆盖 UA（见 proxy.js 的说明）；模型 Key 也统一由转发层
 *    按账号池的取值方式（manual / round-robin / fixed）逐请求注入。
 *
 * @module dsh-connect-agentrouter/service
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { acquireApiKey as acquireSiteTokenKey, fetchModelStatus, fetchPricing, fetchSelf, fetchStatus, loginAndCheckIn, probeApiKey, SiteError } from './site.js'
import { LoopbackProxy } from './proxy.js'
import { StateStore, localDateKey } from './store.js'
import { CONTEXT_WINDOW_OPTIONS, DEFAULT_KEY_STRATEGY, KEY_STRATEGIES, REASONING_EFFORTS, REASONING_EFFORT_LEVELS, SETTING_LIMITS, USER_AGENT_PRESETS, findUserAgentPreset, normalizeBaseUrl, resolveUserAgent } from './config.js'

/** 凭据记录的作用域名，必须是 `[a-z][a-z0-9-]*`。 */
const RECORD_SCOPE = 'dsh-connect-agentrouter'

/** 账号密码记录的 id 段。 */
const ACCOUNT_RECORD_ID = 'account'

/** 账号池里一个账号的凭据记录 id 前缀（`account-<id>`）。 */
const ACCOUNT_RECORD_PREFIX = 'account-'

/** 启动后首次签到的延迟：等 DSH 启动流程稳定，别和首屏抢资源。 */
const FIRST_TICK_DELAY_MS = 15_000

/**
 * 登录会话在内存里复用的时长。
 *
 * 面板「刷新模型状态」会先看看有没有还新鲜的登录态：没有就重新登录一次
 * （登录即签到，无额外副作用）。缓存只是省掉连点刷新时的重复登录，
 * cookie 本身绝不写盘——它是可被拿去登录的凭据。
 */
// 模型状态每 5 分钟会自动刷新；会话留得久一点（50 分钟内够刷 10 次），
// 避免为了看状态每分钟重新登录。站点提前让 cookie 失效时，401 会清掉缓存并重登。
const SESSION_TTL_MS = 50 * 60_000

/** 模型状态每 5 分钟后台刷新一次（与面板是否打开无关）。 */
const MODEL_STATUS_INTERVAL_MS = 5 * 60_000

/** 探活 Key 时若没有可用的预设 UA（deepseek-harness 预设透传 DSH 自身 UA），使用的 DSH 标识。 */
const DIRECT_PROBE_USER_AGENT = 'deepseek-harness/0.3.0 (+https://github.com/deepseek-ai/deepseek-harness)'

/**
 * 把 `<scope>/<id>` 拼成凭据 key。
 *
 * 这里不 import `@deepseek-ai/dsh-credentials`：本插件以本地目录 link 形态安装，
 * pnpm 不会为它解析 peerDependencies，实测该包 MODULE_NOT_FOUND。而
 * `credentialKey()` 的运行时行为只是校验两段格式后返回拼接字符串（brand 只在
 * 编译期存在），所以本地实现等价且无依赖。
 * @param {string} scope - 作用域段。
 * @param {string} id - 记录 id 段。
 * @returns {string} 凭据 key。
 */
function credentialKeyOf(scope, id) {
  const pattern = /^[a-z][a-z0-9-]*$/
  if (!pattern.test(scope) || !pattern.test(id)) {
    throw new TypeError(`凭据 key 段非法：${scope}/${id}`)
  }
  return `${scope}/${id}`
}

/** 账号密码记录的凭据 key。 */
const ACCOUNT_KEY = credentialKeyOf(RECORD_SCOPE, ACCOUNT_RECORD_ID)

/**
 * 插件服务。
 */
export class AgentRouterService {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
   * @param {import('./config.js').DEFAULT_CONFIG} config - 归一化后的配置。
   */
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = config
    this.logger = ctx.logger ?? console

    const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh')
    this.store = new StateStore(join(home, 'connect-agentrouter'))

    /** 站点元信息（quota_per_unit 等），首次需要时拉取并缓存。 */
    this.status = null
    /** 站点模型目录（原始 pricing 条目）。 */
    this.pricing = []
    /** @type {LoopbackProxy | undefined} */
    this.proxy = undefined
    /** @type {{ replace: (profile: any) => void } | undefined} */
    this.providerRegistration = undefined
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined
    /** 模型目录后台刷新的定时器（与面板是否打开无关）。 */
    this.modelTimer = undefined
    /** 模型状态每 5 分钟刷新的定时器。 */
    this.modelStatusTimer = undefined
    /** 按账号 id 记下正在进行的签到，避免手动点击与定时任务并发。 */
    this.inFlight = new Map()
    /** 按账号 id 记下正在进行的余额刷新。 */
    this.balanceInFlight = new Map()
    /** 本进程内是否已经跑过首次签到检查。 */
    this.started = false
    /** 最近一次失败的错误码，供 UI 展示可操作提示。 */
    this.lastErrorCode = undefined
    /** 供应商注册失败的原因（注册成功时为 undefined），面板据此区分「已关闭」与「失败」。 */
    this.providerFailure = undefined
    /** 按账号 id 记下正在进行的「自动获取模型 Key」，避免按钮连点触发多次登录/建令牌。 */
    this.keyInFlight = new Map()
    /** 最近一次模型 Key 同步结果，供面板提示（不含 key 本身）。 */
    this.keySync = undefined
    /** 按账号记的 Key 同步结论（面板每个账号卡里显示各自的结果）。 */
    this.keySyncByAccount = new Map()
    /** 最近一次成功的「模型状态」快照（含读取时间 `at`），供面板展示。 */
    this.modelStatus = undefined
    /** 正在进行的模型状态读取，避免并发点击重复登录/拉取。 */
    this.modelStatusInFlight = null
    /** 下一次模型状态自动刷新的时间（ISO），供面板显示。 */
    this.modelStatusNextAt = undefined
    /** 轮询取值时下一位候选账号的下标；只放内存，重启后从账号池顺序重新开始。 */
    this.roundRobinCursor = 0
    /** 最近一次模型请求选中的账号，供面板显示「上次用了谁」。 */
    this.lastModelKeyAccountId = undefined
    /**
     * 每个账号最近一次登录的会话（cookie + 用户 id），只放内存里，用于读用户态接口。
     * 用 Map 按账号分开，切了「当前账号」也不会拿错登录态。
     */
    this.sessions = new Map()
  }

  // ── 生命周期 ──────────────────────────────────────────────

  /**
   * 启动：读状态、拉目录、注册供应商、排调度。
   * 任何一步失败都不该让插件整体不可用，所以逐步 try/catch 并记录。
   */
  async start() {
    await this.store.load()
    // 旧版本只有一个账号，凭据记录是 `.../account`；升级后迁进账号池，历史接过去。
    await this.migrateLegacyAccount().catch((error) => {
      this.logger.warn?.(`[agentrouter] 迁移旧账号记录失败：${error instanceof Error ? error.message : String(error)}`)
    })
    await this.migrateLegacyApiKey().catch((error) => {
      this.logger.warn?.(`[agentrouter] 迁移旧模型 Key 失败：${error instanceof Error ? error.message : String(error)}`)
    })
    // 先显示上次落盘的快照；新的状态在签到成功后顺带刷新。
    this.modelStatus = this.store.state.modelStatus ?? undefined
    // 面板里保存过的 UA / 思考等级也要在重启后生效（state.settings 优先于配置文件）。
    this.applySavedSettings()
    // 面板上的开关优先于配置文件：用户在面板里关掉之后，重启不该又打开。
    if (typeof this.store.state.providerEnabled === 'boolean') {
      this.config.enableProvider = this.store.state.providerEnabled
    }
    if (typeof this.store.state.checkInEnabled === 'boolean') {
      this.config.enableCheckIn = this.store.state.checkInEnabled
    }
    this.status = await fetchStatus(this.config.baseUrl).catch((error) => {
      this.logger.warn?.(`[agentrouter] 读取站点状态失败：${error instanceof Error ? error.message : String(error)}`)
      return null
    })
    await this.refreshModels({ silent: true }).catch(() => {})
    await this.startProvider().catch((error) => {
      this.logger.warn?.(`[agentrouter] 注册模型供应商失败：${error instanceof Error ? error.message : String(error)}`)
    })
    this.schedule()
    this.scheduleModelRefresh()
    this.scheduleModelStatus()
  }

  /** 把 state.settings 里保存过的 UA 预设、思考等级与上下文窗口同步进 config。 */
  applySavedSettings() {
    const saved = this.store.state.settings ?? {}
    const savedBaseUrl = normalizeBaseUrl(saved.baseUrl)
    if (savedBaseUrl !== undefined) this.config.baseUrl = savedBaseUrl
    if (saved.userAgent === 'custom') {
      if (typeof saved.customUserAgent === 'string' && saved.customUserAgent !== '') {
        this.config.userAgent = 'custom'
        this.config.customUserAgent = saved.customUserAgent
      }
    } else if (typeof saved.userAgent === 'string' && findUserAgentPreset(saved.userAgent) !== undefined) {
      this.config.userAgent = saved.userAgent
    }
    if (typeof saved.reasoningEffort === 'string' && REASONING_EFFORT_LEVELS.includes(saved.reasoningEffort)) {
      this.config.reasoningEffort = saved.reasoningEffort
    }
    // 面板里改过的上下文窗口优先于配置文件；非法值回落到配置文件默认值。
    this.config.defaultContextWindow = normalizeSetting('contextWindow', saved.contextWindow, this.config.defaultContextWindow)
    // 失败自动重试次数同理；0 是合法值（不重试）。
    this.config.retries = normalizeSetting('retries', saved.retries, this.config.retries)
    this.config.proxyUserAgent = resolveUserAgent(this.config) ?? ''
  }

  /** 停止：清定时器、关转发、撤销供应商注册。 */
  async stop() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.modelTimer !== undefined) {
      clearTimeout(this.modelTimer)
      this.modelTimer = undefined
    }
    if (this.modelStatusTimer !== undefined) {
      clearTimeout(this.modelStatusTimer)
      this.modelStatusTimer = undefined
    }
    try {
      this.providerRegistration?.()
    } catch {
      // 撤销失败不影响进程退出
    }
    this.providerRegistration = undefined
    await this.proxy?.stop()
    this.proxy = undefined
  }

  // ── 凭据 ──────────────────────────────────────────────────

  /**
   * 取凭据服务；未挂载时返回 undefined（headless 组合可能没有）。
   * @returns {any}
   */
  credentials() {
    return this.ctx.get?.('credentials')
  }

  /** 某个账号的凭据记录 key（`.../account-<id>`，两段都满足凭据 key 的字符集）。 */
  recordKeyOf(accountId) {
    return credentialKeyOf(RECORD_SCOPE, `${ACCOUNT_RECORD_PREFIX}${accountId}`)
  }

  /** 生成一个不会撞车的账号 id（同时满足凭据 key 的字符集约束）。 */
  newAccountId() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const id = `a${randomBytes(4).toString('hex')}`
      if (this.store.findAccount(id) === undefined) return id
    }
    return `a${Date.now().toString(36)}`
  }

  /**
   * 某个账号的模型 API Key 在凭据库里的引用名。
   * ref 必须是环境变量形态，所以账号 id 里的连字符换成下划线、整体大写。
   * @param {string} accountId - 账号 id。
   * @returns {string}
   */
  keyRefOf(accountId) {
    const suffix = String(accountId).toUpperCase().replace(/[^A-Z0-9_]/g, '_')
    return `${this.config.apiKeyRef}_${suffix}`
  }

  /** 验证 Key 时用的 UA：与真实模型请求的条件保持一致（DSH 预设用 DSH 的标识）。 */
  probeUserAgent() {
    return resolveUserAgent(this.config) ?? DIRECT_PROBE_USER_AGENT
  }

  /**
   * 让已注册的供应商 profile 跟上模型目录 / UA 等注册期配置。
   * 模型 Key 由转发层按账号池的取值方式逐请求注入，换号或换策略不需要重建 profile。
   */
  refreshProviderProfile() {
    if (this.providerRegistration === undefined) return
    try {
      this.providerRegistration.replace(this.buildProfile())
    } catch (error) {
      this.logger.warn?.(`[agentrouter] 更新供应商 profile 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 记下某个账号最近一次 Key 同步结论；顶层只取当前账号的。 */
  rememberKeySync(accountId, sync) {
    if (sync === undefined) this.keySyncByAccount.delete(accountId)
    else this.keySyncByAccount.set(accountId, sync)
    if (this.store.state.activeAccountId === accountId) this.keySync = sync
  }

  /**
   * 把旧版「全局单 Key」迁给拥有它的账号（没有归属时给当前账号）。
   * 旧版只有一个全局 ref / 一套 apiKey* 元信息；升级后每个账号各一把。
   * 迁移成功后再删旧 ref，避免「清掉账号 Key 后又被旧值顶回来」。
   */
  async migrateLegacyApiKey() {
    const state = this.store.state
    if (state.accounts.length === 0) return
    if (state.accounts.some(account => account.apiKey !== undefined)) return
    const credentials = this.credentials()
    if (credentials === undefined) return
    const resolved = await credentials.resolve(this.config.apiKeyRef)
    const legacyKey = typeof resolved?.value === 'string' ? resolved.value : ''
    if (legacyKey === '') return
    const owner = state.apiKeyAccountId === undefined ? undefined : this.store.findAccount(state.apiKeyAccountId)
    const target = owner ?? this.store.activeAccount()
    if (target === undefined) return
    await credentials.set(this.keyRefOf(target.id), legacyKey)
    await this.store.recordAccountApiKeyMeta(target.id, {
      source: state.apiKeySource === 'auto' ? 'auto' : 'manual',
      preview: maskKey(legacyKey),
      tokenName: state.apiKeyTokenName,
      tokenId: state.apiKeyTokenId,
      at: state.apiKeyAt,
    })
    state.apiKeySource = undefined
    state.apiKeyTokenName = undefined
    state.apiKeyTokenId = undefined
    state.apiKeyAt = undefined
    state.apiKeyAccountId = undefined
    await this.store.save()
    try {
      await credentials.unset(this.config.apiKeyRef)
    } catch (error) {
      this.logger.warn?.(`[agentrouter] 删除旧全局 Key 引用失败（不影响使用）：${error instanceof Error ? error.message : String(error)}`)
    }
    this.logger.info?.(`[agentrouter] 已把旧模型 Key 迁到账号「${target.username}」上`)
  }

  /**
   * 读取账号密码。
   * @param {string} [id] - 账号 id；省略时取当前账号。
   * @returns {Promise<{ id: string, username: string, password: string } | undefined>}
   */
  async readAccount(id) {
    const account = id === undefined ? this.store.activeAccount() : this.store.findAccount(id)
    if (account === undefined) return undefined
    const payload = await this.readAccountPayload(account.id)
    if (payload === undefined) return undefined
    return { id: account.id, username: payload.username, password: payload.password }
  }

  /** 读一个账号的凭据 payload；记录缺失或字段不合法时返回 undefined。 */
  async readAccountPayload(accountId) {
    const credentials = this.credentials()
    if (credentials === undefined) return undefined
    const record = await credentials.readRecord(this.recordKeyOf(accountId))
    if (record?.kind !== 'grant') return undefined
    const payload = record.payload
    if (payload === null || typeof payload !== 'object') return undefined
    const { username, password } = payload
    if (typeof username !== 'string' || typeof password !== 'string') return undefined
    if (username === '' || password === '') return undefined
    return { username, password }
  }

  /** 旧版本（单账号）的 grant 记录。 */
  async readLegacyAccountRecord() {
    const credentials = this.credentials()
    if (credentials === undefined) return undefined
    const record = await credentials.readRecord(ACCOUNT_KEY)
    if (record?.kind !== 'grant') return undefined
    const payload = record.payload
    if (payload === null || typeof payload !== 'object') return undefined
    const { username, password } = payload
    if (typeof username !== 'string' || typeof password !== 'string') return undefined
    if (username === '' || password === '') return undefined
    return { username, password }
  }

  /**
   * 把旧版本的单账号凭据迁进账号池。
   * 旧 state.json 里的 lastResult / balance / history 一并搬到新账号条目上。
   */
  async migrateLegacyAccount() {
    if (this.store.state.accounts.length > 0) {
      this.store.legacy = null
      return
    }
    const legacyAccount = await this.readLegacyAccountRecord()
    if (legacyAccount === undefined) {
      // 没有旧账号记录（从没配过账号，或已经删掉）→ 旧事实没有归属，丢弃即可。
      this.store.legacy = null
      return
    }
    const credentials = this.credentials()
    if (credentials === undefined) return
    const id = this.newAccountId()
    await credentials.modifyRecord(this.recordKeyOf(id), async () => ({
      kind: 'grant',
      payload: { username: legacyAccount.username, password: legacyAccount.password },
    }))
    const legacy = this.store.legacy ?? {}
    const account = {
      id,
      username: legacyAccount.username,
      enabled: true,
      addedAt: new Date().toISOString(),
      lastAttemptDate: typeof legacy.lastAttemptDate === 'string' ? legacy.lastAttemptDate : '',
      lastSuccessDate: typeof legacy.lastSuccessDate === 'string' ? legacy.lastSuccessDate : '',
      lastResult: legacy.lastResult ?? null,
      balance: legacy.balance ?? null,
      history: Array.isArray(legacy.history) ? legacy.history : [],
    }
    this.store.addAccountMeta(account)
    this.store.legacy = null
    await this.store.save()
    try {
      await credentials.deleteRecord(ACCOUNT_KEY)
    } catch (error) {
      this.logger.warn?.(`[agentrouter] 删除旧账号记录失败（不影响使用）：${error instanceof Error ? error.message : String(error)}`)
    }
    this.logger.info?.(`[agentrouter] 已把旧账号「${legacyAccount.username}」迁入账号池`)
  }

  /** 校验用户名：非空，且不能和账号池里别的账号重名（不区分大小写）。 */
  assertUniqueUsername(username, exceptId) {
    const lowered = username.toLowerCase()
    const clash = this.store.state.accounts.find(account =>
      account.id !== exceptId && account.username.toLowerCase() === lowered)
    if (clash !== undefined) throw new Error(`账号「${username}」已经在账号池里了`)
  }

  /**
   * 新增一个账号：写一条独立的 grant 凭据记录 + 一条账号池元数据。
   * @param {{ username?: unknown, password?: unknown }} params - 表单值。
   * @returns {Promise<{ added: true, id: string, username: string }>}
   */
  async addAccount(params) {
    const username = typeof params?.username === 'string' ? params.username.trim() : ''
    const password = typeof params?.password === 'string' ? params.password : ''
    if (username === '') throw new Error('请填写 AgentRouter 用户名')
    if (password === '') throw new Error('请填写 AgentRouter 密码')
    const credentials = this.credentials()
    if (credentials === undefined) throw new Error('当前组合没有凭据服务，无法保存账号')
    this.assertUniqueUsername(username)
    const id = this.newAccountId()
    await credentials.modifyRecord(this.recordKeyOf(id), async () => ({
      kind: 'grant',
      payload: { username, password },
    }))
    this.store.addAccountMeta({
      id,
      username,
      enabled: true,
      addedAt: new Date().toISOString(),
      lastAttemptDate: '',
      lastSuccessDate: '',
      lastResult: null,
      balance: null,
      history: [],
    })
    await this.store.save()
    this.logger.info?.(`[agentrouter] 账号池新增账号「${username}」（id=${id}）`)
    return { added: true, id, username }
  }

  /**
   * 保存账号密码。
   *
   * `id` 指定时编辑该账号；否则沿用旧版语义：编辑当前账号（一个账号都没有时
   * 新建第一个）。密码留空表示「只改用户名」：面板不回显已存密码，不能把空串
   * 当成新密码写进去。
   * @param {{ id?: unknown, username?: unknown, password?: unknown }} params - 表单值。
   * @returns {Promise<{ saved: true, id: string, username: string }>}
   */
  async saveAccount(params) {
    const username = typeof params?.username === 'string' ? params.username.trim() : ''
    if (username === '') throw new Error('请填写 AgentRouter 用户名')
    const credentials = this.credentials()
    if (credentials === undefined) throw new Error('当前组合没有凭据服务，无法保存账号')
    const rawId = typeof params?.id === 'string' && params.id !== '' ? params.id : undefined
    const target = rawId !== undefined ? this.store.findAccount(rawId) : this.store.activeAccount()
    if (rawId !== undefined && target === undefined) throw new Error('要修改的账号不存在，可能已经被删除了，请刷新面板')
    if (target === undefined) return this.addAccount(params)
    const password = typeof params?.password === 'string' ? params.password : ''
    const saved = await this.readAccountPayload(target.id)
    const nextPassword = password !== '' ? password : saved?.password
    if (nextPassword === undefined) throw new Error('请填写 AgentRouter 密码')
    this.assertUniqueUsername(username, target.id)
    await credentials.modifyRecord(this.recordKeyOf(target.id), async () => ({
      kind: 'grant',
      payload: { username, password: nextPassword },
    }))
    target.username = username
    await this.store.save()
    return { saved: true, id: target.id, username }
  }

  /**
   * 删除一个账号的凭据与池中元数据。
   * @param {{ id?: unknown }} [params] - 省略时删当前账号。
   * @returns {Promise<{ cleared: true, activeAccountId: string | null }>}
   */
  async clearAccount(params = {}) {
    const id = typeof params?.id === 'string' && params.id !== '' ? params.id : this.store.activeAccount()?.id
    if (id === undefined) return { cleared: true, activeAccountId: null }
    const credentials = this.credentials()
    if (credentials !== undefined) {
      await credentials.deleteRecord(this.recordKeyOf(id))
      // 账号自己的模型 Key 也要一起删：否则同 id 不可能复用，但凭据页会留下孤儿。
      await credentials.unset(this.keyRefOf(id)).catch(() => {})
    }
    this.store.removeAccountMeta(id)
    this.sessions.delete(id)
    if (this.store.state.apiKeyAccountId === id) this.store.state.apiKeyAccountId = undefined
    // 固定取值选中的账号被删了：回落到 manual（当前账号），并清掉悬空的固定选择。
    if (this.store.state.settings?.keyStrategy === 'fixed' && this.store.state.settings.keyAccountId === id) {
      this.store.state.settings.keyStrategy = 'manual'
      delete this.store.state.settings.keyAccountId
    }
    await this.store.save()
    return { cleared: true, activeAccountId: this.store.state.activeAccountId || null }
  }

  /** 切换「当前账号」：余额、签到、模型状态以它为准；manual 取值也用它。 */
  async setActiveAccount(params) {
    const id = typeof params?.id === 'string' ? params.id : ''
    if (this.store.findAccount(id) === undefined) throw new Error('要切换的账号不存在，请刷新面板')
    this.store.state.activeAccountId = id
    await this.store.save()
    // 顶层的 keySync 提示也要跟着切到新账号自己的那条。
    this.keySync = this.keySyncByAccount.get(id)
    return { activeAccountId: id }
  }

  /**
   * 调整账号池顺序。
   *
   * 顺序本身就是持久化数据：界面展示、轮询取值与批量操作都按这个数组来。
   * 必须提交账号池的完整排列，避免两个人同时改顺序时悄悄丢掉/重复账号。
   * 顺序一变，轮询游标回退到 0，下一次模型请求从新顺序的第一个有 Key 账号开始。
   * @param {{ ids?: unknown }} [params] - 按新顺序排列的账号 id。
   * @returns {Promise<{ ids: string[] }>}
   */
  async reorderAccounts(params = {}) {
    if (!Array.isArray(params?.ids) || params.ids.some(id => typeof id !== 'string')) {
      throw new Error('账号顺序格式不正确')
    }
    const ids = params.ids
    const accounts = this.store.state.accounts
    const byId = new Map(accounts.map(account => [account.id, account]))
    if (ids.length !== accounts.length || new Set(ids).size !== ids.length || ids.some(id => !byId.has(id))) {
      throw new Error('账号顺序与当前账号池不一致，请刷新后重试')
    }
    this.store.state.accounts = ids.map(id => byId.get(id))
    this.roundRobinCursor = 0
    await this.store.save()
    return { ids: [...ids] }
  }

  /** 开/关某个账号的「参与自动签到」。 */
  async setAccountEnabled(params) {
    const id = typeof params?.id === 'string' ? params.id : ''
    const account = this.store.findAccount(id)
    if (account === undefined) throw new Error('账号不存在，请刷新面板')
    account.enabled = params?.enabled === true
    await this.store.save()
    return { id, enabled: account.enabled }
  }

  /**
   * 读取某个账号的 API Key。
   * 模型请求用的 Key 只来自账号池，旧的全局 `apiKeyRef` 仅用于升级迁移。
   * @param {string} [accountId] - 账号 id；省略时取「当前账号」。
   * @returns {Promise<string | undefined>}
   */
  async readApiKey(accountId) {
    const credentials = this.credentials()
    if (credentials === undefined) return undefined
    const id = accountId ?? this.store.state.activeAccountId
    if (id === '' || this.store.findAccount(id) === undefined) return undefined
    const resolved = await credentials.resolve(this.keyRefOf(id))
    const value = resolved?.value
    return typeof value === 'string' && value !== '' ? value : undefined
  }

  /**
   * 归一化后的 Key 取值设置。
   * fixed 指向的账号被删除时回落到 manual（当前账号），避免整个模型请求因为
   * 一个悬空引用永久失败；面板会拿到 `fallback` 提示用户重新选择。
   * @returns {{ strategy: 'manual' | 'round-robin' | 'fixed', fixedAccountId: string | null, fallback: string | null }}
   */
  keyRoutingSettings() {
    const settings = this.effectiveSettings()
    const fallback = settings.keyStrategy === 'fixed' && this.store.findAccount(settings.keyAccountId) === undefined
      ? 'fixed-account-missing'
      : null
    const strategy = fallback === null ? settings.keyStrategy : DEFAULT_KEY_STRATEGY
    return {
      strategy,
      fixedAccountId: strategy === 'fixed' ? settings.keyAccountId : null,
      fallback,
    }
  }

  /**
   * 选出这次模型请求要用的账号与 Key。
   *
   * - manual：当前账号（「设为当前」就是手动切换 Key）。
   * - round-robin：按账号池顺序轮换「确实有 Key」的账号，每次调用前进一位。
   * - fixed：始终用设置里指定的账号，不受「当前账号」影响。
   *
   * @param {{ advance?: boolean }} [options] - advance=false 只预览，不推进轮询游标。
   * @returns {Promise<{ accountId: string, apiKey: string } | undefined>}
   */
  async selectModelKey(options = {}) {
    const { strategy, fixedAccountId } = this.keyRoutingSettings()
    const accounts = this.store.state.accounts
    if (strategy === 'round-robin') {
      const candidates = []
      for (const account of accounts) {
        const apiKey = await this.readApiKey(account.id)
        if (apiKey !== undefined) candidates.push({ accountId: account.id, apiKey })
      }
      if (candidates.length === 0) return undefined
      const index = this.roundRobinCursor % candidates.length
      const picked = candidates[index]
      if (options.advance === true) {
        this.roundRobinCursor = (index + 1) % candidates.length
        this.lastModelKeyAccountId = picked.accountId
      }
      return picked
    }
    const accountId = strategy === 'fixed' ? fixedAccountId ?? '' : this.store.state.activeAccountId
    if (accountId === '' || this.store.findAccount(accountId) === undefined) return undefined
    const apiKey = await this.readApiKey(accountId)
    if (apiKey === undefined) return undefined
    if (options.advance === true) this.lastModelKeyAccountId = accountId
    return { accountId, apiKey }
  }

  /**
   * 本机转发每次请求前调用：按取值方式拿 Key，轮询模式在这里推进游标。
   * @returns {Promise<string | undefined>}
   */
  async readModelApiKey() {
    const picked = await this.selectModelKey({ advance: true })
    return picked?.apiKey
  }

  /**
   * 保存某个账号的 API Key。
   * @param {{ apiKey?: unknown, accountId?: string }} params - 表单值；不传 accountId 时写当前账号。
   */
  async saveApiKey(params) {
    const apiKey = typeof params?.apiKey === 'string' ? params.apiKey.trim() : ''
    if (apiKey === '') throw new Error('请填写 API Key')
    const accountId = typeof params?.accountId === 'string' && params.accountId !== ''
      ? params.accountId
      : this.store.state.activeAccountId
    if (this.store.findAccount(accountId) === undefined) throw new Error('先添加并选择 AgentRouter 账号，再保存模型 Key')
    const credentials = this.credentials()
    if (credentials === undefined) throw new Error('当前组合没有凭据服务，无法保存 API Key')
    await credentials.set(this.keyRefOf(accountId), apiKey)
    // 手动填的 key 标成 manual：该账号登录后的自动同步不会覆盖它。
    await this.store.recordAccountApiKeyMeta(accountId, { source: 'manual', preview: maskKey(apiKey) })
    this.rememberKeySync(accountId, undefined)
    return { saved: true, accountId }
  }

  /**
   * 删除某个账号的 API Key；不传 accountId 时删当前账号。
   * @param {{ accountId?: string }} [params]
   */
  async clearApiKey(params = {}) {
    const credentials = this.credentials()
    const asked = typeof params?.accountId === 'string' && params.accountId !== '' ? params.accountId : undefined
    const accountId = asked ?? this.store.state.activeAccountId
    if (accountId !== '' && this.store.findAccount(accountId) === undefined) throw new Error('账号不存在，请刷新面板')
    if (accountId !== '') {
      if (credentials !== undefined) await credentials.unset(this.keyRefOf(accountId))
      await this.store.recordAccountApiKeyMeta(accountId, undefined)
      this.rememberKeySync(accountId, undefined)
      return { cleared: true, accountId }
    }
    return { cleared: true, accountId: null }
  }

  // ── 自动获取模型 Key ──────────────────────────────────────

  /**
   * 用已保存的账号登录站点，复用/创建一个专用令牌，并把它的 key 存成模型凭据。
   *
   * 用户不用再去站点「令牌」页复制粘贴：登录拿登录态（session cookie +
   * 用户 id）→ 查令牌列表 → 没有名为 `dsh-connect-agentrouter` 的令牌就建一个
   * → 回列表取完整 key。
   *
   * @param {{ login?: any, accountId?: string }} [options] - `login` 是已经完成的登录结果（签到流程里复用，省一次登录）。
   * @returns {Promise<{ ok: true, source: 'auto', preview: string, tokenName: string, created: boolean, message: string }>}
   */
  async acquireApiKey(options = {}) {
    const accountId = options?.accountId ?? this.store.state.activeAccountId
    if (this.keyInFlight.has(accountId)) return this.keyInFlight.get(accountId)
    const promise = this.runAcquireApiKey({ ...options, accountId }).finally(() => {
      this.keyInFlight.delete(accountId)
    })
    this.keyInFlight.set(accountId, promise)
    return promise
  }

  /**
   * `acquireApiKey` 的实际实现（并发去重在外层）。
   * @param {{ login?: any, accountId?: string }} options - 见 {@link acquireApiKey}。
   * @returns {Promise<any>}
   */
  async runAcquireApiKey(options) {
    const accountId = options?.accountId ?? this.store.state.activeAccountId
    const account = await this.readAccount(accountId)
    if (account === undefined) {
      throw new Error('先保存 AgentRouter 账号密码，插件才能自动获取模型 Key')
    }
    const login = options?.login ?? await loginAndCheckIn(this.config.baseUrl, account)
    // 这次登录顺手把会话留在内存里：读模型状态时可以直接复用，不必再登一次。
    this.rememberSession(login, account.id)
    // 本站登录给的是 session cookie，上游给的是 access token；两者至少有一个
    // 才能调用户态接口。都没有说明站点结构变了，直接给可操作提示而不是硬失败。
    const cookie = typeof login?.session?.cookie === 'string' ? login.session.cookie : ''
    const accessToken = typeof login?.accessToken === 'string' ? login.accessToken : ''
    if (cookie === '' && accessToken === '') {
      throw new Error('站点没有下发登录会话（session cookie），插件无法自动获取模型 Key；可在下方手动粘贴一个 Key')
    }
    const acquired = await acquireSiteTokenKey(this.config.baseUrl, {
      cookie,
      accessToken,
      userId: login.user?.id ?? null,
      tokenName: this.config.autoTokenName,
    })
    const credentials = this.credentials()
    if (credentials === undefined) throw new Error('当前组合没有凭据服务，无法保存模型 Key')
    await credentials.set(this.keyRefOf(account.id), acquired.key)
    await this.store.recordAccountApiKeyMeta(account.id, {
      source: 'auto',
      preview: maskKey(acquired.key),
      tokenName: acquired.tokenName,
      tokenId: acquired.tokenId ?? undefined,
    })
    const sync = {
      ok: true,
      source: 'auto',
      preview: maskKey(acquired.key),
      tokenName: acquired.tokenName,
      created: acquired.created,
      message: acquired.created
        ? `已在站点创建专用令牌「${acquired.tokenName}」并保存为模型 Key`
        : `已复用站点上的令牌「${acquired.tokenName}」并保存为模型 Key`,
    }
    this.rememberKeySync(account.id, sync)
    this.logger.info?.(`[agentrouter] ${sync.message}（${sync.preview}）`)
    return sync
  }

  /**
   * 登录成功后同步模型 Key。
   *
   * 规则：
   * 每个账号各有一把 key、各记各的来源：
   * - 该账号手动填的 key（`manual` 或来源未知的老数据）一律不动，只回报状态；
   * - 该账号自动获取的 key 先探活，能用就用，失效了才重新建——
   *   避免每次签到都往站点上堆令牌。
   *
   * @param {any} login - 已完成的登录结果。
   * @param {string} [accountId] - 这次登录的是哪个账号（默认当前账号）。
   * @returns {Promise<any>} 同步结果（不含 key）。
   */
  async syncApiKeyAfterLogin(login, accountId = this.store.state.activeAccountId) {
    const account = this.store.findAccount(accountId)
    if (account === undefined) return this.acquireApiKey({ login, accountId })
    const existing = await this.readApiKey(accountId)
    const source = account.apiKey?.source
    if (existing !== undefined) {
      if (source !== 'auto') {
        const sync = {
          ok: true,
          skipped: true,
          source: 'manual',
          preview: maskKey(existing),
          message: '模型 Key 是手动配置的，自动同步不会覆盖它',
        }
        this.rememberKeySync(accountId, sync)
        return sync
      }
      const probe = await probeApiKey(this.config.baseUrl, existing, this.probeUserAgent())
      if (probe.ok) {
        const sync = {
          ok: true,
          skipped: true,
          source: 'auto',
          preview: maskKey(existing),
          tokenName: account.apiKey?.tokenName ?? null,
          message: '自动获取的模型 Key 仍然可用',
        }
        this.rememberKeySync(accountId, sync)
        return sync
      }
      this.logger.warn?.(`[agentrouter] 自动获取的模型 Key 已失效（${probe.message}），重新获取一把`)
    }
    return this.acquireApiKey({ login, accountId })
  }

  // ── 模型目录 ──────────────────────────────────────────────

  /**
   * 拉取站点模型目录并缓存。
   * @param {{ silent?: boolean }} [options] - `silent` 时失败不抛错。
   * @returns {Promise<{ models: Array<{ id: string, ratio: number, completionRatio: number }> }>}
   */
  async refreshModels(options = {}) {
    try {
      const pricing = await fetchPricing(this.config.baseUrl)
      this.pricing = pricing
      const items = pricing.map(item => ({
        id: item.id,
        ratio: item.ratio,
        completionRatio: item.completionRatio,
      }))
      await this.store.recordModels(items)
      if (this.providerRegistration !== undefined) {
        try {
          this.providerRegistration.replace(this.buildProfile())
        } catch (error) {
          this.logger.warn?.(`[agentrouter] 更新供应商模型失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return { models: items }
    } catch (error) {
      if (options.silent === true) return { models: this.store.state.models?.items ?? [] }
      throw error
    }
  }

  /**
   * 由站点目录构造 pi-ai 的 provider profile。
   *
   * `api: 'openai-completions'` 是 pi-ai 的 OpenAI 兼容协议；站点 `/v1` 就是
   * OpenAI 兼容面，`deepseek-v4.1-flash` 与 gemini 系列都支持 openai 端点类型。
   * @returns {any} PiAiProviderProfile。
   */
  buildProfile() {
    const source = this.pricing.length > 0
      ? this.pricing.map(item => item.id)
      : (this.store.state.models?.items ?? []).map(item => item.id)
    const ids = source.length > 0 ? source : this.config.fallbackModels

    const models = ids.map((id) => ({
      id,
      name: id,
      contextWindow: this.config.defaultContextWindow,
      maxTokens: this.config.defaultMaxTokens,
      // 站点走 OpenAI 兼容面，按标准 reasoning_effort 字段传思考等级。
      // 每个模型都声明可选等级，DSH 的模型选择器才会出现「思考等级」选项。
      reasoningEfforts: { ...REASONING_EFFORTS },
    }))
    const profile = {
      displayName: this.config.displayName,
      api: 'openai-completions',
      // 始终指向本机回环转发：模型 Key 由转发层按账号池策略注入，DSH 不再
      // 持有一份独立的模型 Key 引用。UA 选 deepseek-harness 时也走转发，
      // 只是把 DSH 发来的 User-Agent 原样透传给站点。
      baseURL: this.proxy?.baseURL,
      // pi-ai（DSH 内置）在出请求前就断言鉴权：options.apiKey 为空且请求头里
      // 没有 authorization 时直接抛「No API key for provider: …」，请求根本到
      // 不了回环转发层。本插件的模型 Key 刻意不进 profile（由转发层按账号池
      // 逐请求注入），所以这里放一个占位 authorization 头让断言放行；转发层
      // 会在转发前丢弃它并用当前取到的 Key 重写（见 lib/proxy.js 的
      // forwardHeaders）。OpenAI SDK 见到请求已有 authorization 头时也不会再
      // 用占位 apiKey 生成 Bearer，占位值因此永远不会到达站点。
      headers: { authorization: 'Bearer dsh-connect-agentrouter-loopback' },
      defaultContextWindow: this.config.defaultContextWindow,
      defaultMaxTokens: this.config.defaultMaxTokens,
      defaultInput: ['text', 'image'],
      compat: { supportsReasoningEffort: true },
      models,
    }
    if (REASONING_EFFORTS[this.config.reasoningEffort] !== undefined) {
      profile.reasoning = this.config.reasoningEffort
    }
    return profile
  }

  /** 注册（或跳过）模型供应商。 */
  async startProvider() {
    if (this.config.enableProvider !== true) return
    const piAiProviders = this.ctx.get?.('piAiProviders')
    if (piAiProviders === undefined) {
      this.providerFailure = '当前 DSH 组合没有 piAiProviders 服务'
      this.logger.info?.('[agentrouter] 当前组合没有 piAiProviders，只提供每日签到')
      return
    }
    try {
      const userAgent = resolveUserAgent(this.config)
      // 先起转发端点：profile 的 baseURL 要用它的端口。
      this.proxy = new LoopbackProxy({
        baseUrl: this.config.baseUrl,
        userAgent,
        // 每次模型请求在这里按 manual / round-robin / fixed 从账号池选一把 Key。
        getApiKey: () => this.readModelApiKey(),
        // 站点侧 429/5xx 很常见，转发层自己重试几次，别把偶发失败甩给模型层。
        retries: this.config.retries,
        retryBaseMs: this.config.retryBaseMs,
        retryMaxDelayMs: this.config.retryMaxDelayMs,
        logger: this.logger,
      })
      await this.proxy.start()
      this.providerRegistration = piAiProviders.register(this.config.providerId, this.buildProfile())
      this.providerFailure = undefined
      this.logger.info?.(
        `[agentrouter] 已注册模型供应商 ${this.config.providerId} → ${this.proxy.baseURL}（UA: ${userAgent ?? 'DSH 自身'}）`,
      )
    } catch (error) {
      // 记下原因给面板显示：用户看到「注册失败」时需要知道下一步做什么。
      this.providerFailure = error instanceof Error ? error.message : String(error)
      await this.proxy?.stop()
      this.proxy = undefined
      this.providerRegistration = undefined
      throw error
    }
  }

  /** 撤销供应商注册并关掉回环转发（模型供应商开关 / 重启共用）。 */
  async stopProvider() {
    try {
      this.providerRegistration?.()
    } catch {
      // 撤销失败不影响后续重启
    }
    this.providerRegistration = undefined
    await this.proxy?.stop()
    this.proxy = undefined
  }

  /**
   * 改了 UA 预设后重建供应商：回环转发的 UA 在构造时定死，
   * 必须重建转发端点并重新注册 profile 才能让新 UA 生效。
   */
  async restartProvider() {
    await this.stopProvider()
    if (this.config.enableProvider !== true) return
    await this.startProvider().catch((error) => {
      this.logger.warn?.(`[agentrouter] 重启模型供应商失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }

  // ── 签到 ──────────────────────────────────────────────────

  /**
   * 执行一次签到（登录）。
   *
   * @param {{ trigger?: 'schedule' | 'manual', accountId?: string }} [options] - 触发来源与目标账号。
   * @returns {Promise<any>} 签到结果，字段见 {@link StateStore}。
   */
  async checkIn(options = {}) {
    const accountId = options?.accountId ?? this.store.state.activeAccountId
    // 同一个账号同一时刻只允许一次签到：手动点击与定时任务撞上时共用同一个 Promise。
    // 不同账号可以并行，批量签到时不会互相等。
    if (this.inFlight.has(accountId)) return this.inFlight.get(accountId)
    const promise = this.runCheckIn({ ...options, accountId }).finally(() => {
      this.inFlight.delete(accountId)
    })
    this.inFlight.set(accountId, promise)
    return promise
  }

  /**
   * 真正执行签到。
   * @param {{ trigger?: 'schedule' | 'manual', accountId?: string }} options - 触发来源。
   * @returns {Promise<any>}
   */
  async runCheckIn(options) {
    const now = new Date()
    const date = localDateKey(now, this.config.timeZone)
    const accountId = options?.accountId ?? this.store.state.activeAccountId
    const account = await this.readAccount(accountId)
    if (account === undefined) {
      const result = {
        at: now.toISOString(),
        date,
        accountId,
        ok: false,
        code: 'NO_ACCOUNT',
        message: '还没有配置 AgentRouter 账号密码，无法签到',
        trigger: options.trigger ?? 'schedule',
      }
      await this.store.recordAttempt(result, accountId)
      return result
    }

    // 签到前先记下余额，用于「站点没给 checked_in 标记」时用余额变化兜底判断。
    // 只有上一次也读到了真实余额才可比：旧快照没有 `unknown` 字段（那时记的是登录
    // 接口的脱敏 0），拿它跟真实余额比会凭空得出「额度已到账」。
    const previous = this.store.findAccount(accountId)?.balance
    const beforeComparable = previous?.unknown === false && typeof previous.quota === 'number'
    const before = beforeComparable ? previous.quota : undefined

    let login
    try {
      login = await loginAndCheckIn(this.config.baseUrl, account)
    } catch (error) {
      const site = error instanceof SiteError ? error : undefined
      const result = {
        at: new Date().toISOString(),
        date,
        accountId,
        ok: false,
        code: site?.code ?? 'SITE_ERROR',
        message: error instanceof Error ? error.message : String(error),
        detail: site?.detail,
        trigger: options.trigger ?? 'schedule',
      }
      await this.store.recordAttempt(result, accountId)
      return result
    }

    // 登录得到的会话只在内存里：后面读模型状态要用它，绝不能落盘。
    this.rememberSession(login, accountId)

    const quotaPerUnit = this.status?.quotaPerUnit ?? 500000
    // 只有从 `/api/user/self` 读到的余额才算数：登录响应的 quota 在本站是脱敏值
    // （实测账号有 2060 条消费日志、累计消耗 9277 万 quota，登录却返回 0）。
    // 读不到就记「未知」，面板显示「—」，不要拿 0 冒充真实余额。
    const quotaKnown = login.user.quotaKnown === true
    const balance = {
      quota: quotaKnown ? login.user.quota : null,
      balance: quotaKnown ? login.user.quota / quotaPerUnit : null,
      usedQuota: quotaKnown ? login.user.usedQuota : null,
      unknown: !quotaKnown,
      currency: 'USD',
      group: login.user.group,
      username: login.user.username,
      displayName: login.user.displayName,
      quotaPerUnit,
      at: new Date().toISOString(),
    }
    await this.store.recordBalance(balance, accountId)

    // 判定「这次动作」和「额度是否到账」——这两件事必须分开：
    // `ok` 只表示登录这个动作成功（网络、凭据都通了），
    // `credited` 才表示额度确实到账。
    // 混成一个字段会让「今天已经签过」被渲染成红色失败，也会让「登录成功但
    // 站点没给签到标记、余额也没涨」被渲染成绿色成功——两种都会让用户失去信任。
    const checkedIn = login.checkedIn
    const increased = quotaKnown && beforeComparable && login.user.quota > before
    const ok = true
    const credited = checkedIn === true || (checkedIn === null && increased)
    // 站点明确说今天签过了（不是失败，是不需要再签）。
    const alreadyCheckedIn = checkedIn === false

    let message
    if (checkedIn === true) {
      // 站点把「今天已签过」和「这次刚发放额度」都置成 checked_in:true，
      // 只有余额确实涨了才敢说「额度已到账」，否则用户会看到「已到账」+ 余额没变。
      message = increased
        ? '签到成功，额度已到账'
        : typeof before === 'number'
          ? '今天已经签过（站点登录即签到），额度没有增加'
          : '签到成功（站点登录即签到）'
    } else if (checkedIn === false) {
      message = '今天已经签过了，站点不会重复发放额度'
    } else if (increased) {
      message = '登录成功，额度已增加（站点未返回签到标记，按余额变化判定）'
    } else if (!quotaKnown) {
      // 余额读不到时不能断言「余额没变化」，否则用户会觉得插件在瞎猜。
      message = '登录成功，但站点没返回签到标记，也读不到真实余额；可能今天已经签过'
    } else {
      message = '登录成功，但站点没有返回签到标记，额度也没增加；可能今天已经签过'
    }

    const result = {
      at: new Date().toISOString(),
      date,
      accountId,
      ok,
      credited,
      alreadyCheckedIn,
      // 没有 code：登录是成功的。是否到账看 credited，前端不该据此显示错误。
      message,
      checkedIn,
      checkedInSource: login.checkedInSource,
      balance: balance.balance,
      quota: quotaKnown ? login.user.quota : null,
      group: login.user.group,
      username: login.user.username,
      trigger: options.trigger ?? 'schedule',
    }

    // 登录已经成功，顺手把模型 Key 准备好：用户不用再去站点令牌页手贴。
    // 失败不影响签到结论（额度已经到账），只把原因带给面板。
    try {
      result.apiKey = await this.syncApiKeyAfterLogin(login, accountId)
    } catch (error) {
      result.apiKey = {
        ok: false,
        code: error instanceof SiteError ? error.code : 'KEY_SYNC_FAILED',
        message: error instanceof Error ? error.message : String(error),
      }
      // 失败也写成最近一次同步结论：面板据此在「模型 Key」区给出可操作提示，
      // 而不是只把原因塞进签到历史里让用户自己翻。
      this.rememberKeySync(accountId, result.apiKey)
      this.logger.warn?.(`[agentrouter] 自动获取模型 Key 失败：${result.apiKey.message}`)
    }

    // 会话还热着，顺手把站点「模型状态」也刷一次：面板打开时就有数据可看，
    // 用户不用为了看状态再点一次刷新。失败不影响签到结论（额度已经到账），
    // 面板继续显示上一次的快照即可。
    try {
      const session = this.sessions.get(accountId)
      if (session !== undefined) await this.captureModelStatus(session)
    } catch (error) {
      this.logger.warn?.(`[agentrouter] 读取模型状态失败：${error instanceof Error ? error.message : String(error)}`)
    }

    await this.store.recordAttempt(result, accountId)
    return result
  }

  /**
   * 是否该在这个 tick 里尝试签到。
   * @param {Date} now - 当前时刻。
   * @param {string} [accountId] - 账号 id；省略时看当前账号。
   * @returns {boolean}
   */
  shouldAttempt(now, accountId = this.store.state.activeAccountId) {
    // 用户主动暂停了自动签到：不自动尝试，但手动「立即签到」仍然可用。
    if (this.config.enableCheckIn === false) return false
    const account = this.store.findAccount(accountId)
    // 没勾「参与自动签到」的账号不自动尝试；手动按钮不受影响。
    if (account === undefined || account.enabled === false) return false
    const date = localDateKey(now, this.config.timeZone)
    if (account.lastSuccessDate === date) return false
    const last = account.lastResult
    if (last === null || last?.date !== date) return true
    // 今天已经试过但失败了：按重试间隔判断。
    const lastAt = typeof last.at === 'string' ? Date.parse(last.at) : Number.NaN
    if (!Number.isFinite(lastAt)) return true
    return now.getTime() - lastAt >= this.config.retryMinutes * 60_000
  }

  /** 排下一轮调度。每次 tick 只在「今天还没成功」时才真正发请求。 */
  schedule() {
    if (this.timer !== undefined) clearTimeout(this.timer)
    const tick = async () => {
      this.timer = undefined
      try {
        const now = new Date()
        // 逐个账号判断：某个账号今天签过了就跳过它，不影响别的账号。
        for (const account of this.store.state.accounts) {
          if (account.enabled === false) continue
          if (!this.shouldAttempt(now, account.id)) continue
          try {
            await this.checkIn({ trigger: 'schedule', accountId: account.id })
          } catch (error) {
            // 单个账号失败不能中断整轮：后面还有别的账号要签。
            this.logger.warn?.(`[agentrouter] 定时签到「${account.username}」失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      } catch (error) {
        this.logger.warn?.(`[agentrouter] 定时签到失败：${error instanceof Error ? error.message : String(error)}`)
      }
      this.schedule()
    }
    const delay = this.started ? this.config.tickMinutes * 60_000 : FIRST_TICK_DELAY_MS
    this.started = true
    this.timer = setTimeout(() => {
      tick().catch(() => {})
    }, delay)
    // 定时器不该阻止进程退出。
    this.timer.unref?.()
  }

  /**
   * 开关自动签到。关掉后不再自动尝试，但手动「立即签到」仍然可用——
   * 否则用户临时想补一次都没办法。
   * @param {{ enabled?: unknown }} params - `enabled` 为新状态。
   */
  async setCheckInEnabled(params) {
    const enabled = params?.enabled === true
    this.config.enableCheckIn = enabled
    this.store.state.checkInEnabled = enabled
    await this.store.save()
    return { enabled }
  }

  /**
   * 手动签到当前账号（或 `params.accountId` 指定的账号）。
   * @param {{ accountId?: string }} [params] - 目标账号。
   */
  async checkInNow(params = {}) {
    const accountId = typeof params?.accountId === 'string' && params.accountId !== ''
      ? params.accountId
      : this.store.state.activeAccountId
    const result = await this.checkIn({ trigger: 'manual', accountId })
    return { result, state: await this.state() }
  }

  /**
   * 批量签到：挨个登录所有「参与自动签到」的账号。
   *
   * 单个账号失败只记进结果，不中断其它账号——批量操作最怕第一个账号密码
   * 过期就整批停下。
   * @returns {Promise<{ results: any[], state: any }>}
   */
  async checkInAll() {
    const accounts = this.store.state.accounts.filter(account => account.enabled !== false)
    const results = []
    for (const account of accounts) {
      try {
        results.push(await this.checkIn({ trigger: 'manual', accountId: account.id }))
      } catch (error) {
        results.push({
          at: new Date().toISOString(),
          accountId: account.id,
          ok: false,
          code: error instanceof SiteError ? error.code : 'SITE_ERROR',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { results, state: await this.state() }
  }

  // ── 余额刷新 ──────────────────────────────────────────────

  /**
   * 刷新余额。
   *
   * 调度在前端：面板打开时立即刷一次、之后按设置间隔刷新，离开面板即停，
   * Host 不额外起「每 3 分钟」的定时器。没有新鲜登录态时会登录一次——本站
   * 登录即签到，所以这次登录的结论也会照常记进该账号的签到记录。
   *
   * @param {{ accountId?: string, all?: boolean }} [params] - 目标账号 / 是否批量。
   * @returns {Promise<any>}
   */
  async refreshBalance(params = {}) {
    const target = typeof params?.accountId === 'string' && params.accountId !== ''
      ? this.store.findAccount(params.accountId)
      : this.store.activeAccount()
    const accounts = params?.all === true
      ? this.store.state.accounts.filter(account => account.enabled !== false)
      : (target === undefined ? [] : [target])
    if (accounts.length === 0) {
      const error = new Error('还没有配置 AgentRouter 账号，先在账号池里添加一个')
      error.code = 'NO_ACCOUNT'
      throw error
    }
    const results = []
    for (const account of accounts) results.push(await this.refreshAccountBalance(account))
    return params?.all === true
      ? { results, state: await this.state() }
      : { ...results[0], state: await this.state() }
  }

  /**
   * 单个账号的余额刷新（同账号并发去重）。
   * @param {any} account - 账号池条目。
   * @returns {Promise<any>}
   */
  async refreshAccountBalance(account) {
    if (this.balanceInFlight.has(account.id)) return this.balanceInFlight.get(account.id)
    const promise = this.runRefreshAccountBalance(account).finally(() => {
      this.balanceInFlight.delete(account.id)
    })
    this.balanceInFlight.set(account.id, promise)
    return promise
  }

  /**
   * `refreshAccountBalance` 的实际实现。
   * @param {any} account - 账号池条目。
   * @returns {Promise<any>}
   */
  async runRefreshAccountBalance(account) {
    const session = this.freshSession(account.id)
    if (session === undefined) {
      // 没有新鲜登录态：走一次完整签到（登录即签到），顺手把余额读回来。
      const result = await this.checkIn({ trigger: 'manual', accountId: account.id })
      if (result?.ok === false) {
        return {
          ok: false,
          accountId: account.id,
          code: result.code ?? 'SITE_ERROR',
          message: result.message ?? '刷新余额失败',
          at: new Date().toISOString(),
        }
      }
      const latest = this.store.findAccount(account.id)
      return {
        ok: true,
        accountId: account.id,
        balance: latest?.balance ?? null,
        at: latest?.balance?.at ?? new Date().toISOString(),
        viaLogin: true,
      }
    }
    try {
      const self = await fetchSelf(this.config.baseUrl, session)
      const user = self?.user ?? self ?? {}
      const quotaPerUnit = this.status?.quotaPerUnit ?? 500000
      const quota = Number(user.quota)
      const quotaKnown = Number.isFinite(quota)
      const balance = {
        quota: quotaKnown ? quota : null,
        balance: quotaKnown ? quota / quotaPerUnit : null,
        usedQuota: Number.isFinite(Number(user.used_quota)) ? Number(user.used_quota) : null,
        unknown: !quotaKnown,
        currency: 'USD',
        group: typeof user.group === 'string' ? user.group : '',
        username: typeof user.username === 'string' ? user.username : account.username,
        displayName: typeof user.display_name === 'string' ? user.display_name : '',
        quotaPerUnit,
        at: new Date().toISOString(),
      }
      await this.store.recordBalance(balance, account.id)
      return { ok: true, accountId: account.id, balance, at: balance.at }
    } catch (error) {
      if (error instanceof SiteError && error.code === 'ACCESS_TOKEN_INVALID') {
        // 会话过期：清掉之后按「没有登录态」重来一次（会重新登录）。
        this.sessions.delete(account.id)
        return this.runRefreshAccountBalance(account)
      }
      return {
        ok: false,
        accountId: account.id,
        code: error instanceof SiteError ? error.code : 'SITE_ERROR',
        message: error instanceof Error ? error.message : String(error),
        at: new Date().toISOString(),
      }
    }
  }

  // ── 刷新节奏设置 ──────────────────────────────────────────

  /** 生效中的刷新节奏：面板改过的值优先，其次配置文件默认值。 */
  effectiveSettings() {
    const saved = this.store.state.settings ?? {}
    const savedUa = saved.userAgent
    const savedUaValid = typeof savedUa === 'string' && (savedUa === 'custom' || findUserAgentPreset(savedUa) !== undefined)
    return {
      baseUrl: normalizeBaseUrl(saved.baseUrl) ?? this.config.baseUrl,
      balanceRefreshMinutes: normalizeSetting('balanceRefreshMinutes', saved.balanceRefreshMinutes, this.config.balanceRefreshMinutes),
      modelRefreshMinutes: normalizeSetting('modelRefreshMinutes', saved.modelRefreshMinutes, this.config.modelRefreshMinutes),
      userAgent: savedUaValid ? savedUa : this.config.userAgent,
      customUserAgent: typeof saved.customUserAgent === 'string' ? saved.customUserAgent : this.config.customUserAgent,
      reasoningEffort: typeof saved.reasoningEffort === 'string' && REASONING_EFFORT_LEVELS.includes(saved.reasoningEffort)
        ? saved.reasoningEffort
        : this.config.reasoningEffort,
      contextWindow: normalizeSetting('contextWindow', saved.contextWindow, this.config.defaultContextWindow),
      retries: normalizeSetting('retries', saved.retries, this.config.retries),
      keyStrategy: KEY_STRATEGIES.includes(saved.keyStrategy) ? saved.keyStrategy : DEFAULT_KEY_STRATEGY,
      keyAccountId: typeof saved.keyAccountId === 'string' ? saved.keyAccountId : '',
    }
  }

  /**
   * 保存站点地址、刷新节奏、UA 预设、默认思考等级、上下文窗口、失败自动重试次数与模型 Key 取值方式。
   * @param {{ baseUrl?: unknown, balanceRefreshMinutes?: unknown, modelRefreshMinutes?: unknown, userAgent?: unknown, customUserAgent?: unknown, reasoningEffort?: unknown, contextWindow?: unknown, retries?: unknown, keyStrategy?: unknown, keyAccountId?: unknown }} params - 新值。
   * @returns {Promise<{ settings: object }>}
   */
  async saveSettings(params = {}) {
    const changes = {}
    if (params?.baseUrl !== undefined) {
      const baseUrl = normalizeBaseUrl(params.baseUrl)
      if (baseUrl === undefined) {
        throw new Error('站点地址需要是 http(s) 根地址，不能带账号密码、查询参数或 # 片段（例如 https://agentrouter.org）')
      }
      changes.baseUrl = baseUrl
    }
    for (const name of Object.keys(SETTING_LIMITS)) {
      const value = params?.[name]
      if (value === undefined || value === null) continue
      const num = Number(value)
      const limit = SETTING_LIMITS[name]
      if (!Number.isFinite(num) || Math.floor(num) !== num || num < limit.min || num > limit.max) {
        throw new Error(`${SETTING_LABELS[name]}需要是 ${limit.min}–${limit.max} 之间的整数`)
      }
      changes[name] = num
    }
    if (params?.userAgent !== undefined) {
      const id = params.userAgent
      if (typeof id !== 'string' || (id !== 'custom' && findUserAgentPreset(id) === undefined)) {
        throw new Error('未知的客户端 User-Agent 预设')
      }
      changes.userAgent = id
      if (id === 'custom') {
        const custom = typeof params.customUserAgent === 'string' ? params.customUserAgent.trim() : this.config.customUserAgent
        if (custom === '' || /[\r\n]/.test(custom) || custom.length > 256) {
          throw new Error('自定义 User-Agent 需要是 1–256 个字符，且不能包含换行')
        }
        changes.customUserAgent = custom
      }
    }
    if (params?.reasoningEffort !== undefined) {
      if (typeof params.reasoningEffort !== 'string' || !REASONING_EFFORT_LEVELS.includes(params.reasoningEffort)) {
        throw new Error('无效的思考等级')
      }
      changes.reasoningEffort = params.reasoningEffort
    }
    if (params?.keyStrategy !== undefined) {
      if (typeof params.keyStrategy !== 'string' || !KEY_STRATEGIES.includes(params.keyStrategy)) {
        throw new Error('未知的模型 Key 取值方式')
      }
      changes.keyStrategy = params.keyStrategy
    }
    if (params?.keyAccountId !== undefined) {
      const accountId = typeof params.keyAccountId === 'string' ? params.keyAccountId : ''
      if (accountId !== '' && this.store.findAccount(accountId) === undefined) {
        throw new Error('固定账号不存在，请刷新账号池后重新选择')
      }
      changes.keyAccountId = accountId
    }
    // 显式设置固定取值（或换固定账号）时，必须有一个真实存在的账号。
    // 注意用「保存后的策略」判断：从 fixed 切回 manual / round-robin 时即使带上
    // 空的 keyAccountId 也不应被当成仍在使用固定取值。只保存刷新间隔、UA 等
    // 其它设置时不重新校验：若固定账号被外部改动成悬空，读取时已按 manual
    // 回落并给出提示，不能因此把整个设置页的保存卡死。
    const targetStrategy = changes.keyStrategy ?? this.effectiveSettings().keyStrategy
    const routingChanged = changes.keyStrategy !== undefined || changes.keyAccountId !== undefined
    if (targetStrategy === 'fixed' && routingChanged) {
      const accountId = changes.keyAccountId ?? this.effectiveSettings().keyAccountId
      if (accountId === '' || this.store.findAccount(accountId) === undefined) {
        throw new Error('固定取值需要先选择一个账号作为模型 Key 来源')
      }
    }
    if (Object.keys(changes).length === 0) throw new Error('没有要保存的设置')
    const uaChanged = (changes.userAgent !== undefined && changes.userAgent !== this.config.userAgent)
      || (changes.customUserAgent !== undefined && changes.customUserAgent !== this.config.customUserAgent)
    const reasoningChanged = changes.reasoningEffort !== undefined && changes.reasoningEffort !== this.config.reasoningEffort
    const contextWindowChanged = changes.contextWindow !== undefined && changes.contextWindow !== this.config.defaultContextWindow
    const baseUrlChanged = changes.baseUrl !== undefined && changes.baseUrl !== this.config.baseUrl
    this.store.state.settings = { ...this.store.state.settings, ...changes }
    // 配置对象同步一份：进程内其它地方读 config.* 也能拿到新值。
    if (changes.baseUrl !== undefined) this.config.baseUrl = changes.baseUrl
    if (changes.balanceRefreshMinutes !== undefined) {
      this.config.balanceRefreshMinutes = changes.balanceRefreshMinutes
    }
    if (changes.modelRefreshMinutes !== undefined) {
      this.config.modelRefreshMinutes = changes.modelRefreshMinutes
      this.scheduleModelRefresh()
    }
    if (changes.userAgent !== undefined) this.config.userAgent = changes.userAgent
    if (changes.customUserAgent !== undefined) this.config.customUserAgent = changes.customUserAgent
    if (changes.userAgent !== undefined || changes.customUserAgent !== undefined) {
      this.config.proxyUserAgent = resolveUserAgent(this.config) ?? ''
    }
    if (changes.reasoningEffort !== undefined) this.config.reasoningEffort = changes.reasoningEffort
    if (changes.contextWindow !== undefined) this.config.defaultContextWindow = changes.contextWindow
    if (changes.retries !== undefined) {
      this.config.retries = changes.retries
      // 转发端点每次请求都读 this.retries，直接改即可立即生效，无需重建供应商。
      if (this.proxy !== undefined) this.proxy.retries = changes.retries
    }
    await this.store.save()
    if (baseUrlChanged) {
      const siteWarnings = await this.switchSite()
      return { settings: this.effectiveSettings(), siteChanged: true, siteWarnings }
    }
    if (uaChanged) {
      // 回环代理的 UA 在构造时定死，换 UA 必须重建整条供应商。
      await this.restartProvider()
    } else if (reasoningChanged || contextWindowChanged) {
      // 默认思考等级或上下文窗口变了，profile 结构没换，replace 即可；
      // 下一次压缩检查会从新的 profile 读到 contextWindow。
      this.refreshProviderProfile()
    }
    return { settings: this.effectiveSettings() }
  }

  /**
   * 切换站点后的收尾：清掉属于旧站点的会话与缓存，再按新地址重建供应商。
   *
   * 账号、密码与模型 Key 都保留：用户可能只是在官方域名与镜像/自建站点之间切换。
   * 余额与历史也保留，新的登录/余额刷新会覆盖成新站点的读数。
   * @returns {Promise<string[]>} 新站点还有哪些内容没有拉取成功（给面板提示）。
   */
  async switchSite() {
    const warnings = []
    // 旧站的回环转发还在跑时不能先发新站请求：转发端点构造时已经绑定了旧地址。
    await this.stopProvider()
    this.status = null
    this.pricing = []
    this.modelStatus = undefined
    this.modelStatusNextAt = undefined
    this.providerFailure = undefined
    this.sessions.clear()
    this.lastModelKeyAccountId = undefined
    this.roundRobinCursor = 0
    this.store.state.modelStatus = null
    this.store.state.models = null
    await this.store.save()
    try {
      this.status = await fetchStatus(this.config.baseUrl)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warnings.push(`站点状态：${message}`)
      this.logger.warn?.(`[agentrouter] 切换站点后读取站点状态失败：${message}`)
    }
    try {
      await this.refreshModels()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warnings.push(`模型目录：${message}`)
      this.logger.warn?.(`[agentrouter] 切换站点后读取模型目录失败：${message}`)
    }
    await this.startProvider().catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      warnings.push(`模型供应商：${message}`)
      this.logger.warn?.(`[agentrouter] 切换站点后重启模型供应商失败：${message}`)
    })
    this.scheduleModelRefresh()
    this.scheduleModelStatus()
    return warnings
  }

  /**
   * 模型目录的后台刷新定时器。
   *
   * 和面板无关：面板没打开也照常刷，供应商列表不会停在几天前的目录。
   * 依据上一次成功刷新时间（`store.state.models.at`）排下一次，启动时已经
   * 刷过一次，所以第一次真正等待接近整个间隔。
   */
  scheduleModelRefresh() {
    if (this.modelTimer !== undefined) clearTimeout(this.modelTimer)
    const minutes = this.effectiveSettings().modelRefreshMinutes
    const intervalMs = minutes * 60_000
    const last = Date.parse(this.store.state.models?.at ?? '')
    // 最短等待不超过 5 分钟（并随更短的间隔一起缩小），既保留失败重试的节流，
    // 又让 1 分钟这种更细的刷新间隔真正生效。
    const floorMs = Math.min(5 * 60_000, intervalMs)
    const delay = Number.isFinite(last)
      ? Math.max(floorMs, last + intervalMs - Date.now())
      : intervalMs
    this.modelTimer = setTimeout(() => {
      this.modelTimer = undefined
      this.refreshModels({ silent: true }).finally(() => this.scheduleModelRefresh())
    }, Math.min(delay, 2 ** 31 - 1))
    // 定时器不该阻止进程退出。
    this.modelTimer.unref?.()
  }

  /**
   * 模型状态的后台刷新：固定每 5 分钟一次，和面板是否打开无关。
   * 每一轮结束后再排下一轮（不在请求还悬着时叠新定时器）。
   */
  scheduleModelStatus() {
    if (this.modelStatusTimer !== undefined) clearTimeout(this.modelStatusTimer)
    this.modelStatusNextAt = new Date(Date.now() + MODEL_STATUS_INTERVAL_MS).toISOString()
    this.modelStatusTimer = setTimeout(() => {
      this.modelStatusTimer = undefined
      this.tickModelStatus().finally(() => {
        if (this.modelStatusTimer === undefined) this.scheduleModelStatus()
      })
    }, MODEL_STATUS_INTERVAL_MS)
    this.modelStatusTimer.unref?.()
  }

  /** 到点刷一次模型状态：没有当前账号时跳过；失败只记日志，下一轮照常。 */
  async tickModelStatus() {
    if (this.store.activeAccount() === undefined) return
    try {
      await this.refreshModelStatus()
    } catch (error) {
      this.logger.warn?.(`[agentrouter] 自动刷新模型状态失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 用当前 API Key 探一次站点。 */
  async testApiKey(params) {
    const provided = typeof params?.apiKey === 'string' ? params.apiKey.trim() : ''
    const accountId = typeof params?.accountId === 'string' && params.accountId !== '' ? params.accountId : undefined
    const apiKey = provided !== '' ? provided : await this.readApiKey(accountId)
    if (apiKey === undefined) throw new Error('还没有填写 API Key')
    return probeApiKey(this.config.baseUrl, apiKey, this.probeUserAgent())
  }

  /**
   * 用账号池里的 Key 试一次 `/v1/models`，验证「草稿 UA」是否被站点放行。
   * 不会保存设置，也不会推进轮询游标；可以边改 UA 边点测试。
   * @param {{ userAgent?: unknown, customUserAgent?: unknown }} [params] - 表单里的草稿值。
   * @returns {Promise<any>} probeApiKey 的结果，外加实际测试的 userAgent 与所用账号。
   */
  async testSiteConfig(params = {}) {
    const saved = this.effectiveSettings()
    let presetId = saved.userAgent
    let customUserAgent = saved.customUserAgent
    if (params?.userAgent !== undefined) {
      if (typeof params.userAgent !== 'string' || (params.userAgent !== 'custom' && findUserAgentPreset(params.userAgent) === undefined)) {
        throw new Error('未知的客户端 User-Agent 预设')
      }
      presetId = params.userAgent
      if (presetId === 'custom') {
        const custom = typeof params.customUserAgent === 'string' ? params.customUserAgent.trim() : ''
        if (custom === '' || /[\r\n]/.test(custom) || custom.length > 256) {
          throw new Error('自定义 User-Agent 需要是 1–256 个字符，且不能包含换行')
        }
        customUserAgent = custom
      }
    }
    const userAgent = (presetId === 'custom' ? customUserAgent : findUserAgentPreset(presetId)?.userAgent) ?? DIRECT_PROBE_USER_AGENT

    // 优先按当前取值策略选（和真实模型请求一致）；manual 没 Key 时也借账号池里
    // 其它有 Key 的账号测 UA，因为这里只关心站点是否放行这个 UA。
    let picked = await this.selectModelKey({ advance: false })
    if (picked === undefined) {
      for (const account of this.store.state.accounts) {
        const apiKey = await this.readApiKey(account.id)
        if (apiKey !== undefined) {
          picked = { accountId: account.id, apiKey }
          break
        }
      }
    }
    if (picked === undefined) {
      return {
        ok: false,
        code: 'NO_KEY',
        message: '账号池里还没有模型 Key，先到账号卡片里获取或填写 Key 再测试站点放行',
        userAgent,
        accountId: null,
      }
    }
    const probe = await probeApiKey(this.config.baseUrl, picked.apiKey, userAgent)
    return { ...probe, userAgent, accountId: picked.accountId }
  }

  /**
   * 面板开关：启停模型供应商（不影响签到）。
   *
   * 选择写进状态文件而不是只改内存 config：面板上的开关如果重启就复原，
   * 会让用户以为插件坏了。配置文件的 `enableProvider` 只作为初始默认值。
   * @param {{ enabled?: unknown }} params - `enabled` 为新状态。
   */
  async setEnabled(params) {
    const enabled = params?.enabled === true
    this.config.enableProvider = enabled
    this.store.state.providerEnabled = enabled
    await this.store.save()
    if (enabled) {
      if (this.providerRegistration === undefined) await this.startProvider()
    } else {
      await this.stopProvider()
    }
    return { enabled }
  }

  // ── 模型状态 ──────────────────────────────────────────────
  //
  // 数据来自站点「模型状态」页（`/console/model-status` → `GET /api/user/model-status`），
  // 口径是「近 24 小时」的成功率、首字延迟与 20 分钟一格的心跳。它需要登录态，
  // 而插件的登录态来自「登录」这个动作本身，所以：
  // - 每天签到登录成功后顺手刷一次（零额外成本，面板打开就有数据）；
  // - 手动刷新时优先复用内存里的会话，没有才重新登录一次。

  /**
   * 记住一次登录得到的会话。cookie 只在内存里，不落盘——它可以直接被拿去登录。
   * @param {any} login - {@link loginAndCheckIn} 的结果。
   * @param {string} [accountId] - 会话属于哪个账号。
   * @returns {{ cookie: string, userId: number | null, accessToken: string, at: number } | undefined}
   */
  rememberSession(login, accountId = this.store.state.activeAccountId) {
    const cookie = typeof login?.session?.cookie === 'string' ? login.session.cookie : ''
    const accessToken = typeof login?.accessToken === 'string' ? login.accessToken : ''
    if (cookie === '' && accessToken === '') return undefined
    const userId = Number(login?.session?.userId)
    const session = {
      cookie,
      userId: Number.isFinite(userId) ? userId : null,
      accessToken,
      at: Date.now(),
    }
    this.sessions.set(accountId, session)
    return session
  }

  /**
   * 取内存里某个账号还新鲜的登录态。
   * @param {string} accountId - 账号 id。
   * @returns {{ cookie: string, userId: number | null, accessToken: string, at: number } | undefined}
   */
  freshSession(accountId) {
    const session = this.sessions.get(accountId)
    if (session === undefined) return undefined
    return Date.now() - session.at < SESSION_TTL_MS ? session : undefined
  }

  /**
   * 取一个可用的登录会话：内存里够新鲜的直接复用，否则用已保存的账号登录一次。
   * @param {string} [accountId] - 账号 id；省略时用当前账号。
   * @returns {Promise<{ cookie: string, userId: number | null, accessToken: string, at: number }>}
   */
  async ensureSession(accountId = this.store.state.activeAccountId) {
    const fresh = this.freshSession(accountId)
    if (fresh !== undefined) return fresh
    const account = await this.readAccount(accountId)
    if (account === undefined) {
      throw new Error('先保存 AgentRouter 账号密码，插件才能读取站点的模型状态')
    }
    const login = await loginAndCheckIn(this.config.baseUrl, account)
    const session = this.rememberSession(login, accountId)
    if (session === undefined) {
      throw new Error('站点登录成功但没下发会话（cookie），读不到模型状态；可先到 agentrouter.org/console/model-status 查看')
    }
    return session
  }

  /**
   * 用登录会话拉一次模型状态，记为最新快照并落盘一份。
   * @param {{ cookie?: string, userId?: number | null, accessToken?: string }} session - 登录态。
   * @returns {Promise<any>} 快照（`at` 是读取时间，其余字段见 `lib/site.js` 的 `fetchModelStatus`）。
   */
  async captureModelStatus(session) {
    const data = await fetchModelStatus(this.config.baseUrl, session)
    const snapshot = { at: new Date().toISOString(), ...data }
    this.modelStatus = snapshot
    // 落盘失败不该让这次刷新白费：内存里已经有新快照，面板照样能看到。
    await this.store.recordModelStatus(snapshot).catch((error) => {
      this.logger.warn?.(`[agentrouter] 模型状态写入失败：${error instanceof Error ? error.message : String(error)}`)
    })
    return snapshot
  }

  /**
   * 刷新站点「模型状态」（面板上的刷新按钮）。
   *
   * 没有新鲜会话时会登录一次——登录即签到，站点不会重复发放额度，
   * 所以这一步顺手补签也是预期行为。登录态失效（cookie 过期）时清掉缓存，
   * 让下一次点击重新登录，而不是一直撞同一个过期会话。
   *
   * @returns {Promise<any>} 最新快照。
   */
  async refreshModelStatus() {
    if (this.modelStatusInFlight !== null) return this.modelStatusInFlight
    this.modelStatusInFlight = this.runRefreshModelStatus().finally(() => {
      this.modelStatusInFlight = null
    })
    return this.modelStatusInFlight
  }

  /**
   * `refreshModelStatus` 的实际实现（并发去重在外层）。
   * @returns {Promise<any>}
   */
  async runRefreshModelStatus() {
    const accountId = this.store.state.activeAccountId
    const session = await this.ensureSession(accountId)
    try {
      return await this.captureModelStatus(session)
    } catch (error) {
      if (error instanceof SiteError && error.code === 'ACCESS_TOKEN_INVALID') {
        // 缓存的会话过期了：清掉后立刻重登一次，而不是把这次自动刷新白白丢掉。
        this.sessions.delete(accountId)
        const retried = await this.ensureSession(accountId)
        return this.captureModelStatus(retried)
      }
      throw error
    }
  }

  // ── 状态快照 ──────────────────────────────────────────────

  /**
   * 面板需要的完整状态。
   * @returns {Promise<any>}
   */
  async state() {
    await this.store.load()
    const now = new Date()
    const today = localDateKey(now, this.config.timeZone)
    const state = this.store.state
    const active = this.store.activeAccount()
    const activeId = active?.id ?? ''
    const settings = this.effectiveSettings()
    const accounts = []
    for (const account of state.accounts) {
      const accountKey = await this.readApiKey(account.id).catch(() => undefined)
      accounts.push(this.publicAccount(account, state, today, accountKey))
    }
    const models = this.pricing.length > 0
      ? this.pricing.map(item => ({ id: item.id, ratio: item.ratio, completionRatio: item.completionRatio }))
      : (state.models?.items ?? [])
    const routing = this.keyRoutingSettings()
    const picked = await this.selectModelKey({ advance: false }).catch(() => undefined)
    const pickedAccount = picked === undefined ? undefined : state.accounts.find(account => account.id === picked.accountId)
    const eligibleAccounts = accounts
      .filter(account => account.apiKey !== null)
      .map(account => ({ id: account.id, username: account.username }))
    const apiKey = picked?.apiKey
    const modelsAtMs = Date.parse(state.models?.at ?? '')
    const nextModelRefreshAt = Number.isFinite(modelsAtMs)
      ? new Date(modelsAtMs + settings.modelRefreshMinutes * 60_000).toISOString()
      : null

    return {
      today,
      timeZone: this.config.timeZone,
      // 面板改过的刷新节奏（余额刷新只在面板打开时生效；模型目录由 Host 定时器刷）。
      settings,
      // 设置页的下拉选项由 Host 给，前端不必再把 23 个 UA 预设抄一份。
      userAgentPresets: USER_AGENT_PRESETS.map(preset => ({ id: preset.id, label: preset.label })),
      // 第一位是空串（不设默认），后面才是 off…max；前端直接拿它画下拉。
      reasoningEffortLevels: REASONING_EFFORT_LEVELS,
      // 设置页的上下文窗口选项（token）；当前值在 settings.contextWindow 里。
      contextWindowOptions: CONTEXT_WINDOW_OPTIONS,
      accounts,
      activeAccountId: activeId === '' ? null : activeId,
      accountsTotal: accounts.length,
      // 下面这些顶层字段是「当前账号」的快照，保留给插件列表页的摘要（Summary）
      // 与旧面板使用；账号池里每个账号的完整状态在 `accounts` 里。
      // 「今天登录过」与「今天额度到账」是两件事，分别给前端，别混用。
      checkedInToday: active?.lastSuccessDate === today,
      creditedToday: active?.lastResult?.date === today && active?.lastResult?.credited === true,
      checkedInSource: active?.lastResult?.checkedInSource ?? 'absent',
      account: active === undefined ? null : { id: active.id, username: active.username },
      apiKey: apiKey === undefined ? null : {
        preview: maskKey(apiKey),
        // 自动获取的还是手动贴的：面板据此提示「会被自动同步覆盖吗」。
        source: pickedAccount?.apiKey?.source === 'auto' ? 'auto' : 'manual',
        tokenName: pickedAccount?.apiKey?.tokenName ?? null,
        at: pickedAccount?.apiKey?.at ?? null,
        accountId: picked?.accountId ?? null,
        accountName: pickedAccount?.username ?? null,
        foreign: false,
      },
      // 「模型 Key 取值」的当前状态，供账号池里的策略说明与「下次用谁」展示。
      // 只做只读预览，不能在 state() 里推进轮询游标。
      keyRouting: {
        strategy: routing.strategy,
        fixedAccountId: routing.fixedAccountId,
        fallback: routing.fallback,
        eligible: eligibleAccounts,
        selectedAccountId: picked?.accountId ?? null,
        lastAccountId: this.lastModelKeyAccountId ?? null,
      },
      // 面板用它决定「自动获取 Key」按钮可不可点、为什么不可点。
      apiKeyAuto: {
        available: activeId !== '',
        reason: activeId === '' ? '先在账号池里添加账号密码，插件才能登录站点取 Key' : null,
      },
      // 最近一次 Key 同步的结论（不含 key 本身）。
      keySync: this.keySync ?? null,
      // 自动获取 Key 时在站点上用的令牌名，面板文案里要显示给用户对照。
      autoTokenName: this.config.autoTokenName,
      lastResult: active?.lastResult ?? null,
      lastSuccessDate: active?.lastSuccessDate ?? '',
      balance: active?.balance ?? null,
      history: active?.history ?? [],
      models,
      modelsAt: state.models?.at ?? null,
      modelRefresh: {
        minutes: settings.modelRefreshMinutes,
        lastAt: state.models?.at ?? null,
        nextAt: nextModelRefreshAt,
      },
      // 站点「模型状态」看板的最近一次快照；没读过就是 null，面板提示点刷新，
      // 绝不拿模型目录拼一份假状态。
      modelStatus: this.modelStatus ?? state.modelStatus ?? null,
      modelStatusRefresh: {
        intervalMinutes: MODEL_STATUS_INTERVAL_MS / 60_000,
        lastAt: (this.modelStatus ?? state.modelStatus)?.at ?? null,
        nextAt: this.modelStatusNextAt ?? null,
      },
      provider: {
        enabled: this.config.enableProvider,
        registered: this.providerRegistration !== undefined,
        id: this.config.providerId,
        displayName: this.config.displayName,
        baseURL: this.providerRegistration === undefined ? null : this.buildProfile().baseURL,
        // 模型请求始终走本机回环转发（Key 由转发层按账号池策略注入）；
        // 选了 DeepSeek Harness 预设时只是把 DSH 自己的 UA 原样透传。
        mode: 'proxy',
        userAgent: resolveUserAgent(this.config),
        userAgentPreset: this.config.userAgent,
        customUserAgent: this.config.customUserAgent,
        // 转发层对上游失败的自动重试策略，面板高级信息里展示。
        retry: {
          attempts: this.config.retries + 1,
          retries: this.config.retries,
          baseMs: this.config.retryBaseMs,
          maxDelayMs: this.config.retryMaxDelayMs,
        },
        // 运行统计：失败率高不高，看这里比看日志快。
        stats: this.proxy?.stats ?? null,
        // 供应商注册失败的原因，用来区分「用户自己关的」和「真的失败了」。
        failure: this.providerFailure,
      },
      // 调度节奏，让用户知道「点了没反应」时插件在做什么。
      schedule: {
        enabled: this.config.enableCheckIn !== false,
        tickMinutes: this.config.tickMinutes,
        retryMinutes: this.config.retryMinutes,
        // 余额面板打开时的刷新间隔；离开面板即停止。
        balanceRefreshMinutes: settings.balanceRefreshMinutes,
      },
      site: {
        baseUrl: this.config.baseUrl,
        version: this.status?.version ?? '',
        quotaPerUnit: this.status?.quotaPerUnit ?? 500000,
      },
      credentialAvailable: this.credentials() !== undefined,
    }
  }

  /**
   * 面板账号池里的一张卡片需要的字段。
   * @param {any} account - 账号池条目。
   * @param {any} state - 完整状态（取当前账号等信息）。
   * @param {string} today - 今天（时区自然日）。
   * @param {string} [apiKey] - 该账号当前解析到的 Key（只用于生成掩码，不进返回值）。
   * @returns {any}
   */
  publicAccount(account, state, today, apiKey) {
    const history = Array.isArray(account.history) ? account.history : []
    return {
      id: account.id,
      username: account.username,
      enabled: account.enabled !== false,
      active: account.id === state.activeAccountId,
      addedAt: account.addedAt ?? null,
      checkedInToday: account.lastSuccessDate === today,
      creditedToday: account.lastResult?.date === today && account.lastResult?.credited === true,
      lastSuccessDate: account.lastSuccessDate ?? '',
      lastResult: account.lastResult ?? null,
      balance: account.balance ?? null,
      // 每个账号自己的模型 Key：只有掩码与来源，不回传原始 Key。
      apiKey: apiKey === undefined ? null : {
        preview: maskKey(apiKey),
        source: account.apiKey?.source === 'auto' ? 'auto' : 'manual',
        tokenName: account.apiKey?.tokenName ?? null,
        tokenId: account.apiKey?.tokenId ?? null,
        at: account.apiKey?.at ?? null,
      },
      // 该账号最近一次 Key 自动获取 / 同步的结论（不含 Key 本身）。
      keySync: this.keySyncByAccount.get(account.id) ?? null,
      // 账号卡只展示最近几条历史；完整历史在当前账号的 `history` 里。
      history: history.slice(0, 5),
      historyCount: history.length,
    }
  }
}

/**
 * 把 key 打成掩码，只留头尾，供 UI 显示「已配置」而不泄露。
 * @param {string} key - 原始 key。
 * @returns {string} 掩码。
 */
function maskKey(key) {
  if (key.length <= 12) return `${key.slice(0, 4)}…`
  return `${key.slice(0, 7)}…${key.slice(-4)}`
}

/** 设置项的中文名，校验失败时拼错误文案用。 */
const SETTING_LABELS = {
  balanceRefreshMinutes: '余额刷新间隔（分钟）',
  modelRefreshMinutes: '模型目录刷新间隔（分钟）',
  contextWindow: '上下文窗口（token）',
  retries: '失败自动重试次数',
}

/**
 * 把一个设置值归一化到合法范围；非法值回落到默认值。
 * @param {'balanceRefreshMinutes' | 'modelRefreshMinutes' | 'contextWindow' | 'retries'} name - 设置名。
 * @param {unknown} value - 已保存的值。
 * @param {number} fallback - 配置默认值。
 * @returns {number}
 */
function normalizeSetting(name, value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const limit = SETTING_LIMITS[name]
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  const int = Math.floor(num)
  return int < limit.min || int > limit.max ? fallback : int
}
