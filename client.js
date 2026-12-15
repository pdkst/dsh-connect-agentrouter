/**
 * AgentRouter 连接器面板（Client 半区）。
 *
 * 落点：`plugins.bundle.config`（keyed，key = 本包包名）。这是插件页里
 * 「本 bundle 自己的配置」那个位置：`view === 'summary'` 渲染成一行摘要，
 * 显示在插件卡片上；`view === 'page'` 渲染成完整面板，展开插件详情页时出现。
 * 之所以不去抢 `settings.section` 或侧栏，是因为这个插件的配置天然属于
 * 「插件」这件事，用户装完插件就在插件页找它。
 *
 * 数据走同源 fetch 调 Host 的 `/plugin/dsh-connect-agentrouter/rpc`：第三方
 * bundle 无法在运行时注册新的 Remote 方法，webServer 路由是官方给的插件自有
 * HTTP 面。
 *
 * 样式只用 `--dsw-alias-*` 主题 token，跟随宿主明暗切换，不自带颜色常量。
 *
 * ── 交互取舍 ─────────────────────────────────────────────────
 * 1. **先说结论**：面板顶部一行大字回答「今天登录了吗 / 余额多少」，
 *    这是用户 90% 的来访目的；配置项都在下面。
 * 2. **密码不回显**：Host 只返回用户名，不回传密码。要改密码就整组重填，
 *    避免「显示 ****」这种既泄露长度又没法确认的假象。
 * 3. **模型 Key 不用手贴**：登录成功后 Host 会复用/创建一个站点令牌并把
 *    key 写进凭据库，面板只显示掩码与来源；手动粘贴保留为兜底。
 * 4. **保存即验证**：保存账号后不自动登录（可能触发站点风控），但把
 *    「立即签到」按钮放在旁边一步可达——那一步同时把模型 Key 准备好。
 * 5. **错误可操作**：每种失败都给出下一步做什么（去站点设密码 / 检查网络 /
 *    换 User-Agent），而不是把站点原始报文甩给用户。
 * 6. **不弹原生框**：清除凭据用就地二次确认。
 * 7. **代理原理要写明**：站点按 UA 拦截客户端这件事必须让用户知道，
 *    否则站点改白名单后他会以为插件坏了。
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
      if (code === 'NO_ACCOUNT') return '先在上面填写 AgentRouter 用户名和密码，之后每天会自动签到。'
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
        return '站点拒绝了登录会话（已过期或无效）。请在上面重新保存一次账号密码，再点「自动获取模型 Key」。'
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
        color: tone === 'primary'
          ? '#fff'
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
          : 'var(--dsw-alias-border-l1)'),
        background: 'var(--dsw-alias-bg-layer-2)',
        color: tone === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)',
      }),
      badge: (tone) => ({
        fontSize: 11,
        padding: '1px 7px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l1)',
        color: tone === 'ok'
          ? 'var(--dsw-alias-state-success-primary)'
          : tone === 'warn' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)',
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
      summary: {
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
        display: 'flex',
        gap: 8,
        flexWrap: 'wrap',
        alignItems: 'center',
      },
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

    // ── 主面板 ─────────────────────────────────────────────────
    function Panel() {
      const [state, setState] = useState(null)
      const [loadError, setLoadError] = useState('')
      const [actionError, setActionError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState('')
      const [username, setUsername] = useState('')
      const [password, setPassword] = useState('')
      const [apiKey, setApiKey] = useState('')
      const [confirmClear, setConfirmClear] = useState('')
      const [showModels, setShowModels] = useState(false)
      const [showAdvanced, setShowAdvanced] = useState(false)
      const [showHistory, setShowHistory] = useState(false)
      const mounted = useRef(true)

      useEffect(() => () => { mounted.current = false }, [])

      // 用户名只在首屏回填一次：放进 refresh 会让用户清空输入框准备换账号时，
      // 被后台刷新静默填回旧值。
      const hydrated = useRef(false)

      const refresh = useCallback(async () => {
        try {
          const next = await rpc('state')
          if (!mounted.current) return
          setState(next)
          setLoadError('')
          if (!hydrated.current && typeof next?.account?.username === 'string') {
            setUsername(next.account.username)
            hydrated.current = true
          }
        } catch (error) {
          if (!mounted.current) return
          setLoadError(error instanceof Error ? error.message : String(error))
        }
      }, [])

      useEffect(() => { refresh() }, []) // eslint-disable-line react-hooks/exhaustive-deps

      /**
       * 统一包一层：清空旧提示、置 busy、成功后刷新。
       * @param {string} key - 正在进行的动作标识。
       * @param {() => Promise<any>} run - 动作。
       */
      const run = useCallback(async (key, fn, successText) => {
        setBusy(key)
        setActionError('')
        setNotice('')
        try {
          const result = await fn()
          if (!mounted.current) return result
          if (successText) setNotice(typeof successText === 'function' ? successText(result) : successText)
          await refresh()
          return result
        } catch (error) {
          if (mounted.current) setActionError(error instanceof Error ? error.message : String(error))
          return undefined
        } finally {
          if (mounted.current) setBusy('')
        }
      }, [refresh])

      const onSaveAccount = () => run('account', async () => {
        await rpc('saveAccount', { username, password })
        setPassword('')
      }, '账号已保存，之后每天会自动签到')

      const onClearAccount = () => run('clearAccount', async () => {
        await rpc('clearAccount')
        setUsername('')
        setPassword('')
        setConfirmClear('')
      }, '已删除保存的账号')

      const onCheckIn = () => run('checkIn', async () => {
        const result = await rpc('checkInNow')
        return result
      }, (result) => {
        const attempt = result?.result
        if (attempt?.ok === true) {
          const base = attempt.message || '签到完成'
          // 登录同时把模型 Key 准备好了：顺手告诉用户，省得他去令牌页找。
          const key = attempt.apiKey
          if (key?.ok === true && key.skipped !== true) return `${base}；${key.message}`
          return base
        }
        return attempt?.message || '签到没有成功，见下方说明'
      })

      // 自动取 Key：用已保存的账号登录站点 → 复用/创建专用令牌 → 存进凭据库。
      // 成功也不回显 key，只显示掩码。
      const onAcquireKey = () => run('acquireKey', async () => {
        const result = await rpc('acquireApiKey')
        setApiKey('')
        return result
      }, (result) => result?.message || '已自动获取模型 Key')

      const onSaveKey = () => run('apiKey', async () => {
        await rpc('saveApiKey', { apiKey })
        setApiKey('')
      }, 'API Key 已保存')

      const onClearKey = () => run('clearKey', async () => {
        await rpc('clearApiKey')
        setConfirmClear('')
      }, '已删除 API Key')

      // 验证通过就顺手存下来：否则用户看到「可用」会以为配好了，实际没落库，
      // 模型调用全是 401，而「保存 Key」还要再点一次。
      const onTestKey = () => run('test', async () => {
        const candidate = apiKey.trim()
        const result = await rpc('testApiKey', { apiKey: candidate !== '' ? candidate : undefined })
        if (result?.ok === true && candidate !== '') {
          await rpc('saveApiKey', { apiKey: candidate })
          setApiKey('')
          return { ...result, saved: true }
        }
        return result
      }, (result) => {
        if (result?.ok !== true) throw new Error(result?.message || 'API Key 验证失败')
        return result.saved === true
          ? `${result.message}；已自动保存`
          : result.message
      })

      const onRefreshModels = () => run('models', async () => {
        const result = await rpc('refreshModels')
        return result
      }, (result) => `已从站点同步 ${result?.models?.length ?? 0} 个模型`)

      const onToggleCheckIn = () => run('toggleCheckIn', async () => {
        const result = await rpc('setCheckInEnabled', { enabled: !(state.schedule?.enabled !== false) })
        return result
      }, (result) => result?.enabled === true ? '已开启自动签到' : '已暂停自动签到（仍可手动签到）')

      const onToggleProvider = () => run('toggle', async () => {
        const result = await rpc('setEnabled', { enabled: !state.provider.enabled })
        return result
      }, (result) => result?.enabled === true ? '已启用模型供应商' : '已停用模型供应商（签到不受影响）')

      if (loadError !== '' && state === null) {
        return h('div', { style: S.root },
          h(Notice, { tone: 'error' },
            h('div', null,
              h('div', null, '读取插件状态失败：', loadError),
              h('div', { style: { marginTop: 6 } },
                '插件面板依赖 DSH 的 webServer 路由。如果你在桌面端看到这个错误，说明当前组合没有 HTTP 面板通道；签到与模型供应商仍然在后台工作。'),
              h('div', { style: { marginTop: 8 } },
                h(ActionButton, { onClick: refresh }, '重试')))))
      }

      if (state === null) {
        return h('div', { style: S.root }, h('div', { style: S.heroSub }, '正在读取状态…'))
      }

      const last = state.lastResult
      const accountSet = state.account !== null
      const keySet = state.apiKey !== null
      const providerOk = state.provider?.registered === true
      // 「登录过」和「额度到账」分开判断：站点没返回 checked_in 时两者会不一致，
      // 混用会让用户看到绿点却发现余额没涨。
      const credited = state.creditedToday === true
      const loggedIn = state.checkedInToday === true
      const needsFirstRun = !accountSet || !keySet
      const schedule = state.schedule ?? {}

      // 三档结论，别让「已登录但未确认到账」冒充「已签到」。
      const heroTitle = credited
        // 站点把「今天签过」和「刚发放额度」混成一个标记，余额又常常读不到，
        // 所以这里只断言「已签到」，不再替站点保证额度到账。
        ? '今日已签到'
        : loggedIn
          ? '今日已登录，站点未确认签到'
          : accountSet ? '今日尚未签到' : '尚未配置账号'
      const heroSub = credited
        ? `签到日期 ${state.lastSuccessDate}（${timeZoneLabel(state.timeZone)}）`
        : loggedIn
          ? '登录成功了，但站点没告诉我们额度有没有增加。若余额连续两天不变，点「立即签到」再确认一次，或到站点看今日用量。'
          : accountSet
            ? `插件每 ${schedule.tickMinutes ?? 5} 分钟检查一次，今天没成功就自动登录；也可以现在手动签一次`
            : '填写 AgentRouter 用户名和密码后，插件每天自动签到'

      return h('div', { style: S.root },

        // ── 结论行 ─────────────────────────────────────────────
        h('div', { style: S.hero },
          h('div', null,
            h('div', { style: S.heroTitle },
              h('span', { style: S.dot(credited, loggedIn && !credited) }),
              heroTitle),
            h('div', { style: S.heroSub }, heroSub)),
          h('div', { style: S.balance },
            formatBalance(state.balance),
            h('div', { style: { ...S.heroSub, textAlign: 'right', fontSize: 11 } },
              state.balance?.unknown === true
                // 站点登录接口是脱敏值、/api/user/self 又被 WAF 拦，读不到就别装。
                ? '站点未返回余额'
                : state.balance ? `更新于 ${relativeTime(state.balance.at)}` : '尚无余额记录'))),

        // ── 凭据服务缺失（致命）───────────────────────────────
        // 这个状态下两个「保存」按钮点了必定失败，所以必须置顶说明，
        // 而不是像原来那样藏在页面最底部的 11px 灰字里。
        state.credentialAvailable === false
          ? h(Notice, { tone: 'error' },
            h('div', null,
              h('div', null, '当前 DSH 组合没有凭据服务，插件无法保存账号与 API Key。'),
              h('div', { style: { marginTop: 4 } },
                '签到与模型供应商仍会在已配置的情况下工作，但在这个组合里没法完成配置。')))
          : null,

        // ── 首次配置引导 ───────────────────────────────────────
        needsFirstRun
          ? h('div', { style: S.section },
            h('div', { style: S.sectionTitle }, '三步用起来'),
            h('ol', { style: { margin: '4px 0 0', paddingLeft: 20, fontSize: 12, lineHeight: 1.8 } },
              h('li', null,
                '填 AgentRouter 用户名和密码 → ',
                h('strong', null, '保存账号'),
                '（用于每天自动登录领额度，也用于自动获取模型 Key）'),
              h('li', null,
                '点「自动获取模型 Key」→ ',
                h('strong', null, '插件登录站点、复用或创建一个专用令牌'),
                '并把 key 存进凭据库（不想自动获取也可以手动粘一个兜底）'),
              h('li', null, '点「立即签到」确认一次，看到余额就算通了')),
            h('p', { style: { ...S.sectionHint, margin: '8px 0 0' } },
              '账号密码只用来登录站点，模型 Key 才是调用模型用的凭据。两者插件都会存进 DSH 的凭据库；每次登录成功后，模型 Key 也会自动确认一遍是否仍然可用。'))
          : null,

        // ── 上次结果 ───────────────────────────────────────────
        notice !== '' ? h(Notice, null, notice) : null,
        actionError !== '' ? h(Notice, { tone: 'error' }, actionError) : null,
        // 刷新失败但页面有旧数据：不静默，否则用户看到的是过期状态。
        state !== null && loadError !== ''
          ? h(Notice, { tone: 'error' },
            h('div', null,
              h('div', null, `状态刷新失败：${loadError}`),
              h('div', { style: { marginTop: 4 } }, '下面显示的可能不是最新数据。'),
              h('div', { style: { marginTop: 8 } }, h(ActionButton, { onClick: refresh }, '重试'))))
          : null,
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

        // ── 账号 ───────────────────────────────────────────────
        h('div', { style: S.section },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '① 站点账号'),
            accountSet ? h(Badge, { tone: 'ok' }, '已保存') : h(Badge, null, '未配置'),
            h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8 } },
              h(ActionButton, {
                tone: 'primary',
                onClick: onCheckIn,
                busy: busy === 'checkIn',
                disabled: !accountSet || busy !== '',
                title: !accountSet ? '先保存下面的站点账号' : undefined,
              }, '立即签到'),
              accountSet
                ? h(ActionButton, {
                  onClick: onToggleCheckIn,
                  busy: busy === 'toggleCheckIn',
                  disabled: busy !== '',
                }, state.schedule?.enabled !== false ? '暂停自动签到' : '恢复自动签到')
                : null)),
          h('p', { style: S.sectionHint },
            '用于每天自动登录领额度，也用于自动获取模型 Key。站点没有单独的签到按钮：每日额度由「登录」这个动作本身发放，所以插件做的事就是每天用你的账号密码登录一次。密码只保存在 DSH 的凭据库里，不会写进配置文件。'),
          h('div', { style: S.row },
            h('label', { style: S.label }, '用户名',
              h('input', {
                style: S.input,
                value: username,
                autoComplete: 'username',
                placeholder: accountSet ? state.account.username : 'AgentRouter 用户名或邮箱',
                onChange: (event) => setUsername(event.target.value),
              })),
            h('label', { style: S.label }, accountSet ? '新密码（留空则不修改）' : '密码',
              h('input', {
                style: S.input,
                type: 'password',
                value: password,
                autoComplete: 'current-password',
                placeholder: accountSet ? '留空则不改密码' : '站点登录密码',
                onChange: (event) => setPassword(event.target.value),
              }))),
          h('div', { style: S.row },
            h(ActionButton, {
              onClick: onSaveAccount,
              busy: busy === 'account',
              // 首次配置必须给密码，否则点了才由后端报错，绕一圈。
              disabled: username.trim() === '' || (!accountSet && password === '') || busy !== '',
              title: !accountSet && password === '' ? '首次配置需要同时填写密码' : undefined,
            }, '保存站点账号'),
            accountSet
              ? (confirmClear === 'account'
                ? h('span', { style: { ...S.row, gap: 12 } },
                  h(ActionButton, { tone: 'danger', onClick: onClearAccount, busy: busy === 'clearAccount' },
                    '确认删除（明日停止自动签到）'),
                  h(ActionButton, { onClick: () => setConfirmClear('') }, '取消'))
                : h(ActionButton, { onClick: () => setConfirmClear('account') }, '删除账号'))
              : null),
          state.schedule?.enabled === false
            ? h(Notice, null,
              h('div', null,
                '自动签到已暂停。插件不会每天自动登录，但上面的「立即签到」仍然可用。'))
            : null,
          h(Notice, null,
            h('div', null,
              h('strong', null, '注意：'),
              '如果你当初是用 GitHub 授权注册的 AgentRouter、从没设过站点密码，需要先到站点「个人设置 → 修改密码」设置一个密码，插件才能登录。')),

          // 密码留空时提示不会误改
          accountSet && password === ''
            ? h('p', { style: { ...S.sectionHint, margin: 0 } }, '密码框留空时点「保存账号」只会更新用户名。')
            : null),

        // ── API Key ────────────────────────────────────────────
        h('div', { style: S.section },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '② 模型 Key'),
            keySet
              ? h(Badge, { tone: 'ok' },
                `${state.apiKey.source === 'auto' ? '自动获取' : '手动填写'} ${state.apiKey.preview}`)
              : h(Badge, null, '未配置'),
            h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8 } },
              h(ActionButton, {
                tone: 'primary',
                onClick: onAcquireKey,
                busy: busy === 'acquireKey',
                disabled: state.apiKeyAuto?.available !== true || busy !== '',
                title: state.apiKeyAuto?.reason ?? undefined,
              }, keySet && state.apiKey.source === 'auto' ? '重新自动获取' : '自动获取模型 Key'),
              h(ActionButton, {
                onClick: onTestKey,
                busy: busy === 'test',
                disabled: (!keySet && apiKey.trim() === '') || busy !== '',
                title: !keySet && apiKey.trim() === '' ? '先粘贴一个 API Key' : undefined,
              }, keySet ? '验证连通性' : '验证并保存'))),
          h('p', { style: S.sectionHint },
            '不用手贴：点「自动获取模型 Key」，插件用上面的账号登录站点，在「令牌」页复用或创建名为 ',
            h('code', { style: S.mono }, state.autoTokenName ?? 'dsh-connect-agentrouter'),
            ' 的令牌，把它的 key 存进 DSH 的凭据库（面板只显示掩码）。',
            h('br'),
            '手动粘贴仍然可用，作为兜底（例如站点只允许 GitHub 登录、或自动获取被站点拒绝时）。'),
          keySet && state.apiKey.source === 'auto'
            ? h('p', { style: { ...S.sectionHint, margin: 0 } },
              `当前 Key 来自站点令牌${state.apiKey.tokenName !== null ? `「${state.apiKey.tokenName}」` : ''}`,
              state.apiKey.at !== null ? `（写入于 ${relativeTime(state.apiKey.at)}）` : '',
              '；每次登录成功后插件会确认它是否仍然可用，失效才重新获取。')
            : null,
          // 上次登录时自动同步 Key 失败：就在这里提示，别让用户以为 Key 已经好了。
          state.keySync !== null && state.keySync !== undefined && state.keySync.ok === false
            ? h(Notice, { tone: 'error' },
              h('div', null,
                h('div', null, `自动获取模型 Key 失败：${state.keySync.message || '未知原因'}`),
                h('div', { style: { marginTop: 4 } }, explainError(state.keySync))))
            : null,
          h('div', { style: S.row },
            h('label', { style: { ...S.label, flex: '1 1 320px' } },
              keySet ? '手动粘贴的 Key（留空则不修改）' : '手动粘贴 Key',
              h('input', {
                style: S.input,
                type: 'password',
                value: apiKey,
                spellCheck: false,
                autoComplete: 'off',
                placeholder: keySet ? state.apiKey.preview : 'sk-...',
                onChange: (event) => setApiKey(event.target.value),
              }))),
          h('div', { style: S.row },
            h(ActionButton, {
              onClick: onSaveKey,
              busy: busy === 'apiKey',
              disabled: apiKey.trim() === '' || busy !== '',
              title: apiKey.trim() === '' ? '先粘贴一个 API Key' : undefined,
            }, '保存这个 Key'),
            keySet
              ? (confirmClear === 'key'
                ? h('span', { style: { ...S.row, gap: 12 } },
                  h(ActionButton, { tone: 'danger', onClick: onClearKey, busy: busy === 'clearKey' },
                    '确认删除（模型将不可用）'),
                  h(ActionButton, { onClick: () => setConfirmClear('') }, '取消'))
                : h(ActionButton, { onClick: () => setConfirmClear('key') }, '删除 Key'))
              : null)),

        // ── 供应商 ─────────────────────────────────────────────
        h('div', { style: S.section },
          h('div', { style: S.sectionHead },
            h('span', { style: S.sectionTitle }, '模型供应商'),
            providerOk
              ? h(Badge, { tone: 'ok' }, `已注册为 ${state.provider.id}`)
              : state.provider.enabled
                ? h(Badge, { tone: 'warn' }, '注册失败')
                : h(Badge, null, '已关闭'),
            h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8 } },
              h(ActionButton, {
                onClick: onToggleProvider,
                busy: busy === 'toggle',
                disabled: busy !== '',
              }, providerOk
                ? '停用供应商'
                : state.provider.enabled ? '重新注册' : '启用供应商'),
              h(ActionButton, {
                onClick: onRefreshModels,
                busy: busy === 'models',
                disabled: busy !== '',
              }, '同步模型列表'))),
          h('p', { style: S.sectionHint },
            providerOk
              ? `已把 AgentRouter 接进 DSH 的模型选择，共 ${state.models.length} 个模型${state.modelsAt !== null ? `（同步于 ${relativeTime(state.modelsAt)}）` : ''}。`
              : state.provider.enabled
                ? '供应商没能注册成功，模型选择器里不会出现 AgentRouter。点「重新注册」再试一次。'
                : '供应商已关闭，插件只做每日签到。点「启用供应商」可以把模型接回来。'),
          state.provider.enabled && !providerOk && state.provider.failure
            ? h(Notice, { tone: 'error' },
              h('div', null,
                h('div', null, `注册失败原因：${state.provider.failure}`),
                h('div', { style: { marginTop: 4 } },
                  '若一直失败，请查看 DSH 日志里以 [agentrouter] 开头的行。')))
            : null,
          h('div', { style: S.row },
            h(ActionButton, { onClick: () => setShowAdvanced(v => !v) },
              showAdvanced ? '收起高级信息' : '高级信息')),
          showAdvanced
            ? h('table', { style: S.table },
              h('tbody', null,
                h('tr', null,
                  h('td', { style: S.th }, '供应商 ID'),
                  h('td', { style: S.td }, h('code', { style: S.mono }, state.provider.id))),
                h('tr', null,
                  h('td', { style: S.th }, '请求地址'),
                  h('td', { style: S.td },
                    state.provider.baseURL !== null
                      ? h('code', { style: S.mono }, state.provider.baseURL)
                      : h('span', { style: S.heroSub }, '转发端点未启动（供应商未注册）'))),
                h('tr', null,
                  h('td', { style: S.th }, '凭据库里的名字'),
                  h('td', { style: S.td },
                    keySet
                      ? h('code', { style: S.mono }, state.provider.apiKeyRef)
                      : h('span', { style: S.heroSub }, '尚未配置 Key'))),
                h('tr', null,
                  h('td', { style: S.th }, '转发 User-Agent'),
                  h('td', { style: S.td }, h('code', { style: S.mono }, state.provider.userAgent))),
                h('tr', null,
                  h('td', { style: S.th }, '失败自动重试'),
                  h('td', { style: S.td },
                    `最多 ${state.provider.retry.retries} 次（共 ${state.provider.retry.attempts} 次尝试）；`,
                    `间隔从 ${state.provider.retry.baseMs}ms 起翻倍，上限 ${state.provider.retry.maxDelayMs}ms`)),
                h('tr', null,
                  h('td', { style: S.th }, '转发统计'),
                  h('td', { style: S.td },
                    state.provider.stats === null
                      ? '转发端点未启动'
                      : `请求 ${state.provider.stats.requests} 次 · 触发重试 ${state.provider.stats.retries} 次 · 重试后仍失败 ${state.provider.stats.exhausted} 次`))))
            : null,
          h(Notice, null,
            h('div', null,
              h('div', null,
                h('strong', null, '为什么要经过本机转发：'),
                'AgentRouter 会检查请求的 User-Agent，只放行 claude-cli、codex_cli_rs、cline 等客户端，其它一律返回 ',
                h('code', { style: S.mono }, 'unauthorized client detected'),
                '（与 API Key 对不对无关）。DSH 会强制把自己的 UA 写进每个请求且无法改掉，所以插件在 ',
                h('code', { style: S.mono }, '127.0.0.1'),
                ' 上起了一个只供本机使用的转发端点，由它换成站点放行的 UA 再发出去。'),
              h('div', { style: { marginTop: 6 } },
                '转发端点只监听回环地址，路径里带随机串，其它本机进程无法借用。若站点以后收紧这份客户端白名单，可以在插件配置里换 ',
                h('code', { style: S.mono }, 'proxyUserAgent'),
                ' 为其它被放行的客户端标识。'))),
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
            : null),

        // ── 历史 ───────────────────────────────────────────────
        h('div', { style: S.section },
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
            : null),

        // ── 站点信息 ───────────────────────────────────────────
        h('div', { style: { ...S.summary, fontSize: 11 } },
          h('span', null, `站点 ${state.site.baseUrl}`),
          state.site.version !== '' ? h('span', null, `· 版本 ${state.site.version}`) : null,
          h('span', null, `· 余额按 ${state.site.quotaPerUnit} quota = 1 美元换算`)))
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
            .then((next) => { if (alive) { setState(next); setFailed(false) } })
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
      if (!accountSet) parts.push('未配置账号 · 点开填写')
      else if (credited) parts.push('今日已签到')
      else if (loggedIn) parts.push('今日已登录（未确认到账）')
      else parts.push('今日未签到')
      // 账号有了但模型 Key 没有：模型调用会全部失败，值得在卡片上提示一句。
      if (accountSet && !keySet) parts.push('模型 Key 待获取')
      if (state.balance !== null && state.balance?.unknown !== true) parts.push(`余额 ${formatBalance(state.balance)}`)
      if (state.models.length > 0) parts.push(`${state.models.length} 个模型`)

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
      },
    }
  },
})
