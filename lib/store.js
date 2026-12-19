/**
 * 插件状态落盘：账号池、各账号的签到历史、余额快照、模型目录缓存。
 *
 * 为什么不写进 session event：签到是「机器级」的日常动作，不属于某个会话；
 * 面板可能在没有任何会话时打开。所以状态写到 `$DSH_HOME/connect-agentrouter/`
 * 下的独立 JSON，与会话生命周期解耦。
 *
 * @module dsh-connect-agentrouter/store
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** 历史最多保留条数，防止文件无限增长。 */
const MAX_HISTORY = 60

/**
 * 原子写：先写临时文件再 rename，避免进程在写一半时被关掉留下半截 JSON。
 * @param {string} path - 目标文件。
 * @param {string} text - 内容。
 */
async function writeAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temp, text, 'utf8')
  await rename(temp, path)
}

/** 账号 id 必须能当作凭据 key 的 id 段（`[a-z][a-z0-9-]*`）。 */
const ACCOUNT_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/**
 * 归一化一个账号条目（只做结构校验，不校验凭据是否存在）。
 * @param {any} entry - 原始条目。
 * @returns {any | undefined}
 */
function normalizeAccount(entry) {
  if (entry === null || typeof entry !== 'object') return undefined
  const id = typeof entry.id === 'string' && ACCOUNT_ID_PATTERN.test(entry.id) ? entry.id : undefined
  const username = typeof entry.username === 'string' ? entry.username.trim() : ''
  if (id === undefined || username === '') return undefined
  return {
    id,
    username,
    // 参与自动签到 / 批量操作。缺省为 true，和单账号时的行为一致。
    enabled: entry.enabled !== false,
    addedAt: typeof entry.addedAt === 'string' ? entry.addedAt : new Date().toISOString(),
    lastAttemptDate: typeof entry.lastAttemptDate === 'string' ? entry.lastAttemptDate : '',
    lastSuccessDate: typeof entry.lastSuccessDate === 'string' ? entry.lastSuccessDate : '',
    lastResult: entry.lastResult ?? null,
    balance: entry.balance ?? null,
    // 每个账号各自的模型 Key 元信息（来源 / 令牌名 / 掩码）。真正的 key 在凭据库，
    // 这里只留展示与「自动同步能不能覆盖」需要的字段。
    apiKey: normalizeApiKeyMeta(entry.apiKey),
    history: Array.isArray(entry.history) ? entry.history.slice(0, MAX_HISTORY) : [],
  }
}

/** 归一化一个账号的模型 Key 元信息。 */
function normalizeApiKeyMeta(value) {
  if (value === null || typeof value !== 'object') return undefined
  const source = value.source === 'auto' || value.source === 'manual' ? value.source : 'manual'
  return {
    source,
    preview: typeof value.preview === 'string' ? value.preview : '',
    tokenName: typeof value.tokenName === 'string' && value.tokenName !== '' ? value.tokenName : undefined,
    tokenId: Number.isFinite(Number(value.tokenId)) && value.tokenId !== undefined && value.tokenId !== null
      ? Number(value.tokenId)
      : undefined,
    at: typeof value.at === 'string' ? value.at : undefined,
  }
}

/** 归一化设置项：只留下有限的正整数，非法值直接忽略（由 service 回落到配置默认值）。 */
function normalizeSettings(value) {
  const out = {}
  if (value === null || typeof value !== 'object') return out
  if (typeof value.baseUrl === 'string' && value.baseUrl !== '') out.baseUrl = value.baseUrl
  for (const key of ['balanceRefreshMinutes', 'modelRefreshMinutes', 'contextWindow']) {
    const num = Number(value[key])
    if (Number.isFinite(num) && num > 0) out[key] = Math.floor(num)
  }
  // 重试次数允许为 0（不重试），不能按「正整数」过滤。
  if (value.retries !== undefined && value.retries !== null && value.retries !== '') {
    const retries = Number(value.retries)
    if (Number.isFinite(retries) && retries >= 0) out.retries = Math.floor(retries)
  }
  // 旧版模型目录刷新间隔按小时保存；升级后换算成分钟，保留用户设置。
  if (out.modelRefreshMinutes === undefined && value.modelRefreshHours !== undefined) {
    const legacy = Number(value.modelRefreshHours)
    if (Number.isFinite(legacy) && legacy > 0) out.modelRefreshMinutes = Math.max(1, Math.round(legacy * 60))
  }
  if (typeof value.userAgent === 'string' && value.userAgent !== '') out.userAgent = value.userAgent
  if (typeof value.customUserAgent === 'string' && value.customUserAgent !== '') out.customUserAgent = value.customUserAgent
  if (typeof value.reasoningEffort === 'string') out.reasoningEffort = value.reasoningEffort
  // 模型 Key 的取值方式：manual（跟随当前账号）/ round-robin（每次请求轮换）/ fixed（固定账号）。
  if (value.keyStrategy === 'manual' || value.keyStrategy === 'round-robin' || value.keyStrategy === 'fixed') {
    out.keyStrategy = value.keyStrategy
  }
  if (typeof value.keyAccountId === 'string' && value.keyAccountId !== '') out.keyAccountId = value.keyAccountId
  return out
}

/**
 * 签到状态存储。
 *
 * 结构（`state.json`，version 3）：
 * ```
 * {
 *   version: 3,
 *   accounts: [{
 *     id, username, enabled, addedAt,
 *     lastAttemptDate, lastSuccessDate, lastResult, balance, history,
 *     apiKey: { source, preview, tokenName, tokenId, at },
 *   }],
 *   activeAccountId: 'a1b2c3',        // 「当前账号」：余额面板与模型请求以它为准
 *   models: { at, items: [{ id, ratio, completionRatio }] },
 *   apiKeySource, apiKeyTokenName, apiKeyTokenId, apiKeyAt, apiKeyAccountId,
 *                                      // 旧版全局单 Key 字段，启动时迁到具体账号上
 *   modelStatus: { at, generatedAt, windowHours, bucketSeconds, banner, tiles, models },
 *   providerEnabled, checkInEnabled,   // 面板改过的开关（undefined 用配置文件默认值）
 *   settings: { baseUrl, balanceRefreshMinutes, modelRefreshMinutes, userAgent, customUserAgent, reasoningEffort, contextWindow, retries, keyStrategy, keyAccountId },
 * }
 * ```
 *
 * 旧版本（version 1）把单个账号的 lastResult / balance / history 放在顶层；
 * `load()` 遇到这种文件时把这些字段挪到 `this.legacy`，由 service 在迁移账号
 * 记录时接过去，避免老用户升级后丢掉历史。
 */
export class StateStore {
  /**
   * @param {string} directory - 状态目录。
   */
  constructor(directory) {
    this.directory = directory
    this.file = join(directory, 'state.json')
    /** @type {any} */
    this.state = {
      version: 3,
      accounts: [],
      activeAccountId: '',
      models: null,
      // 面板上的「启用模型供应商」开关。undefined 表示没被面板改过，
      // 此时用配置文件里的 enableProvider。
      providerEnabled: undefined,
      // 面板上的「自动签到」开关；undefined 表示没被改过，用配置文件默认值。
      checkInEnabled: undefined,
      // 模型 Key 的来源与令牌信息：面板据此区分「自动获取」和「手动粘贴」，
      // 登录后也只覆盖自己创建的那把 key，不动用户手贴的。
      apiKeySource: undefined,
      apiKeyTokenName: undefined,
      apiKeyTokenId: undefined,
      apiKeyAt: undefined,
      apiKeyAccountId: undefined,
      // 站点「模型状态」看板的最近一次快照。落盘是为了让面板打开时先显示
      // 上次结果（带读取时间），而不是每次都逼用户点一次刷新。
      modelStatus: null,
      // 面板上改过的刷新节奏（缺省由 config 提供）。
      settings: {},
    }
    /** 旧版本 state.json 里顶层的单账号事实，等 service 建好账号后接走。 */
    this.legacy = null
    this.loaded = false
    /** 串行化写入，避免并发 tick 与手动签到互相覆盖。 */
    this.writing = Promise.resolve()
  }

  /** 从磁盘读取；文件不存在或损坏时保持默认空状态，不抛错。 */
  async load() {
    if (this.loaded) return this.state
    this.loaded = true
    try {
      const text = await readFile(this.file, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object') {
        const legacy = !Array.isArray(parsed.accounts)
        this.state = {
          version: 3,
          accounts: legacy ? [] : parsed.accounts.map(normalizeAccount).filter(Boolean),
          activeAccountId: typeof parsed.activeAccountId === 'string' ? parsed.activeAccountId : '',
          models: parsed.models ?? null,
          providerEnabled: typeof parsed.providerEnabled === 'boolean' ? parsed.providerEnabled : undefined,
          checkInEnabled: typeof parsed.checkInEnabled === 'boolean' ? parsed.checkInEnabled : undefined,
          apiKeySource: parsed.apiKeySource === 'auto' || parsed.apiKeySource === 'manual' ? parsed.apiKeySource : undefined,
          apiKeyTokenName: typeof parsed.apiKeyTokenName === 'string' ? parsed.apiKeyTokenName : undefined,
          apiKeyTokenId: Number.isFinite(Number(parsed.apiKeyTokenId)) ? Number(parsed.apiKeyTokenId) : undefined,
          apiKeyAt: typeof parsed.apiKeyAt === 'string' ? parsed.apiKeyAt : undefined,
          apiKeyAccountId: typeof parsed.apiKeyAccountId === 'string' ? parsed.apiKeyAccountId : undefined,
          // 旧版本没有这个字段：缺省为 null，面板据此提示「点刷新获取」。
          modelStatus: parsed.modelStatus !== null && typeof parsed.modelStatus === 'object' ? parsed.modelStatus : null,
          settings: normalizeSettings(parsed.settings),
        }
        if (legacy) {
          this.legacy = {
            lastAttemptDate: typeof parsed.lastAttemptDate === 'string' ? parsed.lastAttemptDate : '',
            lastSuccessDate: typeof parsed.lastSuccessDate === 'string' ? parsed.lastSuccessDate : '',
            lastResult: parsed.lastResult ?? null,
            balance: parsed.balance ?? null,
            history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : [],
          }
        }
        if (this.findAccount(this.state.activeAccountId) === undefined) {
          this.state.activeAccountId = this.state.accounts[0]?.id ?? ''
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // 损坏的状态文件不该让插件失效：记录后从空状态开始，下一次写入即覆盖。
        this.legacy = {
          lastResult: {
            at: new Date().toISOString(),
            ok: false,
            code: 'STATE_CORRUPT',
            message: `状态文件无法解析，已重置：${error instanceof Error ? error.message : String(error)}`,
          },
        }
      }
    }
    return this.state
  }

  /** 落盘当前状态。写入串行化，最后一次写入生效。 */
  async save() {
    const snapshot = JSON.stringify(this.state, null, 2)
    this.writing = this.writing.then(
      () => writeAtomic(this.file, snapshot),
      () => writeAtomic(this.file, snapshot),
    )
    return this.writing
  }

  /** 按 id 找一个账号。 */
  findAccount(id) {
    return this.state.accounts.find(account => account.id === id)
  }

  /** 当前账号；当前 id 失效时回落到第一个账号。 */
  activeAccount() {
    return this.findAccount(this.state.activeAccountId) ?? this.state.accounts[0]
  }

  /** 追加一个账号条目；没有当前账号时把它设为当前。 */
  addAccountMeta(account) {
    this.state.accounts.push(account)
    if (this.findAccount(this.state.activeAccountId) === undefined) this.state.activeAccountId = account.id
    return account
  }

  /** 删除账号条目，并把当前账号指到剩下的第一个。 */
  removeAccountMeta(id) {
    this.state.accounts = this.state.accounts.filter(account => account.id !== id)
    if (this.findAccount(this.state.activeAccountId) === undefined) {
      this.state.activeAccountId = this.state.accounts[0]?.id ?? ''
    }
  }

  /** @param {any} result - 一次签到尝试的结果。 @param {string} [accountId] - 账号 id。 */
  async recordAttempt(result, accountId = this.state.activeAccountId) {
    const account = this.findAccount(accountId)
    if (account === undefined) return this.save()
    account.lastResult = result
    if (typeof result?.date === 'string' && result.date !== '') account.lastAttemptDate = result.date
    if (result?.ok === true && typeof result?.date === 'string') account.lastSuccessDate = result.date
    const entry = {
      at: result?.at ?? new Date().toISOString(),
      ok: result?.ok === true,
      code: result?.code,
      message: result?.message ?? '',
      balance: typeof result?.balance === 'number' ? result.balance : undefined,
    }
    account.history = [entry, ...(Array.isArray(account.history) ? account.history : [])].slice(0, MAX_HISTORY)
    await this.save()
  }

  /** @param {any} balance - 余额快照。 @param {string} [accountId] - 账号 id。 */
  async recordBalance(balance, accountId = this.state.activeAccountId) {
    const account = this.findAccount(accountId)
    if (account === undefined) return this.save()
    account.balance = balance
    await this.save()
  }

  /** @param {Array<{ id: string, ratio: number, completionRatio: number }>} items - 模型目录。 */
  async recordModels(items) {
    this.state.models = { at: new Date().toISOString(), items }
    await this.save()
  }

  /**
   * 记下站点模型状态快照。
   *
   * 只存结构化后的字段（见 `lib/site.js` 的 `fetchModelStatus`），不存原始报文：
   * 面板展示需要的就这些，原始响应里可能带着用不上的账号信息。
   * @param {any} snapshot - 模型状态快照。
   */
  async recordModelStatus(snapshot) {
    this.state.modelStatus = snapshot ?? null
    await this.save()
  }

  /**
   * 记下模型 Key 的来源与令牌信息。
   *
   * 来源决定了「登录后能不能覆盖」：`manual` 是用户手贴的 key，自动流程
   * 一律不动它；`auto` 是插件自己建的令牌，失效时可以重建。
   * @param {{ source?: 'auto' | 'manual', tokenName?: string, tokenId?: number, at?: string, accountId?: string }} meta - 元信息。
   */
  async recordApiKeyMeta(meta) {
    this.state.apiKeySource = meta?.source === 'auto' || meta?.source === 'manual' ? meta.source : undefined
    this.state.apiKeyTokenName = typeof meta?.tokenName === 'string' && meta.tokenName !== '' ? meta.tokenName : undefined
    this.state.apiKeyTokenId = Number.isFinite(Number(meta?.tokenId)) ? Number(meta.tokenId) : undefined
    this.state.apiKeyAt = typeof meta?.at === 'string' ? meta.at : new Date().toISOString()
    // 自动获取的 Key 属于某个账号；手动粘贴的 Key 没有账号归属。
    this.state.apiKeyAccountId = typeof meta?.accountId === 'string' && meta.accountId !== '' ? meta.accountId : undefined
    await this.save()
  }

  /**
   * 记下某个账号的模型 Key 元信息；传 undefined 表示清掉该账号的元信息。
   * @param {string} accountId - 账号 id。
   * @param {{ source?: 'auto' | 'manual', preview?: string, tokenName?: string, tokenId?: number, at?: string } | undefined} meta - 元信息。
   */
  async recordAccountApiKeyMeta(accountId, meta) {
    const account = this.findAccount(accountId)
    if (account === undefined) return
    if (meta === undefined) {
      delete account.apiKey
    } else {
      account.apiKey = normalizeApiKeyMeta({ ...meta, at: meta.at ?? new Date().toISOString() })
    }
    await this.save()
  }
}

/**
 * 取「今天」在指定时区下的自然日字符串（YYYY-MM-DD）。
 *
 * 不能用 `toISOString().slice(0,10)`：那是 UTC 日期，北京时间 0–8 点会算成昨天，
 * 导致「刚过零点签过，早上又签一次」或者「昨天签过，今天不签」。
 * @param {Date} date - 时刻。
 * @param {string} timeZone - IANA 时区名。
 * @returns {string} 该时区下的日期。
 */
export function localDateKey(date, timeZone) {
  try {
    // en-CA 的日期格式恰好是 YYYY-MM-DD，省掉手工拼装。
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date)
  } catch {
    // 时区名非法时回落到本地时区，至少不会因为配置写错而停止签到。
    return new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date)
  }
}
