/**
 * 插件配置：默认值 + 手写校验。
 *
 * 刻意不导出 `Config`（即不依赖 `@deepseek-ai/schemastery`）：本插件以本地
 * 目录 link 形态安装时，pnpm 不会为它解析 peerDependencies，实测直接 import
 * schemastery 会 ERR_MODULE_NOT_FOUND 导致插件激活失败。零运行时依赖更稳，
 * 代价是 Loader 不替我们校验，所以这里自己做 normalize。
 *
 * @module dsh-connect-agentrouter/config
 */

/** 站点地址。固定为官方域名，做成配置项只是为将来留退路。 */
const DEFAULT_BASE_URL = 'https://agentrouter.org'

/**
 * 转发时携带的 User-Agent。
 *
 * 站点对 `/v1/*` 做了客户端检测：只放行 claude-cli / codex_cli_rs / cline 等
 * 特定客户端，其余（含 DSH 自己的 `deepseek-harness/...`）一律返回
 * 401 `unauthorized client detected`，与 API Key 是否正确无关。DSH 会强制把
 * 每个 provider 请求的 UA 覆盖成自己的标识，插件无法在 profile 里改掉，
 * 所以只能由本机回环转发时补上站点放行的 UA。
 */
const DEFAULT_PROXY_USER_AGENT = 'claude-cli/2.0.1 (external, cli)'

/** 判断签到归属的自然日时使用的时区。站点面向国内用户，默认按北京时间。 */
const DEFAULT_TIME_ZONE = 'Asia/Shanghai'

/** 默认配置。 */
export const DEFAULT_CONFIG = {
  /** 站点根地址，不带尾斜杠。 */
  baseUrl: DEFAULT_BASE_URL,
  /** 回环转发时携带的 User-Agent（见 DEFAULT_PROXY_USER_AGENT 的说明）。 */
  proxyUserAgent: DEFAULT_PROXY_USER_AGENT,
  /** 判断「今天」用的时区。 */
  timeZone: DEFAULT_TIME_ZONE,
  /** 是否把 AgentRouter 注册成 DSH 的模型供应商。 */
  enableProvider: true,
  /** 是否每天自动签到。面板上的开关会覆盖这个初始值。 */
  enableCheckIn: true,
  /** 供应商路由名，也就是模型选择器里的 provider id。 */
  providerId: 'agentrouter',
  /** 供应商展示名。 */
  displayName: 'AgentRouter',
  /** API Key 在凭据库里使用的引用名（环境变量形态）。 */
  apiKeyRef: 'AGENTROUTER_API_KEY',
  /** 签到失败后的重试间隔（分钟）。 */
  retryMinutes: 30,
  /** 调度轮询间隔（分钟）；每个 tick 只在「今天还没签到成功」时才真的发请求。 */
  tickMinutes: 5,
  /** 未在站点目录里声明时的上下文窗口。 */
  defaultContextWindow: 200000,
  /** 未在站点目录里声明时的最大输出 token。 */
  defaultMaxTokens: 32000,
  /** 站点目录拉取失败时使用的兜底模型列表（为空则只做签到）。 */
  fallbackModels: [],
  /** 模型请求失败时的自动重试次数（0 表示不重试）。 */
  retries: 5,
  /** 首次重试前的等待时间（毫秒），之后每次翻倍。 */
  retryBaseMs: 800,
  /** 单次重试等待上限（毫秒），避免退避时间无限拉长。 */
  retryMaxDelayMs: 8000,
  /**
   * 自动获取模型 Key 时，在站点「令牌」页创建的令牌名。
   * 按名字复用：用户删掉这个令牌后，下一次自动获取会重建一个。
   */
  autoTokenName: 'dsh-connect-agentrouter',
}

function asString(value, fallback, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (trimmed === '' && !allowEmpty) return fallback
  return trimmed
}

function asPositiveInt(value, fallback) {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num) || num <= 0) return fallback
  return Math.floor(num)
}

function asNonNegativeInt(value, fallback) {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num) || num < 0) return fallback
  return Math.floor(num)
}

function asBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/**
 * 合并用户配置并校验类型。非法值不抛错、回落到默认值，只记录一条警告：
 * 插件的主要职责（每日签到）不该因为一个展示名写错就整体激活失败。
 * @param {Record<string, unknown> | undefined} raw - Loader 传入的原始配置。
 * @param {(message: string) => void} [warn] - 警告回调。
 * @returns {typeof DEFAULT_CONFIG} 归一化后的配置。
 */
export function normalizeConfig(raw, warn = () => {}) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULT_CONFIG }

  config.baseUrl = asString(input.baseUrl, DEFAULT_CONFIG.baseUrl).replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(config.baseUrl)) {
    warn(`baseUrl "${String(input.baseUrl)}" 不是 http(s) 地址，已回落到 ${DEFAULT_CONFIG.baseUrl}`)
    config.baseUrl = DEFAULT_CONFIG.baseUrl
  }
  config.proxyUserAgent = asString(input.proxyUserAgent, DEFAULT_CONFIG.proxyUserAgent)
  config.timeZone = asString(input.timeZone, DEFAULT_CONFIG.timeZone)
  config.enableProvider = asBoolean(input.enableProvider, DEFAULT_CONFIG.enableProvider)
  config.enableCheckIn = asBoolean(input.enableCheckIn, DEFAULT_CONFIG.enableCheckIn)
  config.providerId = asString(input.providerId, DEFAULT_CONFIG.providerId)
  if (!/^[a-z][a-z0-9-]*$/.test(config.providerId)) {
    warn(`providerId "${config.providerId}" 必须是 [a-z][a-z0-9-]*，已回落到 ${DEFAULT_CONFIG.providerId}`)
    config.providerId = DEFAULT_CONFIG.providerId
  }
  config.displayName = asString(input.displayName, DEFAULT_CONFIG.displayName)
  config.apiKeyRef = asString(input.apiKeyRef, DEFAULT_CONFIG.apiKeyRef)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.apiKeyRef)) {
    warn(`apiKeyRef "${config.apiKeyRef}" 必须是环境变量形态，已回落到 ${DEFAULT_CONFIG.apiKeyRef}`)
    config.apiKeyRef = DEFAULT_CONFIG.apiKeyRef
  }
  config.retryMinutes = asPositiveInt(input.retryMinutes, DEFAULT_CONFIG.retryMinutes)
  config.tickMinutes = asPositiveInt(input.tickMinutes, DEFAULT_CONFIG.tickMinutes)
  config.defaultContextWindow = asPositiveInt(input.defaultContextWindow, DEFAULT_CONFIG.defaultContextWindow)
  config.defaultMaxTokens = asPositiveInt(input.defaultMaxTokens, DEFAULT_CONFIG.defaultMaxTokens)
  config.fallbackModels = Array.isArray(input.fallbackModels)
    ? input.fallbackModels.filter(item => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
    : DEFAULT_CONFIG.fallbackModels
  config.retries = asNonNegativeInt(input.retries, DEFAULT_CONFIG.retries)
  config.retryBaseMs = asPositiveInt(input.retryBaseMs, DEFAULT_CONFIG.retryBaseMs)
  config.retryMaxDelayMs = asPositiveInt(input.retryMaxDelayMs, DEFAULT_CONFIG.retryMaxDelayMs)
  config.autoTokenName = asString(input.autoTokenName, DEFAULT_CONFIG.autoTokenName)

  return config
}
