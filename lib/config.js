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

/** 站点默认地址。设置页保存过的地址会覆盖它。 */
const DEFAULT_BASE_URL = 'https://agentrouter.org'

/**
 * 归一化站点根地址。
 *
 * 只接受不带账号密码、查询串和 hash 的 http(s) URL：站点客户端会把
 * `/api/...` 直接拼在 baseUrl 后面，带查询串或片段拼出来的地址不会是用户
 * 想要的。末尾斜杠去掉，pathname 原样保留（允许部署在子路径下的站点）。
 *
 * @param {unknown} value - 用户输入或配置里的地址。
 * @returns {string | undefined} 归一化后的地址；不合法时为 undefined。
 */
export function normalizeBaseUrl(value) {
  if (typeof value !== 'string') return undefined
  const raw = value.trim()
  if (raw === '') return undefined
  let url
  try {
    url = new URL(raw)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return undefined
  if (url.hostname === '') return undefined
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

/**
 * 可选的客户端 User-Agent 预设。
 *
 * 站点对 `/v1/*` 做了客户端检测：只放行 claude-cli / codex_cli_rs / cline 等
 * 特定客户端，其余 UA 一律返回 401 `unauthorized client detected`，与 API Key
 * 是否正确无关。DSH 会强制把每个 provider 请求的 UA 覆盖成自己的标识，插件
 * 无法在 profile 里改掉，所以默认由本机回环转发时补上站点放行的 UA。
 *
 * `deepseek-harness` 预设不替换 UA：仍然经过回环转发，但把 DSH 发来的
 * User-Agent 原样透传给站点，是否放行由站点当前的客户端检测决定。
 *
 * 这些 UA 字符串是各客户端的常见取值（随客户端版本变化），站点可能调整放行
 * 规则；面板里保留了切换入口，某个预设被拒绝时换一个即可。
 */
export const USER_AGENT_PRESETS = [
  { id: 'claude-code', label: 'Claude Code', userAgent: 'claude-cli/2.0.1 (external, cli)' },
  { id: 'codex', label: 'Codex', userAgent: 'codex_cli_rs/0.101.0' },
  { id: 'openclaw', label: 'OpenClaw', userAgent: 'openclaw/0.1.0' },
  { id: 'pi', label: 'Pi', userAgent: 'pi/0.1.0' },
  { id: 'opencode', label: 'OpenCode', userAgent: 'opencode/1.0.0' },
  { id: 'ohmyopencode', label: 'Oh My OpenCode', userAgent: 'ohmyopencode/1.0.0' },
  { id: 'kilo-code', label: 'Kilo Code', userAgent: 'kilo-code/1.0.0' },
  { id: 'roocode', label: 'Roo Code', userAgent: 'roocode/1.0.0' },
  { id: 'cline', label: 'Cline', userAgent: 'cline/1.0.0' },
  { id: 'crush', label: 'Crush', userAgent: 'crush/0.1.0' },
  { id: 'droid', label: 'Droid', userAgent: 'factory-cli/0.1.0' },
  { id: 'qwencode', label: 'Qwen Code', userAgent: 'qwencode/0.1.0' },
  { id: 'hermes', label: 'Hermes', userAgent: 'hermes/0.1.0' },
  { id: 'zcode', label: 'ZCode', userAgent: 'zcode/0.1.0' },
  { id: 'qoder', label: 'Qoder', userAgent: 'qoder/0.1.0' },
  { id: 'kimi-code', label: 'Kimi Code', userAgent: 'kimi-code/0.1.0' },
  { id: 'craft-agent', label: 'Craft Agent', userAgent: 'craft-agent/0.1.0' },
  { id: 'trae', label: 'Trae', userAgent: 'trae/0.1.0' },
  { id: 'github-copilot', label: 'GitHub Copilot', userAgent: 'github-copilot/0.1.0' },
  { id: 'workbuddy', label: 'WorkBuddy', userAgent: 'workbuddy/0.1.0' },
  { id: 'cursor', label: 'Cursor', userAgent: 'cursor/0.1.0' },
  { id: 'deepseek-harness', label: 'DeepSeek Harness（使用 DSH 自身 UA）', userAgent: null },
  { id: 'mimo-code', label: 'MiMo Code', userAgent: 'mimo-code/0.1.0' },
]

/** 模型请求从账号池取 Key 的方式。 */
export const KEY_STRATEGIES = ['manual', 'round-robin', 'fixed']

/** 未选择过时的默认取值方式：跟随「当前账号」。 */
export const DEFAULT_KEY_STRATEGY = 'manual'

/** 默认使用的 UA 预设（等价于旧版默认的 claude-cli UA）。 */
const DEFAULT_USER_AGENT_ID = 'claude-code'

/** 旧版配置里直接写 User-Agent 字符串的字段名，保留给配置迁移读取。 */
const LEGACY_USER_AGENT_FIELD = 'proxyUserAgent'
const LEGACY_DEFAULT_USER_AGENT = 'claude-cli/2.0.1 (external, cli)'

/** 可选思考等级 → 发往站点的 wire 值；`off` 用 null 表示「不带思考参数」。 */
export const REASONING_EFFORTS = {
  off: null,
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

/** 可选的默认思考等级；空字符串表示交给 DSH 的模型选择器决定。 */
export const REASONING_EFFORT_LEVELS = ['', ...Object.keys(REASONING_EFFORTS)]

/**
 * 设置页可选的上下文窗口（token）。
 *
 * DSH 的自动压缩阈值由上下文窗口推算：窗口越大，压缩越晚。窗口太小时，
 * DSH 预留输出 token 与 65536 的安全余量后可能没有足够的压缩空间，所以
 * 下限取 128000；上限留出余量给支持超长上下文的模型。1,000,000 与 DSH
 * pi-ai 的默认上下文窗口一致。
 */
export const CONTEXT_WINDOW_OPTIONS = [128000, 200000, 256000, 512000, 1000000]

/** 判断签到归属的自然日时使用的时区。站点面向国内用户，默认按北京时间。 */
const DEFAULT_TIME_ZONE = 'Asia/Shanghai'

/** 默认配置。 */
export const DEFAULT_CONFIG = {
  /** 站点根地址，不带尾斜杠。 */
  baseUrl: DEFAULT_BASE_URL,
  /** 选用的客户端 UA 预设 id；`custom` 表示读取 `customUserAgent`（见 USER_AGENT_PRESETS）。 */
  userAgent: DEFAULT_USER_AGENT_ID,
  /** 配置里自定义的 User-Agent 字符串（面板只列预设，此字段留给配置文件）。 */
  customUserAgent: '',
  /**
   * 解析后的回环转发 User-Agent（兼容旧代码/旧配置读取）。
   * deepseek-harness 预设（透传 DSH 自身 UA）时为空字符串。
   */
  proxyUserAgent: LEGACY_DEFAULT_USER_AGENT,
  /** 默认思考等级（pi-ai 的 route-level `reasoning`）；空字符串表示不设默认。 */
  reasoningEffort: '',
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
  /** 面板打开时刷新余额的间隔（分钟）。只在余额面板可见时计时。 */
  balanceRefreshMinutes: 3,
  /** 模型目录在后台自动刷新的间隔（分钟），与面板是否打开无关。 */
  modelRefreshMinutes: 300,
  /** 未在站点目录里声明时的上下文窗口；设置页保存的 contextWindow 会覆盖它。 */
  defaultContextWindow: 1000000,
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

/** 设置项允许的范围；超出范围的输入由 normalizeSettings 拒绝（而不是悄悄改小）。 */
export const SETTING_LIMITS = {
  balanceRefreshMinutes: { min: 1, max: 1440 },
  modelRefreshMinutes: { min: 1, max: 10080 },
  contextWindow: { min: 128000, max: 10000000 },
}

function asBoundedInt(value, fallback, { min, max }) {
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num)) return fallback
  const int = Math.floor(num)
  return int < min || int > max ? fallback : int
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

  if (input.baseUrl === undefined) {
    config.baseUrl = DEFAULT_CONFIG.baseUrl
  } else {
    const baseUrl = normalizeBaseUrl(input.baseUrl)
    if (baseUrl === undefined) {
      warn(`baseUrl "${String(input.baseUrl)}" 不是合法的 http(s) 站点根地址，已回落到 ${DEFAULT_CONFIG.baseUrl}`)
      config.baseUrl = DEFAULT_CONFIG.baseUrl
    } else {
      config.baseUrl = baseUrl
    }
  }
  config.proxyUserAgent = asString(input.proxyUserAgent, DEFAULT_CONFIG.proxyUserAgent)
  // UA：支持新预设 id、自定义字符串；旧配置只有 proxyUserAgent 时按字符串反查预设。
  let userAgentId
  if (typeof input.userAgent === 'string' && (input.userAgent === 'custom' || USER_AGENT_PRESETS.some(p => p.id === input.userAgent))) {
    userAgentId = input.userAgent
  }
  let customUserAgent = typeof input.customUserAgent === 'string' ? input.customUserAgent.trim() : ''
  if (/[\r\n]/.test(customUserAgent) || customUserAgent.length > 256) customUserAgent = ''
  if (userAgentId === undefined) {
    const legacy = asString(input[LEGACY_USER_AGENT_FIELD], LEGACY_DEFAULT_USER_AGENT)
    const matched = USER_AGENT_PRESETS.find(p => p.userAgent === legacy)
    if (matched !== undefined) {
      userAgentId = matched.id
    } else if (legacy !== LEGACY_DEFAULT_USER_AGENT) {
      userAgentId = 'custom'
      customUserAgent = legacy
    } else {
      userAgentId = DEFAULT_USER_AGENT_ID
    }
  }
  config.userAgent = userAgentId
  config.customUserAgent = customUserAgent
  config.proxyUserAgent = resolveUserAgent(config) ?? ''
  if (config.userAgent !== 'custom' && config.userAgent !== 'deepseek-harness' && config.proxyUserAgent === '') {
    warn(`userAgent 预设 "${config.userAgent}" 的 UA 为空，已回落到 ${DEFAULT_USER_AGENT_ID}`)
    config.userAgent = DEFAULT_USER_AGENT_ID
    config.proxyUserAgent = resolveUserAgent(config) ?? ''
  }
  if (config.userAgent === 'custom' && config.customUserAgent === '') {
    warn(`userAgent 预设是 custom 但缺少 customUserAgent，已回落到 ${DEFAULT_USER_AGENT_ID}`)
    config.userAgent = DEFAULT_USER_AGENT_ID
    config.proxyUserAgent = resolveUserAgent(config) ?? ''
  }
  config.reasoningEffort = typeof input.reasoningEffort === 'string' && REASONING_EFFORT_LEVELS.includes(input.reasoningEffort)
    ? input.reasoningEffort
    : DEFAULT_CONFIG.reasoningEffort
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
  config.balanceRefreshMinutes = asBoundedInt(input.balanceRefreshMinutes, DEFAULT_CONFIG.balanceRefreshMinutes, SETTING_LIMITS.balanceRefreshMinutes)
  // 兼容旧配置里按小时保存的 modelRefreshHours；同时存在时以分钟新字段为准。
  const legacyModelRefreshMinutes = input.modelRefreshMinutes === undefined && input.modelRefreshHours !== undefined
    ? Number(input.modelRefreshHours) * 60
    : undefined
  config.modelRefreshMinutes = asBoundedInt(
    legacyModelRefreshMinutes !== undefined ? legacyModelRefreshMinutes : input.modelRefreshMinutes,
    DEFAULT_CONFIG.modelRefreshMinutes,
    SETTING_LIMITS.modelRefreshMinutes,
  )
  config.defaultContextWindow = asBoundedInt(input.defaultContextWindow, DEFAULT_CONFIG.defaultContextWindow, SETTING_LIMITS.contextWindow)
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

/**
 * 取某个 UA 预设。
 * @param {string} id - 预设 id。
 * @returns {{ id: string, label: string, userAgent: string | null } | undefined}
 */
export function findUserAgentPreset(id) {
  return USER_AGENT_PRESETS.find(preset => preset.id === id)
}

/**
 * 解析配置当前生效的转发 UA。
 * @param {{ userAgent?: string, customUserAgent?: string, proxyUserAgent?: string }} config - 配置。
 * @returns {string | null} 要发给站点的 UA；`null` 表示透传 DSH 自己的 UA（仍走回环转发）。
 */
export function resolveUserAgent(config) {
  if (config.userAgent === 'custom') return config.customUserAgent ?? config.proxyUserAgent ?? null
  const preset = findUserAgentPreset(config.userAgent ?? '')
  if (preset !== undefined) return preset.userAgent
  return config.proxyUserAgent ?? null
}
