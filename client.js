/**
 * AgentRouter 连接器（Client 半区）。
 *
 * 两个落点：
 * - `plugins.bundle.config`（keyed，key = 本包包名）——插件详情页。`view === 'summary'`
 *   渲染成一行摘要，挂在插件卡片上；`view === 'page'` 只剩一句指向设置页的指引。
 * - `settings.section`（id = `agentrouter`）——DSH「设置」里的独立一页，分三个 tab：
 *   账号池（账号池、签到历史、开关）、模型（模型供应商与状态、模型请求与刷新）、
 *   诊断（站点、当前配置与高级信息）。
 *
 * 数据走同源 fetch 调 Host 的 `/plugin/dsh-connect-agentrouter/rpc`：第三方
 * bundle 无法在运行时注册新的 Remote 方法，webServer 路由是官方给的插件自有
 * HTTP 面。
 *
 * 样式只用 `--dsw-alias-*` 主题 token，跟随宿主明暗切换，不自带颜色常量。
 *
 * ── 交互取舍 ─────────────────────────────────────────────────
 * 1. **结论在账号池里**：账号卡直接显示今日签到与余额，设置页不再重复一份
 *    大字摘要；插件详情页只保留一句指向设置页的指引。
 * 2. **密码不回显**：Host 只返回用户名，不回传密码。要改密码就整组重填，
 *    避免「显示 ****」这种既泄露长度又没法确认的假象。
 * 3. **模型 Key 不用手贴**：登录成功后 Host 会复用/创建一个站点令牌并把
 *    key 写进凭据库，设置页只显示掩码与来源；手动粘贴保留为兜底。
 * 4. **保存即验证**：保存账号后不自动登录（可能触发站点风控），但把
 *    「立即签到」按钮放在旁边一步可达——那一步同时把模型 Key 准备好。
 * 5. **错误可操作**：每种失败都给出下一步做什么（去站点设密码 / 检查网络 /
 *    换 User-Agent），而不是把站点原始报文甩给用户。
 * 6. **不弹原生框**：清除凭据用就地二次确认。
 * 7. **代理原理要写明**：站点按 UA 拦截客户端这件事必须让用户知道，
 *    否则站点改白名单后他会以为插件坏了。
 * 8. **模型状态只显示站点给的**：可用率、延迟、心跳都来自站点「模型状态」页的
 *    接口（`/api/user/model-status`）。读不到就明说原因并给重试入口，不拿本地
 *    模型目录拼一份「看起来还行」的假状态——这个区块的用处正是发现模型挂了。
 */

window.__ModuleLoader__.load({
  id: 'dsh-connect-agentrouter',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    /** 本包的包名，也是 `plugins.bundle.config` 的 key。 */
    const PACKAGE_NAME = 'dsh-connect-agentrouter'
    /** RPC 地址。 */
    const RPC = '/plugin/dsh-connect-agentrouter/rpc'

    // ── Host 调用 ──────────────────────────────────────────────
    /**
     * 调一次 Host RPC。
     * @param {string} method - 方法名。
     * @param {object} [params] - 参数。
     * @returns {Promise<any>} 结果。
     */
    async function rpc(method, params) {
      const res = await fetch(RPC, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params }),
      })
      const data = await res.json().catch(() => ({ ok: false, error: '响应不是合法 JSON' }))
      if (!data.ok) {
        const error = new Error(data.error || `请求失败 (${res.status})`)
        error.code = data.code
        throw error
      }
      return data.result
    }

    // ── 状态文案 ───────────────────────────────────────────────
    /**
     * 把错误码翻成「下一步做什么」。
     *
     * 每个码都必须有出口：落到最后的 `return message` 会把站点原始报文
     * （很可能是英文）直接甩给用户，而那时他并不知道该做什么。
     */
    function explainError(result) {
      if (result === null || result === undefined) return ''
      const code = result.code
      const message = typeof result.message === 'string' ? result.message : ''
      if (code === 'NO_ACCOUNT') return '先在「账号池」里添加一个 AgentRouter 账号，之后每天会自动签到。'
      if (code === 'BAD_CREDENTIALS') {
        return '用户名或密码不正确，请核对后重填。如果你一直用 GitHub 登录、从没设过站点密码，先去 AgentRouter「个人设置 → 修改密码」设一个。'
      }
      if (code === 'NO_SITE_PASSWORD') {
        return '该账号还不能用密码登录。请到 AgentRouter「个人设置 → 修改密码」设置一个密码后再试。'
      }
      if (code === 'NETWORK') return '连不上 AgentRouter。检查本机网络，或在浏览器里确认 https://agentrouter.org 能打开。'
      if (code === 'RATE_LIMITED') return '请求太频繁被站点限流了，等一会儿插件会自动重试。'
      if (code === 'SITE_ERROR') {
        return 'AgentRouter 这次返回了异常，多半是站点临时故障。插件会在设定间隔后自动重试；如果一直这样，先用浏览器打开 https://agentrouter.org 看站点是否正常。'
      }
      if (code === 'ACCESS_TOKEN_INVALID') {
        // 本站没有 access token，登录态是 session cookie；两者都可能过期，说法要覆盖到。
        return '站点拒绝了登录会话（已过期或无效）。请在这个账号的编辑弹窗里重新保存一次账号密码，再点「自动获取模型 Key」。'
      }
      if (code === 'SESSION_INVALID') {
        return '站点登录成功但没下发会话（cookie），插件拿不到你的令牌列表。可以到 agentrouter.org/console/token 手动建一个令牌，粘到下面的输入框里兜底。'
      }
      if (code === 'TOKEN_API') {
        return '站点的令牌接口拒绝了这次请求。可以到 agentrouter.org/console/token 手动建一个令牌，粘到下面的输入框里兜底。'
      }
      if (code === 'KEY_SYNC_FAILED') {
        return '模型 Key 没能自动获取。点「自动获取模型 Key」重试，或手动粘贴一个 Key。'
      }
      if (code === 'STATE_CORRUPT') return '本地签到记录文件损坏，已自动重置。不影响签到，只是历史记录清空了。'
      if (message !== '') return message
      return '站点返回了未预期的结果，稍后会自动重试。'
    }

    /** 余额格式化：站点 quota 除以 quota_per_unit 得到美元。 */
    function formatBalance(balance) {
      if (balance === null || balance === undefined) return '—'
      // 站点登录接口的 quota 是脱敏值（本站恒 0），读不到真实余额时后端会把
      // balance 置为 null 并带 unknown 标记：这里宁可显示「—」，也不冒充 $0.0000。
      if (balance.unknown === true || typeof balance.balance !== 'number') return '—'
      const value = typeof balance.balance === 'number' ? balance.balance : 0
      // 余额常常很小（几美分），固定 4 位比 2 位更能看出变化。
      return `$${value.toFixed(4)}`
    }

    /** 历史列表一次最多显示多少条（与后端保留上限区分开）。 */
    const HISTORY_LIMIT = 20

    /**
     * 按签到判定用的时区格式化时间。
     *
     * 不能用 `toLocaleString()`：那跟随浏览器本地时区，与「今天算哪天」的
     * 判定时区（默认 Asia/Shanghai）不一致时，用户会对不上日期。
     * @param {string} iso - ISO 时间串。
     * @param {string} timeZone - IANA 时区名。
     * @returns {string} 本地化时间。
     */
    function formatTime(iso, timeZone) {
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return '—'
      try {
        return date.toLocaleString('zh-CN', { timeZone, hour12: false })
      } catch {
        return date.toLocaleString('zh-CN', { hour12: false })
      }
    }

    /**
     * 把 IANA 时区名翻成人话。普通用户不认识 `Asia/Shanghai`。
     * @param {string} timeZone - IANA 时区名。
     * @returns {string} 展示用名称。
     */
    function timeZoneLabel(timeZone) {
      if (timeZone === 'Asia/Shanghai') return '北京时间'
      if (timeZone === 'Asia/Tokyo') return '日本时间'
      if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return 'UTC'
      return timeZone
    }

    /** 相对时间，避免用户去算时间戳。 */
    function relativeTime(iso) {
      if (typeof iso !== 'string' || iso === '') return ''
      const then = Date.parse(iso)
      if (!Number.isFinite(then)) return ''
      const diff = Date.now() - then
      if (diff < 0) return '刚刚'
      const minutes = Math.floor(diff / 60000)
      if (minutes < 1) return '刚刚'
      if (minutes < 60) return `${minutes} 分钟前`
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return `${hours} 小时前`
      return `${Math.floor(hours / 24)} 天前`
    }

    // ── 模型状态文案 ───────────────────────────────────────────
    // 说明词与站点页面保持一致：用户可能两边对照着看，用词不同会增加理解成本。

    /** 单格心跳的等级。 */
    const TIER_LABELS = {
      ok: '可用',
      warn: '轻微异常',
      degraded: '明显异常',
      severe: '严重异常',
      bad: '完全不可用',
      none: '无调用',
    }
    /** 模型的整体状态。 */
    const MODEL_STATUS_LABELS = {
      operational: '正常',
      degraded: '降级',
      down: '不可用',
      no_traffic: '无流量',
    }
    /** 状态对应的徽标色调（`undefined` 走中性灰）。 */
    const MODEL_STATUS_TONES = {
      operational: 'ok',
      degraded: 'warn',
      down: 'error',
      no_traffic: undefined,
    }
    // 设置页的思考等级选项。真正的候选列表由 Host 给，这里只把等级翻成中文说明。
    const REASONING_EFFORT_LABELS = {
      off: 'off（关闭，不发送思考参数）',
      minimal: 'minimal（最低）',
      low: 'low（低）',
      medium: 'medium（中）',
      high: 'high（高）',
      xhigh: 'xhigh（很高）',
      max: 'max（最高）',
    }
    const REASONING_EFFORT_FALLBACK_LEVELS = ['', ...Object.keys(REASONING_EFFORT_LABELS)]
    /** 模型请求从账号池取 Key 的方式。 */
    const KEY_STRATEGY_LABELS = {
      manual: '手动（当前账号）',
      'round-robin': '轮询（每次请求换账号）',
      fixed: '固定账号',
    }
    // 设置页的上下文窗口兜底选项；正常情况下由 Host 的 state.contextWindowOptions 给出。
    const CONTEXT_WINDOW_FALLBACK_OPTIONS = [128000, 200000, 256000, 512000, 1000000]
    const CONTEXT_WINDOW_FALLBACK = 1000000
    /**
     * 把上下文窗口 token 数写成简短标签（如 128K、1M）。
     * @param {unknown} value - token 数。
     * @returns {string} 展示文本。
     */
    function contextWindowShort(value) {
      const num = Number(value)
      if (!Number.isFinite(num) || num <= 0) return '—'
      if (num >= 1000000) return `${Number((num / 1000000).toFixed(2))}M`
      return `${Math.round(num / 1000)}K`
    }
    /**
     * 设置页下拉里带精确数字的选项文案。
     * @param {unknown} value - token 数。
     * @returns {string} 展示文本。
     */
    function contextWindowOptionLabel(value) {
      const num = Number(value)
      const exact = String(num).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
      return `${contextWindowShort(num)}（${exact} tokens）`
    }
    /** 心跳/状态点颜色，全部走主题 token，跟随宿主明暗切换。 */
    const TIER_COLORS = {
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      degraded: 'var(--dsw-alias-state-warn-primary)',
      severe: 'var(--dsw-alias-state-error-primary)',
      bad: 'var(--dsw-alias-state-error-primary)',
      none: 'var(--dsw-alias-state-idle-primary)',
    }

    /**
     * 百分比。站点给的就是 0–100 的数；null 表示窗口内没有样本，显示占位。
     * @param {unknown} value - 原始值。
     * @returns {string} 展示文本。
     */
    function formatPercent(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return `${value.toFixed(2)}%`
    }

    /**
     * 毫秒延迟。0 与 null 都表示「没有可用样本」——显示成 `0 ms` 会让人以为
     * 模型快得离谱，其实是没调用。
     * @param {unknown} value - 原始值。
     * @returns {string} 展示文本。
     */
    function formatLatency(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—'
      return `${Math.round(value)} ms`
    }

    /**
     * 心跳条：一格对应 `bucketSeconds` 秒。
     *
     * 时间要按下标算：站点只给第一格的起始时间与格子宽度，
     * 第 i 格 = `(heartbeatStart + i * bucketSeconds) * 1000`。
     * @param {any} model - 一条模型状态。
     * @param {number} bucketSeconds - 每格秒数。
     * @param {string} timeZone - 展示用时区。
     * @returns {any} 渲染节点。
     */
    function heartbeatBar(model, bucketSeconds, timeZone) {
      const cells = Array.isArray(model?.heartbeat) ? model.heartbeat : []
      if (cells.length === 0) return h('span', { style: S.heroSub }, '—')
      const start = typeof model?.heartbeatStart === 'number' ? model.heartbeatStart : null
      return h('span', { style: S.heartbeat },
        cells.map((tier, index) => {
          const at = start === null
            ? ''
            : `${formatTime(new Date((start + index * bucketSeconds) * 1000).toISOString(), timeZone)} · `
          return h('span', {
            key: `${index}-${tier}`,
            title: `${at}${TIER_LABELS[tier] ?? tier}`,
            // 等分宽度：`flex-basis: 0` 会盖过 `width`，所以顺手把 width 置 auto，
            // 不然 72 格 × 7px 的旧定宽语义会让人误解。
            style: { ...S.heartbeatCell(tier), flex: '1 1 0', minWidth: 2, width: 'auto' },
          })
        }))
    }

    // ── 样式 ───────────────────────────────────────────────────
    const S = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
        fontSize: 13,
        color: 'var(--dsw-alias-label-primary)',
        lineHeight: 1.6,
      },
      hero: {
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'baseline',
        gap: 12,
        padding: '14px 16px',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
      },
      heroTitle: { fontSize: 15, fontWeight: 600 },
      heroSub: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
      balance: {
        marginLeft: 'auto',
        fontSize: 20,
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
      },
      /**
       * 状态圆点。`warn` 为 true 时用警告色：用于「登录了但额度没确认到账」，
       * 既不能报成功（绿）也不能报失败（灰/红）。
       */
      dot: (on, warn) => ({
        display: 'inline-block',
        width: 7,
        height: 7,
        borderRadius: '50%',
        marginRight: 6,
        background: on
          ? 'var(--dsw-alias-state-success-primary)'
          : warn
            ? 'var(--dsw-alias-state-warn-primary)'
            : 'var(--dsw-alias-state-idle-primary)',
      }),
      section: {
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '14px 16px',
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
      },
      // 设置页按「账号池 / 模型 / 诊断」分成三个 tab：一次只看一组相关配置，
      // 避免一屏纵向堆七八个分区。tab 栏样式只用宿主主题 token。
      tabs: {
        display: 'flex',
        gap: 4,
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      tab: (active) => ({
        font: 'inherit',
        fontSize: 13,
        fontWeight: active ? 600 : 500,
        padding: '8px 14px',
        marginBottom: -1,
        border: 'none',
        borderBottom: '2px solid ' + (active ? 'var(--dsw-alias-brand-primary)' : 'transparent'),
        background: 'transparent',
        color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
      }),
      tabPanel: {
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
      },
      sectionHead: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      sectionTitle: { fontSize: 13, fontWeight: 600 },
      sectionHint: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', margin: 0 },
      row: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
      label: {
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
        flex: '1 1 180px',
        minWidth: 140,
      },
      input: {
        font: 'inherit',
        fontSize: 13,
        padding: '6px 9px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        minWidth: 0,
      },
      button: (tone) => ({
        font: 'inherit',
        fontSize: 12,
        padding: '6px 12px',
        borderRadius: 6,
        cursor: 'pointer',
        border: '1px solid ' + (tone === 'primary' ? 'transparent' : 'var(--dsw-alias-border-l2)'),
        background: tone === 'primary'
          ? 'var(--dsw-alias-brand-primary)'
          : tone === 'danger' ? 'transparent' : 'var(--dsw-alias-bg-layer-2)',
        // 主题里的 brand-primary 在暗色下是浅色，前景必须用配套的
        // label-primary-foreground（暗色下是深色），写死 #fff 会和背景糊成一片。
        color: tone === 'primary'
          ? 'var(--dsw-alias-label-primary-foreground)'
          : tone === 'danger' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-primary)',
        opacity: 1,
      }),
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11,
        padding: '2px 5px',
        borderRadius: 4,
        background: 'var(--dsw-alias-bg-layer-2)',
        wordBreak: 'break-all',
      },
      notice: (tone) => ({
        display: 'flex',
        gap: 8,
        padding: '9px 11px',
        borderRadius: 7,
        fontSize: 12,
        lineHeight: 1.55,
        border: '1px solid ' + (tone === 'error'
          ? 'var(--dsw-alias-state-error-primary)'
          : tone === 'warn' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-border-l1)'),
        background: 'var(--dsw-alias-bg-layer-2)',
        color: tone === 'error'
          ? 'var(--dsw-alias-state-error-primary)'
          : tone === 'warn' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)',
      }),
      badge: (tone) => ({
        fontSize: 11,
        padding: '1px 7px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l1)',
        color: tone === 'ok'
          ? 'var(--dsw-alias-state-success-primary)'
          : tone === 'warn'
            ? 'var(--dsw-alias-state-warn-primary)'
            : tone === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        whiteSpace: 'nowrap',
      }),
      table: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
      th: {
        textAlign: 'left',
        fontWeight: 500,
        color: 'var(--dsw-alias-label-secondary)',
        padding: '4px 8px 4px 0',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        whiteSpace: 'nowrap',
      },
      td: {
        padding: '5px 8px 5px 0',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
        verticalAlign: 'top',
      },
      // 每个模型一块（见「模型状态」区块的说明）：块与块之间一条细线。
      statusRow: {
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        padding: '10px 0 12px',
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      // 心跳条：每格等高、等分整行宽度，颜色表示等级。
      // 为什么不用固定宽度：24 小时窗口默认 72 格，固定 7px + 间距要 600px 以上；
      // 等分后格子随容器伸缩，窄面板也能一眼看完整条，不会横向滚动。
      heartbeat: { display: 'flex', gap: 1, alignItems: 'stretch', width: '100%', height: 18 },
      heartbeatCell: (tier) => ({
        display: 'inline-block',
        width: 7,
        height: 18,
        borderRadius: 2,
        background: TIER_COLORS[tier] ?? TIER_COLORS.none,
      }),
      tileRow: { display: 'flex', gap: 24, flexWrap: 'wrap' },
      tile: { display: 'flex', flexDirection: 'column', gap: 2 },
      tileValue: { fontSize: 18, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
      tileLabel: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)' },
      summary: {
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
        display: 'flex',
        gap: 8,
        flexWrap: 'wrap',
        alignItems: 'center',
      },
      // 账号池：一个账号一张卡，窄面板下也能自然换行。
      pool: { display: 'flex', flexDirection: 'column', gap: 10 },
      dragHandle: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flex: 'none',
        width: 22,
        height: 22,
        padding: 0,
        borderRadius: 5,
        border: '1px solid transparent',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'grab',
        fontSize: 15,
        lineHeight: 1,
        userSelect: 'none',
      },
      accountCard: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '10px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      accountHead: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      accountName: { fontSize: 13, fontWeight: 600, wordBreak: 'break-all' },
      accountBalance: {
        marginLeft: 'auto',
        fontSize: 15,
        fontWeight: 600,
        fontVariantNumeric: 'tabular-nums',
      },
      accountMeta: {
        display: 'flex',
        gap: 10,
        flexWrap: 'wrap',
        alignItems: 'center',
        fontSize: 11,
        color: 'var(--dsw-alias-label-secondary)',
      },
      accountToggle: {
        display: 'flex',
        gap: 6,
        alignItems: 'center',
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
      },
      // 账号弹窗里的模型 Key 区域：与账号密码分开，但归属清楚。
      keyBox: {
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: '9px 10px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
      },
      keyHead: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      keyTitle: { fontSize: 12, fontWeight: 600 },
      // 弹窗：遮罩铺满视口，卡片在窄面板里也能自适应；不做 portal（宿主没有 ReactDOM 可用）。
      modalOverlay: {
        position: 'fixed',
        inset: 0,
        zIndex: 1000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        boxSizing: 'border-box',
        background: 'rgba(0, 0, 0, 0.45)',
      },
      modal: {
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        width: 'min(440px, 100%)',
        maxHeight: '90vh',
        overflow: 'auto',
        padding: 16,
        boxSizing: 'border-box',
        borderRadius: 12,
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        boxShadow: '0 20px 50px rgba(0, 0, 0, 0.28)',
      },
      modalHead: { display: 'flex', alignItems: 'center', gap: 8 },
      modalTitle: { fontSize: 15, fontWeight: 600 },
      modalClose: {
        marginLeft: 'auto',
        padding: '2px 7px',
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 20,
        lineHeight: 1,
        cursor: 'pointer',
      },
      modalFooter: { display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' },
    }

    // ── 小组件 ─────────────────────────────────────────────────
    function Badge({ children, tone }) {
      return h('span', { style: S.badge(tone) }, children)
    }

    function Notice({ children, tone }) {
      return h('div', { style: S.notice(tone), role: tone === 'error' ? 'alert' : undefined }, children)
    }

    /**
     * 一次性操作按钮：带 pending 与错误呈现，避免用户连点。
     *
     * `title` 用来解释「为什么点不动」——disabled 的元素不可聚焦，没有它
     * 用户连 hover 提示都拿不到，只能靠猜。
     */
    function ActionButton({ children, onClick, tone, disabled, busy, title }) {
      const isBusy = busy === true
      return h('button', {
        type: 'button',
        style: { ...S.button(tone), opacity: disabled || isBusy ? 0.55 : 1, cursor: disabled || isBusy ? 'default' : 'pointer' },
        disabled: disabled === true || isBusy,
        title: title ?? undefined,
        'aria-busy': isBusy ? 'true' : undefined,
        onClick,
      }, isBusy ? h('span', null, children, '（处理中…）') : children)
    }

    // ── 模型切换菜单的「最新心跳」 ───────────────────────────────
    // 设置页「模型状态」里的 72 格是历史；切换菜单的每行只放最后一格（最新状态），
    // 选模型时不用先打开设置页。数据来自同一份 Host state 的
    // modelStatus，不额外请求站点。
    //
    // 菜单是宿主（ModelSelect）画的，设置页的 state 到不了那里；每行
    // 的名字走 `conversation.input.model.label` 这个 single slot，所以
    // 只能登记进这个 slot。下面几段都在处理「宿主环境已经有人占了它」。

    const MODEL_LABEL_SLOT = 'conversation.input.model.label'

    /**
     * single slot 的 priority 越小越先渲染（只渲染第一个赢家）：
     * 0 是默认值，会静默输给已有的登记（不报错也看不见）；和已有的
     * 同值会 throw。写死 -110 是因为当前环境里 dsh-connect-workbuddy
     * 是 -105、dsh-connect-trae 是 -102——只需要比这两家再低一点；
     * -1000 这类极端值会把以后所有正常取值的插件永远压在后面。
     * 若将来别家更低，最坏结果只是这一格色块不显示，菜单本身不受影响。
     */
    const MODEL_LABEL_PRIORITY = -110

    /**
     * 菜单 label 共享的快照。
     *
     * 为什么放模块级：菜单里一行一个 label，10 个模型会挂 10 个组件；
     * 各自 rpc('state') 就会打 10 次。这里只留一份结果和一个 in-flight
     * 请求，所有 label 订阅它，state 回来时一起重渲染。
     */
    const MODEL_LABEL_TTL_MS = 15000
    const modelLabelWatch = {
      snapshot: null,
      inFlight: null,
      requestedAt: 0,
      listeners: new Set(),
    }

    /**
     * 一个模型的「最近一次有效心跳」。站点会在最近一格画灰（none = 窗口内无调用），
     * 直接拿最后一格展示会把明明刚成功过的模型显示成灰色；所以从后往前找第一个
     * 非灰格，全灰或没有心跳时才回落为最后一格。
     * @param {any} model - `state.modelStatus.models` 里的一项。
     * @param {number} bucketSeconds - 每格多少秒。
     * @returns {{ tier: string, index: number, at: number | null, successRate: number | null } | null}
     */
    function latestHeartbeatOf(model, bucketSeconds) {
      const heartbeat = Array.isArray(model?.heartbeat) ? model.heartbeat : []
      if (heartbeat.length === 0) return null
      let index = heartbeat.length - 1
      while (index >= 0 && (typeof heartbeat[index] !== 'string' || heartbeat[index] === '' || heartbeat[index] === 'none')) {
        index -= 1
      }
      if (index < 0) index = heartbeat.length - 1
      const tier = heartbeat[index]
      if (typeof tier !== 'string' || tier === '') return null
      const start = Number(model?.heartbeatStart)
      const at = Number.isFinite(start) && Number.isFinite(bucketSeconds) && bucketSeconds > 0
        ? (start + index * bucketSeconds) * 1000
        : null
      const successRate = typeof model?.successRate24h === 'number' && Number.isFinite(model.successRate24h)
        ? model.successRate24h
        : null
      return { tier, index, at, successRate }
    }

    /**
     * 从 Host state 摘出菜单真正需要的最小快照：每个模型最近一次有效心跳
     * （最后一格为灰时回退到前一个非灰状态，与设置页「模型状态」的文字保持一致）。
     * @param {any} state - `state` RPC 的返回。
     * @returns {{ providerId: string, timeZone: string | undefined, cells: any }} 快照。
     */
    function modelLabelSnapshotOf(state) {
      const bucketSeconds = Number(state?.modelStatus?.bucketSeconds)
      const timeZone = typeof state?.timeZone === 'string' && state.timeZone !== '' ? state.timeZone : undefined
      const cells = Object.create(null)
      const list = Array.isArray(state?.modelStatus?.models) ? state.modelStatus.models : []
      for (const model of list) {
        if (model === null || typeof model !== 'object' || typeof model.name !== 'string') continue
        const cell = latestHeartbeatOf(model, bucketSeconds)
        if (cell === null) continue
        cells[model.name] = { tier: cell.tier, at: cell.at, successRate: cell.successRate }
      }
      return {
        providerId: typeof state?.provider?.id === 'string' ? state.provider.id : '',
        timeZone,
        cells,
      }
    }

    /**
     * 拉一次 state 并通知正在显示的 label。
     * 失败静默：心跳只是一格颜色，绝不能因为它读不到就让菜单每行失去名字。
     */
    function refreshModelLabelWatch() {
      if (modelLabelWatch.inFlight !== null) return
      if (Date.now() - modelLabelWatch.requestedAt < MODEL_LABEL_TTL_MS) return
      modelLabelWatch.requestedAt = Date.now()
      modelLabelWatch.inFlight = rpc('state')
        .then((state) => {
          modelLabelWatch.snapshot = modelLabelSnapshotOf(state)
          for (const listener of [...modelLabelWatch.listeners]) listener(modelLabelWatch.snapshot)
        })
        .catch(() => {})
        .then(() => { modelLabelWatch.inFlight = null })
    }

    /**
     * 订阅共享快照。`enabled === false` 时不发 RPC：trigger 是整个输入区
     * 常驻的模型名，而色块只在菜单里显示，没必要为它拉数据。
     */
    function useModelLabelWatch(enabled) {
      const [snapshot, setSnapshot] = useState(modelLabelWatch.snapshot)
      useEffect(() => {
        if (!enabled) return undefined
        const listener = (next) => setSnapshot(next)
        modelLabelWatch.listeners.add(listener)
        // 挂载前可能已有别的 label 拉回来的快照，先同步一次再决定要不要拉。
        setSnapshot(modelLabelWatch.snapshot)
        refreshModelLabelWatch()
        return () => { modelLabelWatch.listeners.delete(listener) }
      }, [enabled])
      return snapshot
    }

    /**
     * 找「没有我们时本会赢」的那一家：priority 升序的第一个。
     *
     * 带 store / locale 或带参数 inject 的 entry 不委托——它依赖的注入面
     * 我们替它造不出来，硬画会出错。dsh-connect-workbuddy 的 label 没有
     * inject，dsh-connect-trae 的 inject 零参数，两家都可以委托。
     */
    function previousModelLabelEntry(slots) {
      let entries
      try {
        entries = slots.entries(MODEL_LABEL_SLOT)
      } catch {
        return undefined
      }
      if (!Array.isArray(entries)) return undefined
      return entries
        .filter((entry) => entry?.component !== undefined && entry.component !== ModelHeartbeatLabel)
        .filter((entry) => (entry.options?.priority ?? 0) > MODEL_LABEL_PRIORITY)
        .filter((entry) => entry.locale === undefined && entry.store === undefined)
        .filter((entry) => entry.inject === undefined || entry.inject.length === 0)
        .sort((left, right) => (left.options?.priority ?? 0) - (right.options?.priority ?? 0))[0]
    }

    /**
     * 把原赢家连同它自己的 inject 面（比如 trae 的 renderNext）画出来。
     * 这一步是「不弄丢别人已有效果」的全部：single slot 只画赢家，我们
     * 赢了以后 workbuddy 的倍率、限时标记、加载状态就没人画了。
     */
    function renderPreviousModelLabel(slots, ownerProps) {
      const entry = previousModelLabelEntry(slots)
      if (entry === undefined) return undefined
      try {
        const injected = typeof entry.inject === 'function' ? entry.inject() : {}
        return h(entry.component, { ...ownerProps, ...injected })
      } catch {
        return undefined
      }
    }

    /** 宿主 badge 的四种 tone，取色遵循宿主的 Tag 组件。 */
    const HOST_BADGE_STYLES = {
      neutral: { color: 'var(--dsw-alias-label-secondary)', background: 'var(--dsw-alias-bg-module-platform)' },
      info: {
        color: 'var(--dsw-alias-state-business-primary)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent)',
      },
      success: {
        color: 'var(--dsw-alias-state-success-primary)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent)',
      },
      warning: {
        color: 'var(--dsw-alias-state-warn-primary)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)',
      },
    }

    /**
     * 读宿主 badge。它是别的插件给的目录数据，形状完全不可信：不是 string
     * 或语言表、tone 未知、text 为空，都当「没有 badge」，绝不 throw。
     */
    function readHostBadge(badge) {
      if (typeof badge === 'string') {
        const text = badge.trim()
        return text === '' ? undefined : { label: text, tone: 'neutral' }
      }
      if (badge === null || typeof badge !== 'object') return undefined
      if (typeof badge.text === 'string') {
        const text = badge.text.trim()
        return text === '' ? undefined : { label: text, tone: HOST_BADGE_STYLES[badge.tone] ? badge.tone : 'neutral' }
      }
      if (badge.text !== null && typeof badge.text === 'object') {
        let tag = 'en'
        try { if (typeof navigator !== 'undefined' && navigator.language) tag = String(navigator.language).toLowerCase() } catch {}
        const table = badge.text
        const candidates = [table[tag], tag.split('-')[0], table.en]
        for (const candidate of candidates) {
          if (typeof candidate === 'string' && candidate.trim() !== '') {
            return { label: candidate.trim(), tone: HOST_BADGE_STYLES[badge.tone] ? badge.tone : 'neutral' }
          }
        }
      }
      return undefined
    }

    /** 宿主自己「名字 + model.badge」的兜底版式（trigger 是 badge 在前，菜单在后）。 */
    function HostModelLabel({ model, placement }) {
      const name = typeof model?.name === 'string' ? model.name : ''
      const badge = readHostBadge(model?.badge)
      if (badge === undefined) return h('span', null, name)
      const badgeNode = h('span', {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          flex: 'none',
          padding: '1px 8px',
          borderRadius: 999,
          fontSize: 11,
          lineHeight: '17px',
          fontWeight: 500,
          whiteSpace: 'nowrap',
          ...HOST_BADGE_STYLES[badge.tone],
        },
      }, badge.label)
      const nameNode = h('span', {
        style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
      }, name)
      return h('span', {
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          maxWidth: '100%',
          whiteSpace: 'nowrap',
          verticalAlign: 'baseline',
        },
      }, placement === 'trigger' ? badgeNode : nameNode, placement === 'trigger' ? nameNode : badgeNode)
    }

    /** 委托来的 label 若渲染时 throw，退到宿主版式；整个 single cell 不能因此被 React 卸掉。 */
    class ModelLabelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }
      static getDerivedStateFromError() { return { failed: true } }
      componentDidUpdate(previous) {
        if (previous.resetKey !== this.props.resetKey && this.state.failed) this.setState({ failed: false })
      }
      render() {
        return this.state.failed ? this.props.fallback : this.props.children
      }
    }

    /** 菜单 label 的包裹层：inline-flex 保证色块与名字垂直居中，截断仍由内层负责。 */
    const MODEL_LABEL_WRAP = {
      display: 'inline-flex',
      alignItems: 'center',
      minWidth: 0,
      maxWidth: '100%',
      verticalAlign: 'baseline',
    }

    /**
     * 最新一格的颜色块。只有 provider 与 model 都在快照里才画；没有数据就
     * 完全不加东西，退回「只有名字」——不能拿 unavailable 冒充一个状态。
     */
    function modelHeartbeatSquare(watch, provider, model) {
      if (watch === null || watch === undefined) return null
      if (watch.providerId === '' || watch.providerId !== provider?.id) return null
      const cell = watch.cells?.[model?.id]
      if (cell === undefined) return null

      const parts = ['最新心跳']
      if (cell.at !== null) parts.push(formatTime(new Date(cell.at).toISOString(), watch.timeZone))
      parts.push(TIER_LABELS[cell.tier] ?? cell.tier)
      if (cell.successRate !== null) parts.push(`近 24 小时可用率 ${formatPercent(cell.successRate)}`)
      const title = parts.join(' · ')

      return h('span', {
        role: 'img',
        'aria-label': title,
        title,
        'data-heartbeat-tier': cell.tier,
        style: {
          display: 'inline-block',
          flex: 'none',
          width: 8,
          height: 8,
          marginLeft: 6,
          borderRadius: 2,
          background: TIER_COLORS[cell.tier] ?? TIER_COLORS.none,
          verticalAlign: 'middle',
        },
      })
    }

    /**
     * 菜单每一行的 label：原赢家的内容 + 最新一格心跳。
     * trigger（输入框里常驻的模型名）只委托原内容、不画色块：色块是给
     * 「模型切换窗口」的，别让输入区无端多一个点。
     */
    function ModelHeartbeatLabel(props) {
      const { provider, model, placement, selected } = props
      const watch = useModelLabelWatch(placement !== 'trigger')
      const previous = typeof props.renderPreviousLabel === 'function'
        ? props.renderPreviousLabel({ provider, model, placement, selected })
        : undefined
      const fallback = h(HostModelLabel, { model, placement })
      const delegated = previous === undefined
        ? fallback
        : h(ModelLabelBoundary, { resetKey: previous.type, fallback }, previous)
      const square = placement === 'trigger' ? null : modelHeartbeatSquare(watch, provider, model)
      return h('span', { style: MODEL_LABEL_WRAP }, delegated, square)
    }

    // ── 模型选择器左侧的余额 ───────────────────────────────────
    // `conversation.input.right` 是宿主放在模型选择器前面的 session 级列表槽位
    // （见 dsh-client-ui-conversation 的 InputBar：right 菜单项之后才是 model）。
    // 和 Trae/WorkBuddy 的积分读数一样，先读 Host 自己的 modelSelection 投影；
    // 只有当前会话选择的 provider 就是本插件的 provider 时才渲染，别的模型下
    // 不占位置、也不轮询余额。
    const COMPOSER_BALANCE_SLOT = 'conversation.input.right'
    const COMPOSER_BALANCE_TTL_MS = 60_000

    const composerBalanceWatch = {
      snapshot: null,
      inFlight: null,
      requestedAt: 0,
      listeners: new Set(),
    }

    /** 投影里下一次实际会用到的 provider；`next` 优先于 `lastUsed`（与 Trae 的做法一致）。 */
    function selectedProviderOf(projection) {
      const provider = (projection?.next ?? projection?.lastUsed)?.provider
      if (typeof provider !== 'string' || provider === '') return undefined
      return provider.endsWith('-vision') ? provider.slice(0, -7) : provider
    }

    /**
     * 从 Host state 里取展示需要的余额快照。
     *
     * 余额归属「下一次模型请求会用来取 Key 的账号」（`keyRouting.selectedAccountId`），
     * 因此 fixed / round-robin 下不会拿错账号的余额；选不出 Key 时退回当前账号，
     * 让面板仍能显示账号余额（此时 tooltip 会说明暂无可用模型 Key）。
     */
    function composerBalanceSnapshotOf(state) {
      const accounts = Array.isArray(state?.accounts) ? state.accounts : []
      const routing = state?.keyRouting ?? {}
      const selectedId = typeof routing.selectedAccountId === 'string' && routing.selectedAccountId !== ''
        ? routing.selectedAccountId
        : (typeof state?.activeAccountId === 'string' ? state.activeAccountId : '')
      const account = accounts.find(entry => entry?.id === selectedId)
      return {
        providerId: typeof state?.provider?.id === 'string' ? state.provider.id : '',
        accountId: typeof account?.id === 'string' ? account.id : null,
        username: typeof account?.username === 'string' ? account.username : '',
        balance: account?.balance ?? null,
        selectedByStrategy: typeof routing.selectedAccountId === 'string' && routing.selectedAccountId !== '',
      }
    }

    /** 把新 state 派给所有正在显示的余额读数（也供设置页刷新后的 state 同步复用）。 */
    function publishComposerBalance(state) {
      const next = composerBalanceSnapshotOf(state)
      composerBalanceWatch.snapshot = next
      for (const listener of [...composerBalanceWatch.listeners]) listener(next)
      return next
    }

    /** 拉一次 state 更新余额快照。只是读已缓存的 state，不额外请求站点。 */
    function refreshComposerBalanceWatch(force = false) {
      if (composerBalanceWatch.inFlight !== null) return
      if (!force && Date.now() - composerBalanceWatch.requestedAt < COMPOSER_BALANCE_TTL_MS) return
      composerBalanceWatch.requestedAt = Date.now()
      composerBalanceWatch.inFlight = rpc('state')
        .then((state) => { publishComposerBalance(state) })
        .catch(() => { composerBalanceWatch.requestedAt = 0 })
        .then(() => { composerBalanceWatch.inFlight = null })
    }

    /**
     * 订阅共享余额快照。
     *
     * 第一次挂载可能还不知道配置里的 providerId，所以先用一次 state 了解它；
     * 确认是当前 provider 后才每分钟读一次 state（仍只是本机 RPC）。
     * 宿主不可用或 RPC 失败时保持静默，绝不因为一个读数影响输入区。
     */
    function useComposerBalanceWatch(provider) {
      const [snapshot, setSnapshot] = useState(composerBalanceWatch.snapshot)
      useEffect(() => {
        if (provider === undefined) return undefined
        const listener = (next) => setSnapshot(next)
        composerBalanceWatch.listeners.add(listener)
        setSnapshot(composerBalanceWatch.snapshot)
        refreshComposerBalanceWatch()
        let timer
        if (composerBalanceWatch.snapshot?.providerId === provider) {
          timer = setInterval(() => refreshComposerBalanceWatch(true), COMPOSER_BALANCE_TTL_MS)
        }
        return () => {
          composerBalanceWatch.listeners.delete(listener)
          if (timer !== undefined) clearInterval(timer)
        }
      }, [provider, snapshot?.providerId])
      return snapshot
    }

    /**
     * 输入区模型选择器左侧的余额读数。
     *
     * 不自动访问站点：显示 state 里已有的余额，点击时才 refreshBalance（可能触发
     * 一次登录，也就是当天的签到）。没有账号/余额读不到时显示 `余额 —`，但仍在
     * 选中 AgentRouter 模型时占位，用户一眼能看出是哪个账号的余额。
     */
    function ComposerBalanceGate(props) {
      const { useProjection } = props
      const projection = typeof useProjection === 'function' ? useProjection('modelSelection') : undefined
      const provider = selectedProviderOf(projection)
      const watch = useComposerBalanceWatch(provider)
      const [refreshing, setRefreshing] = useState(false)
      const [failed, setFailed] = useState(false)
      const mounted = useRef(true)
      useEffect(() => () => { mounted.current = false }, [])
      const accountId = typeof watch?.accountId === 'string' ? watch.accountId : ''
      const matches = provider !== undefined && watch !== null && watch.providerId === provider
      const onRefresh = useCallback(async () => {
        if (!matches || accountId === '' || refreshing) return
        setRefreshing(true)
        setFailed(false)
        try {
          const result = await rpc('refreshBalance', { accountId })
          if (result?.state !== undefined && result.state !== null) publishComposerBalance(result.state)
          else refreshComposerBalanceWatch(true)
        } catch {
          if (mounted.current) setFailed(true)
        } finally {
          if (mounted.current) setRefreshing(false)
        }
      }, [matches, accountId, refreshing])

      if (!matches) return null

      const balance = watch.balance
      const unknown = balance === null || balance === undefined || balance.unknown === true
        || typeof balance.balance !== 'number'
      const parts = ['AgentRouter 余额']
      if (watch.username !== '') parts.push(`账号 ${watch.username}`)
      else parts.push('还没有配置账号')
      if (unknown) parts.push('站点未返回余额')
      else if (typeof balance.at === 'string' && balance.at !== '') parts.push(`更新于 ${relativeTime(balance.at)}`)
      if (!watch.selectedByStrategy) parts.push('当前账号暂无可用模型 Key')
      parts.push(accountId === '' ? '在设置 → AgentRouter 添加账号后可刷新' : failed ? '刷新失败，点击重试' : '点击刷新余额')
      const title = parts.join(' · ')
      const label = `余额 ${formatBalance(balance)}`

      return h('button', {
        type: 'button',
        'data-agentrouter-balance': '',
        'aria-label': `${title}${refreshing ? '（正在刷新）' : ''}`,
        'aria-busy': refreshing ? 'true' : undefined,
        title,
        disabled: accountId === '' || refreshing,
        onClick: () => { void onRefresh() },
        style: {
          appearance: 'none',
          display: 'inline-flex',
          alignItems: 'center',
          alignSelf: 'stretch',
          padding: '2px 6px',
          border: 0,
          borderRadius: 6,
          background: 'transparent',
          color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))',
          font: 'inherit',
          fontSize: 12,
          lineHeight: '18px',
          whiteSpace: 'nowrap',
          fontVariantNumeric: 'tabular-nums',
          cursor: accountId === '' || refreshing ? 'default' : 'pointer',
          opacity: refreshing ? 0.55 : 1,
        },
      }, label)
    }

    // ── 插件详情页：指向设置页 ─────────────────────────────────
    /**
     * `plugins.bundle.config` 的 page 视图。
     * 签到、模型 Key、模型状态、签到历史等状态与全部配置都移到了
     * 「设置 → AgentRouter」；插件详情页只留一句指引。
     */
    function Panel() {
      return h('div', { style: S.root },
        h(Notice, null,
          h('div', null,
            h('div', null, '今日签到、模型 Key、模型状态与签到历史已移到「设置 → AgentRouter」。'),
            h('div', { style: { marginTop: 4 } }, '账号池、模型供应商和刷新节奏也在那里配置。'))))
    }

    // ── 设置页 ─────────────────────────────────────────────────
    /**
     * DSH「设置」里的独立一页（settings.section slot）。
     * 页面分成三个 tab，一次只展示一组内容：
     * - 账号池：账号池与模型 Key 取值方式、签到历史、开关；
     * - 模型：模型供应商与状态、模型请求与刷新；
     * - 诊断：站点地址、当前配置与高级信息。
     * 插件详情页只留指引。
     */
    function SettingsPage() {
      const [activeTab, setActiveTab] = useState('pool')
      const [state, setState] = useState(null)
      const [loadError, setLoadError] = useState('')
      const [actionError, setActionError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState('')
      // 添加/编辑账号都走弹窗：{ mode: 'add' | 'edit', id: string }，null 表示关闭。
      const [accountModal, setAccountModal] = useState(null)
      const [modalUsername, setModalUsername] = useState('')
      const [modalPassword, setModalPassword] = useState('')
      const [confirmDelete, setConfirmDelete] = useState('')
      // 账号弹窗里的模型 Key 草稿。Key 的输入、获取、验证与删除都只在弹窗内。
      const [modalKeyDraft, setModalKeyDraft] = useState('')
      const [confirmClearKey, setConfirmClearKey] = useState('')
      const [showModels, setShowModels] = useState(false)
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [siteDraft, setSiteDraft] = useState('')
      const [draggedAccountId, setDraggedAccountId] = useState('')
      const [dropTarget, setDropTarget] = useState(null)
      const [minutes, setMinutes] = useState('3')
      const [modelMinutes, setModelMinutes] = useState('300')
      const [userAgent, setUserAgent] = useState('')
      const [customUserAgent, setCustomUserAgent] = useState('')
      const [reasoningEffort, setReasoningEffort] = useState('')
      const [contextWindow, setContextWindow] = useState(String(CONTEXT_WINDOW_FALLBACK))
      const [retries, setRetries] = useState('5')
      const [siteTestResult, setSiteTestResult] = useState(null)
      const [dirty, setDirty] = useState(false)
      const [showHistory, setShowHistory] = useState(false)
      const [statusError, setStatusError] = useState('')
      const [balanceRefreshing, setBalanceRefreshing] = useState(false)
      const hydrated = useRef(false)
      const mounted = useRef(true)

      useEffect(() => () => { mounted.current = false }, [])

      const refresh = useCallback(async () => {
        try {
          const next = await rpc('state')
          if (!mounted.current) return
          setState(next)
          publishComposerBalance(next)
          setLoadError('')
          if (!hydrated.current) {
            hydrated.current = true
            setMinutes(String(next?.settings?.balanceRefreshMinutes ?? 3))
            setModelMinutes(String(next?.settings?.modelRefreshMinutes ?? 300))
            setUserAgent(String(next?.settings?.userAgent ?? next?.provider?.userAgentPreset ?? 'claude-code'))
            setCustomUserAgent(String(next?.settings?.customUserAgent ?? next?.provider?.customUserAgent ?? ''))
            setReasoningEffort(String(next?.settings?.reasoningEffort ?? ''))
            setContextWindow(String(next?.settings?.contextWindow ?? CONTEXT_WINDOW_FALLBACK))
            setRetries(String(next?.settings?.retries ?? next?.provider?.retry?.retries ?? 5))
            setSiteDraft(String(next?.settings?.baseUrl ?? next?.site?.baseUrl ?? ''))
          }
        } catch (error) {
          if (!mounted.current) return
          setLoadError(error instanceof Error ? error.message : String(error))
        }
      }, [])

      useEffect(() => { refresh() }, []) // eslint-disable-line react-hooks/exhaustive-deps

      /**
       * 模型状态由 Host 每 5 分钟刷新一次；设置页停在打开状态时也要把新结果读进来，
       * 否则用户看到的还是打开页面那一刻的旧状态。30 秒轮询只在设置页挂载期间运行。
       */
      useEffect(() => {
        const timer = setInterval(() => { refresh() }, 30000)
        return () => clearInterval(timer)
      }, [refresh])

      // 弹窗打开时按 Esc 关闭；只在弹窗期间挂监听，避免整个设置页常驻。
      useEffect(() => {
        if (accountModal === null) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            setAccountModal(null)
            setModalPassword('')
            setModalKeyDraft('')
            setConfirmClearKey('')
          }
        }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [accountModal])

      const run = useCallback(async (key, fn, successText) => {
        setBusy(key)
        setNotice('')
        setActionError('')
        try {
          const result = await fn()
          if (mounted.current) {
            setNotice(typeof successText === 'function' ? successText(result) : (successText ?? ''))
          }
          await refresh()
          return result
        } catch (error) {
          if (mounted.current) setActionError(error instanceof Error ? error.message : String(error))
          return undefined
        } finally {
          if (mounted.current) setBusy('')
        }
      }, [refresh])

      /** 把一条签到结果打成一句人话，账号卡片的「最近结果」用。 */
      const describeResult = (result) => {
        if (result === null || result === undefined) return '还没有签到记录'
        const when = typeof result.at === 'string' ? relativeTime(result.at) : ''
        if (result.ok !== true) {
          return `${when} 失败：${result.message || explainError(result) || '未知原因'}`.trim()
        }
        return `${when} ${result.message || '签到成功'}`.trim()
      }

      // ── 日常动作（今日签到 / 余额 / 模型状态）──────────────────
      const onCheckInAccount = (account) => run(`checkIn:${account.id}`, () => rpc('checkInNow', {
        accountId: account.id,
      }), (result) => {
        const attempt = result?.result
        if (attempt?.ok === true) {
          const base = attempt.message || '签到完成'
          // 登录同时把模型 Key 准备好了：顺手告诉用户，省得他去令牌页找。
          const key = attempt.apiKey
          if (key?.ok === true && key.skipped !== true) return `${base}；${key.message}`
          return base
        }
        throw new Error(attempt?.message || '签到没有成功，见下方说明')
      })

      const onRefreshAccount = (account) => run(`balance:${account.id}`, async () => {
        const result = await rpc('refreshBalance', { accountId: account.id })
        if (result?.ok === false) throw new Error(result.message || '刷新余额失败')
        return result
      }, (result) => `「${account.username}」余额已刷新：${formatBalance(result?.balance ?? null)}`)

      const onCheckInAll = () => run('checkInAll', () => rpc('checkInAll'), (result) => {
        const results = Array.isArray(result?.results) ? result.results : []
        const failed = results.filter(entry => entry?.ok === false).length
        return failed === 0
          ? `已尝试 ${results.length} 个账号，都成功了`
          : `已尝试 ${results.length} 个账号，其中 ${failed} 个失败，见卡片上的说明`
      })

      const onRefreshAll = () => run('balanceAll', async () => {
        const result = await rpc('refreshBalance', { all: true })
        const failed = (result?.results ?? []).filter(entry => entry?.ok === false).length
        if (failed > 0) throw new Error(`有 ${failed} 个账号余额没能刷新，见卡片上的说明`)
        return result
      }, '所有账号的余额已刷新')

      // 模型状态在页面中间靠下，报错也写在区块里：放到顶部提示用户得先往下找才能对上。
      const onRefreshModelStatus = async () => {
        setBusy('modelStatus')
        setStatusError('')
        setNotice('')
        try {
          await rpc('refreshModelStatus')
          if (mounted.current) await refresh()
        } catch (error) {
          if (mounted.current) setStatusError(error instanceof Error ? error.message : String(error))
        } finally {
          if (mounted.current) setBusy('')
        }
      }

      // 余额自动刷新：只在这个设置页挂载期间跑。
      // 进入设置页立刻刷一次（用户来这多半就是看余额），之后按设置里的间隔重复；
      // 离开设置页由 cleanup 停掉定时器，不在页面时不会再发刷新请求。
      // 模型目录的后台定时刷新在 Host 侧（lib/service.js），与设置页是否打开无关。
      const balanceMinutes = Math.max(1, Number(state?.settings?.balanceRefreshMinutes) || 3)
      const poolHasAccounts = Array.isArray(state?.accounts) && state.accounts.length > 0
      useEffect(() => {
        if (!poolHasAccounts) return undefined
        let cancelled = false
        const tick = async () => {
          if (cancelled) return
          if (mounted.current) setBalanceRefreshing(true)
          try {
            const result = await rpc('refreshBalance', { all: true })
            if (!cancelled && mounted.current && result?.state) {
              setState(result.state)
              publishComposerBalance(result.state)
            }
          } catch {
            // 静默：自动刷新失败不打断用户正在做的事，卡片上的「最近结果」会体现。
          } finally {
            if (!cancelled && mounted.current) setBalanceRefreshing(false)
          }
        }
        void tick()
        const timer = setInterval(tick, balanceMinutes * 60000)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [balanceMinutes, poolHasAccounts])

      const closeAccountModal = () => {
        setAccountModal(null)
        setModalPassword('')
        setModalKeyDraft('')
        setConfirmClearKey('')
      }

      const openAddAccount = () => {
        setNotice('')
        setActionError('')
        setModalUsername('')
        setModalPassword('')
        setModalKeyDraft('')
        setConfirmClearKey('')
        setAccountModal({ mode: 'add', id: '' })
      }

      const openEditAccount = (account) => {
        setNotice('')
        setActionError('')
        setModalUsername(account.username)
        setModalPassword('')
        setModalKeyDraft('')
        setConfirmClearKey('')
        setAccountModal({ mode: 'edit', id: account.id })
      }

      const onAddAccount = async () => {
        const result = await run('addAccount', async () => {
          const added = await rpc('addAccount', { username: modalUsername.trim(), password: modalPassword })
          // 新建后留在同一个弹窗里切到编辑态，用户可以立刻获取或验证这个账号的 Key。
          if (typeof added?.id === 'string' && added.id !== '') {
            setAccountModal({ mode: 'edit', id: added.id, justAdded: true })
            setModalUsername(typeof added.username === 'string' ? added.username : modalUsername.trim())
            setModalPassword('')
          }
          return added
        }, (result) => `账号「${result?.username ?? ''}」已加入账号池`)
        if (result !== undefined) {
          // 兼容只返回成功、没有 id 的实现：拿不到 id 就没法继续配置 Key，按旧行为关闭。
          if (typeof result?.id !== 'string' || result.id === '') setAccountModal(null)
          setModalPassword('')
        }
      }

      /**
       * 弹窗内获取/验证 Key 之前先确保账号已经落库。
       * 新建弹窗里第一次操作 Key 时自动保存账号并原地切到编辑态，避免 Key 没有账号可归属。
       */
      const ensureSavedAccountId = async () => {
        if (accountModal === null) throw new Error('账号弹窗已关闭，请重新打开')
        if (accountModal.mode === 'edit') return accountModal.id
        const added = await rpc('addAccount', { username: modalUsername.trim(), password: modalPassword })
        const id = typeof added?.id === 'string' ? added.id : ''
        if (id === '') throw new Error('账号已添加，但没有拿到账号 id，请刷新后重试')
        setAccountModal({ mode: 'edit', id, justAdded: true })
        setModalUsername(typeof added.username === 'string' ? added.username : modalUsername.trim())
        setModalPassword('')
        // run 只在成功后 refresh；第一次保存账号后接着操作的 Key 失败时，也要让列表跟上。
        await refresh()
        return id
      }

      const onSaveAccount = async () => {
        if (accountModal === null) return
        const id = accountModal.id
        const result = await run(`edit:${id}`, async () => {
          return rpc('saveAccount', { id, username: modalUsername.trim(), password: modalPassword })
        }, '账号资料已更新')
        if (result !== undefined) {
          setAccountModal(null)
          setModalPassword('')
          setModalKeyDraft('')
          setConfirmClearKey('')
        }
      }

      const onSetActive = (id) => run(`active:${id}`, () => rpc('setActiveAccount', { id }), '已切换当前账号')

      // 取值方式立即落库，不等底部「保存设置」：它只影响模型请求从哪个账号取 Key，
      // 和 UA / 刷新间隔那组表单是两套设置。
      const onSetKeyStrategy = (next) => {
        const pool = Array.isArray(state?.accounts) ? state.accounts : []
        const currentFixed = state?.settings?.keyAccountId ?? ''
        const fallbackFixed = pool.find(account => account.apiKey !== null && account.apiKey !== undefined)?.id
          ?? pool[0]?.id
          ?? ''
        return run('keyRouting', () => rpc('saveSettings', {
          keyStrategy: next,
          keyAccountId: next === 'fixed' ? (currentFixed || fallbackFixed) : '',
        }), (result) => `模型 Key 取值方式已改为「${KEY_STRATEGY_LABELS[result?.settings?.keyStrategy] ?? next}」`)
      }

      const onSetFixedAccount = (id) => run('keyRouting', () => rpc('saveSettings', {
        keyStrategy: 'fixed',
        keyAccountId: id,
      }), '固定取值的账号已更新')

      const onToggleAccount = (account) => run(`enable:${account.id}`, () => rpc('setAccountEnabled', {
        id: account.id,
        enabled: account.enabled === false,
      }), (result) => result?.enabled === false
        ? `已暂停「${account.username}」的自动签到`
        : `已恢复「${account.username}」的自动签到`)

      const onDeleteAccount = (id) => run(`delete:${id}`, async () => {
        await rpc('clearAccount', { id })
        setConfirmDelete('')
        setConfirmClearKey('')
        if (accountModal?.id === id) {
          setAccountModal(null)
          setModalKeyDraft('')
        }
      }, '账号已从账号池删除')

      // 自动取 Key：用已保存的账号登录站点 → 复用/创建专用令牌 → 存进凭据库。
      // 成功也不回显 key，只显示掩码。
      const onAcquireKey = () => run('acquireKey', async () => {
        const accountId = await ensureSavedAccountId()
        const result = await rpc('acquireApiKey', { accountId })
        setModalKeyDraft('')
        setConfirmClearKey('')
        return result
      }, (result) => result?.message || '已自动获取模型 Key')

      const onSaveKey = () => {
        const draft = modalKeyDraft.trim()
        return run('apiKey', async () => {
          const accountId = await ensureSavedAccountId()
          await rpc('saveApiKey', { accountId, apiKey: draft })
          setModalKeyDraft('')
          setConfirmClearKey('')
        }, 'API Key 已保存到该账号')
      }

      const onClearKey = () => run('clearKey', async () => {
        const accountId = await ensureSavedAccountId()
        await rpc('clearApiKey', { accountId })
        setConfirmClearKey('')
      }, '已删除该账号的模型 Key')

      // 验证通过就顺手存下来：否则用户看到「可用」会以为配好了，实际没落库，
      // 模型调用全是 401，而「保存 Key」还要再点一次。
      const onTestKey = () => {
        const candidate = modalKeyDraft.trim()
        return run('testApiKey', async () => {
          const accountId = await ensureSavedAccountId()
          const result = await rpc('testApiKey', {
            accountId,
            apiKey: candidate !== '' ? candidate : undefined,
          })
          if (result?.ok === true && candidate !== '') {
            await rpc('saveApiKey', { accountId, apiKey: candidate })
            setModalKeyDraft('')
            return { ...result, saved: true }
          }
          return result
        }, (result) => {
          if (result?.ok !== true) throw new Error(result?.message || 'API Key 验证失败')
          return result.saved === true
            ? `${result.message}；已自动保存`
            : result.message
        })
      }

      const onRefreshModels = () => run('models', async () => {
        const result = await rpc('refreshModels')
        return result
      }, (result) => `已从站点同步 ${result?.models?.length ?? 0} 个模型`)

      /**
       * 用表单里尚未保存的 UA 草稿试一次站点：不改设置，也不推进轮询游标。
       * 站点客户端白名单和 Key 是两回事，这里只回答「这个 UA 放不放行」。
       */
      const onTestSiteConfig = async () => {
        setBusy('testSiteConfig')
        setActionError('')
        setNotice('')
        setSiteTestResult(null)
        try {
          const result = await rpc('testSiteConfig', {
            userAgent,
            customUserAgent: customUserAgent.trim(),
          })
          if (mounted.current) setSiteTestResult(result)
        } catch (error) {
          if (mounted.current) setSiteTestResult({
            ok: false,
            message: error instanceof Error ? error.message : String(error),
          })
        } finally {
          if (mounted.current) setBusy('')
        }
      }

      // 站点地址独立保存：切换地址会清空旧站点的登录会话并重建模型供应商，
      // 所以不和下面的「保存设置」表单混在一起，避免保存刷新间隔时误触发。
      const onSaveSiteAddress = () => run('siteBaseUrl', async () => {
        const baseUrl = siteDraft.trim()
        if (baseUrl === '') throw new Error('请填写站点地址')
        const result = await rpc('saveSettings', { baseUrl })
        const saved = result?.settings?.baseUrl
        if (typeof saved === 'string' && saved !== '') setSiteDraft(saved)
        return result
      }, (result) => {
        const warnings = Array.isArray(result?.siteWarnings) ? result.siteWarnings : []
        return warnings.length === 0
          ? '站点地址已保存，站点状态与模型目录已按新地址重新读取'
          : `站点地址已保存，但新站点有内容暂未读到：${warnings.join('；')}`
      })

      const onSaveSettings = () => run('settings', async () => {
        const result = await rpc('saveSettings', {
          balanceRefreshMinutes: Number(minutes),
          modelRefreshMinutes: Number(modelMinutes),
          userAgent,
          customUserAgent: customUserAgent.trim(),
          reasoningEffort,
          contextWindow: Number(contextWindow),
          retries: Number(retries),
        })
        if (mounted.current) {
          setDirty(false)
          // 后端会 trim 自定义 UA；保存后用返回值回填，避免输入框里留着没保存的空格。
          const saved = result?.settings
          if (saved !== undefined && saved !== null) {
            if (typeof saved.userAgent === 'string') setUserAgent(saved.userAgent)
            if (typeof saved.customUserAgent === 'string') setCustomUserAgent(saved.customUserAgent)
            if (typeof saved.reasoningEffort === 'string') setReasoningEffort(saved.reasoningEffort)
            if (saved.contextWindow !== undefined) setContextWindow(String(saved.contextWindow))
            if (saved.retries !== undefined) setRetries(String(saved.retries))
          }
        }
        return result
      }, (result) => `已保存：余额每 ${result?.settings?.balanceRefreshMinutes ?? minutes} 分钟刷新，模型目录每 ${result?.settings?.modelRefreshMinutes ?? modelMinutes} 分钟刷新；UA、默认思考等级、上下文窗口（${contextWindowShort(result?.settings?.contextWindow ?? contextWindow)}）与失败自动重试 ${result?.settings?.retries ?? retries} 次已生效`)

      const onToggleCheckIn = () => run('checkInToggle', () => rpc('setCheckInEnabled', {
        enabled: state?.schedule?.enabled === false,
      }), (result) => result?.enabled === true ? '已开启自动签到' : '已暂停自动签到（仍可手动签到）')

      const onToggleProvider = () => run('providerToggle', () => rpc('setEnabled', {
        enabled: state?.provider?.enabled !== true,
      }), (result) => result?.enabled === true ? '已启用模型供应商' : '已停用模型供应商（签到不受影响）')

      if (loadError !== '' && state === null) {
        return h('div', { style: S.root },
          h(Notice, { tone: 'error' },
            h('div', null,
              h('div', null, '读取插件状态失败：', loadError),
              h('div', { style: { marginTop: 8 } },
                h(ActionButton, { onClick: refresh }, '重试')))))
      }
      if (state === null) {
        return h('div', { style: S.root }, h('div', { style: S.heroSub }, '正在读取状态…'))
      }

      const accountSet = state.account !== null
      const keySet = state.apiKey !== null
      const providerOk = state.provider?.registered === true
      const accounts = Array.isArray(state.accounts) ? state.accounts : []
      const keyRouting = state.keyRouting ?? {}
      const savedKeyStrategy = KEY_STRATEGY_LABELS[state.settings?.keyStrategy] !== undefined
        ? state.settings.keyStrategy
        : 'manual'
      const keyStrategy = keyRouting.strategy ?? savedKeyStrategy
      const keyEligible = Array.isArray(keyRouting.eligible)
        ? keyRouting.eligible
        : accounts
          .filter(account => account.apiKey !== null && account.apiKey !== undefined)
          .map(account => ({ id: account.id, username: account.username }))
      const keySelectedAccount = accounts.find(account => account.id === keyRouting.selectedAccountId)
      const keyLastAccount = accounts.find(account => account.id === keyRouting.lastAccountId)
      const keyFixedId = state.settings?.keyAccountId ?? ''
      const keyRoutingFallback = keyRouting.fallback === 'fixed-account-missing'
      const userAgentPresets = Array.isArray(state.userAgentPresets) ? state.userAgentPresets : []
      const reasoningLevels = Array.isArray(state.reasoningEffortLevels) && state.reasoningEffortLevels.length > 0
        ? state.reasoningEffortLevels
        : REASONING_EFFORT_FALLBACK_LEVELS
      // Host 给的选项之外，若当前保存的是自定义值（比如配置文件里写死的窗口），
      // 也把它挂进下拉，避免 select 悄悄显示成别的长度。
      const contextWindowOptions = Array.isArray(state.contextWindowOptions) && state.contextWindowOptions.length > 0
        ? state.contextWindowOptions
        : CONTEXT_WINDOW_FALLBACK_OPTIONS
      const contextWindowChoices = [...new Set(contextWindowOptions.map(Number).filter(num => Number.isFinite(num) && num > 0))]
      const currentContextWindow = Number(contextWindow)
      if (Number.isFinite(currentContextWindow) && currentContextWindow > 0 && !contextWindowChoices.includes(currentContextWindow)) {
        contextWindowChoices.push(currentContextWindow)
      }
      contextWindowChoices.sort((a, b) => a - b)
      const needsFirstRun = !accountSet || !keySet
      const checkInEnabled = state.schedule?.enabled !== false
      const providerEnabled = state.provider?.enabled === true
      const last = state.lastResult
      // 模型状态：站点看板最近一次快照，没读过就是 null。
      const modelStatus = state.modelStatus ?? null
      const statusModels = Array.isArray(modelStatus?.models) ? modelStatus.models : []
      const statusTiles = modelStatus?.tiles ?? null
      const modelsUp = typeof statusTiles?.modelsUp === 'number' ? statusTiles.modelsUp : null
      const modelsTotal = typeof statusTiles?.modelsTotal === 'number' ? statusTiles.modelsTotal : null
      // 顶部徽标只用站点给的汇总数字；没给就不猜。
      const statusOverall = modelsUp !== null && modelsTotal !== null && modelsTotal > 0
        ? modelsUp === modelsTotal
          ? { label: '全部可用', tone: 'ok' }
          : modelsUp > 0
            ? { label: `${modelsTotal - modelsUp} 个异常`, tone: 'warn' }
            : { label: '全部不可用', tone: 'error' }
        : null

      const activeAccount = accounts.find(account => account.active === true)
      const modalAccount = accountModal === null
        ? undefined
        : accounts.find(account => account.id === accountModal.id)
      const modalKeySaved = modalAccount !== undefined
        && modalAccount.apiKey !== null && modalAccount.apiKey !== undefined
      const modalKeyNeedsCredentials = accountModal !== null && accountModal.mode === 'add'
        && (modalUsername.trim() === '' || modalPassword === '')

      // ── 账号拖动 / 键盘排序 ─────────────────────────────────
      const onReorderAccounts = (ids) => run('accountOrder',
        () => rpc('reorderAccounts', { ids }),
        '账号顺序已保存')

      const onMoveAccountBy = (accountId, delta) => {
        if (busy !== '') return
        const ids = accounts.map(account => account.id)
        const from = ids.indexOf(accountId)
        const to = from + delta
        if (from < 0 || to < 0 || to >= ids.length) return
        const [moved] = ids.splice(from, 1)
        ids.splice(to, 0, moved)
        setDropTarget(null)
        void onReorderAccounts(ids)
      }

      const onAccountDragStart = (event, account) => {
        if (busy !== '' || accounts.length < 2) {
          event.preventDefault()
          return
        }
        setDraggedAccountId(account.id)
        setDropTarget(null)
        const transfer = event.dataTransfer
        if (transfer !== undefined && transfer !== null) {
          try {
            transfer.effectAllowed = 'move'
            transfer.setData?.('text/plain', account.id)
            const card = event.currentTarget.closest?.('[data-account-id]')
            if (card !== null && card !== undefined) transfer.setDragImage?.(card, 20, 20)
          } catch {
            // jsdom / 老浏览器不一定实现 DataTransfer 的写入，拖动状态仍由 React state 驱动。
          }
        }
      }

      const onAccountDragOver = (event, account) => {
        if (draggedAccountId === '' || busy !== '' || draggedAccountId === account.id) return
        event.preventDefault()
        if (event.dataTransfer !== undefined && event.dataTransfer !== null) {
          try { event.dataTransfer.dropEffect = 'move' } catch {}
        }
        const rect = event.currentTarget.getBoundingClientRect()
        const after = event.clientY > rect.top + rect.height / 2
        setDropTarget(prev => prev !== null && prev.id === account.id && prev.after === after
          ? prev
          : { id: account.id, after })
      }

      const onAccountDrop = (event, account) => {
        if (draggedAccountId === '' || busy !== '') return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        const after = dropTarget !== null && dropTarget.id === account.id
          ? dropTarget.after
          : event.clientY > rect.top + rect.height / 2
        const sourceId = draggedAccountId
        setDraggedAccountId('')
        setDropTarget(null)
        if (sourceId === account.id) return
        const ids = accounts.map(entry => entry.id)
        const from = ids.indexOf(sourceId)
        const target = ids.indexOf(account.id)
        if (from < 0 || target < 0) return
        ids.splice(from, 1)
        const insertAt = ids.indexOf(account.id) + (after ? 1 : 0)
        ids.splice(insertAt, 0, sourceId)
        if (ids.join('\0') === accounts.map(entry => entry.id).join('\0')) return
        void onReorderAccounts(ids)
      }

      const onAccountDragEnd = () => {
        setDraggedAccountId('')
        setDropTarget(null)
      }

      const TABS = [
        { id: 'pool', label: '账号池' },
        { id: 'model', label: '模型' },
        { id: 'diagnostics', label: '诊断' },
      ]

      return h('div', { style: S.root },
        notice !== '' ? h(Notice, null, notice) : null,
        actionError !== '' ? h(Notice, { tone: 'error' }, actionError) : null,
        loadError !== '' ? h(Notice, { tone: 'error' }, `状态刷新失败：${loadError}`) : null,
        state.credentialAvailable === false
          ? h(Notice, { tone: 'error' },
            h('div', null,
              h('div', null, '当前 DSH 组合没有凭据服务，插件无法保存账号与 API Key。'),
              h('div', { style: { marginTop: 4 } },
                '签到与模型供应商仍会在已配置的情况下工作，但在这个组合里没法完成配置。')))
          : null,

        // ── 上次结果 ───────────────────────────────────────────
        last !== null && last !== undefined && last.ok !== true
          ? h(Notice, { tone: 'error' },
            h('div', null,
              h('div', null, `上次尝试失败（${relativeTime(last.at)}）：${last.message || '未知原因'}`),
              h('div', { style: { marginTop: 4 } }, explainError(last))))
          : null,
        // 登录成功但额度没确认到账：中性提示，不是错误。
        last !== null && last !== undefined && last.ok === true && last.credited !== true
          ? h(Notice, null,
            h('div', null,
              h('div', null, `上次登录（${relativeTime(last.at)}）：${last.message || '登录成功'}`),
              h('div', { style: { marginTop: 4 } },
                '站点这次没有确认额度是否到账。若余额和昨天一样，可能今天已经签过；明天插件会自动再试。')))
          : null,
        // 登录成功但模型 Key 没同步成功：单独提示，别混进「签到失败」里。
        last !== null && last !== undefined && last.ok === true && last.apiKey?.ok === false
          ? h(Notice, { tone: 'error' },
            h('div', null,
              h('div', null, `模型 Key 没能自动获取：${last.apiKey.message || '未知原因'}`),
              h('div', { style: { marginTop: 4 } }, explainError(last.apiKey))))
          : null,

        // ── 分区 tab ───────────────────────────────────────────
        h('div', { style: S.tabs, role: 'tablist', 'aria-label': 'AgentRouter 设置分区' },
          TABS.map(tab => h('button', {
            key: tab.id,
            type: 'button',
            role: 'tab',
            id: `agentrouter-tab-${tab.id}`,
            'data-tab': tab.id,
            'aria-selected': activeTab === tab.id,
            'aria-controls': `agentrouter-tabpanel-${tab.id}`,
            style: S.tab(activeTab === tab.id),
            onClick: () => setActiveTab(tab.id),
          }, tab.label))),
        h('div', {
          style: S.tabPanel,
          role: 'tabpanel',
          id: `agentrouter-tabpanel-${activeTab}`,
          'aria-labelledby': `agentrouter-tab-${activeTab}`,
          'data-tab-panel': activeTab,
        },

        // ── 首次配置引导 ───────────────────────────────────────
        activeTab === 'pool' && needsFirstRun
          ? h('div', { style: S.section },
            h('div', { style: S.sectionTitle }, '三步用起来'),
            h('ol', { style: { margin: '4px 0 0', paddingLeft: 20, fontSize: 12, lineHeight: 1.8 } },
              h('li', null,
                '在下面的账号池里点',
                h('strong', null, '「添加账号」'),
                '，在弹窗里填 AgentRouter 用户名和密码并确认添加（用于每天自动登录领额度，也用于自动获取模型 Key；有多个账号就一个一个加）'),
              h('li', null,
                '刚添加的弹窗会留在编辑状态，点「自动获取模型 Key」→ ',
                h('strong', null, '插件登录站点、复用或创建一个专用令牌'),
                '并把 key 存进凭据库（不想自动获取也可以手动粘一个兜底）'),
              h('li', null, '在本页的账号池里点「立即签到」确认一次，看到余额就算通了')),
            h('p', { style: { ...S.sectionHint, margin: '8px 0 0' } },
              '账号密码只用来登录站点，模型 Key 才是调用模型用的凭据。两者插件都会存进 DSH 的凭据库；每次登录成功后，模型 Key 也会自动确认一遍是否仍然可用。'))
          : null,

        // ── 诊断 tab：站点地址 ─────────────────────────────────
        activeTab === 'diagnostics'
          ? h('div', { style: S.section, 'data-section': 'site' },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '站点'),
            h(Badge, null, '所有账号共用')),
          h('div', { style: { ...S.row, alignItems: 'flex-end' } },
            h('label', { style: { ...S.label, flex: '1 1 360px' } }, '站点地址',
              h('input', {
                style: S.input,
                type: 'url',
                value: siteDraft,
                spellCheck: false,
                autoComplete: 'off',
                placeholder: 'https://agentrouter.org',
                disabled: busy !== '',
                onChange: (event) => setSiteDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && busy === '' && siteDraft.trim() !== state.site.baseUrl) {
                    event.preventDefault()
                    void onSaveSiteAddress()
                  }
                },
              })),
            h(ActionButton, {
              onClick: onSaveSiteAddress,
              busy: busy === 'siteBaseUrl',
              disabled: busy !== '' || siteDraft.trim() === '' || siteDraft.trim() === state.site.baseUrl,
              title: siteDraft.trim() === state.site.baseUrl ? '地址没有修改' : undefined,
            }, '保存站点地址')),
          h('p', { style: S.sectionHint },
            '签到、自动获取模型 Key、刷新余额和模型请求都会走这个地址。通常填 https://agentrouter.org（可带部署子路径，不能带查询参数或 # 片段）。修改并保存后会清空旧站点的登录会话和模型状态缓存，并按新地址重新读取站点信息与模型目录；账号密码和模型 Key 保留。'))
          : null,

        // ── 账号池 tab：账号池 ─────────────────────────────────
        activeTab === 'pool'
          ? h('div', { style: S.section, 'data-section': 'account-pool' },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '① 账号池'),
            accounts.length === 0
              ? h(Badge, null, '空')
              : h(Badge, { tone: 'ok' }, `${accounts.length} 个账号`),
            h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h(ActionButton, {
                onClick: onCheckInAll,
                busy: busy === 'checkInAll',
                disabled: accounts.length === 0 || busy !== '',
                title: accounts.length === 0 ? '先添加一个账号' : '只签到勾选了「自动签到（仅此账号）」的账号',
              }, '全部签到'),
              h(ActionButton, {
                onClick: onRefreshAll,
                busy: busy === 'balanceAll',
                disabled: accounts.length === 0 || busy !== '',
              }, '全部刷新余额'),
              h(ActionButton, {
                tone: 'primary',
                onClick: openAddAccount,
                disabled: busy !== '',
              }, '添加账号'))),
          h('p', { style: S.sectionHint },
            '每个账号一份独立的用户名密码和模型 Key，存在 DSH 的凭据库里。当前账号决定签到与模型状态读谁，取值方式为「手动（当前账号）」时也用它取模型 Key（在上方「模型 Key 取值」里切换）。「自动签到（仅此账号）」按账号单独开关：只有勾选的账号才会每天自动登录领额度；未勾选的仍可手动签到。'),
          h('div', { style: { ...S.keyBox, marginTop: 4 } },
            h('div', { style: S.keyHead },
              h('span', { style: S.keyTitle }, '模型 Key 取值'),
              h(Badge, null, `下次用：${keySelectedAccount?.username ?? '暂无可用 Key'}`),
              keyLastAccount !== undefined
                ? h('span', { style: { ...S.sectionHint, margin: 0 } }, `上次用：${keyLastAccount.username}`)
                : null),
            h('div', { style: S.row },
              h('label', { style: { ...S.label, flex: '1 1 220px' } }, '每次模型请求从账号池怎么取 Key',
                h('select', {
                  style: S.input,
                  value: savedKeyStrategy,
                  disabled: busy !== '' || accounts.length === 0,
                  onChange: (event) => { void onSetKeyStrategy(event.target.value) },
                },
                h('option', { value: 'manual' }, KEY_STRATEGY_LABELS.manual),
                h('option', { value: 'round-robin' }, KEY_STRATEGY_LABELS['round-robin']),
                h('option', { value: 'fixed' }, KEY_STRATEGY_LABELS.fixed))),
              savedKeyStrategy === 'fixed'
                ? h('label', { style: { ...S.label, flex: '1 1 220px' } }, '固定使用这个账号的 Key',
                  h('select', {
                    style: S.input,
                    value: keyFixedId,
                    disabled: busy !== '' || accounts.length === 0,
                    onChange: (event) => { void onSetFixedAccount(event.target.value) },
                  },
                  accounts.length === 0 ? h('option', { value: '' }, '账号池是空的') : null,
                  keyFixedId !== '' && !accounts.some(account => account.id === keyFixedId)
                    ? h('option', { value: keyFixedId }, '原账号已不存在')
                    : null,
                  accounts.map(account => h('option', { key: account.id, value: account.id },
                    `${account.username}${account.apiKey !== null && account.apiKey !== undefined ? '' : '（未配置 Key）'}`))))
                : savedKeyStrategy === 'manual'
                  ? h('label', { style: { ...S.label, flex: '1 1 220px' } }, '当前账号（手动取值用它）',
                    h('select', {
                      style: S.input,
                      value: activeAccount?.id ?? '',
                      disabled: busy !== '' || accounts.length === 0,
                      onChange: (event) => { void onSetActive(event.target.value) },
                    },
                    accounts.length === 0 ? h('option', { value: '' }, '账号池是空的') : null,
                    activeAccount === undefined ? h('option', { value: '' }, '未设置当前账号') : null,
                    accounts.map(account => h('option', { key: account.id, value: account.id },
                      `${account.username}${account.apiKey !== null && account.apiKey !== undefined ? '' : '（未配置 Key）'}`))))
                  : null),
            h('p', { style: S.sectionHint },
              keyStrategy === 'round-robin'
                ? `每次模型请求按账号池顺序使用下一把有 Key 的 Key（当前 ${keyEligible.length} 个可用）；同一次请求的重试沿用同一把。不会改变「当前账号」，重启后从账号池顺序重新开始。`
                : keyStrategy === 'fixed'
                  ? '始终使用固定账号的模型 Key，不受「当前账号」影响。这个账号被删除时会自动回退为手动（当前账号）。'
                  : '每次模型请求使用「当前账号」的模型 Key。在右边直接切换当前账号，或点账号卡片的「设为当前」；已经发出的请求不受影响。'),
            keyStrategy === 'round-robin'
              ? h('p', { style: S.sectionHint },
                `参与轮询：${keyEligible.length === 0 ? '暂无有 Key 的账号' : keyEligible.map(entry => entry.username).join(' → ')}`)
              : null,
            keyRoutingFallback
              ? h(Notice, null,
                '原来固定使用的账号已不在账号池，模型请求已临时回退为「手动（当前账号）」。重新选一个固定账号即可恢复，或把取值方式改回手动。')
              : null),
          accounts.length === 0
            ? h(Notice, null, '账号池是空的。点「添加账号」后，插件才能自动签到、取模型 Key。')
            : h('div', { style: S.pool }, accounts.map(account => {
              const keySaved = account.apiKey !== null && account.apiKey !== undefined
              const dragging = draggedAccountId === account.id
              const drop = dropTarget !== null && dropTarget.id === account.id && !dragging ? dropTarget : null
              return h('div', {
                key: account.id,
                'data-account-id': account.id,
                'data-drop-position': drop === null ? undefined : drop.after ? 'after' : 'before',
                style: {
                  ...S.accountCard,
                  opacity: dragging ? 0.5 : 1,
                  borderColor: drop === null ? 'var(--dsw-alias-border-l1)' : 'var(--dsw-alias-brand-primary)',
                  boxShadow: drop === null
                    ? undefined
                    : drop.after
                      ? 'inset 0 -3px 0 0 var(--dsw-alias-brand-primary)'
                      : 'inset 0 3px 0 0 var(--dsw-alias-brand-primary)',
                },
                onDragOver: event => onAccountDragOver(event, account),
                onDrop: event => onAccountDrop(event, account),
              },
                h('div', { style: S.accountHead },
                  h('button', {
                    type: 'button',
                    style: S.dragHandle,
                    draggable: accounts.length > 1 && busy === '',
                    disabled: accounts.length < 2 || busy !== '',
                    'aria-label': `拖动排序：${account.username}；聚焦后可按上下方向键移动`,
                    title: accounts.length < 2
                      ? '至少两个账号后才能调整顺序'
                      : '拖动调整账号顺序；聚焦后按 ↑/↓ 也可移动',
                    onDragStart: event => onAccountDragStart(event, account),
                    onDragEnd: onAccountDragEnd,
                    onKeyDown: (event) => {
                      if (event.key === 'ArrowUp') {
                        event.preventDefault()
                        onMoveAccountBy(account.id, -1)
                      } else if (event.key === 'ArrowDown') {
                        event.preventDefault()
                        onMoveAccountBy(account.id, 1)
                      }
                    },
                  }, '⋮⋮'),
                  h('span', { style: S.accountName }, account.username),
                  account.active ? h(Badge, { tone: 'ok' }, '当前账号') : null,
                  account.enabled === false ? h(Badge, null, '不自动签到') : null,
                  h('span', { style: S.accountBalance }, formatBalance(account.balance))),
                h('div', { style: S.accountMeta },
                  // 站点把「今天登录过」和「刚发放额度」混成一个标记、余额又常读不到：
                  // 已登录但未确认到账时不能直接显示成绿色「已签到」。
                  account.creditedToday === true
                    ? h(Badge, { tone: 'ok' }, '今日已签到')
                    : account.checkedInToday === true
                      ? h(Badge, { tone: 'warn' }, '今日已登录，站点未确认签到')
                      : h(Badge, account.lastResult?.ok === false ? 'warn' : null, '今日未签到'),
                  keySaved
                    ? h(Badge, { tone: 'ok' }, `模型 Key ${account.apiKey.source === 'auto' ? '自动获取' : '手动填写'} ${account.apiKey.preview}`)
                    : h(Badge, { tone: 'warn' }, '模型 Key 未配置'),
                  account.keySync !== null && account.keySync !== undefined && account.keySync.ok === false
                    ? h(Badge, { tone: 'warn' }, '模型 Key 获取失败')
                    : null,
                  h('span', null, describeResult(account.lastResult)),
                  account.lastSuccessDate ? h('span', null, `签到日期 ${account.lastSuccessDate}`) : null,
                  account.balance?.unknown === true
                    ? h('span', null, '站点未返回余额')
                    : account.balance?.at ? h('span', null, `余额更新于 ${relativeTime(account.balance.at)}`) : null),
                h('div', { style: S.row },
                  h('label', {
                    style: S.accountToggle,
                    title: '勾选后，每天的自动签到只处理这个账号；不勾选就跳过，仍可在本页手动签到。',
                  },
                  h('input', {
                    type: 'checkbox',
                    checked: account.enabled !== false,
                    disabled: busy !== '',
                    onChange: () => onToggleAccount(account),
                  }),
                  '自动签到（仅此账号）'),
                  h(ActionButton, {
                    onClick: () => onCheckInAccount(account),
                    busy: busy === `checkIn:${account.id}`,
                    disabled: busy !== '',
                  }, '立即签到'),
                  h(ActionButton, {
                    onClick: () => onRefreshAccount(account),
                    busy: busy === `balance:${account.id}`,
                    disabled: busy !== '',
                  }, '刷新余额'),
                  !account.active
                    ? h(ActionButton, {
                      onClick: () => onSetActive(account.id),
                      busy: busy === `active:${account.id}`,
                      disabled: busy !== '',
                    }, '设为当前')
                    : null,
                  h(ActionButton, { onClick: () => openEditAccount(account) }, '编辑'),
                  confirmDelete === account.id
                    ? h('span', { style: { ...S.row, gap: 12 } },
                      h(ActionButton, {
                        tone: 'danger',
                        onClick: () => onDeleteAccount(account.id),
                        busy: busy === `delete:${account.id}`,
                      }, '确认删除'),
                      h(ActionButton, { onClick: () => setConfirmDelete('') }, '取消'))
                    : h(ActionButton, { onClick: () => setConfirmDelete(account.id) }, '删除'))
              )
            })),
          accounts.length > 1
            ? h('p', { style: S.sectionHint },
              '拖动账号卡片左侧的 ⋮⋮ 手柄调整顺序；聚焦手柄后也可按 ↑/↓ 移动。轮询取值会按账号池的新顺序执行。')
            : null,
          state.schedule?.enabled === false
            ? h(Notice, null,
              h('div', null,
                '自动签到已暂停（在下面的开关里可以恢复）。插件不会每天自动登录，但本页的「立即签到」仍然可用。'))
            : null,
          h(Notice, null,
            h('div', null,
              h('strong', null, '注意：'),
              '如果某个账号当初是用 GitHub 授权注册的 AgentRouter、从没设过站点密码，需要先到站点「个人设置 → 修改密码」设置一个密码，插件才能登录。')),
          h('p', { style: S.sectionHint },
            '添加账号不会自动把它设为当前账号；密码只保存在 DSH 的凭据库里。手动填写的模型 Key 不会被登录后的自动同步覆盖。'),
          h('p', { style: S.sectionHint },
            `打开本页时，余额每 ${balanceMinutes} 分钟自动刷新一次${balanceRefreshing ? '（正在刷新…）' : ''}；离开本页就停。刷新节奏在「模型」tab 的「模型请求与刷新」里改。`))
          : null,

        // ── 模型 tab：模型供应商与状态 ─────────────────────────
        activeTab === 'model'
          ? h('div', { style: S.section, 'data-section': 'provider-status' },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '模型供应商与状态'),
            providerOk
              ? h(Badge, { tone: 'ok' }, `已注册为 ${state.provider.id}`)
              : state.provider.enabled
                ? h(Badge, { tone: 'warn' }, '注册失败')
                : h(Badge, null, '已关闭'),
            statusOverall !== null
              ? h(Badge, { tone: statusOverall.tone }, statusOverall.label)
              : h(Badge, null, modelStatus === null ? '模型状态未获取' : '模型状态无汇总'),
            h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8 } },
              h(ActionButton, {
                onClick: onRefreshModels,
                busy: busy === 'models',
                disabled: busy !== '',
              }, '同步模型列表'),
              h(ActionButton, {
                onClick: onRefreshModelStatus,
                busy: busy === 'modelStatus',
                disabled: busy !== '' || !accountSet,
                title: accountSet ? undefined : '先在账号池里保存站点账号密码',
              }, modelStatus === null ? '获取模型状态' : '刷新状态'))),
          h('p', { style: S.sectionHint },
            providerOk
              ? `已把 AgentRouter 接进 DSH 的模型选择，共 ${state.models.length} 个模型${state.modelsAt !== null ? `（同步于 ${relativeTime(state.modelsAt)}）` : ''}。`
              : state.provider.enabled
                ? '供应商没能注册成功，模型选择器里不会出现 AgentRouter。到「账号池」tab 的「开关」里把供应商关掉再打开可以重试注册，也可以看 DSH 日志里以 [agentrouter] 开头的行。'
                : '供应商已关闭，插件只做每日签到。到「账号池」tab 的「开关」里可以把它重新打开。'),
          state.provider.enabled && !providerOk && state.provider.failure
            ? h(Notice, { tone: 'error' },
              h('div', null,
                h('div', null, `注册失败原因：${state.provider.failure}`),
                h('div', { style: { marginTop: 4 } },
                  '若一直失败，请查看 DSH 日志里以 [agentrouter] 开头的行。')))
            : null,
          h(Notice, null,
            h('div', null,
              h('div', null,
                h('strong', null, '模型请求的 User-Agent：'),
                'AgentRouter 会检查请求的 User-Agent，只放行 claude-cli、codex_cli_rs、cline 等客户端，其它可能返回 ',
                h('code', { style: S.mono }, 'unauthorized client detected'),
                '（与 API Key 对不对无关）。默认在 ',
                h('code', { style: S.mono }, '127.0.0.1'),
                ' 上起一个只供本机使用的转发端点，模型请求始终经过它，由它把 UA 换成这里选的预设再发出去。选「DeepSeek Harness」时转发端点透传 DSH 自身的 UA，仍然经过本机转发。'),
              h('div', { style: { marginTop: 6 } },
                '转发端点只监听回环地址，路径里带随机串。站点若收紧客户端白名单，可以在下面的 User-Agent 里换别的预设，或选「自定义」填写站点允许的标识，再用「测试站点放行」确认当前 UA 是否被允许。'))),
          h('div', { style: S.row },
            state.models.length === 0
              ? h('span', { style: S.sectionHint }, '还没有模型数据，点上面的「同步模型列表」。')
              : h(ActionButton, { onClick: () => setShowModels(v => !v) },
                showModels ? '收起模型列表' : `查看模型列表（${state.models.length}）`)),
          showModels
            ? (state.models.length === 0
              ? h('p', { style: S.sectionHint }, '还没有模型数据，点上面的「同步模型列表」。')
              : h('table', { style: S.table },
                h('thead', null,
                  h('tr', null,
                    h('th', { style: S.th }, '模型'),
                    h('th', { style: S.th }, '输入倍率'),
                    h('th', { style: S.th }, '输出倍率'))),
                h('tbody', null,
                  state.models.map(model => h('tr', { key: model.id },
                    h('td', { style: S.td }, h('code', { style: S.mono }, model.id)),
                    h('td', { style: S.td }, String(model.ratio)),
                    h('td', { style: S.td }, String(model.completionRatio)))))))
            : null,

          h('p', { style: S.sectionHint },
            '数据来自站点「模型状态」页（近 ',
            modelStatus?.windowHours ?? 24,
            ' 小时）。每格是一次心跳：绿=可用，黄=异常，红=不可用，灰=无调用；鼠标停在格子上能看到具体时间。'),
          modelStatus === null
            ? h('p', { style: S.sectionHint },
              accountSet
                ? '还没读取过。点「获取模型状态」，插件会用账号登录站点读一次（登录即签到，不会重复发放额度）。'
                : '先在账号池里保存账号密码，就能读取站点模型状态。')
            : (modelStatus.banner !== null && modelStatus.banner !== undefined && modelStatus.banner.text !== ''
              ? h(Notice, {
                tone: modelStatus.banner.level === 'warn'
                  ? 'warn'
                  : modelStatus.banner.level === 'bad' ? 'error' : undefined,
              }, modelStatus.banner.text)
              : null),
          statusError !== ''
            ? h(Notice, { tone: 'error' },
              h('div', null,
                h('div', null, `读取模型状态失败：${statusError}`),
                h('div', { style: { marginTop: 4 } },
                  '模型状态需要站点登录态。确认账号池里保存的账号密码有效、站点能正常打开；若站点改版或临时故障，过一会儿再试。')))
            : null,
          modelStatus === null
            ? null
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
              statusTiles !== null
                ? h('div', { style: S.tileRow },
                  h('div', { style: S.tile },
                    h('span', { style: S.tileValue }, formatPercent(statusTiles.successRate24h)),
                    h('span', { style: S.tileLabel }, '近 24 小时可用率')),
                  h('div', { style: S.tile },
                    h('span', { style: S.tileValue },
                      modelsUp !== null && modelsTotal !== null ? `${modelsUp} / ${modelsTotal}` : '—'),
                    h('span', { style: S.tileLabel }, '可用模型')))
                : null,
              // 为什么不用表格：心跳条要 70 多格，六列表格在设置页宽度下必然横向滚动，
              // 而心跳正是最该一眼看到的列。改成每个模型一块：上面一行是名字/状态/指标，
              // 下面一行是撑满宽度的整条心跳——不用滚就能看全。
              statusModels.length === 0
                ? h('p', { style: S.sectionHint }, '站点这次没有返回任何模型状态。')
                : h('div', { style: { display: 'flex', flexDirection: 'column' } },
                  statusModels.map(model => {
                    const latest = latestHeartbeatOf(model, modelStatus.bucketSeconds ?? 1200)
                    return h('div', { key: model.name, style: S.statusRow },
                      h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 } },
                        h('code', { style: S.mono }, model.name),
                        h(Badge, { tone: MODEL_STATUS_TONES[model.status] },
                          MODEL_STATUS_LABELS[model.status] ?? '未知'),
                        latest !== null && latest.tier !== 'none'
                          ? h('span', {
                            style: { ...S.heroSub, fontSize: 11 },
                            title: latest.at !== null
                              ? `最近一次非灰心跳：${formatTime(new Date(latest.at).toISOString(), state.timeZone)}`
                              : undefined,
                          }, `最近有效心跳：${TIER_LABELS[latest.tier] ?? latest.tier}`)
                          : null,
                        Array.isArray(model.apis) && model.apis.length > 0
                          ? h('span', { style: { ...S.heroSub, fontSize: 11, marginLeft: 'auto' } }, model.apis.join(' · '))
                          : null),
                      h('div', { style: { ...S.summary, fontSize: 12, fontVariantNumeric: 'tabular-nums' } },
                        h('span', null, `可用率 ${formatPercent(model.successRate24h)}`),
                        h('span', null, `首字延迟 P90 ${formatLatency(model.ttftP90Ms24h)}`),
                        h('span', null, `平均延迟 ${formatLatency(model.avgLatencyMs)}`)),
                      heartbeatBar(model, modelStatus.bucketSeconds ?? 1200, state.timeZone))
                  })),
              h('div', { style: { ...S.summary, fontSize: 11, gap: 12 } },
                Object.keys(TIER_LABELS).map(tier => h('span', {
                  key: tier,
                  style: { display: 'inline-flex', alignItems: 'center', gap: 3 },
                },
                h('span', { style: { ...S.heartbeatCell(tier), width: 8, height: 10 } }),
                TIER_LABELS[tier]))),
              h('div', { style: { ...S.summary, fontSize: 11 } },
                `数据更新于 ${modelStatus.generatedAt !== null ? formatTime(modelStatus.generatedAt, state.timeZone) : '—'}`,
                ` · 窗口 ${modelStatus.windowHours ?? 24}h`,
                // 每格时长原来写在表格列头里，改成卡片式后挪到这里，避免读者不知道一格的粒度。
                ` · 每格 ${Math.max(1, Math.round((modelStatus.bucketSeconds ?? 1200) / 60))} 分钟`,
                typeof modelStatus.at === 'string' ? ` · 读取于 ${relativeTime(modelStatus.at)}` : '',
                ` · 每 ${state.modelStatusRefresh?.intervalMinutes ?? 5} 分钟自动刷新`,
                state.modelStatusRefresh?.nextAt
                  ? ` · 下次 ${formatTime(state.modelStatusRefresh.nextAt, state.timeZone)}`
                  : ''))) : null,

        // ── 账号池 tab：签到历史 ───────────────────────────────
        activeTab === 'pool'
          ? h('div', { style: S.section, 'data-section': 'history' },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '签到历史'),
            h(Badge, null, state.history.length > HISTORY_LIMIT
              ? `共 ${state.history.length} 条，显示最近 ${HISTORY_LIMIT} 条`
              : `${state.history.length} 条`),
            h('div', { style: { marginLeft: 'auto' } },
              h(ActionButton, { onClick: () => setShowHistory(v => !v) },
                showHistory ? '收起' : '展开'))),
          showHistory
            ? (state.history.length === 0
              ? h('p', { style: S.sectionHint }, '还没有签到记录。')
              : h('table', { style: S.table },
                h('thead', null,
                  h('tr', null,
                    h('th', { style: S.th }, '时间'),
                    h('th', { style: S.th }, '结果'),
                    h('th', { style: S.th }, '说明'),
                    h('th', { style: S.th }, '余额'))),
                h('tbody', null,
                  state.history.slice(0, HISTORY_LIMIT).map((entry, index) => h('tr', { key: `${entry.at}-${index}` },
                    h('td', { style: S.td }, formatTime(entry.at, state.timeZone)),
                    h('td', { style: S.td },
                      entry.ok ? h(Badge, { tone: 'ok' }, '成功') : h(Badge, { tone: 'warn' }, '失败')),
                    h('td', { style: S.td }, entry.message || '—'),
                    h('td', { style: S.td }, typeof entry.balance === 'number' ? `$${entry.balance.toFixed(4)}` : '—'))))))
            : null) : null,

        // ── 模型 tab：模型请求与刷新节奏 ───────────────────────
        activeTab === 'model'
          ? h('div', { style: S.section, 'data-section': 'model-settings' },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '模型请求与刷新'),
            dirty ? h(Badge, { tone: 'warn' }, '有未保存的修改') : null,
            h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8 } },
              h(ActionButton, {
                tone: 'primary',
                onClick: onSaveSettings,
                busy: busy === 'settings',
                disabled: busy !== '' || !dirty,
              }, '保存设置'),
              h(ActionButton, {
                onClick: () => {
                  setMinutes(String(state.settings?.balanceRefreshMinutes ?? 3))
                  setModelMinutes(String(state.settings?.modelRefreshMinutes ?? 300))
                  setUserAgent(String(state.settings?.userAgent ?? state.provider?.userAgentPreset ?? 'claude-code'))
                  setCustomUserAgent(String(state.settings?.customUserAgent ?? state.provider?.customUserAgent ?? ''))
                  setReasoningEffort(String(state.settings?.reasoningEffort ?? ''))
                  setContextWindow(String(state.settings?.contextWindow ?? CONTEXT_WINDOW_FALLBACK))
                  setRetries(String(state.settings?.retries ?? state.provider?.retry?.retries ?? 5))
                  setSiteTestResult(null)
                  setDirty(false)
                },
                disabled: busy !== '' || !dirty,
              }, '放弃修改'))),
          h('div', { style: S.row },
            h('label', { style: { ...S.label, flex: '1 1 320px' } }, '模型请求的 User-Agent',
              h('select', {
                style: S.input,
                value: userAgent,
                disabled: busy !== '',
                onChange: (event) => { setUserAgent(event.target.value); setDirty(true); setSiteTestResult(null) },
              },
              userAgentPresets.map(preset => h('option', { key: preset.id, value: preset.id }, preset.label)),
              h('option', { value: 'custom' }, '自定义 User-Agent'))),
            userAgent === 'custom'
              ? h('label', { style: { ...S.label, flex: '1 1 320px' } }, '自定义 User-Agent（1–256 字，不能换行）',
                h('input', {
                  style: S.input,
                  value: customUserAgent,
                  maxLength: 256,
                  spellCheck: false,
                  placeholder: '填写站点允许的客户端标识',
                  disabled: busy !== '',
                  onChange: (event) => { setCustomUserAgent(event.target.value); setDirty(true); setSiteTestResult(null) },
                }))
              : null),
          userAgent === 'deepseek-harness'
            ? h(Notice, null,
              h('div', null,
                h('strong', null, '透传 DSH 自身的 User-Agent：'),
                '保存后，模型请求仍会经过本机回环转发，但转发端点不替换 UA，而是原样透传 DSH 发来的 User-Agent。站点当前是否放行取决于它的策略，可以先用下面的「测试站点放行」确认。'))
            : null,
          h('p', { style: { ...S.sectionHint, margin: 0 } },
            '模型请求始终由本机回环转发；转发时会把 User-Agent 改成这里选择的预设。站点若收紧客户端白名单，换一个预设或选「自定义」。'),
          h('div', { style: S.row },
            h(ActionButton, {
              onClick: onTestSiteConfig,
              busy: busy === 'testSiteConfig',
              disabled: busy !== '',
            }, '测试站点放行'),
            h('span', { style: S.sectionHint },
              '用上面表单里的 UA 草稿请求站点模型列表（不保存设置），不会发起模型对话。')),
          siteTestResult !== null
            ? h(Notice, { tone: siteTestResult.ok === true ? undefined : 'error' },
              h('div', null,
                h('div', null, siteTestResult.ok === true ? '站点允许这个 User-Agent' : '站点没有放行这个 User-Agent'),
                h('div', { style: { marginTop: 4 } },
                  siteTestResult.message || (siteTestResult.ok === true ? '测试通过。' : '站点拒绝了这次请求。')),
                typeof siteTestResult.userAgent === 'string' && siteTestResult.userAgent !== ''
                  ? h('div', { style: { marginTop: 4 } },
                    '测试用的 User-Agent：',
                    h('code', { style: S.mono }, siteTestResult.userAgent))
                  : null,
                typeof siteTestResult.accountId === 'string' && siteTestResult.accountId !== ''
                  ? h('div', { style: { marginTop: 4 } },
                    '测试使用账号池里「',
                    accounts.find(account => account.id === siteTestResult.accountId)?.username ?? siteTestResult.accountId,
                    '」的 Key。')
                  : null))
            : null,
          h('div', { style: S.row },
            h('label', { style: { ...S.label, flex: '1 1 320px' } }, '默认思考等级（reasoning effort）',
              h('select', {
                style: S.input,
                value: reasoningEffort,
                disabled: busy !== '',
                onChange: (event) => { setReasoningEffort(event.target.value); setDirty(true) },
              },
              reasoningLevels.map(level => h('option', { key: level === '' ? 'default' : level, value: level },
                level === ''
                  ? '不设置默认（由模型选择器决定）'
                  : (REASONING_EFFORT_LABELS[level] ?? level)))))),
          h('p', { style: { ...S.sectionHint, margin: 0 } },
            '默认值会写进模型供应商的模型配置，也可在 DSH 模型选择器里按模型单独切换思考等级；off 表示明确关闭，不会发送 reasoning_effort。'),
          h('div', { style: S.row },
            h('label', { style: { ...S.label, flex: '1 1 320px' } }, '上下文窗口（上下文长度，决定自动压缩时机）',
              h('select', {
                style: S.input,
                value: contextWindow,
                disabled: busy !== '',
                onChange: (event) => { setContextWindow(event.target.value); setDirty(true) },
              },
              contextWindowChoices.map(value => h('option', { key: String(value), value: String(value) },
                contextWindowOptionLabel(value)))))),
          h('p', { style: { ...S.sectionHint, margin: 0 } },
            '窗口越大，DSH 自动压缩历史越晚：默认 1M tokens，按 DSH 默认策略约到 80 万 tokens 才触发压缩；调小会更早压缩。这里只调整 DSH 的上下文预算，不会改变模型真实能力——请按模型实际支持的上下文长度选择，填得过高时请求可能被站点拒绝。保存后立即更新模型供应商的窗口，已打开的会话也会按新窗口重新计算压缩阈值。'),
          h('div', { style: S.row },
            h('label', { style: S.label }, '失败自动重试次数（0–20）',
              h('input', {
                style: S.input,
                type: 'number',
                min: 0,
                max: 20,
                step: 1,
                value: retries,
                onChange: (event) => { setRetries(event.target.value); setDirty(true) },
              }))),
          h('p', { style: { ...S.sectionHint, margin: 0 } },
            '模型请求遇到限流（429）、服务端临时故障（5xx）、网络错误、错误响应体或空流时，转发层会自动退避重试；0 表示不重试，默认 5 次（共 6 次尝试）。保存后下一次模型请求立即生效。'),
          h('p', { style: S.sectionHint },
            '余额在本设置页打开时自动刷新：进入本页立刻刷一次，之后按下面的间隔重复；离开本页就停，不自动请求站点。输入区选中 AgentRouter 模型时，模型选择器左侧的余额也可以点一下单独刷新。'),
          h('div', { style: S.row },
            h('label', { style: S.label }, '余额刷新间隔（分钟，1–1440）',
              h('input', {
                style: S.input,
                type: 'number',
                min: 1,
                max: 1440,
                step: 1,
                value: minutes,
                onChange: (event) => { setMinutes(event.target.value); setDirty(true) },
              })),
            h('label', { style: S.label }, '模型目录刷新间隔（分钟，1–10080）',
              h('input', {
                style: S.input,
                type: 'number',
                min: 1,
                max: 10080,
                step: 1,
                value: modelMinutes,
                onChange: (event) => { setModelMinutes(event.target.value); setDirty(true) },
              }))),
          h('p', { style: { ...S.sectionHint, margin: 0 } },
            `模型目录由 Host 的定时器每 ${state.settings?.modelRefreshMinutes ?? 300} 分钟刷新一次，设置页关着也会刷；最后一次同步于 ${state.modelsAt !== null ? relativeTime(state.modelsAt) : '从未'}。`))
          : null,

        // ── 账号池 tab：开关 ───────────────────────────────────
        activeTab === 'pool'
          ? h('div', { style: S.section, 'data-section': 'switches' },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '开关'),
            h(Badge, null, '修改后立即生效')),
          h('label', { style: S.accountToggle },
            h('input', {
              type: 'checkbox',
              checked: checkInEnabled,
              disabled: busy !== '',
              onChange: onToggleCheckIn,
            }),
            '每天自动签到：用勾选了「自动签到（仅此账号）」的账号登录领额度'),
          h('label', { style: S.accountToggle },
            h('input', {
              type: 'checkbox',
              checked: providerEnabled,
              disabled: busy !== '',
              onChange: onToggleProvider,
            }),
            '启用模型供应商：把 AgentRouter 接进 DSH 的模型选择'),
          h('p', { style: { ...S.sectionHint, margin: 0 } },
            '暂停自动签到不影响手动签到；停用模型供应商后插件只做签到，已经拿到的模型 Key 不受影响。'))
          : null,

        // ── 诊断 tab：只读信息（基础配置与高级诊断合并到同一张表里）──
        activeTab === 'diagnostics'
          ? h('div', { style: S.section, 'data-section': 'current-config' },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '当前配置'),
            h('div', { style: { marginLeft: 'auto' } },
              h(ActionButton, { onClick: () => setShowAdvanced(v => !v) },
                showAdvanced ? '收起高级信息' : '高级信息'))),
          h('table', { style: S.table },
            h('tbody', null,
              h('tr', null,
                h('td', { style: S.th }, '站点'),
                h('td', { style: S.td }, h('code', { style: S.mono }, state.site.baseUrl))),
              h('tr', null,
                h('td', { style: S.th }, '当前账号'),
                h('td', { style: S.td }, activeAccount ? activeAccount.username : '未配置')),
              h('tr', null,
                h('td', { style: S.th }, '模型供应商 ID'),
                h('td', { style: S.td }, h('code', { style: S.mono }, state.provider.id))),
              h('tr', null,
                h('td', { style: S.th }, '自动令牌名'),
                h('td', { style: S.td }, h('code', { style: S.mono }, state.autoTokenName ?? 'dsh-connect-agentrouter'))),
              h('tr', null,
                h('td', { style: S.th }, '账号数'),
                h('td', { style: S.td }, String(Array.isArray(state.accounts) ? state.accounts.length : 0))),
              state.site.version !== ''
                ? h('tr', null,
                  h('td', { style: S.th }, '站点版本'),
                  h('td', { style: S.td }, state.site.version))
                : null,
              h('tr', null,
                h('td', { style: S.th }, '余额换算'),
                h('td', { style: S.td }, `余额按 ${state.site.quotaPerUnit} quota = 1 美元换算`)),
              showAdvanced
                ? h('tr', null,
                  h('td', { style: S.th }, '连接方式'),
                  h('td', { style: S.td }, '本机回环转发（只监听 127.0.0.1）'))
                : null,
              showAdvanced
                ? h('tr', null,
                  h('td', { style: S.th }, '请求地址'),
                  h('td', { style: S.td },
                    state.provider.baseURL !== null
                      ? h('code', { style: S.mono }, state.provider.baseURL)
                      : h('span', { style: S.heroSub }, '转发端点未启动（供应商未注册）')))
                : null,
              showAdvanced
                ? h('tr', null,
                  h('td', { style: S.th }, '请求 User-Agent'),
                  h('td', { style: S.td },
                    state.provider.userAgent !== null && state.provider.userAgent !== undefined
                      ? h('code', { style: S.mono }, state.provider.userAgent)
                      : h('span', { style: S.heroSub }, '透传 DSH 自身 User-Agent')))
                : null,
              showAdvanced
                ? h('tr', null,
                  h('td', { style: S.th }, '失败自动重试'),
                  h('td', { style: S.td },
                    state.provider.retry.retries === 0
                      ? '不自动重试（每次请求只尝试 1 次）'
                      : `最多 ${state.provider.retry.retries} 次（共 ${state.provider.retry.attempts} 次尝试）；间隔从 ${state.provider.retry.baseMs}ms 起翻倍，上限 ${state.provider.retry.maxDelayMs}ms`))
                : null,
              showAdvanced
                ? h('tr', null,
                  h('td', { style: S.th }, '转发统计'),
                  h('td', { style: S.td },
                    state.provider.stats === null
                      ? '转发端点未启动'
                      : `请求 ${state.provider.stats.requests} 次 · 触发重试 ${state.provider.stats.retries} 次 · 重试后仍失败 ${state.provider.stats.exhausted} 次`))
                : null)))
          : null),

        accountModal !== null
          ? h('div', {
            style: S.modalOverlay,
            onClick: (event) => {
              if (event.target === event.currentTarget) closeAccountModal()
            },
          },
            h('div', {
              style: S.modal,
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': accountModal.mode === 'add' ? '添加账号' : '编辑账号',
            },
              h('div', { style: S.modalHead },
                h('span', { style: S.modalTitle }, accountModal.mode === 'add' ? '添加账号' : '编辑账号'),
                h('button', {
                  type: 'button',
                  style: S.modalClose,
                  'aria-label': '关闭',
                  onClick: closeAccountModal,
                }, '×')),
              h('p', { style: { ...S.sectionHint, margin: 0 } },
                accountModal.mode === 'add'
                  ? '账号密码只保存在 DSH 的凭据库里。新账号不会自动成为当前账号；可以直接在这个弹窗里获取、填写或验证模型 Key，插件会先保存账号。'
                  : '修改账号资料不会改变它当前的模型 Key。密码留空则保留原密码。'),
              accountModal.justAdded === true
                ? h(Notice, null, '账号已保存到账号池。可以继续获取、填写或验证模型 Key，完成后关闭弹窗即可。')
                : null,
              // S.label 的 flex 是给 S.row 里的横向并排用的（180px 是宽度）；
              // 直接放在列方向的 modal 里，flex-basis 会变成高度，输入框下面撑出一大块空白。
              h('label', { style: { ...S.label, flex: '0 0 auto' } }, '用户名',
                h('input', {
                  style: S.input,
                  value: modalUsername,
                  autoFocus: true,
                  autoComplete: 'username',
                  placeholder: 'AgentRouter 用户名或邮箱',
                  disabled: busy !== '',
                  onChange: (event) => setModalUsername(event.target.value),
                })),
              h('label', { style: { ...S.label, flex: '0 0 auto' } }, accountModal.mode === 'edit' ? '新密码（留空不改）' : '密码',
                h('input', {
                  style: S.input,
                  type: 'password',
                  value: modalPassword,
                  autoComplete: 'new-password',
                  placeholder: accountModal.mode === 'edit' ? '留空则保留原密码' : '站点登录密码',
                  disabled: busy !== '',
                  onChange: (event) => setModalPassword(event.target.value),
                })),
              // 模型 Key 只在这里配置：账号卡片只显示只读状态，不再放输入和操作按钮。
              h('div', { style: S.keyBox },
                h('div', { style: S.keyHead },
                  h('span', { style: S.keyTitle }, '模型 Key'),
                  modalKeySaved
                    ? h(Badge, { tone: 'ok' },
                      `${modalAccount.apiKey.source === 'auto' ? '自动获取' : '手动填写'} ${modalAccount.apiKey.preview}`)
                    : h(Badge, null, '未配置'),
                  modalKeySaved && modalAccount.apiKey.source === 'auto'
                    ? h('span', { style: { ...S.sectionHint, margin: 0 } },
                      `站点令牌${modalAccount.apiKey.tokenName ? `「${modalAccount.apiKey.tokenName}」` : ''}`,
                      modalAccount.apiKey.at ? ` · 写入于 ${relativeTime(modalAccount.apiKey.at)}` : '')
                    : modalKeySaved && modalAccount.apiKey.at
                      ? h('span', { style: { ...S.sectionHint, margin: 0 } }, `手动填写 · 更新于 ${relativeTime(modalAccount.apiKey.at)}`)
                      : null),
                h('p', { style: { ...S.sectionHint, margin: 0 } },
                  '每个账号各自保存一个 Key，模型请求实际用哪一把由账号池的「模型 Key 取值方式」决定（手动 / 轮询 / 固定账号）。可自动获取（用这个账号登录站点，在「令牌」页复用或创建名为 ',
                  h('code', { style: S.mono }, state.autoTokenName ?? 'dsh-connect-agentrouter'),
                  ' 的令牌），也可以手动粘贴兜底。'),
                accountModal.mode === 'add'
                  ? h('p', { style: { ...S.sectionHint, margin: 0 } },
                    '可以直接获取模型 Key，或粘贴后验证：插件会先保存上面的账号，再继续执行，完成后弹窗保持打开。')
                  : !modalKeySaved
                    ? h('p', { style: { ...S.sectionHint, margin: 0 } }, '这个账号还没有模型 Key。')
                    : null,
                modalAccount !== undefined && modalAccount.keySync !== null && modalAccount.keySync !== undefined
                  && modalAccount.keySync.ok === false
                  ? h(Notice, { tone: 'error' },
                    h('div', null,
                      h('div', null, `自动获取模型 Key 失败：${modalAccount.keySync.message || '未知原因'}`),
                      h('div', { style: { marginTop: 4 } }, explainError(modalAccount.keySync))))
                  : null,
                h('div', { style: S.row },
                  h('label', { style: { ...S.label, flex: '1 1 260px' } },
                    modalKeySaved ? '更换这个账号的 Key（留空则不改）' : '手动粘贴这个账号的 Key',
                    h('input', {
                      style: S.input,
                      type: 'password',
                      value: modalKeyDraft,
                      spellCheck: false,
                      autoComplete: 'off',
                      placeholder: modalKeySaved ? modalAccount.apiKey.preview : 'sk-...',
                      onChange: (event) => {
                        setModalKeyDraft(event.target.value)
                        setConfirmClearKey('')
                      },
                    }))),
                h('div', { style: S.row },
                  h(ActionButton, {
                    onClick: onAcquireKey,
                    busy: busy === 'acquireKey',
                    disabled: busy !== '' || modalKeyNeedsCredentials || state.credentialAvailable === false,
                    title: modalKeyNeedsCredentials
                      ? '需要先填写用户名和密码'
                      : state.credentialAvailable === false
                        ? '当前 DSH 组合没有凭据服务，无法自动获取并保存 Key'
                        : undefined,
                  }, modalKeySaved && modalAccount.apiKey?.source === 'auto' ? '重新自动获取模型 Key' : '自动获取模型 Key'),
                  h(ActionButton, {
                    onClick: onSaveKey,
                    busy: busy === 'apiKey',
                    disabled: modalKeyDraft.trim() === '' || busy !== '' || modalKeyNeedsCredentials,
                    title: modalKeyNeedsCredentials
                      ? '需要先填写用户名和密码'
                      : modalKeyDraft.trim() === '' ? '先粘贴一个 API Key' : undefined,
                  }, '保存这个 Key'),
                  h(ActionButton, {
                    onClick: onTestKey,
                    busy: busy === 'testApiKey',
                    disabled: (!modalKeySaved && modalKeyDraft.trim() === '') || busy !== '' || modalKeyNeedsCredentials,
                    title: modalKeyNeedsCredentials
                      ? '需要先填写用户名和密码'
                      : !modalKeySaved && modalKeyDraft.trim() === '' ? '先粘贴一个 API Key' : undefined,
                  }, modalKeySaved ? '验证连通性' : '验证并保存'),
                  modalKeySaved
                    ? (confirmClearKey === accountModal.id
                      ? h('span', { style: { ...S.row, gap: 12 } },
                        h(ActionButton, {
                          tone: 'danger',
                          onClick: onClearKey,
                          busy: busy === 'clearKey',
                        }, '确认删除（这个账号的模型将不可用）'),
                        h(ActionButton, { onClick: () => setConfirmClearKey('') }, '取消'))
                      : h(ActionButton, { onClick: () => setConfirmClearKey(accountModal.id) }, '删除 Key'))
                    : null)),
              h('div', { style: S.modalFooter },
                h(ActionButton, { onClick: closeAccountModal, disabled: busy !== '' }, '取消'),
                h(ActionButton, {
                  tone: 'primary',
                  onClick: accountModal.mode === 'add' ? onAddAccount : onSaveAccount,
                  busy: busy === (accountModal.mode === 'add' ? 'addAccount' : `edit:${accountModal.id}`),
                  disabled: modalUsername.trim() === ''
                    || (accountModal.mode === 'add' && modalPassword === '')
                    || busy !== '',
                  title: modalUsername.trim() === '' || (accountModal.mode === 'add' && modalPassword === '')
                    ? '需要用户名和密码'
                    : undefined,
                }, accountModal.mode === 'add' ? '确认添加' : '保存修改'))))
          : null)
    }

    // ── 摘要行 ─────────────────────────────────────────────────
    /**
     * 插件卡片上的一行摘要。`view === 'summary'` 时只渲染这个。
     */
    function Summary() {
      const [state, setState] = useState(null)
      const [failed, setFailed] = useState(false)

      useEffect(() => {
        let alive = true
        const load = () => {
          rpc('state')
            .then((next) => {
              if (alive) {
                setState(next)
                publishComposerBalance(next)
                setFailed(false)
              }
            })
            .catch(() => { if (alive) setFailed(true) })
        }
        load()
        // 摘要挂在插件卡片上，用户在详情页签到成功后返回列表，
        // 卡片必须跟着变，否则会一直显示「今日未签到」。
        const timer = setInterval(load, 60000)
        const onVisible = () => { if (document.visibilityState === 'visible') load() }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive = false
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [])

      if (failed) return h('span', { style: S.summary }, '无法读取状态（面板不可用）')
      if (state === null) return h('span', { style: S.summary }, '正在读取…')

      const accountSet = state.account !== null
      const keySet = state.apiKey !== null
      const credited = state.creditedToday === true
      const loggedIn = state.checkedInToday === true
      const parts = []
      const poolCount = Array.isArray(state.accounts) ? state.accounts.length : 0
      if (!accountSet) parts.push('未配置账号 · 点开填写')
      else if (credited) parts.push('今日已签到')
      else if (loggedIn) parts.push('今日已登录（未确认到账）')
      else parts.push('今日未签到')
      if (poolCount > 1) parts.push(`${poolCount} 个账号`)
      // 账号有了但按当前取值方式选不出 Key：下一次模型调用会失败，值得在卡片上提示一句。
      if (accountSet && !keySet) parts.push('下次模型请求暂无可用 Key')
      if (state.balance !== null && state.balance?.unknown !== true) parts.push(`余额 ${formatBalance(state.balance)}`)
      if (state.models.length > 0) parts.push(`${state.models.length} 个模型`)
      // 模型挂了是会被用户立刻感知的事，摘要里值得占一格。
      const statusDown = Array.isArray(state.modelStatus?.models)
        ? state.modelStatus.models.filter(model => model?.status === 'down').length
        : 0
      if (statusDown > 0) parts.push(`${statusDown} 个模型不可用`)

      return h('span', { style: S.summary },
        h('span', { style: S.dot(credited, loggedIn && !credited) }),
        parts.join(' · '))
    }

    // ── 注册 ───────────────────────────────────────────────────
    return {
      inject: ['slots'],
      apply(ctx) {
        // plugins.bundle.config 是 keyed slot，key 必须是本包的包名，
        // 插件页据此判断「这个 bundle 有自己的配置」。
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE_NAME,
        }, (owner = {}) => (owner.view === 'summary' ? h(Summary) : h(Panel))))

        // 「设置 → AgentRouter」独立一页：账号池（含模型 Key 取值方式）、
        // 模型供应商与状态、签到历史、刷新节奏与开关都在这里。插件详情页只留指引。
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'agentrouter',
          order: 35,
          label: () => 'AgentRouter',
        }, () => h(SettingsPage)))

        // 模型切换菜单每一行的「最新心跳」格子。这个 slot 是 single：谁
        // priority 最小谁独占渲染，所以登记时要把原赢家的内容继续委托画
        // 出来（见 previousModelLabelEntry 的说明），不能只画自己。
        ctx.slots.inject(MODEL_LABEL_SLOT, () => ctx.slots.register({
          name: MODEL_LABEL_SLOT,
          priority: MODEL_LABEL_PRIORITY,
          inject: () => ({
            renderPreviousLabel: (ownerProps) => renderPreviousModelLabel(ctx.slots, ownerProps),
          }),
        }, ModelHeartbeatLabel))

        // 模型选择器左侧的余额：只在当前会话选中 AgentRouter 模型时显示。
        // 这是一个 session 级 list slot；order 排在其它连接器的积分读数之后，
        // 紧挨模型选择器。
        ctx.slots.inject(COMPOSER_BALANCE_SLOT, () => ctx.slots.register({
          name: COMPOSER_BALANCE_SLOT,
          id: 'dsh-connect-agentrouter-composer-balance',
          order: 10,
        }, ComposerBalanceGate))
      },
    }
  },
})
