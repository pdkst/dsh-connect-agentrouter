/**
 * 插件状态落盘：签到历史、最近一次结果、余额快照、模型目录缓存。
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

/**
 * 签到状态存储。
 *
 * 结构（`state.json`）：
 * ```
 * {
 *   version: 1,
 *   lastAttemptDate: '2026-12-14',   // 最近一次尝试的站点自然日
 *   lastSuccessDate: '2026-12-14',   // 最近一次签到成功的自然日
 *   lastResult: { at, ok, code?, message, checkedIn?, quota?, balance? },
 *   balance: { quota, balance, currency, usedQuota, group, username, at },
 *   models: { at, items: [{ id, ratio, completionRatio }] },
 *   apiKeySource: 'auto' | 'manual',   // 模型 Key 的来源（自动获取 / 用户手贴）
 *   apiKeyTokenName: 'dsh-connect-agentrouter', // 自动获取时用的站点令牌名
 *   apiKeyTokenId: 12,                 // 站点令牌 id（复用/启用时定位）
 *   apiKeyAt: '2026-12-15T...',        // 最近一次写入 Key 的时间
 *   history: [{ at, ok, code?, message, balance? }]
 * }
 * ```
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
      version: 1,
      lastAttemptDate: '',
      lastSuccessDate: '',
      lastResult: null,
      balance: null,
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
      history: [],
    }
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
        this.state = {
          version: 1,
          lastAttemptDate: typeof parsed.lastAttemptDate === 'string' ? parsed.lastAttemptDate : '',
          lastSuccessDate: typeof parsed.lastSuccessDate === 'string' ? parsed.lastSuccessDate : '',
          lastResult: parsed.lastResult ?? null,
          balance: parsed.balance ?? null,
          models: parsed.models ?? null,
          providerEnabled: typeof parsed.providerEnabled === 'boolean' ? parsed.providerEnabled : undefined,
          checkInEnabled: typeof parsed.checkInEnabled === 'boolean' ? parsed.checkInEnabled : undefined,
          apiKeySource: parsed.apiKeySource === 'auto' || parsed.apiKeySource === 'manual' ? parsed.apiKeySource : undefined,
          apiKeyTokenName: typeof parsed.apiKeyTokenName === 'string' ? parsed.apiKeyTokenName : undefined,
          apiKeyTokenId: Number.isFinite(Number(parsed.apiKeyTokenId)) ? Number(parsed.apiKeyTokenId) : undefined,
          apiKeyAt: typeof parsed.apiKeyAt === 'string' ? parsed.apiKeyAt : undefined,
          history: Array.isArray(parsed.history) ? parsed.history.slice(0, MAX_HISTORY) : [],
        }
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // 损坏的状态文件不该让插件失效：记录后从空状态开始，下一次写入即覆盖。
        this.state.lastResult = {
          at: new Date().toISOString(),
          ok: false,
          code: 'STATE_CORRUPT',
          message: `状态文件无法解析，已重置：${error instanceof Error ? error.message : String(error)}`,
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

  /** @param {any} result - 一次签到尝试的结果。 */
  async recordAttempt(result) {
    this.state.lastResult = result
    if (typeof result?.date === 'string' && result.date !== '') this.state.lastAttemptDate = result.date
    if (result?.ok === true && typeof result?.date === 'string') this.state.lastSuccessDate = result.date
    const entry = {
      at: result?.at ?? new Date().toISOString(),
      ok: result?.ok === true,
      code: result?.code,
      message: result?.message ?? '',
      balance: typeof result?.balance === 'number' ? result.balance : undefined,
    }
    this.state.history = [entry, ...(Array.isArray(this.state.history) ? this.state.history : [])].slice(0, MAX_HISTORY)
    await this.save()
  }

  /** @param {any} balance - 余额快照。 */
  async recordBalance(balance) {
    this.state.balance = balance
    await this.save()
  }

  /** @param {Array<{ id: string, ratio: number, completionRatio: number }>} items - 模型目录。 */
  async recordModels(items) {
    this.state.models = { at: new Date().toISOString(), items }
    await this.save()
  }

  /**
   * 记下模型 Key 的来源与令牌信息。
   *
   * 来源决定了「登录后能不能覆盖」：`manual` 是用户手贴的 key，自动流程
   * 一律不动它；`auto` 是插件自己建的令牌，失效时可以重建。
   * @param {{ source?: 'auto' | 'manual', tokenName?: string, tokenId?: number, at?: string }} meta - 元信息。
   */
  async recordApiKeyMeta(meta) {
    this.state.apiKeySource = meta?.source === 'auto' || meta?.source === 'manual' ? meta.source : undefined
    this.state.apiKeyTokenName = typeof meta?.tokenName === 'string' && meta.tokenName !== '' ? meta.tokenName : undefined
    this.state.apiKeyTokenId = Number.isFinite(Number(meta?.tokenId)) ? Number(meta.tokenId) : undefined
    this.state.apiKeyAt = typeof meta?.at === 'string' ? meta.at : new Date().toISOString()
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
