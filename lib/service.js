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
 * 3. **凭据分开存**：账号密码存 grant 记录（签到用），API Key 存
 *    credential ref（模型调用用，同时能被 DSH 的凭据页看到）。
 * 4. **供应商指向本机回环转发**，因为站点按 User-Agent 拦截客户端，
 *    而 DSH 会强制覆盖 UA（见 proxy.js 的说明）。
 *
 * @module dsh-connect-agentrouter/service
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { acquireApiKey as acquireSiteTokenKey, fetchPricing, fetchStatus, loginAndCheckIn, probeApiKey, SiteError } from './site.js'
import { LoopbackProxy } from './proxy.js'
import { StateStore, localDateKey } from './store.js'

/** 凭据记录的作用域名，必须是 `[a-z][a-z0-9-]*`。 */
const RECORD_SCOPE = 'dsh-connect-agentrouter'

/** 账号密码记录的 id 段。 */
const ACCOUNT_RECORD_ID = 'account'

/** 启动后首次签到的延迟：等 DSH 启动流程稳定，别和首屏抢资源。 */
const FIRST_TICK_DELAY_MS = 15_000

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
    /** 正在进行的一次签到，避免手动点击与定时任务并发。 */
    this.inFlight = null
    /** 本进程内是否已经跑过首次签到检查。 */
    this.started = false
    /** 最近一次失败的错误码，供 UI 展示可操作提示。 */
    this.lastErrorCode = undefined
    /** 供应商注册失败的原因（注册成功时为 undefined），面板据此区分「已关闭」与「失败」。 */
    this.providerFailure = undefined
    /** 正在进行的「自动获取模型 Key」，避免按钮连点触发多次登录/建令牌。 */
    this.keyInFlight = null
    /** 最近一次模型 Key 同步结果，供面板提示（不含 key 本身）。 */
    this.keySync = undefined
  }

  // ── 生命周期 ──────────────────────────────────────────────

  /**
   * 启动：读状态、拉目录、注册供应商、排调度。
   * 任何一步失败都不该让插件整体不可用，所以逐步 try/catch 并记录。
   */
  async start() {
    await this.store.load()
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
  }

  /** 停止：清定时器、关转发、撤销供应商注册。 */
  async stop() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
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

  /**
   * 读取账号密码。
   * @returns {Promise<{ username: string, password: string } | undefined>}
   */
  async readAccount() {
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
   * 保存账号密码。
   * @param {{ username?: unknown, password?: unknown }} params - 表单值。
   * @returns {Promise<{ saved: true, username: string }>}
   */
  async saveAccount(params) {
    const username = typeof params?.username === 'string' ? params.username.trim() : ''
    const password = typeof params?.password === 'string' ? params.password : ''
    if (username === '') throw new Error('请填写 AgentRouter 用户名')
    const credentials = this.credentials()
    if (credentials === undefined) throw new Error('当前组合没有凭据服务，无法保存账号')
    // 密码留空表示「只改用户名」：面板不回显已存密码，所以不能把空串当成新密码写进去。
    const existing = password === '' ? await this.readAccount() : undefined
    if (password === '' && existing === undefined) throw new Error('请填写 AgentRouter 密码')
    await credentials.modifyRecord(ACCOUNT_KEY, async (current) => {
      const kept = current?.kind === 'grant' && current.payload !== null && typeof current.payload === 'object'
        ? current.payload
        : undefined
      const nextPassword = password !== ''
        ? password
        : typeof kept?.password === 'string' ? kept.password : existing?.password
      return { kind: 'grant', payload: { username, password: nextPassword } }
    })
    return { saved: true, username }
  }

  /** 删除账号密码记录。 */
  async clearAccount() {
    const credentials = this.credentials()
    if (credentials === undefined) return { cleared: true }
    await credentials.deleteRecord(ACCOUNT_KEY)
    return { cleared: true }
  }

  /**
   * 读取 API Key。
   * @returns {Promise<string | undefined>}
   */
  async readApiKey() {
    const credentials = this.credentials()
    if (credentials === undefined) return undefined
    const resolved = await credentials.resolve(this.config.apiKeyRef)
    const value = resolved?.value
    return typeof value === 'string' && value !== '' ? value : undefined
  }

  /**
   * 保存 API Key，并让供应商用上新 key。
   * @param {{ apiKey?: unknown }} params - 表单值。
   */
  async saveApiKey(params) {
    const apiKey = typeof params?.apiKey === 'string' ? params.apiKey.trim() : ''
    if (apiKey === '') throw new Error('请填写 API Key')
    const credentials = this.credentials()
    if (credentials === undefined) throw new Error('当前组合没有凭据服务，无法保存 API Key')
    await credentials.set(this.config.apiKeyRef, apiKey)
    // 手动填的 key 标成 manual：登录后的自动同步不会覆盖它。
    await this.store.recordApiKeyMeta({ source: 'manual' })
    this.keySync = undefined
    // key 变化不影响 profile 结构，无需重新注册；下一次请求会重新解析。
    return { saved: true }
  }

  /** 删除 API Key。 */
  async clearApiKey() {
    const credentials = this.credentials()
    if (credentials === undefined) return { cleared: true }
    await credentials.unset(this.config.apiKeyRef)
    await this.store.recordApiKeyMeta({ source: undefined })
    this.keySync = undefined
    return { cleared: true }
  }

  // ── 自动获取模型 Key ──────────────────────────────────────

  /**
   * 用已保存的账号登录站点，复用/创建一个专用令牌，并把它的 key 存成模型凭据。
   *
   * 用户不用再去站点「令牌」页复制粘贴：登录拿登录态（session cookie +
   * 用户 id）→ 查令牌列表 → 没有名为 `dsh-connect-agentrouter` 的令牌就建一个
   * → 回列表取完整 key。
   *
   * @param {{ login?: any }} [options] - `login` 是已经完成的登录结果（签到流程里复用，省一次登录）。
   * @returns {Promise<{ ok: true, source: 'auto', preview: string, tokenName: string, created: boolean, message: string }>}
   */
  async acquireApiKey(options = {}) {
    if (this.keyInFlight !== null) return this.keyInFlight
    this.keyInFlight = this.runAcquireApiKey(options).finally(() => {
      this.keyInFlight = null
    })
    return this.keyInFlight
  }

  /**
   * `acquireApiKey` 的实际实现（并发去重在外层）。
   * @param {{ login?: any }} options - 见 {@link acquireApiKey}。
   * @returns {Promise<any>}
   */
  async runAcquireApiKey(options) {
    const account = await this.readAccount()
    if (account === undefined) {
      throw new Error('先保存 AgentRouter 账号密码，插件才能自动获取模型 Key')
    }
    const login = options?.login ?? await loginAndCheckIn(this.config.baseUrl, account)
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
    await credentials.set(this.config.apiKeyRef, acquired.key)
    await this.store.recordApiKeyMeta({
      source: 'auto',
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
    this.keySync = sync
    this.logger.info?.(`[agentrouter] ${sync.message}（${sync.preview}）`)
    return sync
  }

  /**
   * 登录成功后同步模型 Key。
   *
   * 规则：
   * - 用户手动填的 key（`manual` 或来源未知的老数据）一律不动，只回报状态；
   * - 自动获取的 key 先探活，能用就用，失效了才重新建——
   *   避免每次签到都往站点上堆令牌。
   *
   * @param {any} login - 已完成的登录结果。
   * @returns {Promise<any>} 同步结果（不含 key）。
   */
  async syncApiKeyAfterLogin(login) {
    const existing = await this.readApiKey()
    const source = this.store.state.apiKeySource
    if (existing !== undefined) {
      if (source !== 'auto') {
        const sync = {
          ok: true,
          skipped: true,
          source: 'manual',
          preview: maskKey(existing),
          message: '模型 Key 是手动配置的，自动同步不会覆盖它',
        }
        this.keySync = sync
        return sync
      }
      const probe = await probeApiKey(this.config.baseUrl, existing, this.config.proxyUserAgent)
      if (probe.ok) {
        const sync = {
          ok: true,
          skipped: true,
          source: 'auto',
          preview: maskKey(existing),
          tokenName: this.store.state.apiKeyTokenName ?? null,
          message: '自动获取的模型 Key 仍然可用',
        }
        this.keySync = sync
        return sync
      }
      this.logger.warn?.(`[agentrouter] 自动获取的模型 Key 已失效（${probe.message}），重新获取一把`)
    }
    return this.acquireApiKey({ login })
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
    }))

    return {
      displayName: this.config.displayName,
      api: 'openai-completions',
      // 指向本机回环转发：站点按 UA 拦截客户端，而 DSH 会覆盖 UA。
      baseURL: this.proxy?.baseURL ?? `${this.config.baseUrl}/v1`,
      apiKeyEnv: this.config.apiKeyRef,
      defaultContextWindow: this.config.defaultContextWindow,
      defaultMaxTokens: this.config.defaultMaxTokens,
      defaultInput: ['text', 'image'],
      models,
    }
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
      // 先起转发端点：profile 的 baseURL 要用它的端口。
      this.proxy = new LoopbackProxy({
        baseUrl: this.config.baseUrl,
        userAgent: this.config.proxyUserAgent,
        getApiKey: () => this.readApiKey(),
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
        `[agentrouter] 已注册模型供应商 ${this.config.providerId} → ${this.proxy.baseURL}`,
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

  // ── 签到 ──────────────────────────────────────────────────

  /**
   * 执行一次签到（登录）。
   *
   * @param {{ trigger?: 'schedule' | 'manual' }} [options] - 触发来源。
   * @returns {Promise<any>} 签到结果，字段见 {@link StateStore}。
   */
  async checkIn(options = {}) {
    // 同一时刻只允许一次签到：手动点击与定时任务撞上时共用同一个 Promise。
    if (this.inFlight !== null) return this.inFlight
    this.inFlight = this.runCheckIn(options).finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  /**
   * 真正执行签到。
   * @param {{ trigger?: 'schedule' | 'manual' }} options - 触发来源。
   * @returns {Promise<any>}
   */
  async runCheckIn(options) {
    const now = new Date()
    const date = localDateKey(now, this.config.timeZone)
    const account = await this.readAccount()
    if (account === undefined) {
      const result = {
        at: now.toISOString(),
        date,
        ok: false,
        code: 'NO_ACCOUNT',
        message: '还没有配置 AgentRouter 账号密码，无法签到',
        trigger: options.trigger ?? 'schedule',
      }
      await this.store.recordAttempt(result)
      return result
    }

    // 签到前先记下余额，用于「站点没给 checked_in 标记」时用余额变化兜底判断。
    // 只有上一次也读到了真实余额才可比：旧快照没有 `unknown` 字段（那时记的是登录
    // 接口的脱敏 0），拿它跟真实余额比会凭空得出「额度已到账」。
    const previous = this.store.state.balance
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
        ok: false,
        code: site?.code ?? 'SITE_ERROR',
        message: error instanceof Error ? error.message : String(error),
        detail: site?.detail,
        trigger: options.trigger ?? 'schedule',
      }
      await this.store.recordAttempt(result)
      return result
    }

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
    await this.store.recordBalance(balance)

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
      result.apiKey = await this.syncApiKeyAfterLogin(login)
    } catch (error) {
      result.apiKey = {
        ok: false,
        code: error instanceof SiteError ? error.code : 'KEY_SYNC_FAILED',
        message: error instanceof Error ? error.message : String(error),
      }
      // 失败也写成最近一次同步结论：面板据此在「模型 Key」区给出可操作提示，
      // 而不是只把原因塞进签到历史里让用户自己翻。
      this.keySync = result.apiKey
      this.logger.warn?.(`[agentrouter] 自动获取模型 Key 失败：${result.apiKey.message}`)
    }

    await this.store.recordAttempt(result)
    return result
  }

  /**
   * 是否该在这个 tick 里尝试签到。
   * @param {Date} now - 当前时刻。
   * @returns {boolean}
   */
  shouldAttempt(now) {
    // 用户主动暂停了自动签到：不自动尝试，但手动「立即签到」仍然可用。
    if (this.config.enableCheckIn === false) return false
    const date = localDateKey(now, this.config.timeZone)
    const state = this.store.state
    if (state.lastSuccessDate === date) return false
    const last = state.lastResult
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
        if (this.shouldAttempt(new Date())) await this.checkIn({ trigger: 'schedule' })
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

  /** 手动签到。 */
  async checkInNow() {
    const result = await this.checkIn({ trigger: 'manual' })
    return { result, state: await this.state() }
  }

  /** 用当前 API Key 探一次站点。 */
  async testApiKey(params) {
    const provided = typeof params?.apiKey === 'string' ? params.apiKey.trim() : ''
    const apiKey = provided !== '' ? provided : await this.readApiKey()
    if (apiKey === undefined) throw new Error('还没有填写 API Key')
    return probeApiKey(this.config.baseUrl, apiKey, this.config.proxyUserAgent)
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
      try {
        this.providerRegistration?.()
      } catch {
        // 撤销失败不影响后续启动
      }
      this.providerRegistration = undefined
      await this.proxy?.stop()
      this.proxy = undefined
    }
    return { enabled }
  }

  // ── 状态快照 ──────────────────────────────────────────────

  /**
   * 面板需要的完整状态。
   * @returns {Promise<any>}
   */
  async state() {
    await this.store.load()
    const account = await this.readAccount().catch(() => undefined)
    const apiKey = await this.readApiKey().catch(() => undefined)
    const now = new Date()
    const today = localDateKey(now, this.config.timeZone)
    const state = this.store.state
    const models = this.pricing.length > 0
      ? this.pricing.map(item => ({ id: item.id, ratio: item.ratio, completionRatio: item.completionRatio }))
      : (state.models?.items ?? [])

    return {
      today,
      timeZone: this.config.timeZone,
      // 「今天登录过」与「今天额度到账」是两件事，分别给前端，别混用。
      checkedInToday: state.lastSuccessDate === today,
      creditedToday: state.lastResult?.date === today && state.lastResult?.credited === true,
      checkedInSource: state.lastResult?.checkedInSource ?? 'absent',
      account: account === undefined ? null : { username: account.username },
      apiKey: apiKey === undefined ? null : {
        preview: maskKey(apiKey),
        // 自动获取的还是手动贴的：面板据此提示「会被自动同步覆盖吗」。
        source: state.apiKeySource === 'auto' ? 'auto' : 'manual',
        tokenName: state.apiKeyTokenName ?? null,
        at: state.apiKeyAt ?? null,
      },
      // 面板用它决定「自动获取 Key」按钮可不可点、为什么不可点。
      apiKeyAuto: {
        available: account !== undefined,
        reason: account === undefined ? '先保存账号密码，插件才能登录站点取 Key' : null,
      },
      // 最近一次 Key 同步的结论（不含 key 本身）。
      keySync: this.keySync ?? null,
      // 自动获取 Key 时在站点上用的令牌名，面板文案里要显示给用户对照。
      autoTokenName: this.config.autoTokenName,
      lastResult: state.lastResult,
      lastSuccessDate: state.lastSuccessDate,
      balance: state.balance,
      history: state.history,
      models,
      modelsAt: state.models?.at ?? null,
      provider: {
        enabled: this.config.enableProvider,
        registered: this.providerRegistration !== undefined,
        id: this.config.providerId,
        displayName: this.config.displayName,
        baseURL: this.proxy?.baseURL ?? null,
        apiKeyRef: this.config.apiKeyRef,
        userAgent: this.config.proxyUserAgent,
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
      },
      site: {
        baseUrl: this.config.baseUrl,
        version: this.status?.version ?? '',
        quotaPerUnit: this.status?.quotaPerUnit ?? 500000,
      },
      credentialAvailable: this.credentials() !== undefined,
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
