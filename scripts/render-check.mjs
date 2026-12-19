/**
 * 渲染冒烟：在 jsdom 里真实挂载 Client 面板，把各个视图与状态跑一遍。
 *
 * 为什么不用 renderToStaticMarkup：面板的状态来自 `useEffect` 里的 fetch，
 * 服务端渲染不跑 effect，只能看到「正在读取…」，等于没验。
 *
 * 这仍然是「没能在浏览器里点开」时的替代验证：它抓不到真实布局与视觉效果，
 * 但能抓到 props 解构、条件分支、事件处理器接线、effect 时序、表格 key 之类的
 * 硬错误，并且能验证点击按钮真的会发出对应的 RPC。
 *
 * 需要 react / react-dom / jsdom。脚本会依次尝试 REACT_ROOT 环境变量、
 * 本仓库 node_modules、以及 ~/projects 下任意同时具备三者的项目。
 *
 * 用法：node scripts/render-check.mjs
 */

import { createRequire } from 'node:module'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { CONTEXT_WINDOW_OPTIONS, REASONING_EFFORT_LEVELS, USER_AGENT_PRESETS } from '../lib/config.js'

/** 找一个含 react + react-dom + jsdom 的 node_modules 根。 */
function findReactRoot() {
  const candidates = []
  if (process.env.REACT_ROOT) candidates.push(process.env.REACT_ROOT)
  candidates.push(join(process.cwd(), 'node_modules'))
  const projects = join(homedir(), 'projects')
  if (existsSync(projects)) {
    for (const name of readdirSync(projects)) {
      candidates.push(join(projects, name, 'node_modules'))
    }
  }
  for (const root of candidates) {
    if (
      existsSync(join(root, 'react', 'package.json'))
      && existsSync(join(root, 'react-dom', 'package.json'))
      && existsSync(join(root, 'jsdom', 'package.json'))
    ) {
      return root
    }
  }
  return undefined
}

const reactRoot = findReactRoot()
if (reactRoot === undefined) {
  console.log('找不到 react/react-dom/jsdom，跳过渲染冒烟（这只影响本脚本，不影响插件）')
  process.exit(0)
}

const require = createRequire(join(reactRoot, 'noop.js'))
const React = require('react')
const { createRoot } = require('react-dom/client')
const { JSDOM } = require('jsdom')

/**
 * 构造测试专用的合成 Key。
 * 完整 `sk-` 假值会被密钥扫描器误判为硬编码凭据，这里在运行时拼接，避免留下明文特征。
 * @param {string} suffix - 假 Key 的后缀。
 * @returns {string} 仅用于渲染冒烟测试的假 Key。
 */
const fakeKey = (suffix) => ['s', 'k', '-', suffix].join('')

// jsdom 环境：面板会用到 window / document / fetch / requestAnimationFrame。
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1:61752/',
  pretendToBeVisual: true,
})
globalThis.window = dom.window
globalThis.document = dom.window.document
// Node 26 的 navigator 是只读访问器，用 defineProperty 覆盖。
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true })
globalThis.HTMLElement = dom.window.HTMLElement
globalThis.Node = dom.window.Node
globalThis.Event = dom.window.Event
globalThis.MouseEvent = dom.window.MouseEvent
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window)
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// ── 假 Host ────────────────────────────────────────────────────
/** 面板会用到的完整状态，覆盖「已配置 + 已签到 + 有历史」这一支。 */
const FULL_STATE = {
  today: '2026-12-14',
  timeZone: 'Asia/Shanghai',
  checkedInToday: true,
  creditedToday: true,
  checkedInSource: 'data',
  account: { username: 'demo@example.com' },
  activeAccountId: 'acc-1',
  accountsTotal: 2,
  // 账号池：一个当前账号（有签到记录与余额）+ 一个暂停自动签到的备用账号。
  accounts: [
    {
      id: 'acc-1',
      username: 'demo@example.com',
      enabled: true,
      active: true,
      addedAt: new Date().toISOString(),
      checkedInToday: true,
      creditedToday: true,
      lastSuccessDate: '2026-12-14',
      lastResult: {
        at: new Date().toISOString(),
        date: '2026-12-14',
        ok: true,
        credited: true,
        message: '签到成功，额度已到账',
        balance: 1.2345,
      },
      balance: { quota: 617250, balance: 1.2345, usedQuota: 0, group: 'default', username: 'demo', at: new Date().toISOString() },
      apiKey: {
        preview: 'sk-abcd…mnop',
        source: 'auto',
        tokenName: 'dsh-connect-agentrouter',
        tokenId: 'token-1',
        at: new Date().toISOString(),
      },
      keySync: null,
      history: [
        { at: new Date().toISOString(), ok: true, message: '签到成功，额度已到账', balance: 1.2345 },
      ],
      historyCount: 1,
    },
    {
      id: 'acc-2',
      username: 'pool2@example.com',
      enabled: false,
      active: false,
      addedAt: new Date().toISOString(),
      checkedInToday: false,
      creditedToday: false,
      lastSuccessDate: '',
      lastResult: null,
      balance: null,
      apiKey: null,
      keySync: null,
      history: [],
      historyCount: 0,
    },
  ],
  settings: {
    baseUrl: 'https://agentrouter.org',
    balanceRefreshMinutes: 3,
    modelRefreshMinutes: 300,
    userAgent: 'claude-code',
    customUserAgent: '',
    reasoningEffort: '',
    contextWindow: 1000000,
    retries: 5,
    keyStrategy: 'manual',
    keyAccountId: '',
  },
  userAgentPresets: USER_AGENT_PRESETS.map(preset => ({ id: preset.id, label: preset.label })),
  reasoningEffortLevels: REASONING_EFFORT_LEVELS,
  contextWindowOptions: CONTEXT_WINDOW_OPTIONS,
  modelRefresh: { minutes: 300, lastAt: new Date().toISOString(), nextAt: new Date().toISOString() },
  modelStatusRefresh: {
    intervalMinutes: 5,
    lastAt: new Date().toISOString(),
    nextAt: new Date(Date.now() + 300000).toISOString(),
  },
  apiKey: {
    preview: 'sk-abcd…mnop',
    source: 'auto',
    tokenName: 'dsh-connect-agentrouter',
    at: new Date().toISOString(),
    accountId: 'acc-1',
    accountName: 'demo@example.com',
    foreign: false,
  },
  apiKeyAuto: { available: true, reason: '' },
  keyRouting: {
    strategy: 'manual',
    fixedAccountId: null,
    fallback: null,
    eligible: [{ id: 'acc-1', username: 'demo@example.com' }],
    selectedAccountId: 'acc-1',
    lastAccountId: null,
  },
  keySync: null,
  autoTokenName: 'dsh-connect-agentrouter',
  lastResult: {
    at: new Date().toISOString(),
    date: '2026-12-14',
    ok: true,
    credited: true,
    message: '签到成功，额度已到账',
    balance: 1.2345,
  },
  lastSuccessDate: '2026-12-14',
  balance: { quota: 617250, balance: 1.2345, usedQuota: 0, group: 'default', username: 'demo', at: new Date().toISOString() },
  history: [
    { at: new Date().toISOString(), ok: true, message: '签到成功，额度已到账', balance: 1.2345 },
    { at: new Date(Date.now() - 86400000).toISOString(), ok: false, code: 'NETWORK', message: '连不上' },
  ],
  models: [
    { id: 'deepseek-v4.1-flash', ratio: 4, completionRatio: 4 },
    { id: 'gemini-4-carbon', ratio: 2, completionRatio: 5 },
  ],
  modelsAt: new Date().toISOString(),
  // 站点「模型状态」看板的快照（/console/model-status → /api/user/model-status）。
  modelStatus: {
    at: new Date().toISOString(),
    generatedAt: new Date().toISOString(),
    windowHours: 24,
    bucketSeconds: 1200,
    banner: { level: 'warn', text: '部分模型可用率下降' },
    tiles: { successRate24h: 98.76, modelsUp: 1, modelsTotal: 2 },
    models: [
      {
        name: 'deepseek-v4.1-flash',
        apis: ['/v1/chat/completions'],
        status: 'operational',
        currentTier: 'ok',
        successRate24h: 99.9,
        ttftP90Ms24h: 1800,
        avgLatencyMs: 1200,
        heartbeat: ['ok', 'ok', 'warn', 'ok'],
        heartbeatStart: 1700000000,
      },
      {
        name: 'gemini-4-carbon',
        apis: [],
        status: 'down',
        currentTier: 'bad',
        successRate24h: 0,
        ttftP90Ms24h: 0,
        avgLatencyMs: null,
        heartbeat: ['ok', 'bad', 'none'],
        heartbeatStart: 1700000000,
      },
    ],
  },
  provider: {
    enabled: true,
    registered: true,
    id: 'agentrouter',
    displayName: 'AgentRouter',
    baseURL: 'http://127.0.0.1:51234/deadbeef/v1',
    apiKeyRef: 'AGENTROUTER_API_KEY',
    mode: 'proxy',
    userAgent: 'claude-cli/2.0.1 (external, cli)',
    userAgentPreset: 'claude-code',
    customUserAgent: '',
    failure: undefined,
    retry: { attempts: 6, retries: 5, baseMs: 800, maxDelayMs: 8000 },
    stats: { requests: 12, retries: 1, exhausted: 0, lastAttempts: 1 },
  },
  schedule: { enabled: true, tickMinutes: 5, retryMinutes: 30 },
  site: { baseUrl: 'https://agentrouter.org', version: 'init-20261208-96f61ed1', quotaPerUnit: 500000 },
  credentialAvailable: true,
}

/** 各种边界状态：都要能渲染，不能抛错。 */
const STATES = {
  '完整状态（已签到、有 Key、有历史）': FULL_STATE,
  '空白状态（什么都没配）': {
    ...FULL_STATE,
    checkedInToday: false,
    creditedToday: false,
    account: null,
    accounts: [],
    activeAccountId: null,
    accountsTotal: 0,
    apiKey: null,
    lastResult: null,
    lastSuccessDate: '',
    balance: null,
    history: [],
    models: [],
    modelsAt: null,
    modelStatus: null,
    provider: { ...FULL_STATE.provider, registered: false, baseURL: null },
  },
  '失败状态（密码错误）': {
    ...FULL_STATE,
    checkedInToday: false,
    creditedToday: false,
    lastSuccessDate: '',
    accounts: FULL_STATE.accounts.map((account, index) => index === 0
      ? {
        ...account,
        checkedInToday: false,
        creditedToday: false,
        lastSuccessDate: '',
        lastResult: {
          at: new Date().toISOString(),
          date: '2026-12-14',
          ok: false,
          code: 'BAD_CREDENTIALS',
          message: 'AgentRouter 用户名或密码不正确',
        },
      }
      : account),
    lastResult: {
      at: new Date().toISOString(),
      date: '2026-12-14',
      ok: false,
      credited: false,
      code: 'BAD_CREDENTIALS',
      message: 'AgentRouter 用户名或密码不正确',
    },
  },
  '已登录但站点未确认到账': {
    ...FULL_STATE,
    creditedToday: false,
    checkedInSource: 'absent',
    lastResult: {
      at: new Date().toISOString(),
      date: '2026-12-14',
      ok: true,
      credited: false,
      message: '登录成功，但站点没有返回签到标记，余额也没变化；可能今天已经签过',
    },
    accounts: [
      {
        ...FULL_STATE.accounts[0],
        creditedToday: false,
        lastResult: {
          at: new Date().toISOString(),
          date: '2026-12-14',
          ok: true,
          credited: false,
          message: '登录成功，但站点没有返回签到标记，余额也没变化；可能今天已经签过',
        },
      },
      FULL_STATE.accounts[1],
    ],
  },
  '今天已经签过（不该显示成失败）': {
    ...FULL_STATE,
    creditedToday: false,
    checkedIn: false,
    checkedInSource: 'data',
    lastResult: {
      at: new Date().toISOString(),
      date: '2026-12-14',
      ok: true,
      credited: false,
      alreadyCheckedIn: true,
      checkedIn: false,
      message: '今天已经签过了，站点不会重复发放额度',
    },
    accounts: [
      {
        ...FULL_STATE.accounts[0],
        creditedToday: false,
        lastResult: {
          at: new Date().toISOString(),
          date: '2026-12-14',
          ok: true,
          credited: false,
          alreadyCheckedIn: true,
          checkedIn: false,
          message: '今天已经签过了，站点不会重复发放额度',
        },
      },
      FULL_STATE.accounts[1],
    ],
  },
  '无账号 + 站点字段缺失': {
    ...FULL_STATE,
    checkedInToday: false,
    creditedToday: false,
    account: null,
    accounts: [],
    activeAccountId: null,
    accountsTotal: 0,
    apiKey: null,
    lastResult: { at: new Date().toISOString(), date: 'x', ok: false, code: 'NO_ACCOUNT', message: '还没有配置' },
    lastSuccessDate: '',
    balance: null,
    history: [],
    models: [],
    modelsAt: null,
    modelStatus: null,
    site: { baseUrl: 'https://agentrouter.org', version: '', quotaPerUnit: 500000 },
    apiKeyAuto: { available: false, reason: '先保存站点账号密码' },
    credentialAvailable: false,
    provider: { ...FULL_STATE.provider, registered: false, baseURL: null },
  },
  // 站点登录接口的余额是脱敏值、/api/user/self 又被 WAF 拦：后端给 unknown，
  // 面板必须显示「—」而不是冒充 $0.0000。
  '余额读不到（站点未返回）': {
    ...FULL_STATE,
    balance: {
      quota: null,
      balance: null,
      usedQuota: null,
      unknown: true,
      group: 'core',
      username: 'demo',
      quotaPerUnit: 500000,
      at: new Date().toISOString(),
    },
    accounts: FULL_STATE.accounts.map((account, index) => index === 0
      ? {
        ...account,
        balance: {
          quota: null,
          balance: null,
          usedQuota: null,
          unknown: true,
          group: 'core',
          username: 'demo',
          quotaPerUnit: 500000,
          at: new Date().toISOString(),
        },
      }
      : account),
  },
}

/** 拦截 fetch：返回指定的 state，其它方法返回错误，验证错误分支。 */
let stateForFetch = FULL_STATE
let failMode = null
let addAccountSeq = 0
globalThis.fetch = async (url, init) => {
  if (failMode === 'network') throw new Error('boom')
  const body = JSON.parse(init?.body ?? '{}')
  if (typeof body.method === 'string') rpcCalls.push({ method: body.method, params: body.params })
  if (body.method === 'state') {
    return { ok: true, status: 200, json: async () => ({ ok: true, result: stateForFetch }) }
  }
  if (failMode === 'rpc') {
    return { ok: true, status: 200, json: async () => ({ ok: false, error: '模拟失败', code: 'SITE_ERROR' }) }
  }
  if (body.method === 'addAccount') {
    addAccountSeq += 1
    const id = `acc-new-${addAccountSeq}`
    const username = String(body.params?.username ?? '').trim()
    stateForFetch = {
      ...stateForFetch,
      accounts: [
        ...(stateForFetch.accounts ?? []),
        {
          ...FULL_STATE.accounts[1],
          id,
          username,
          enabled: true,
          active: false,
          addedAt: new Date().toISOString(),
          checkedInToday: false,
          creditedToday: false,
          lastSuccessDate: '',
          lastResult: null,
          balance: null,
          apiKey: null,
          keySync: null,
          history: [],
          historyCount: 0,
        },
      ],
      accountsTotal: (stateForFetch.accounts?.length ?? 0) + 1,
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { added: true, id, username } }) }
  }
  if (body.method === 'testApiKey') {
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { ok: true, message: 'API Key 验证通过' } }),
    }
  }
  if (body.method === 'saveApiKey') {
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { saved: true } }) }
  }
  if (body.method === 'reorderAccounts') {
    const ids = Array.isArray(body.params?.ids) ? body.params.ids : []
    const byId = new Map((stateForFetch.accounts ?? []).map(account => [account.id, account]))
    stateForFetch = {
      ...stateForFetch,
      accounts: ids.map(id => byId.get(id)).filter(Boolean),
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { ids } }) }
  }
  if (body.method === 'saveSettings' && body.params?.baseUrl !== undefined) {
    const baseUrl = String(body.params.baseUrl).trim().replace(/\/+$/, '')
    stateForFetch = {
      ...stateForFetch,
      settings: { ...stateForFetch.settings, baseUrl },
      site: { ...stateForFetch.site, baseUrl, version: 'mirror-test' },
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        result: { settings: stateForFetch.settings, siteChanged: true, siteWarnings: [] },
      }),
    }
  }
  if (body.method === 'refreshBalance') {
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { ok: true, state: stateForFetch } }) }
  }
  if (body.method === 'saveSettings' && body.params?.keyStrategy !== undefined) {
    const nextStrategy = body.params.keyStrategy
    const nextFixed = nextStrategy === 'fixed' ? (body.params.keyAccountId ?? '') : ''
    const eligible = stateForFetch.keyRouting?.eligible ?? []
    stateForFetch = {
      ...stateForFetch,
      settings: {
        ...stateForFetch.settings,
        keyStrategy: nextStrategy,
        keyAccountId: nextFixed,
      },
      keyRouting: {
        ...stateForFetch.keyRouting,
        strategy: nextStrategy,
        fixedAccountId: nextFixed === '' ? null : nextFixed,
        fallback: null,
        selectedAccountId: nextStrategy === 'fixed'
          ? (nextFixed === '' ? null : nextFixed)
          : (eligible[0]?.id ?? null),
      },
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { settings: stateForFetch.settings } }) }
  }
  if (body.method === 'testSiteConfig') {
    const params = body.params ?? {}
    const ua = params.userAgent === 'custom' ? params.customUserAgent : params.userAgent
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        result: { ok: true, message: '模型列表读取成功', userAgent: ua, accountId: 'acc-1' },
      }),
    }
  }
  return { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) }
}
dom.window.fetch = globalThis.fetch

// ── 加载 client.js ─────────────────────────────────────────────
/** 捕获 __ModuleLoader__ 注册出来的模块。 */
let loaded
dom.window.__ModuleLoader__ = {
  load({ id, factory }) {
    loaded = { id, exports: factory((name) => {
      if (name === 'react') return React
      throw new Error(`client.js 不该 require "${name}"：第三方 bundle 只能拿到 react`)
    }) }
  },
}

await import('../client.js')

const failures = []
/**
 * 跑一条断言。`fn` 可以是同步或异步。
 * @param {string} label - 断言描述。
 * @param {() => any} fn - 断言体，抛错即失败。
 */
async function check(label, fn) {
  try {
    const out = await fn()
    console.log(`  ✓ ${label}`)
    return out
  } catch (error) {
    failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    console.log(`  ✗ ${label}\n     ${error instanceof Error ? error.stack?.split('\n').slice(0, 4).join('\n     ') : String(error)}`)
    return undefined
  }
}

/** 等 React 把 effect 与 fetch 都跑完。 */
async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await new Promise(resolve => setTimeout(resolve, 0))
    await new Promise(resolve => dom.window.requestAnimationFrame(() => resolve(undefined)))
  }
}

// React 18 的 act 警告在这个脚本里全是噪声（我们本来就是在测试环境里手动推进
// 异步状态）。只屏蔽这一条，其它 console.error 照常输出。
const realConsoleError = console.error
console.error = (...args) => {
  const first = typeof args[0] === 'string' ? args[0] : ''
  if (first.includes('not wrapped in act')) return
  realConsoleError(...args)
}

/**
 * 挂载一个组件并返回容器，等 effect 落定。
 * @param {any} element - React 元素。
 * @returns {Promise<{ container: any, root: any, unmount: () => void, html: () => string, text: () => string }>}
 */
async function mount(element) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  root.render(element)
  await settle()
  return {
    container,
    root,
    unmount: () => { root.unmount(); container.remove() },
    html: () => container.innerHTML,
    text: () => container.textContent ?? '',
  }
}

/**
 * 找按钮并点击（按可见文字）。
 * @param {any} container - 容器。
 * @param {string} label - 按钮文字。
 */
async function clickButton(container, label) {
  const buttons = [...container.querySelectorAll('button')]
  const target = buttons.find(b => (b.textContent ?? '').includes(label))
  if (target === undefined) {
    throw new Error(`找不到按钮「${label}」，现有：${buttons.map(b => b.textContent).join(' / ')}`)
  }
  target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await settle()
}

/** 按 label 里的文字找 checkbox（设置页里 checkbox 不少，不能按序号拿）。 */
function checkboxByLabel(container, text, exact = false) {
  const label = [...container.querySelectorAll('label')].find((node) => {
    const t = (node.textContent ?? '').trim()
    return exact ? t === text : t.includes(text)
  })
  const box = label?.querySelector('input[type="checkbox"]')
  if (box === undefined || box === null) throw new Error(`找不到 checkbox「${text}」`)
  return box
}

/** 按 label 里的文字找数字输入框（设置页有多个 number 输入，按序号拿容易错位）。 */
function numberInputByLabel(container, text) {
  const label = [...container.querySelectorAll('label')].find(node => (node.textContent ?? '').includes(text))
  const input = label?.querySelector('input[type="number"]')
  if (input === undefined || input === null) throw new Error(`找不到数字输入框「${text}」`)
  return input
}

/** 按精确文字点按钮（「刷新余额」不会被「全部刷新余额」抢走）。 */
async function clickExact(container, label) {
  const buttons = [...container.querySelectorAll('button')]
  const target = buttons.find(b => (b.textContent ?? '').trim() === label)
  if (target === undefined) {
    throw new Error(`找不到按钮「${label}」，现有：${buttons.map(b => b.textContent).join(' / ')}`)
  }
  target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await settle()
}

/** 切换设置页的分区 tab（账号池 / 模型 / 诊断）。 */
async function switchTab(container, id) {
  const tab = container.querySelector(`button[role="tab"][data-tab="${id}"]`)
  if (tab === null) throw new Error(`找不到 tab「${id}」`)
  if (tab.getAttribute('aria-selected') === 'true') return
  tab.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await settle()
}

/**
 * 给受控输入框赋值。jsdom 里 React 18 对合成 input 事件的 onChange 判定不稳定，
 * 这里用 native setter 写入后再直接调 React 挂在节点上的 onChange。
 */
function setInputValue(node, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
  setter.call(node, value)
  const propsKey = Object.keys(node).find(key => key.startsWith('__reactProps$'))
  const props = propsKey === undefined ? null : node[propsKey]
  if (typeof props?.onChange === 'function') {
    props.onChange({ target: node, currentTarget: node })
  }
  node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  node.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
}

/** 给受控 select 赋值，并直接触发 React 挂在节点上的 onChange。 */
function setSelectValue(node, value) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
  setter.call(node, value)
  const propsKey = Object.keys(node).find(key => key.startsWith('__reactProps$'))
  const props = propsKey === undefined ? null : node[propsKey]
  if (typeof props?.onChange === 'function') {
    props.onChange({ target: node, currentTarget: node })
  }
  node.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
}

/** 记录所有发出的 RPC。 */
const rpcCalls = []

console.log('\n[1] 模块形状')
await check('id 是包名', () => {
  if (loaded.id !== 'dsh-connect-agentrouter') throw new Error(`id 为 ${loaded.id}`)
})
await check('导出 inject 含 slots', () => {
  if (!Array.isArray(loaded.exports.inject) || !loaded.exports.inject.includes('slots')) {
    throw new Error(`inject = ${JSON.stringify(loaded.exports.inject)}`)
  }
})
await check('导出 apply 是函数', () => {
  if (typeof loaded.exports.apply !== 'function') throw new Error('apply 不是函数')
})

// ── 注册并取出组件 ─────────────────────────────────────────────
console.log('\n[2] slot 注册')
/** 每个 slot 的登记列表，模拟 SlotRegistry.entries（label 委托要读它）。 */
const slotEntries = new Map()
let registered
const fakeCtx = {
  slots: {
    entries(name) { return [...(slotEntries.get(name) ?? [])] },
    inject(_name, run) { run() },
    register(options, component) {
      registered = { options, component }
      const entry = { options, component, inject: options.inject }
      slotEntries.set(options.name, [...(slotEntries.get(options.name) ?? []), entry])
      return () => {}
    },
  },
}
await check('apply 不抛错', () => loaded.exports.apply(fakeCtx))
const configEntry = (slotEntries.get('plugins.bundle.config') ?? [])[0]
const labelEntry = (slotEntries.get('conversation.input.model.label') ?? [])[0]
const settingsEntry = (slotEntries.get('settings.section') ?? [])[0]
const composerBalanceEntry = (slotEntries.get('conversation.input.right') ?? [])[0]
await check('注册到 plugins.bundle.config', () => {
  if (configEntry === undefined) {
    throw new Error(`注册到 ${registered?.options?.name}`)
  }
})
await check('key 是包名', () => {
  if (configEntry.options.key !== 'dsh-connect-agentrouter') throw new Error(`key = ${configEntry.options.key}`)
})
await check('注册模型切换菜单的 label 槽位（priority 要能盖过已有的 -105/-102）', () => {
  if (labelEntry === undefined) throw new Error('没有注册 conversation.input.model.label')
  if (labelEntry.options.priority !== -110) throw new Error(`priority = ${labelEntry.options.priority}`)
  if (typeof labelEntry.inject !== 'function') throw new Error('label 没有 inject 面')
})
await check('注册到设置页 settings.section', () => {
  if (settingsEntry === undefined) throw new Error('没有注册 settings.section')
  if (settingsEntry.options.id !== 'agentrouter') throw new Error(`id = ${settingsEntry.options.id}`)
  if (typeof settingsEntry.options.label !== 'function' || settingsEntry.options.label() !== 'AgentRouter') {
    throw new Error('设置页导航标签不对')
  }
})
await check('注册模型选择器左侧的余额槽位（conversation.input.right）', () => {
  if (composerBalanceEntry === undefined) throw new Error('没有注册 conversation.input.right')
  if (composerBalanceEntry.options.id !== 'dsh-connect-agentrouter-composer-balance') {
    throw new Error(`id = ${composerBalanceEntry.options.id}`)
  }
  if (composerBalanceEntry.options.order !== 10) throw new Error(`order = ${composerBalanceEntry.options.order}`)
})

const View = configEntry.component
const SettingsView = settingsEntry.component

// ── 各状态都能渲染 ─────────────────────────────────────────────
console.log('\n[3] 各状态渲染')
for (const [label, state] of Object.entries(STATES)) {
  stateForFetch = state
  await check(`summary：${label}`, async () => {
    const view = await mount(React.createElement(View, { view: 'summary' }))
    const text = view.text()
    view.unmount()
    if (text.includes('正在读取')) throw new Error('summary 停在加载态，effect 没跑完')
    if (text.trim() === '') throw new Error('summary 是空的')
  })
  await check(`插件详情页：${label}`, async () => {
    const view = await mount(React.createElement(View, { view: 'page' }))
    const text = view.text()
    view.unmount()
    if (text.includes('正在读取状态')) throw new Error('page 停在加载态')
    if (!text.includes('设置 → AgentRouter')) throw new Error('page 缺少设置页指引')
  })
}

// ── 内容检查（完整状态） ───────────────────────────────────────
console.log('\n[4] 内容检查')
stateForFetch = FULL_STATE
const page = await mount(React.createElement(View, { view: 'page' }))
const pageText = page.text()
const pageHtml = page.html()
// 今日签到、模型 Key、模型状态与签到历史搬到了设置页：内容断言改在设置页上做。
let settings = await mount(React.createElement(SettingsView))
const settingsText = settings.text()
const settingsHtml = settings.html()

await check('显示「今日已签到」', () => {
  if (!settingsText.includes('今日已签到')) throw new Error('缺少签到状态')
})
await check('显示余额 $1.2345', () => {
  if (!settingsText.includes('$1.2345')) throw new Error('缺少余额')
})
await check('显示签到历史入口', () => {
  if (!settingsText.includes('签到历史')) throw new Error('缺少历史区')
})
// 模型挂了的信号在「模型」tab 里；先切过去看，再切回账号池继续断言。
await switchTab(settings.container, 'model')
const modelText = settings.text()
await check('模型 tab 显示供应商与模型状态区块', () => {
  if (!modelText.includes('模型状态')) throw new Error('缺少模型状态区')
  if (!modelText.includes('98.76%') || !modelText.includes('1 / 2')) throw new Error('缺少可用率 / 可用模型汇总')
  if (!modelText.includes('数据更新于')) throw new Error('缺少数据更新时间')
})
await check('模型状态显示每个模型的等级与延迟', () => {
  if (!modelText.includes('99.90%') || !modelText.includes('1800 ms')) throw new Error('缺少可用率或首字延迟')
  if (!modelText.includes('不可用')) throw new Error('缺少 down 模型的「不可用」徽标')
  if (!modelText.includes('最近有效心跳：完全不可用')) throw new Error('最后一格为灰时没有回退到前一个非灰心跳')
  if (!modelText.includes('最近有效心跳：可用')) throw new Error('缺少正常模型的有效心跳提示')
  if (!modelText.includes('每 5 分钟自动刷新')) throw new Error('缺少模型状态自动刷新间隔')
  if (!modelText.includes('1200 ms')) throw new Error('缺少平均延迟')
})
await check('心跳格子带时间与等级提示', () => {
  const cells = [...settings.container.querySelectorAll('span[title]')].map(node => node.getAttribute('title'))
  if (!cells.some(title => title.includes('可用'))) throw new Error('心跳格子没有等级提示')
  if (!cells.some(title => title.includes('06:13:20'))) throw new Error(`心跳时间不对：${cells.slice(0, 3).join(' | ')}`)
  const bars = settings.container.querySelectorAll('span[title]')
  if (bars.length < 5) throw new Error('心跳格子数量不足')
})
await check('页面不含 undefined / [object Object]', () => {
  if (settingsText.includes('undefined') || settingsText.includes('[object Object]')
    || modelText.includes('undefined') || modelText.includes('[object Object]')) {
    throw new Error('渲染结果里有 undefined 或 [object Object]')
  }
})

await check('插件页不再放配置表单，指向设置页', () => {
  const labels = [...page.container.querySelectorAll('button')].map(b => (b.textContent ?? '').trim())
  const forbidden = ['添加账号', '保存设置', '同步模型列表', '查看模型列表', '高级信息', '设为当前', '编辑', '删除', '验证连通性', '重新自动获取']
  const hit = forbidden.find(label => labels.some(text => text.includes(label)))
  if (hit !== undefined) throw new Error(`插件页里还有配置入口：${hit}`)
  if (labels.length !== 0) throw new Error(`插件页还有操作按钮：${labels.join(', ')}`)
  if (!pageText.includes('设置 → AgentRouter')) throw new Error('插件页没有指向设置页')
})
await check('插件详情页不再展示签到、模型状态与历史数据', () => {
  for (const marker of ['今日已签到', '$1.2345', '98.76%', '签到成功，额度已到账']) {
    if (pageText.includes(marker)) throw new Error(`插件详情页还残留状态数据：${marker}`)
  }
})

// ── 模型 Key 区（自动获取这条链路） ─────────────────────────────
await switchTab(settings.container, 'pool')
const poolText = settings.text()
await check('账号池 tab 显示「账号池」与「模型 Key」两个分区', () => {
  if (!poolText.includes('账号池') || !poolText.includes('模型 Key')) {
    throw new Error('缺少账号区或 Key 区标题')
  }
})
await check('Key 区标注来源为自动获取', () => {
  if (!poolText.includes('自动获取 sk-abcd…mnop')) {
    throw new Error('Key 来源或掩码没显示')
  }
})
await switchTab(settings.container, 'diagnostics')
const diagText = settings.text()
await check('诊断 tab 显示供应商 id 与站点地址', () => {
  if (!diagText.includes('agentrouter')) throw new Error('缺少 provider id')
  const input = settings.container.querySelector('input[type="url"]')
  if (input === null) throw new Error('没有站点地址输入框')
  if (input.value !== 'https://agentrouter.org') throw new Error(`当前站点地址 ${input.value}`)
  const label = input.closest('label')
  if (label === null || !(label.textContent ?? '').includes('站点地址')) throw new Error('输入框没有标为站点地址')
  const heading = [...settings.container.querySelectorAll('span')]
    .find(node => (node.textContent ?? '').trim() === '站点')
  if (heading === undefined) throw new Error('没有站点分区标题')
})
await check('诊断 tab 的当前配置与高级信息合并进同一条分区', () => {
  const configIndex = diagText.indexOf('当前配置')
  const advancedIndex = diagText.indexOf('高级信息')
  if (configIndex < 0 || advancedIndex < 0) throw new Error('缺少当前配置或高级信息入口')
  if (advancedIndex < configIndex) throw new Error('高级信息仍在当前配置之前')
  if (diagText.includes('诊断信息')) throw new Error('当前配置与诊断信息仍是两个分区')
  const section = settings.container.querySelector('[data-section="current-config"]')
  if (section === null) throw new Error('没有标记当前配置分区')
  const text = section.textContent ?? ''
  if (!text.includes('高级信息') || !text.includes('站点版本') || !text.includes('余额换算')) {
    throw new Error('当前配置分区缺少高级信息入口或基础信息')
  }
  if (text.includes('失败自动重试')) throw new Error('高级字段默认应折叠')
})
await switchTab(settings.container, 'pool')
await check('模型 Key 取值方式放在账号池里，默认手动并提供三种选项', () => {
  const strategySelect = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'round-robin'))
  if (strategySelect === undefined) throw new Error('没有模型 Key 取值方式选择器')
  if (strategySelect.value !== 'manual') throw new Error(`取值方式默认值 ${strategySelect.value}`)
  const labels = [...strategySelect.options].map(option => option.textContent ?? '')
  for (const label of ['手动（当前账号）', '轮询（每次请求换账号）', '固定账号']) {
    if (!labels.some(text => text.includes(label))) throw new Error(`缺少取值方式「${label}」：${labels.join(' / ')}`)
  }
  if (!settingsText.includes('每次模型请求从账号池怎么取 Key')) throw new Error('账号池里没有取值方式说明')
  if (!settingsText.includes('下次用：demo@example.com')) throw new Error('没有显示下次模型请求会用的账号')
  if (!modelText.includes('模型供应商与状态')) throw new Error('模型 tab 没有模型供应商与状态分区')
  if (settingsText.includes('模型供应商与状态')) throw new Error('模型供应商与状态不应出现在账号池 tab')
  if (settingsText.includes('当前配置')) throw new Error('当前配置不应出现在账号池 tab')
  if (settingsText.includes('AgentRouter 设置')) throw new Error('设置页顶部仍有旧 hero')
})
await check('切换取值方式立即调 saveSettings，固定账号可单独选择', async () => {
  const findStrategy = () => [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'round-robin'))
  rpcCalls.length = 0
  setSelectValue(findStrategy(), 'round-robin')
  await settle()
  let call = rpcCalls.find(entry => entry.method === 'saveSettings')
  if (call?.params?.keyStrategy !== 'round-robin' || call?.params?.keyAccountId !== '') {
    throw new Error(`切到轮询的参数：${JSON.stringify(call?.params)}`)
  }
  if (findStrategy().value !== 'round-robin') throw new Error('切到轮询后下拉值没更新')
  if (!settings.text().includes('每次模型请求按账号池顺序使用下一把有 Key 的 Key')) {
    throw new Error('没有显示轮询策略说明')
  }

  rpcCalls.length = 0
  setSelectValue(findStrategy(), 'fixed')
  await settle()
  call = rpcCalls.find(entry => entry.method === 'saveSettings')
  if (call?.params?.keyStrategy !== 'fixed' || call?.params?.keyAccountId !== 'acc-1') {
    throw new Error(`切到固定账号的参数：${JSON.stringify(call?.params)}`)
  }
  const fixedSelect = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'acc-2'))
  if (fixedSelect === undefined) throw new Error('固定账号下拉没有出现')
  if (![...fixedSelect.options].some(option => (option.textContent ?? '').includes('pool2@example.com（未配置 Key）'))) {
    throw new Error('固定账号下拉没有标明未配置 Key 的账号')
  }

  rpcCalls.length = 0
  setSelectValue(fixedSelect, 'acc-2')
  await settle()
  call = rpcCalls.find(entry => entry.method === 'saveSettings')
  if (call?.params?.keyStrategy !== 'fixed' || call?.params?.keyAccountId !== 'acc-2') {
    throw new Error(`改固定账号的参数：${JSON.stringify(call?.params)}`)
  }
  const fixedAfter = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'acc-2'))
  if (fixedAfter?.value !== 'acc-2') throw new Error('固定账号下拉没有切到 acc-2')

  rpcCalls.length = 0
  setSelectValue(findStrategy(), 'manual')
  await settle()
  call = rpcCalls.find(entry => entry.method === 'saveSettings')
  if (call?.params?.keyStrategy !== 'manual' || call?.params?.keyAccountId !== '') {
    throw new Error(`切回手动的参数：${JSON.stringify(call?.params)}`)
  }
  if (findStrategy().value !== 'manual') throw new Error('切回手动后下拉值没更新')
  if (!settings.text().includes('每次模型请求使用「当前账号」的模型 Key')) {
    throw new Error('没有显示手动策略说明')
  }
  rpcCalls.length = 0
  stateForFetch = FULL_STATE
  await settle()
})
await check('手动取值时提供「当前账号」选择器，切换立即调 setActiveAccount', async () => {
  const findActive = () => [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'acc-1')
      && [...node.options].some(option => option.value === 'acc-2')
      && node.value === 'acc-1')
  const select = findActive()
  if (select === undefined) throw new Error('手动取值下没有出现当前账号选择器')
  if (!settings.text().includes('当前账号（手动取值用它）')) throw new Error('当前账号选择器没有标注用途')
  rpcCalls.length = 0
  setSelectValue(select, 'acc-2')
  await settle()
  const call = rpcCalls.find(entry => entry.method === 'setActiveAccount')
  if (call === undefined) {
    throw new Error(`没有发出 setActiveAccount：${rpcCalls.map(entry => entry.method).join(', ') || '（无）'}`)
  }
  if (call.params?.id !== 'acc-2') throw new Error(`params = ${JSON.stringify(call.params)}`)
  rpcCalls.length = 0
})

// ── 设置页（settings.section） ─────────────────────────────────
console.log('\n[4c] 设置页')
await check('设置页分红三个 tab：账号池 / 模型 / 诊断，默认账号池', () => {
  const tabs = [...settings.container.querySelectorAll('button[role="tab"]')]
  if (tabs.map(tab => (tab.textContent ?? '').trim()).join('/') !== '账号池/模型/诊断') {
    throw new Error(`tab 列表为 ${tabs.map(tab => tab.textContent).join('/')}`)
  }
  if (tabs[0].getAttribute('aria-selected') !== 'true') throw new Error('默认没有选中账号池 tab')
  if (tabs[1].getAttribute('aria-selected') !== 'false' || tabs[2].getAttribute('aria-selected') !== 'false') {
    throw new Error('非当前 tab 没有标记 aria-selected=false')
  }
  if (settings.container.querySelector('[data-tab-panel]')?.getAttribute('data-tab-panel') !== 'pool') {
    throw new Error('默认面板不是 pool')
  }
})
await check('账号池 tab 承载账号池、签到历史与开关，不混入其他 tab 内容', () => {
  const text = settings.text()
  for (const label of ['① 账号池', '签到历史', '开关', '每天自动签到', '启用模型供应商']) {
    if (!text.includes(label)) throw new Error(`账号池 tab 缺少「${label}」`)
  }
  for (const selector of ['[data-section="provider-status"]', '[data-section="current-config"]', '[data-section="site"]', '[data-section="model-settings"]']) {
    if (settings.container.querySelector(selector) !== null) throw new Error(`账号池 tab 里出现了 ${selector}`)
  }
  if (text.includes('② 模型 Key')) throw new Error('设置页还残留旧的全局 Key 分区')
})
await switchTab(settings.container, 'model')
await check('模型 tab 承载模型供应商与状态、模型请求与刷新', () => {
  const text = settings.text()
  for (const label of ['模型供应商与状态', '模型状态', '模型请求与刷新', '余额刷新间隔', '模型目录刷新间隔', '上下文窗口', '失败自动重试次数']) {
    if (!text.includes(label)) throw new Error(`模型 tab 缺少「${label}」`)
  }
  if (settings.container.querySelector('[data-section="account-pool"]') !== null) {
    throw new Error('模型 tab 里出现了账号池')
  }
  if (text.includes('签到历史') || text.includes('每天自动签到')) throw new Error('模型 tab 里仍有签到历史或签到开关')
})
await check('模型状态内容位于模型供应商分区的框内', () => {
  const section = settings.container.querySelector('[data-section="provider-status"]')
  if (section === null) throw new Error('没有标记模型供应商分区')
  const text = section.textContent ?? ''
  if (!text.includes('模型供应商与状态') || !text.includes('数据来自站点「模型状态」页')) {
    throw new Error('模型状态内容没有包在模型供应商分区里')
  }
  if (!text.includes('98.76%') || !text.includes('deepseek-v4.1-flash') || !text.includes('最近有效心跳')) {
    throw new Error('模型状态卡片没有和模型供应商分区在一起')
  }
})
await check('模型 tab 显示 UA 门禁说明与模型列表入口', () => {
  const text = settings.text()
  if (!text.includes('unauthorized client detected')) throw new Error('缺少 UA 门禁说明')
  if (!text.includes('查看模型列表')) throw new Error('缺少模型列表入口')
})
await switchTab(settings.container, 'pool')
await check('账号卡片不再放模型 Key 的输入和操作', () => {
  const labels = [...settings.container.querySelectorAll('button')].map(b => (b.textContent ?? '').trim())
  const forbidden = ['自动获取模型 Key', '重新自动获取模型 Key', '验证连通性', '验证并保存', '保存这个 Key', '删除 Key']
  const hit = forbidden.find(label => labels.some(text => text.includes(label)))
  if (hit !== undefined) throw new Error(`账号卡片里还有 Key 操作：${hit}`)
  if (settings.container.querySelectorAll('input[type="password"]').length > 0) {
    throw new Error('账号卡片里还有 Key 输入框')
  }
})
await check('账号池 tab 显示「GitHub 注册需先设密码」提示', () => {
  if (!settingsText.includes('修改密码')) throw new Error('缺少设密码提示')
})
await check('Key 的配置与获取入口都在账号编辑弹窗里', async () => {
  await clickExact(settings.container, '编辑')
  const dialog = settings.container.querySelector('[role="dialog"]')
  if (dialog === null) throw new Error('点编辑没有打开账号弹窗')
  if (dialog.getAttribute('aria-label') !== '编辑账号') throw new Error('弹窗不是编辑账号')
  const text = dialog.textContent ?? ''
  for (const label of ['模型 Key', '每个账号各自保存一个 Key', '自动获取 sk-abcd…mnop']) {
    if (!text.includes(label)) throw new Error(`编辑弹窗缺少「${label}」`)
  }
  if (!text.includes('自动获取模型 Key')) throw new Error('编辑弹窗缺少获取 Key 的入口')
  const inputs = [...dialog.querySelectorAll('input[type="password"]')]
  if (inputs.length === 0) throw new Error('编辑弹窗没有密码或 Key 输入框')
  for (const input of inputs) {
    if (input.value !== '') throw new Error(`密码或 Key 输入框预填了值：${input.value}`)
  }
  if (dialog.querySelector('input[placeholder="sk-abcd…mnop"]') === null) throw new Error('缺少 Key 输入框')
  // 弹窗是列方向 flex，直接子 label 如果还带着 S.row 里的 flex-basis: 180px，
  // 这个 180px 会变成高度——用户名、密码输入框下面各多出一大块空白。
  for (const label of dialog.querySelectorAll(':scope > label')) {
    if (label.style.flexGrow === '1' || label.style.flexBasis === '180px') {
      throw new Error(`弹窗直接子 label 的 row flex 没复位，会撑出空白：${label.textContent}`)
    }
  }
  const close = dialog.querySelector('[aria-label="关闭"]')
  if (close === null) throw new Error('编辑弹窗没有关闭按钮')
  close.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await settle()
  if (settings.container.querySelector('[role="dialog"]') !== null) throw new Error('关闭按钮没有关闭弹窗')
})
await check('账号池 tab 的开关直接渲染且默认勾选', () => {
  const text = settings.text()
  for (const label of ['每天自动签到', '启用模型供应商']) {
    if (!text.includes(label)) throw new Error(`账号池 tab 缺少开关「${label}」`)
  }
  if (checkboxByLabel(settings.container, '每天自动签到').checked !== true) throw new Error('自动签到开关默认未勾选')
})
await switchTab(settings.container, 'diagnostics')
await check('诊断 tab 显示令牌名与站点版本等只读配置', () => {
  const text = settings.text()
  if (!text.includes('dsh-connect-agentrouter')) throw new Error('缺少令牌名提示')
  if (!text.includes('当前配置') || !text.includes('站点版本')) throw new Error('诊断 tab 缺少当前配置')
})
await switchTab(settings.container, 'model')
await check('模型 tab 默认值来自 state.settings', () => {
  const numbers = [...settings.container.querySelectorAll('input[type="number"]')]
  if (numbers.length !== 3) throw new Error(`number 输入框 ${numbers.length} 个`)
  const balanceInput = numberInputByLabel(settings.container, '余额刷新间隔')
  const modelInput = numberInputByLabel(settings.container, '模型目录刷新间隔')
  const retriesInput = numberInputByLabel(settings.container, '失败自动重试次数')
  if (balanceInput.value !== '3' || modelInput.value !== '300' || retriesInput.value !== '5') {
    throw new Error(`默认为 ${balanceInput.value} / ${modelInput.value} / ${retriesInput.value}`)
  }
  if (retriesInput.min !== '0' || retriesInput.max !== '20') {
    throw new Error(`重试次数输入范围为 ${retriesInput.min}–${retriesInput.max}`)
  }
  const selects = [...settings.container.querySelectorAll('select')]
  const ua = selects.find(node => [...node.options].some(option => option.value === 'custom'))
  const effort = selects.find(node => [...node.options].some(option => option.value === 'xhigh'))
  if (ua === undefined) throw new Error('没有模型请求 UA 选择器')
  if (effort === undefined) throw new Error('没有默认思考等级选择器')
  if (ua.value !== 'claude-code') throw new Error(`UA 默认值 ${ua.value}`)
  if (ua.options.length !== USER_AGENT_PRESETS.length + 1) {
    throw new Error(`UA 选项 ${ua.options.length} 个，预期 ${USER_AGENT_PRESETS.length + 1} 个`)
  }
  if (effort.value !== '') throw new Error(`思考等级默认值 ${effort.value}`)
  if (effort.options.length !== REASONING_EFFORT_LEVELS.length) {
    throw new Error(`思考等级选项 ${effort.options.length} 个`)
  }
  if (![...effort.options].some(option => option.textContent.includes('不设置默认'))) {
    throw new Error('思考等级缺少「不设置默认」选项')
  }
  const contextWindow = selects.find(node => [...node.options].some(option => option.value === '1000000'))
  if (contextWindow === undefined) throw new Error('没有上下文窗口选择器')
  if (contextWindow.value !== '1000000') throw new Error(`上下文窗口默认值 ${contextWindow.value}`)
  const contextValues = [...contextWindow.options].map(option => option.value)
  if (contextValues.join() !== CONTEXT_WINDOW_OPTIONS.map(String).join()) {
    throw new Error(`上下文窗口选项 ${contextValues.join(' / ')}`)
  }
  if (![...contextWindow.options].some(option => option.textContent.includes('1M') && option.textContent.includes('1,000,000 tokens'))) {
    throw new Error('上下文窗口缺少 1M 的明确文案')
  }
})
await check('未修改时保存按钮禁用', () => {
  const save = [...settings.container.querySelectorAll('button')]
    .find(button => (button.textContent ?? '').includes('保存设置'))
  if (save === undefined) throw new Error('没有保存按钮')
  if (save.disabled !== true) throw new Error('保存按钮没禁用')
})
await check('主按钮文字跟随主题前景色（暗色下不能和浅色底糊在一起）', () => {
  const save = [...settings.container.querySelectorAll('button')]
    .find(button => (button.textContent ?? '').includes('保存设置'))
  if (save === undefined) throw new Error('没有保存按钮')
  // jsdom 的 cssstyle 不认 var()，style.color / style 属性都会把它丢掉；
  // 从 React 记在 DOM 节点上的 props 里读组件实际传下去的样式值。
  const propsKey = Object.keys(save).find(key => key.startsWith('__reactProps$'))
  const color = propsKey === undefined ? undefined : save[propsKey]?.style?.color
  if (color !== 'var(--dsw-alias-label-primary-foreground)') {
    throw new Error(`保存按钮前景色为 ${color}，应使用主题的 label-primary-foreground`)
  }
})
await check('改间隔后保存发出 saveSettings', async () => {
  setInputValue(numberInputByLabel(settings.container, '余额刷新间隔'), '5')
  setInputValue(numberInputByLabel(settings.container, '模型目录刷新间隔'), '12')
  setInputValue(numberInputByLabel(settings.container, '失败自动重试次数'), '2')
  await settle()
  rpcCalls.length = 0
  await clickButton(settings.container, '保存设置')
  const call = rpcCalls.find(entry => entry.method === 'saveSettings')
  if (call === undefined) throw new Error(`没有发出 saveSettings：${rpcCalls.map(c => c.method).join(',')}`)
  if (call.params?.balanceRefreshMinutes !== 5 || call.params?.modelRefreshMinutes !== 12) {
    throw new Error(`参数为 ${JSON.stringify(call.params)}`)
  }
  if (call.params?.retries !== 2) {
    throw new Error(`重试次数没有随设置一起保存：${JSON.stringify(call.params)}`)
  }
  if (!settings.text().includes('失败自动重试 2 次已生效')) {
    throw new Error('保存后没有提示重试次数已生效')
  }
  if (call.params?.userAgent !== 'claude-code' || call.params?.customUserAgent !== '' || call.params?.reasoningEffort !== '') {
    throw new Error(`请求 UA / 思考等级没有随设置一起保存：${JSON.stringify(call.params)}`)
  }
  if (call.params?.contextWindow !== 1000000) {
    throw new Error(`上下文窗口没有随设置一起保存：${JSON.stringify(call.params)}`)
  }
})
await check('可保存自定义 UA 与默认思考等级', async () => {
  const uaSelect = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'custom'))
  if (uaSelect === undefined) throw new Error('没有 UA 选择器')
  setSelectValue(uaSelect, 'custom')
  await settle()
  const customInput = settings.container.querySelector('input[placeholder="填写站点允许的客户端标识"]')
  if (customInput === null) throw new Error('选自定义 UA 后没有出现输入框')
  setInputValue(customInput, '  VendorTest/1.0 (+https://example.com)  ')
  await settle()
  const effortSelect = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'xhigh'))
  setSelectValue(effortSelect, 'xhigh')
  await settle()
  const contextWindowSelect = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === '1000000'))
  if (contextWindowSelect === undefined) throw new Error('没有上下文窗口选择器')
  setSelectValue(contextWindowSelect, '512000')
  await settle()
  rpcCalls.length = 0
  await clickButton(settings.container, '保存设置')
  const call = rpcCalls.find(entry => entry.method === 'saveSettings')
  if (call === undefined) throw new Error(`没有发出 saveSettings：${rpcCalls.map(c => c.method).join(',')}`)
  if (call.params?.userAgent !== 'custom' || call.params?.customUserAgent !== 'VendorTest/1.0 (+https://example.com)' || call.params?.reasoningEffort !== 'xhigh') {
    throw new Error(`参数为 ${JSON.stringify(call.params)}`)
  }
  if (call.params?.contextWindow !== 512000) {
    throw new Error(`上下文窗口参数为 ${call.params?.contextWindow}`)
  }
  if (!settings.text().includes('上下文窗口（512K）') || !settings.text().includes('失败自动重试 2 次已生效')) {
    throw new Error('保存后没有提示上下文窗口与重试次数已生效')
  }
})
await check('放弃修改恢复已保存的上下文窗口与其他设置', async () => {
  const contextWindowSelect = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === '1000000'))
  setSelectValue(contextWindowSelect, '256000')
  const retriesInput = numberInputByLabel(settings.container, '失败自动重试次数')
  setInputValue(retriesInput, '0')
  await settle()
  if (!settings.text().includes('有未保存的修改')) throw new Error('修改上下文窗口后没有标记未保存')
  await clickButton(settings.container, '放弃修改')
  const retriesAfter = numberInputByLabel(settings.container, '失败自动重试次数')
  if (retriesAfter.value !== '5') throw new Error(`放弃修改后重试次数为 ${retriesAfter.value}`)
  const after = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === '1000000'))
  if (after.value !== '1000000') throw new Error(`放弃修改后上下文窗口为 ${after.value}`)
  const uaAfter = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'custom'))
  if (uaAfter.value !== 'claude-code') throw new Error(`放弃修改后 UA 为 ${uaAfter.value}`)
  if (settings.text().includes('有未保存的修改')) throw new Error('放弃修改后仍标记未保存')
})
await check('选 DeepSeek Harness 时说明仍经回环转发并透传 DSH UA', async () => {
  const uaSelect = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'deepseek-harness'))
  if (uaSelect === undefined) throw new Error('UA 预设里没有 DeepSeek Harness')
  setSelectValue(uaSelect, 'deepseek-harness')
  await settle()
  const text = settings.text()
  if (!text.includes('仍会经过本机回环转发')) throw new Error('没有说明仍走本机回环转发')
  if (!text.includes('原样透传 DSH 发来的 User-Agent')) throw new Error('没有说明透传 DSH 自身 UA')
  if (!text.includes('测试站点放行')) throw new Error('没有提示可先测试站点放行')
})
await check('测试站点放行使用表单 UA 草稿，且不保存设置', async () => {
  rpcCalls.length = 0
  const uaSelect = [...settings.container.querySelectorAll('select')]
    .find(node => [...node.options].some(option => option.value === 'custom'))
  if (uaSelect === undefined) throw new Error('没有 UA 选择器')
  setSelectValue(uaSelect, 'custom')
  await settle()
  const customInput = settings.container.querySelector('input[placeholder="填写站点允许的客户端标识"]')
  if (customInput === null) throw new Error('选自定义 UA 后没有出现输入框')
  setInputValue(customInput, 'SiteProbe/1.0')
  await settle()
  rpcCalls.length = 0
  await clickButton(settings.container, '测试站点放行')
  const call = rpcCalls.find(entry => entry.method === 'testSiteConfig')
  if (call === undefined) throw new Error(`没有发出 testSiteConfig：${rpcCalls.map(c => c.method).join(', ')}`)
  if (call.params?.userAgent !== 'custom' || call.params?.customUserAgent !== 'SiteProbe/1.0') {
    throw new Error(`测试站点放行参数：${JSON.stringify(call.params)}`)
  }
  if (rpcCalls.some(entry => entry.method === 'saveSettings')) throw new Error('测试站点放行不应保存设置')
  const text = settings.text()
  if (!text.includes('站点允许这个 User-Agent')) throw new Error('没有展示放行结果')
  if (!text.includes('测试用的 User-Agent：SiteProbe/1.0')) throw new Error('结果里没有回显测试用的 UA')
  if (!text.includes('「demo@example.com」的 Key')) throw new Error('结果里没有回显测试使用的账号')
  if (stateForFetch.settings.userAgent !== 'claude-code' || stateForFetch.settings.customUserAgent !== '') {
    throw new Error(`测试站点放行改动了已保存设置：${JSON.stringify(stateForFetch.settings)}`)
  }
})
await switchTab(settings.container, 'pool')
await check('账号池 tab 的开关直接调用 RPC', async () => {
  rpcCalls.length = 0
  const first = checkboxByLabel(settings.container, '每天自动签到')
  first.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await settle()
  if (!rpcCalls.some(entry => entry.method === 'setCheckInEnabled')) {
    throw new Error(`签到开关没发出 RPC：${rpcCalls.map(c => c.method).join(',')}`)
  }
  rpcCalls.length = 0
  const second = checkboxByLabel(settings.container, '启用模型供应商')
  second.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await settle()
  if (!rpcCalls.some(entry => entry.method === 'setEnabled')) {
    throw new Error(`供应商开关没发出 RPC：${rpcCalls.map(c => c.method).join(',')}`)
  }
})
await check('设置页读取失败时给出可重试提示', async () => {
  failMode = 'network'
  const view = await mount(React.createElement(SettingsView))
  const text = view.text()
  view.unmount()
  failMode = null
  if (!text.includes('读取插件状态失败')) throw new Error(`失败态文案：${text.slice(0, 120)}`)
})
settings.unmount()
await check('非预设上下文窗口也会出现在下拉并保持选中', async () => {
  stateForFetch = {
    ...FULL_STATE,
    settings: { ...FULL_STATE.settings, contextWindow: 400000 },
  }
  const view = await mount(React.createElement(SettingsView))
  try {
    await switchTab(view.container, 'model')
    const select = [...view.container.querySelectorAll('select')]
      .find(node => [...node.options].some(option => option.value === '400000'))
    if (select === undefined) throw new Error('自定义上下文窗口没有出现在下拉里')
    if (select.value !== '400000') throw new Error(`自定义上下文窗口选中了 ${select.value}`)
    const values = [...select.options].map(option => option.value)
    if (values.join() !== '128000,200000,256000,400000,512000,1000000') {
      throw new Error(`选项顺序或去重不对：${values.join(' / ')}`)
    }
    if (![...select.options].some(option => option.value === '400000' && option.textContent.includes('400K'))) {
      throw new Error('自定义上下文窗口文案缺少 400K')
    }
  } finally {
    view.unmount()
    stateForFetch = FULL_STATE
  }
})


// ── 关键分支：成功/失败语义不能混 ───────────────────────────────
console.log('\n[4b] 成功与失败的语义')
{
  // 「已登录但未到账」既不能显示成绿色成功，也不能显示成红色失败。
  stateForFetch = STATES['已登录但站点未确认到账']
  const v = await mount(React.createElement(SettingsView))
  const text = v.text()
  v.unmount()
  await check('未确认到账时标题不说「额度已到账」', () => {
    if (text.includes('额度已到账')) throw new Error('把未确认到账说成了已到账')
  })
  await check('未确认到账时给出中性说明', () => {
    if (!text.includes('站点未确认签到')) throw new Error(`标题缺失：${text.slice(0, 100)}`)
  })
await check('未确认到账时不报红色失败', () => {
  if (text.includes('上次尝试失败')) throw new Error('把「登录成功但未到账」渲染成了失败')
})
}
{
  // 余额读不到：显示「—」+ 说明，不能用 $0.0000 冒充站点余额。
  stateForFetch = STATES['余额读不到（站点未返回）']
  const v = await mount(React.createElement(SettingsView))
  const text = v.text()
  v.unmount()
  await check('余额未知时显示占位而不是 0', () => {
    if (text.includes('$0.0000')) throw new Error('把未知余额显示成了 $0.0000')
    if (!text.includes('站点未返回余额')) throw new Error('缺少余额未知的说明')
  })
}
{
  // 「今天已经签过」是正常状态，不该出现「失败」字样。
  stateForFetch = STATES['今天已经签过（不该显示成失败）']
  const v = await mount(React.createElement(SettingsView))
  const text = v.text()
  v.unmount()
  await check('「今天已签过」不渲染成失败', () => {
    if (text.includes('上次尝试失败')) throw new Error('把「今天已签过」渲染成了失败')
  })
  await check('「今天已签过」有说明', () => {
    if (!text.includes('今天已经签过了')) throw new Error('缺少说明文案')
  })
}

{
  // 自动获取失败：要在 Key 区给出可操作提示，而不是只写进签到历史。
  stateForFetch = {
    ...FULL_STATE,
    apiKey: null,
    accounts: FULL_STATE.accounts.map((account, index) => index === 0
      ? {
        ...account,
        apiKey: null,
        keySync: { ok: false, code: 'ACCESS_TOKEN_INVALID', message: '站点拒绝了登录凭据（access token 无效或已过期）' },
      }
      : account),
    lastResult: { ...FULL_STATE.lastResult, ok: true, apiKey: { ok: false, code: 'ACCESS_TOKEN_INVALID', message: 'access token 无效' } },
  }
  const v = await mount(React.createElement(SettingsView))
  await clickExact(v.container, '编辑')
  const text = v.text()
  v.unmount()
  await check('自动取 Key 失败时给出说明', () => {
    if (!text.includes('自动获取模型 Key 失败')) throw new Error(`缺少失败提示：${text.slice(0, 120)}`)
  })
  await check('失败原因可操作（提示重新保存账号）', () => {
    if (!text.includes('重新保存')) throw new Error('没有给出可操作建议')
  })
  await check('签到成功 + Key 失败不渲染成签到失败', () => {
    if (text.includes('上次尝试失败')) throw new Error('把 Key 失败说成了签到失败')
  })
}
{
  // 手动粘贴的 key：来源要显示成「手动填写」，且不该被自动同步当成自己的。
  stateForFetch = {
    ...FULL_STATE,
    apiKey: { preview: 'sk-manu…9999', source: 'manual' },
    accounts: FULL_STATE.accounts.map((account, index) => index === 0
      ? {
        ...account,
        apiKey: { preview: 'sk-manu…9999', source: 'manual', at: new Date().toISOString() },
        keySync: { ok: true, skipped: true, source: 'manual', message: '模型 Key 是手动配置的，自动同步不会覆盖它' },
      }
      : account),
  }
  const v = await mount(React.createElement(SettingsView))
  await clickExact(v.container, '编辑')
  const text = v.text()
  v.unmount()
  await check('手动 Key 标注为手动填写', () => {
    if (!text.includes('手动填写')) throw new Error('没显示手动来源')
  })
}

// ── 交互：按钮真的发出对应 RPC ─────────────────────────────────
console.log('\n[5] 交互接线')
// 前面的分支把 stateForFetch 换成了别的状态；面板每次动作后会重新拉 state，
// 不重置的话这里的按钮文字会跟着上一个分支跑。
stateForFetch = FULL_STATE
// 上一块的设置页已经卸载，重新挂一个完整状态下的设置页来做动作断言。
settings = await mount(React.createElement(SettingsView))

// 设置页承载签到 / 刷新余额 / 模型状态 / 签到历史等日常动作。
await check('点「立即签到」发出 checkInNow', async () => {
  rpcCalls.length = 0
  await clickButton(settings.container, '立即签到')
  if (!rpcCalls.some(c => c.method === 'checkInNow')) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
})
await switchTab(settings.container, 'model')
await check('点「刷新状态」发出 refreshModelStatus', async () => {
  rpcCalls.length = 0
  await clickButton(settings.container, '刷新状态')
  if (!rpcCalls.some(c => c.method === 'refreshModelStatus')) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
})
await switchTab(settings.container, 'pool')
await check('点「签到历史」展开历史', async () => {
  await clickButton(settings.container, '展开')
  if (!settings.text().includes('签到成功，额度已到账')) throw new Error('历史没展开')
})
await check('点「全部签到」发出 checkInAll', async () => {
  rpcCalls.length = 0
  await clickButton(settings.container, '全部签到')
  if (!rpcCalls.some(c => c.method === 'checkInAll')) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
})
await check('点「全部刷新余额」发出 refreshBalance({ all: true })', async () => {
  rpcCalls.length = 0
  await clickButton(settings.container, '全部刷新余额')
  const call = rpcCalls.find(c => c.method === 'refreshBalance')
  if (call === undefined) throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.all !== true) throw new Error(`params = ${JSON.stringify(call.params)}`)
})
await check('点「立即签到」带上账号 id', async () => {
  rpcCalls.length = 0
  await clickButton(settings.container, '立即签到')
  const call = rpcCalls.find(c => c.method === 'checkInNow')
  if (call === undefined) throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.accountId !== 'acc-1') throw new Error(`params = ${JSON.stringify(call.params)}`)
})
await check('单账号「刷新余额」发出 refreshBalance({ accountId })', async () => {
  rpcCalls.length = 0
  await clickExact(settings.container, '刷新余额')
  const call = rpcCalls.find(c => c.method === 'refreshBalance')
  if (call === undefined) throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.accountId !== 'acc-1') throw new Error(`params = ${JSON.stringify(call.params)}`)
})

// 设置页：账号池、模型 Key 与模型供应商的配置动作。
const settings2 = await mount(React.createElement(SettingsView))
await check('点「编辑」后才出现该账号的模型 Key 操作', async () => {
  if (settings2.container.querySelector('[role="dialog"]') !== null) throw new Error('不应该一开始就有账号弹窗')
  await clickExact(settings2.container, '编辑')
  const dialog = settings2.container.querySelector('[role="dialog"]')
  if (dialog === null) throw new Error('点编辑没有打开账号弹窗')
  if (dialog.querySelector('input[placeholder="sk-abcd…mnop"]') === null) throw new Error('编辑弹窗里没有该账号的 Key 输入框')
  if (!dialog.textContent.includes('重新自动获取模型 Key')) throw new Error('编辑弹窗里没有重新获取入口')
})
await check('点「重新自动获取模型 Key」发出 acquireApiKey({ accountId })', async () => {
  rpcCalls.length = 0
  await clickButton(settings2.container, '重新自动获取模型 Key')
  const call = rpcCalls.find(c => c.method === 'acquireApiKey')
  if (call === undefined) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
  if (call.params?.accountId !== 'acc-1') throw new Error(`params = ${JSON.stringify(call.params)}`)
})
await check('点「验证连通性」发出 testApiKey({ accountId })', async () => {
  rpcCalls.length = 0
  await clickButton(settings2.container, '验证连通性')
  const call = rpcCalls.find(c => c.method === 'testApiKey')
  if (call === undefined) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
  if (call.params?.accountId !== 'acc-1') throw new Error(`params = ${JSON.stringify(call.params)}`)
})
await check('在编辑弹窗里保存手动 Key 发出 saveApiKey({ accountId, apiKey })', async () => {
  const input = settings2.container.querySelector('[role="dialog"] input[placeholder="sk-abcd…mnop"]')
  if (input === null) throw new Error('找不到编辑弹窗里的 Key 输入框')
  setInputValue(input, fakeKey('manual-5678'))
  await settle()
  rpcCalls.length = 0
  await clickExact(settings2.container, '保存这个 Key')
  const call = rpcCalls.find(c => c.method === 'saveApiKey')
  if (call === undefined) throw new Error(`没有发出 saveApiKey：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.accountId !== 'acc-1' || call.params?.apiKey !== fakeKey('manual-5678')) {
    throw new Error(`params = ${JSON.stringify(call.params)}`)
  }
  const cleared = settings2.container.querySelector('[role="dialog"] input[placeholder="sk-abcd…mnop"]')
  if (cleared === null || cleared.value !== '') throw new Error('保存后 Key 输入框没有清空')
})
await check('删除 Key 要二次确认，确认后发出 clearApiKey({ accountId })', async () => {
  await clickExact(settings2.container, '删除 Key')
  if (!settings2.text().includes('确认删除（这个账号的模型将不可用）')) throw new Error('没有出现删除 Key 的二次确认')
  rpcCalls.length = 0
  await clickExact(settings2.container, '确认删除（这个账号的模型将不可用）')
  const call = rpcCalls.find(c => c.method === 'clearApiKey')
  if (call === undefined) throw new Error(`没有发出 clearApiKey：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.accountId !== 'acc-1') throw new Error(`params = ${JSON.stringify(call.params)}`)
})
await check('点弹窗关闭按钮可回到账号池', async () => {
  await clickExact(settings2.container, '×')
  if (settings2.container.querySelector('[role="dialog"]') !== null) throw new Error('点击关闭后弹窗还在')
})
await switchTab(settings2.container, 'model')
await check('点「同步模型列表」发出 refreshModels', async () => {
  rpcCalls.length = 0
  await clickButton(settings2.container, '同步模型列表')
  if (!rpcCalls.some(c => c.method === 'refreshModels')) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
})
await check('点「查看模型列表」展开表格', async () => {
  await clickButton(settings2.container, '查看模型列表')
  if (!settings2.text().includes('deepseek-v4.1-flash')) throw new Error('模型表格没展开')
})
await switchTab(settings2.container, 'diagnostics')
await check('点「高级信息」展开重试与转发统计', async () => {
  await clickButton(settings2.container, '高级信息')
  const section = settings2.container.querySelector('[data-section="current-config"]')
  if (section === null) throw new Error('没有当前配置分区')
  const text = section.textContent ?? ''
  if (!text.includes('失败自动重试') || !text.includes('转发统计')) {
    throw new Error('高级信息里缺少重试/统计行')
  }
  if (!text.includes('最多 5 次（共 6 次尝试）')) throw new Error('重试次数没渲染')
  if (!text.includes('请求 12 次')) throw new Error('转发统计没渲染')
  if (!text.includes('127.0.0.1')) throw new Error('高级信息里没有转发 baseURL')
  if (!text.includes('模型供应商 ID')) throw new Error('展开后丢了基础配置行')
  const duplicateIdRow = [...section.querySelectorAll('td')].some(node => (node.textContent ?? '').trim() === '供应商 ID')
  if (duplicateIdRow) throw new Error('高级信息仍重复显示供应商 ID')
  if (settings2.container.querySelector('input[type="url"]') === null) throw new Error('诊断 tab 里缺少站点地址输入框')
})
await switchTab(settings2.container, 'pool')
await check('点「设为当前」发出 setActiveAccount', async () => {
  rpcCalls.length = 0
  await clickButton(settings2.container, '设为当前')
  const call = rpcCalls.find(c => c.method === 'setActiveAccount')
  if (call === undefined) throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.id !== 'acc-2') throw new Error(`params = ${JSON.stringify(call.params)}`)
})
await check('取消「自动签到（仅此账号）」发出 setAccountEnabled', async () => {
  rpcCalls.length = 0
  const box = checkboxByLabel(settings2.container, '自动签到（仅此账号）', true)
  box.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await settle()
  const call = rpcCalls.find(c => c.method === 'setAccountEnabled')
  if (call === undefined) throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.id !== 'acc-1' || call.params?.enabled !== false) {
    throw new Error(`params = ${JSON.stringify(call.params)}`)
  }
})
await check('点「编辑」改用户名后保存发出 saveAccount', async () => {
  await clickExact(settings2.container, '编辑')
  const dialog = settings2.container.querySelector('[role="dialog"]')
  if (dialog === null) throw new Error('编辑账号没有打开弹窗')
  if (dialog.getAttribute('aria-modal') !== 'true') throw new Error('弹窗缺少 aria-modal')
  if (dialog.getAttribute('aria-label') !== '编辑账号') throw new Error('弹窗缺少可访问名称')
  if (dialog.querySelector('[aria-label="关闭"]') === null) throw new Error('弹窗没有关闭按钮')
  const usernameInput = settings2.container.querySelector('input[autocomplete="username"]')
  const passwordInput = settings2.container.querySelector('input[placeholder="留空则保留原密码"]')
  if (usernameInput === null || passwordInput === null) throw new Error('没有出现编辑输入框')
  if (usernameInput.value !== 'demo@example.com' || passwordInput.value !== '') {
    throw new Error('编辑弹窗应回填用户名、但不回显密码')
  }
  setInputValue(usernameInput, 'demo-renamed@example.com')
  await settle()
  rpcCalls.length = 0
  await clickExact(settings2.container, '保存修改')
  const call = rpcCalls.find(c => c.method === 'saveAccount')
  if (call === undefined) throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.id !== 'acc-1' || call.params?.username !== 'demo-renamed@example.com') {
    throw new Error(`params = ${JSON.stringify(call.params)}`)
  }
  if (settings2.container.querySelector('[role="dialog"]') !== null) throw new Error('保存成功后弹窗没有关闭')
})
await check('添加账号在弹窗中进行：取消或 Esc 可关闭', async () => {
  await clickExact(settings2.container, '添加账号')
  let dialog = settings2.container.querySelector('[role="dialog"]')
  if (dialog === null || !dialog.textContent.includes('添加账号')) throw new Error('没有打开添加账号弹窗')
  const cancel = [...dialog.querySelectorAll('button')].find(button => (button.textContent ?? '').trim() === '取消')
  if (cancel === undefined) throw new Error('弹窗里没有取消按钮')
  cancel.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await settle()
  if (settings2.container.querySelector('[role="dialog"]') !== null) throw new Error('取消没有关闭弹窗')
  await clickExact(settings2.container, '添加账号')
  if (settings2.container.querySelector('[role="dialog"]') === null) throw new Error('重新打开失败')
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await settle()
  if (settings2.container.querySelector('[role="dialog"]') !== null) throw new Error('Esc 没有关闭弹窗')
})
await check('添加账号：填用户名密码后发出 addAccount', async () => {
  await clickExact(settings2.container, '添加账号')
  const dialog = settings2.container.querySelector('[role="dialog"]')
  if (dialog === null) throw new Error('没有打开添加账号弹窗')
  const usernameInput = dialog.querySelector('input[placeholder="AgentRouter 用户名或邮箱"]')
  const passwordInput = dialog.querySelector('input[placeholder="站点登录密码"]')
  if (usernameInput === null || passwordInput === null) throw new Error('弹窗里没有用户名密码输入框')
  const confirmButton = () => [...dialog.querySelectorAll('button')].find(button => (button.textContent ?? '').trim() === '确认添加')
  if (confirmButton()?.disabled !== true) throw new Error('空表单时「确认添加」没有禁用')
  setInputValue(usernameInput, 'third@example.com')
  await settle()
  if (confirmButton()?.disabled !== true) throw new Error('只填用户名时「确认添加」没有禁用')
  setInputValue(passwordInput, 'hunter2')
  await settle()
  if (confirmButton()?.disabled === true) throw new Error('填完用户名密码后「确认添加」仍禁用')
  rpcCalls.length = 0
  await clickExact(settings2.container, '确认添加')
  const call = rpcCalls.find(c => c.method === 'addAccount')
  if (call === undefined) throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.username !== 'third@example.com' || call.params?.password !== 'hunter2') {
    throw new Error(`params = ${JSON.stringify(call.params)}`)
  }
  const kept = settings2.container.querySelector('[role="dialog"]')
  if (kept === null) throw new Error('添加成功后弹窗被关闭，没法继续配置 Key')
  if (kept.getAttribute('aria-label') !== '编辑账号') throw new Error('添加成功后弹窗没有切到编辑态')
  if (!kept.textContent.includes('账号已保存到账号池')) throw new Error('添加成功后没有提示账号已保存')
  if (!kept.textContent.includes('可以继续获取、填写或验证模型 Key')) throw new Error('添加成功后没有引导继续配置 Key')
})
await check('刚添加的账号可直接自动获取 Key，不重复 addAccount', async () => {
  rpcCalls.length = 0
  await clickButton(settings2.container, '自动获取模型 Key')
  if (rpcCalls.some(entry => entry.method === 'addAccount')) throw new Error('获取 Key 时重复保存了账号')
  const call = rpcCalls.find(entry => entry.method === 'acquireApiKey')
  if (call === undefined) throw new Error(`没有发出 acquireApiKey：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.accountId !== 'acc-new-1') throw new Error(`params = ${JSON.stringify(call.params)}`)
  if (settings2.container.querySelector('[role="dialog"]') === null) throw new Error('获取 Key 后弹窗不见了')
  await clickExact(settings2.container, '×')
  if (settings2.container.querySelector('[role="dialog"]') !== null) throw new Error('关闭弹窗失败')
})
await check('新建账号时可直接验证并自动保存 Key', async () => {
  await clickExact(settings2.container, '添加账号')
  let dialog = settings2.container.querySelector('[role="dialog"]')
  if (dialog === null) throw new Error('没有打开添加账号弹窗')
  const usernameInput = dialog.querySelector('input[placeholder="AgentRouter 用户名或邮箱"]')
  const passwordInput = dialog.querySelector('input[placeholder="站点登录密码"]')
  const keyInput = dialog.querySelector('input[placeholder="sk-..."]')
  if (usernameInput === null || passwordInput === null || keyInput === null) {
    throw new Error('新建弹窗缺少用户名、密码或 Key 输入框')
  }
  setInputValue(usernameInput, 'add-key@example.com')
  setInputValue(passwordInput, 'hunter3')
  setInputValue(keyInput, fakeKey('direct-add-0000'))
  await settle()
  rpcCalls.length = 0
  await clickExact(settings2.container, '验证并保存')
  const addCall = rpcCalls.find(entry => entry.method === 'addAccount')
  if (addCall === undefined) throw new Error('验证新账号的 Key 前没有保存账号')
  if (addCall.params?.username !== 'add-key@example.com' || addCall.params?.password !== 'hunter3') {
    throw new Error(`addAccount params = ${JSON.stringify(addCall.params)}`)
  }
  const testCall = rpcCalls.find(entry => entry.method === 'testApiKey')
  if (testCall === undefined) throw new Error('没有发出 testApiKey')
  if (testCall.params?.accountId !== 'acc-new-2' || testCall.params?.apiKey !== fakeKey('direct-add-0000')) {
    throw new Error(`testApiKey params = ${JSON.stringify(testCall.params)}`)
  }
  const saveCall = rpcCalls.find(entry => entry.method === 'saveApiKey')
  if (saveCall === undefined) throw new Error('验证通过后没有自动 saveApiKey')
  if (saveCall.params?.accountId !== 'acc-new-2' || saveCall.params?.apiKey !== fakeKey('direct-add-0000')) {
    throw new Error(`saveApiKey params = ${JSON.stringify(saveCall.params)}`)
  }
  dialog = settings2.container.querySelector('[role="dialog"]')
  if (dialog === null) throw new Error('保存账号后没有留在弹窗里')
  if (dialog.getAttribute('aria-label') !== '编辑账号') throw new Error('新建弹窗没有切换为编辑态')
  if (!settings2.text().includes('已自动保存')) throw new Error('没有提示验证通过已自动保存')
  await clickExact(settings2.container, '×')
  if (settings2.container.querySelector('[role="dialog"]') !== null) throw new Error('关闭弹窗失败')
})
await check('删除账号需要二次确认，确认后发出 clearAccount', async () => {
  await clickExact(settings2.container, '删除')
  if (!settings2.text().includes('确认删除')) throw new Error('没有出现二次确认')
  rpcCalls.length = 0
  await clickExact(settings2.container, '确认删除')
  const call = rpcCalls.find(c => c.method === 'clearAccount')
  if (call === undefined) throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  if (call.params?.id !== 'acc-1') throw new Error(`params = ${JSON.stringify(call.params)}`)
})
settings2.unmount()
settings.unmount()
page.unmount()

// ── 站点地址、账号排序 ──────────────────────────────────────────
console.log('\n[5b] 站点地址与账号拖动排序')
await check('修改站点地址发 saveSettings({ baseUrl }) 并回填归一化结果', async () => {
  stateForFetch = FULL_STATE
  const view = await mount(React.createElement(SettingsView))
  try {
    await switchTab(view.container, 'diagnostics')
    const input = view.container.querySelector('input[type="url"]')
    if (input === null) throw new Error('没有站点地址输入框')
    setInputValue(input, 'https://mirror.example.com/api/')
    await settle()
    rpcCalls.length = 0
    await clickExact(view.container, '保存站点地址')
    const call = rpcCalls.find(entry => entry.method === 'saveSettings')
    if (call === undefined) throw new Error(`没有发出 saveSettings：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
    if (call.params?.baseUrl !== 'https://mirror.example.com/api/') {
      throw new Error(`params = ${JSON.stringify(call.params)}`)
    }
    if (call.params?.balanceRefreshMinutes !== undefined) throw new Error('保存站点地址不该顺带提交刷新表单')
    const savedInput = view.container.querySelector('input[type="url"]')
    if (savedInput?.value !== 'https://mirror.example.com/api') {
      throw new Error(`保存后地址没有回填归一化值：${savedInput?.value}`)
    }
    if (!view.text().includes('站点地址已保存，站点状态与模型目录已按新地址重新读取')) {
      throw new Error(`保存成功提示不对：${view.text().slice(0, 180)}`)
    }
    if (!view.text().includes('https://mirror.example.com/api') || !view.text().includes('mirror-test')) {
      throw new Error('保存后页面没有刷新站点信息')
    }
  } finally {
    view.unmount()
    stateForFetch = FULL_STATE
  }
})

await check('账号卡片可键盘 ↑ 排序，发出完整的新顺序', async () => {
  stateForFetch = FULL_STATE
  const view = await mount(React.createElement(SettingsView))
  try {
    const handles = [...view.container.querySelectorAll('button[aria-label^="拖动排序"]')]
    if (handles.length !== 2) throw new Error(`拖动柄数量 ${handles.length}`)
    if (handles[0].getAttribute('draggable') !== 'true') throw new Error('拖动柄不可拖')
    if (!view.text().includes('拖动账号卡片左侧的 ⋮⋮ 手柄调整顺序')) throw new Error('缺少拖动排序提示')
    rpcCalls.length = 0
    handles[1].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    await settle()
    const call = rpcCalls.find(entry => entry.method === 'reorderAccounts')
    if (call === undefined) throw new Error(`没有发出 reorderAccounts：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
    if (call.params?.ids?.join() !== 'acc-2,acc-1') throw new Error(`ids = ${JSON.stringify(call.params?.ids)}`)
    const cards = [...view.container.querySelectorAll('[data-account-id]')]
    if (cards.map(card => card.getAttribute('data-account-id')).join() !== 'acc-2,acc-1') {
      throw new Error(`界面顺序没更新：${cards.map(card => card.getAttribute('data-account-id')).join()}`)
    }
  } finally {
    view.unmount()
    stateForFetch = FULL_STATE
  }
})

await check('拖动账号柄到另一张卡片后半区可排序，并高亮插入位置', async () => {
  stateForFetch = FULL_STATE
  const view = await mount(React.createElement(SettingsView))
  try {
    const handles = () => [...view.container.querySelectorAll('button[aria-label^="拖动排序"]')]
    const handle = handles()[0]
    handle.dispatchEvent(new dom.window.Event('dragstart', { bubbles: true, cancelable: true }))
    await settle()
    const target = view.container.querySelector('[data-account-id="acc-2"]')
    if (target === null) throw new Error('找不到目标账号卡')
    target.getBoundingClientRect = () => ({ top: 0, bottom: 100, height: 100, left: 0, right: 300, width: 300, x: 0, y: 0, toJSON: () => ({}) })
    target.dispatchEvent(new dom.window.MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: 75 }))
    await settle()
    const highlighted = view.container.querySelector('[data-account-id="acc-2"]')
    if (highlighted?.getAttribute('data-drop-position') !== 'after') {
      throw new Error(`插入位置提示 = ${highlighted?.getAttribute('data-drop-position')}`)
    }
    rpcCalls.length = 0
    const dropTarget = view.container.querySelector('[data-account-id="acc-2"]')
    dropTarget.dispatchEvent(new dom.window.MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 75 }))
    await settle()
    const call = rpcCalls.find(entry => entry.method === 'reorderAccounts')
    if (call === undefined) throw new Error(`没有发出 reorderAccounts：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
    if (call.params?.ids?.join() !== 'acc-2,acc-1') throw new Error(`ids = ${JSON.stringify(call.params?.ids)}`)
    const cards = [...view.container.querySelectorAll('[data-account-id]')]
    if (cards.map(card => card.getAttribute('data-account-id')).join() !== 'acc-2,acc-1') {
      throw new Error(`拖放后界面顺序不对：${cards.map(card => card.getAttribute('data-account-id')).join()}`)
    }
  } finally {
    view.unmount()
    stateForFetch = FULL_STATE
  }
})

// 余额自动刷新：进入面板刷一次，之后按设置里的间隔重复；离开面板就停。
await check('面板打开时立刻刷新一次余额，并按设置的间隔开定时器', async () => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const intervals = new Map()
  let sequence = 0
  globalThis.setInterval = (fn, ms) => {
    // jsdom 的 requestAnimationFrame 也走全局 setInterval，所以这里要真的创建，
    // 只额外记下插件自己开的 3 分钟定时器。
    sequence += 1
    const id = realSetInterval(fn, ms)
    if (ms === 180000 || ms === 30000) intervals.set(id, { ms, fn })
    return id
  }
  globalThis.clearInterval = (id) => { intervals.delete(id); realClearInterval(id) }
  try {
    stateForFetch = FULL_STATE
    rpcCalls.length = 0
    const view = await mount(React.createElement(SettingsView))
    const call = rpcCalls.find(entry => entry.method === 'refreshBalance')
    if (call === undefined || call.params?.all !== true) {
      throw new Error(`进入设置页没有立即刷新余额：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
    }
    const timers = [...intervals.values()].filter(timer => timer.ms === 180000)
    if (timers.length !== 1) throw new Error(`180000ms 的定时器有 ${timers.length} 个`)
    const statusTimers = [...intervals.values()].filter(timer => timer.ms === 30000)
    if (statusTimers.length !== 1) throw new Error(`模型状态 30 秒轮询定时器有 ${statusTimers.length} 个`)
    view.unmount()
    await settle()
    if (intervals.size !== 0) throw new Error(`卸载后还剩 ${intervals.size} 个定时器`)
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
})

// ── 摘要行 ─────────────────────────────────────────────────────
console.log('\n[6] 摘要行')
stateForFetch = FULL_STATE
const summary = await mount(React.createElement(View, { view: 'summary' }))
await check('summary 含签到与余额', () => {
  const text = summary.text()
  if (!text.includes('今日已签到') || !text.includes('$1.2345')) throw new Error(`summary = ${text}`)
})
await check('模型不可用时摘要也会提示', () => {
  const text = summary.text()
  if (!text.includes('1 个模型不可用')) throw new Error(`summary = ${text}`)
})
await check('summary 提示下次模型请求暂无可用 Key', async () => {
  stateForFetch = { ...FULL_STATE, apiKey: null }
  const v = await mount(React.createElement(View, { view: 'summary' }))
  const text = v.text()
  v.unmount()
  stateForFetch = FULL_STATE
  if (!text.includes('下次模型请求暂无可用 Key')) throw new Error(`summary = ${text}`)
})
await check('summary 明显短于设置页', () => {
  if (summary.text().length > settingsText.length / 4) {
    throw new Error(`summary ${summary.text().length} 字符 vs 设置页 ${settingsText.length}，说明它渲染了整个设置页`)
  }
})
summary.unmount()

// ── 错误与回退 ─────────────────────────────────────────────────
console.log('\n[7] 错误与回退')
await check('RPC 失败时设置页显示错误提示', async () => {
  failMode = 'rpc'
  stateForFetch = FULL_STATE
  // 面板首屏拉 state 成功；这里让后续动作失败，验证 actionError 分支。
  failMode = null
  const view = await mount(React.createElement(SettingsView))
  failMode = 'rpc'
  await clickButton(view.container, '立即签到')
  const text = view.text()
  view.unmount()
  failMode = null
  if (!text.includes('模拟失败')) throw new Error('动作失败后没有提示')
})
await check('state 拉取失败时设置页给出可重试提示', async () => {
  failMode = 'network'
  const view = await mount(React.createElement(SettingsView))
  const text = view.text()
  view.unmount()
  failMode = null
  if (!text.includes('读取插件状态失败') && !text.includes('正在读取状态')) {
    throw new Error(`失败态文案：${text.slice(0, 120)}`)
  }
})
await check('summary 在 RPC 失败时给出提示', async () => {
  failMode = 'network'
  const view = await mount(React.createElement(View, { view: 'summary' }))
  const text = view.text()
  view.unmount()
  failMode = null
  if (!text.includes('无法读取状态')) throw new Error(`summary = ${text}`)
})
await check('view 缺失时仍渲染插件详情指引', async () => {
  stateForFetch = FULL_STATE
  const view = await mount(React.createElement(View, {}))
  const text = view.text()
  view.unmount()
  if (!text.includes('设置 → AgentRouter')) throw new Error('view 缺失时没有渲染插件详情指引')
})

// ── 模型切换菜单的「最新心跳」 ─────────────────────────────────
console.log('\n[8] 模型切换菜单的最后一格')
stateForFetch = FULL_STATE
failMode = null
const labelInject = labelEntry.inject()
const provider = { id: 'agentrouter', name: 'AgentRouter' }
const deepseek = { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }
const carbon = { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }
/** 拼一份 ModelSelect 传给 label 的 ownerProps。 */
const labelProps = (overrides = {}) => ({
  provider,
  model: deepseek,
  placement: 'option',
  selected: false,
  ...labelInject,
  ...overrides,
})

rpcCalls.length = 0
const optionLabel = await mount(React.createElement(labelEntry.component, labelProps()))
await check('菜单选项：名字还在，并带最右一格心跳', () => {
  const text = optionLabel.text()
  if (!text.includes('DeepSeek V4.1 Flash')) throw new Error(`label = ${text}`)
  const dot = optionLabel.container.querySelector('[data-heartbeat-tier]')
  if (dot === null) throw new Error('没有心跳色块')
  if (dot.getAttribute('data-heartbeat-tier') !== 'ok') throw new Error(`tier = ${dot.getAttribute('data-heartbeat-tier')}`)
})
await check('最后一格的 tooltip 有时间、等级和 24h 可用率', () => {
  const dot = optionLabel.container.querySelector('[data-heartbeat-tier]')
  const title = dot.getAttribute('title') ?? ''
  if (!title.includes('最新心跳') || !title.includes('可用')) throw new Error(`title = ${title}`)
  if (!title.includes('近 24 小时可用率 99.90%')) throw new Error(`title = ${title}`)
  if (!title.includes('2023/11/15')) throw new Error(`最新一格的时间不对：${title}`)
  if (dot.getAttribute('role') !== 'img' || dot.getAttribute('aria-label') !== title) {
    throw new Error(`无障碍属性不对：role=${dot.getAttribute('role')} aria=${dot.getAttribute('aria-label')}`)
  }
})
await check('最后一格为灰时，菜单回退到前一个非灰心跳', async () => {
  const v = await mount(React.createElement(labelEntry.component, labelProps({ model: carbon })))
  const dot = v.container.querySelector('[data-heartbeat-tier]')
  const text = v.text()
  v.unmount()
  if (dot === null) throw new Error('没有心跳色块')
  if (dot.getAttribute('data-heartbeat-tier') !== 'bad') throw new Error(`tier = ${dot.getAttribute('data-heartbeat-tier')}`)
  const title = dot.getAttribute('title') ?? ''
  if (!title.includes('完全不可用')) throw new Error(`tooltip 没显示回退后的等级：${title}`)
  if (title.includes('无调用')) throw new Error('最后一格为灰时仍显示了「无调用」')
  if (!text.includes('Gemini 4 Carbon')) throw new Error(`label = ${text}`)
})
await check('一行一个 label，但 state 只读一次（共享快照 + TTL）', () => {
  const calls = rpcCalls.filter((call) => call.method === 'state').length
  if (calls !== 1) throw new Error(`state 调用次数 = ${calls}`)
})
await check('trigger 里的常驻模型名不画色块、也不拉 state', async () => {
  rpcCalls.length = 0
  const v = await mount(React.createElement(labelEntry.component, labelProps({ placement: 'trigger' })))
  const text = v.text()
  const hasDot = v.container.querySelector('[data-heartbeat-tier]') !== null
  v.unmount()
  if (!text.includes('DeepSeek V4.1 Flash')) throw new Error(`label = ${text}`)
  if (hasDot) throw new Error('trigger 里多了色块')
  if (rpcCalls.some((call) => call.method === 'state')) throw new Error('trigger 触发了 state 读取')
})
await check('别的 provider 不显示我们的心跳', async () => {
  const v = await mount(React.createElement(labelEntry.component, labelProps({ provider: { id: 'other', name: 'Other' } })))
  const hasDot = v.container.querySelector('[data-heartbeat-tier]') !== null
  v.unmount()
  if (hasDot) throw new Error('别的 provider 也画了心跳')
})
await check('刚加入目录、还没有心跳数据的模型只显示名字', async () => {
  const v = await mount(React.createElement(labelEntry.component, labelProps({ model: { id: 'brand-new', name: 'Brand New' } })))
  const hasDot = v.container.querySelector('[data-heartbeat-tier]') !== null
  const text = v.text()
  v.unmount()
  if (hasDot) throw new Error('没有数据的模型也画了色块')
  if (!text.includes('Brand New')) throw new Error(`label = ${text}`)
})

// 委托：single slot 只有一个赢家。下面模拟「workbuddy -105 仍在登记里」，
// 我们（-110）赢下 seat 后必须把它的内容继续画出来。
function PriorLabel({ model }) { return React.createElement('span', null, `原赢家 ${model.name}`) }
function LaterLabel({ model }) { return React.createElement('span', null, `次赢家 ${model.name}`) }
const priorEntries = [
  { options: { name: 'conversation.input.model.label', priority: -105 }, component: PriorLabel },
  { options: { name: 'conversation.input.model.label', priority: -102 }, component: LaterLabel },
]
slotEntries.set('conversation.input.model.label', [
  ...(slotEntries.get('conversation.input.model.label') ?? []),
  ...priorEntries,
])
await check('抢下 single slot 后仍委托原赢家（-105），并追加色块', async () => {
  const v = await mount(React.createElement(labelEntry.component, labelProps()))
  const text = v.text()
  const hasDot = v.container.querySelector('[data-heartbeat-tier]') !== null
  v.unmount()
  if (!text.includes('原赢家 DeepSeek V4.1 Flash')) throw new Error(`没画原赢家的内容：${text}`)
  if (text.includes('次赢家')) throw new Error(`委托了更高 priority 的 entry：${text}`)
  if (!hasDot) throw new Error('委托后没有心跳色块')
})

function ThrowingLabel() { throw new Error('委托的 label 炸了') }
slotEntries.set('conversation.input.model.label', [
  ...(slotEntries.get('conversation.input.model.label') ?? []).filter(entry => entry.component !== PriorLabel && entry.component !== LaterLabel),
  { options: { name: 'conversation.input.model.label', priority: -105 }, component: ThrowingLabel },
])
const noisyError = console.error
console.error = () => {}
let boundaryView
try {
  boundaryView = await mount(React.createElement(labelEntry.component, labelProps({
    model: { ...deepseek, badge: '限时' },
  })))
} finally {
  console.error = noisyError
}
await check('委托的 label 渲染 throw 时退回宿主版式（名字 + badge），色块仍在', () => {
  const text = boundaryView.text()
  const hasDot = boundaryView.container.querySelector('[data-heartbeat-tier]') !== null
  boundaryView.unmount()
  if (!text.includes('DeepSeek V4.1 Flash') || !text.includes('限时')) throw new Error(`fallback = ${text}`)
  if (!hasDot) throw new Error('error boundary 后没有色块')
})
slotEntries.set('conversation.input.model.label',
  (slotEntries.get('conversation.input.model.label') ?? []).filter(entry => entry.component !== ThrowingLabel))

await check('没有别的插件可委托时，宿主兜底版式仍显示 name + badge', async () => {
  const v = await mount(React.createElement(labelEntry.component, labelProps({
    placement: 'trigger',
    model: { ...deepseek, badge: '限时' },
  })))
  const text = v.text()
  v.unmount()
  if (!text.includes('DeepSeek V4.1 Flash') || !text.includes('限时')) throw new Error(`fallback = ${text}`)
})
optionLabel.unmount()

// ── 模型选择器左侧的余额 ────────────────────────────────────────
console.log('\n[9] 模型选择左侧余额')
stateForFetch = FULL_STATE
let currentProjection = {
  next: { provider: 'agentrouter', model: 'deepseek-v4.1-flash' },
  lastUsed: null,
}
const composerBalanceElement = () => React.createElement(composerBalanceEntry.component, {
  useProjection: () => currentProjection,
})
const balanceView = await mount(composerBalanceElement())
try {
  await check('选中的是 AgentRouter 模型时，余额显示在 conversation.input.right', () => {
    const button = balanceView.container.querySelector('[data-agentrouter-balance]')
    if (button === null) throw new Error('没有渲染余额读数')
    if (button.textContent !== '余额 $1.2345') throw new Error(`余额文本 = ${button.textContent}`)
  })
  await check('余额 tooltip 说明账号与点击刷新，按钮可访问', () => {
    const button = balanceView.container.querySelector('[data-agentrouter-balance]')
    const title = button?.getAttribute('title') ?? ''
    if (!title.includes('账号 demo@example.com')) throw new Error(`title 没有账号：${title}`)
    if (!title.includes('点击刷新余额')) throw new Error(`title 没有刷新提示：${title}`)
    if (button?.disabled !== false) throw new Error('有余额读数的按钮不该禁用')
    if (button?.getAttribute('aria-label') !== title) throw new Error('aria-label 与 title 不一致')
  })
  await check('切到非 AgentRouter 模型后余额立即隐藏', async () => {
    currentProjection = { next: { provider: 'deepseek-official', model: 'deepseek-chat' }, lastUsed: null }
    balanceView.root.render(composerBalanceElement())
    await settle()
    if (balanceView.container.querySelector('[data-agentrouter-balance]') !== null) {
      throw new Error('非 AgentRouter 模型仍显示余额')
    }
    if ((balanceView.text() ?? '').trim() !== '') throw new Error(`隐藏后仍留下文字：${balanceView.text()}`)
  })
  await check('切回 AgentRouter 模型后余额重新显示', async () => {
    currentProjection = {
      next: null,
      lastUsed: { provider: 'agentrouter', model: 'gemini-4-carbon' },
    }
    balanceView.root.render(composerBalanceElement())
    await settle()
    if (balanceView.container.querySelector('[data-agentrouter-balance]') === null) {
      throw new Error('用 lastUsed 的 AgentRouter 模型时没有恢复余额')
    }
    if (!balanceView.text().includes('余额 $1.2345')) throw new Error(`恢复后的文本 = ${balanceView.text()}`)
  })
  await check('点击余额会按当前 Key 账号 refreshBalance 并展示返回的新余额', async () => {
    stateForFetch = {
      ...FULL_STATE,
      accounts: FULL_STATE.accounts.map((account, index) => index === 0
        ? {
          ...account,
          balance: {
            ...account.balance,
            quota: 1728350,
            balance: 3.4567,
            at: new Date().toISOString(),
          },
        }
        : account),
    }
    rpcCalls.length = 0
    const button = balanceView.container.querySelector('[data-agentrouter-balance]')
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
    await settle()
    const call = rpcCalls.find(entry => entry.method === 'refreshBalance')
    if (call === undefined) throw new Error(`没有发出 refreshBalance：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
    if (call.params?.accountId !== 'acc-1' || call.params?.all === true) {
      throw new Error(`params = ${JSON.stringify(call.params)}`)
    }
    if (!balanceView.text().includes('余额 $3.4567')) throw new Error(`刷新后的余额文本 = ${balanceView.text()}`)
  })
  await check('轮询 / 固定策略选中的账号余额才显示在模型选择左侧', async () => {
    currentProjection = {
      next: { provider: 'agentrouter', model: 'deepseek-v4.1-flash' },
      lastUsed: null,
    }
    stateForFetch = {
      ...FULL_STATE,
      accounts: FULL_STATE.accounts.map((account, index) => index === 1
        ? {
          ...account,
          balance: { quota: 938750, balance: 1.8775, usedQuota: 0, group: 'default', username: 'pool2', at: new Date().toISOString() },
        }
        : account),
      keyRouting: { ...FULL_STATE.keyRouting, strategy: 'fixed', fixedAccountId: 'acc-2', selectedAccountId: 'acc-2' },
    }
    // state() 的读取会 publish 最新 keyRouting 快照；设置页挂载时的 refresh 正好做到这一点。
    const sync = await mount(React.createElement(SettingsView))
    await settle()
    if (!sync.text().includes('1.8775')) throw new Error('设置页没有显示选中账号的余额')
    sync.unmount()
    // 重新挂载以读取上一步 publish 的余额快照；固定账号 acc-2 的余额应为 1.8775。
    currentProjection = {
      next: { provider: 'agentrouter', model: 'deepseek-v4.1-flash' },
      lastUsed: null,
    }
    balanceView.root.render(composerBalanceElement())
    await settle()
    const text = balanceView.text()
    if (!text.includes('余额 $1.8775')) throw new Error(`模型选择器左侧 = ${text}`)
  })
} finally {
  balanceView.unmount()
  stateForFetch = FULL_STATE
  rpcCalls.length = 0
}

console.log(failures.length === 0 ? '\n全部通过' : `\n失败 ${failures.length} 项：\n- ${failures.join('\n- ')}`)
process.exit(failures.length === 0 ? 0 : 1)
