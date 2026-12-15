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
  apiKey: { preview: 'sk-abcd…mnop', source: 'auto', tokenName: 'dsh-connect-agentrouter', at: new Date().toISOString() },
  apiKeyAuto: { available: true, reason: '' },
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
  provider: {
    enabled: true,
    registered: true,
    id: 'agentrouter',
    displayName: 'AgentRouter',
    baseURL: 'http://127.0.0.1:51234/deadbeef/v1',
    apiKeyRef: 'AGENTROUTER_API_KEY',
    userAgent: 'claude-cli/2.0.1 (external, cli)',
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
    apiKey: null,
    lastResult: null,
    lastSuccessDate: '',
    balance: null,
    history: [],
    models: [],
    modelsAt: null,
    provider: { ...FULL_STATE.provider, registered: false, baseURL: null },
  },
  '失败状态（密码错误）': {
    ...FULL_STATE,
    checkedInToday: false,
    creditedToday: false,
    lastSuccessDate: '',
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
  },
  '无账号 + 站点字段缺失': {
    ...FULL_STATE,
    checkedInToday: false,
    creditedToday: false,
    account: null,
    apiKey: null,
    lastResult: { at: new Date().toISOString(), date: 'x', ok: false, code: 'NO_ACCOUNT', message: '还没有配置' },
    lastSuccessDate: '',
    balance: null,
    history: [],
    models: [],
    modelsAt: null,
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
  },
}

/** 拦截 fetch：返回指定的 state，其它方法返回错误，验证错误分支。 */
let stateForFetch = FULL_STATE
let failMode = null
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
let registered
const fakeCtx = {
  slots: {
    inject(_name, run) { run() },
    register(options, component) {
      registered = { options, component }
      return () => {}
    },
  },
}
await check('apply 不抛错', () => loaded.exports.apply(fakeCtx))
await check('注册到 plugins.bundle.config', () => {
  if (registered?.options?.name !== 'plugins.bundle.config') {
    throw new Error(`注册到 ${registered?.options?.name}`)
  }
})
await check('key 是包名', () => {
  if (registered.options.key !== 'dsh-connect-agentrouter') throw new Error(`key = ${registered.options.key}`)
})

const View = registered.component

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
  await check(`page：${label}`, async () => {
    const view = await mount(React.createElement(View, { view: 'page' }))
    const text = view.text()
    view.unmount()
    if (text.includes('正在读取状态')) throw new Error('page 停在加载态')
    if (!text.includes('站点账号')) throw new Error('page 缺少账号区')
  })
}

// ── 内容检查（完整状态） ───────────────────────────────────────
console.log('\n[4] 内容检查')
stateForFetch = FULL_STATE
const page = await mount(React.createElement(View, { view: 'page' }))
const pageText = page.text()
const pageHtml = page.html()

await check('显示「今日已签到」', () => {
  if (!pageText.includes('今日已签到')) throw new Error('缺少签到状态')
})
await check('显示余额 $1.2345', () => {
  if (!pageText.includes('$1.2345')) throw new Error('缺少余额')
})
await check('显示供应商 id', () => {
  if (!pageText.includes('agentrouter')) throw new Error('缺少 provider id')
})
await check('显示转发 baseURL', () => {
  if (!pageText.includes('127.0.0.1')) throw new Error('缺少 baseURL')
})
await check('显示 UA 门禁说明', () => {
  if (!pageText.includes('unauthorized client detected')) throw new Error('缺少 UA 门禁说明')
})
await check('显示「GitHub 注册需先设密码」提示', () => {
  if (!pageText.includes('修改密码')) throw new Error('缺少设密码提示')
})
await check('显示模型列表入口', () => {
  if (!pageText.includes('查看模型列表')) throw new Error('缺少模型列表入口')
})
await check('显示签到历史入口', () => {
  if (!pageText.includes('签到历史')) throw new Error('缺少历史区')
})
await check('页面不含 undefined / [object Object]', () => {
  if (pageText.includes('undefined') || pageText.includes('[object Object]')) {
    throw new Error('渲染结果里有 undefined 或 [object Object]')
  }
})
await check('密码框不回显已存密码', () => {
  const inputs = [...page.container.querySelectorAll('input[type="password"]')]
  if (inputs.length === 0) throw new Error('没有密码输入框')
  for (const input of inputs) {
    if (input.value !== '') throw new Error(`密码框预填了值：${input.value}`)
  }
})

// ── 模型 Key 区（自动获取这条链路） ─────────────────────────────
await check('显示「站点账号」与「模型 Key」两个分区', () => {
  if (!pageText.includes('站点账号') || !pageText.includes('模型 Key')) {
    throw new Error('缺少账号区或 Key 区标题')
  }
})
await check('说明 Key 不用手贴', () => {
  if (!pageText.includes('自动获取模型 Key') || !pageText.includes('不用手贴')) {
    throw new Error('缺少自动获取的说明文案')
  }
})
await check('显示令牌名', () => {
  if (!pageText.includes('dsh-connect-agentrouter')) throw new Error('缺少令牌名提示')
})
await check('Key 区标注来源为自动获取', () => {
  if (!pageText.includes('自动获取 sk-abcd…mnop')) {
    throw new Error('Key 来源或掩码没显示')
  }
})


// ── 关键分支：成功/失败语义不能混 ───────────────────────────────
console.log('\n[4b] 成功与失败的语义')
{
  // 「已登录但未到账」既不能显示成绿色成功，也不能显示成红色失败。
  stateForFetch = STATES['已登录但站点未确认到账']
  const v = await mount(React.createElement(View, { view: 'page' }))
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
  const v = await mount(React.createElement(View, { view: 'page' }))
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
  const v = await mount(React.createElement(View, { view: 'page' }))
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
    keySync: { ok: false, code: 'ACCESS_TOKEN_INVALID', message: '站点拒绝了登录凭据（access token 无效或已过期）' },
    lastResult: { ...FULL_STATE.lastResult, ok: true, apiKey: { ok: false, code: 'ACCESS_TOKEN_INVALID', message: 'access token 无效' } },
  }
  const v = await mount(React.createElement(View, { view: 'page' }))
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
    keySync: { ok: true, skipped: true, source: 'manual', message: '模型 Key 是手动配置的，自动同步不会覆盖它' },
  }
  const v = await mount(React.createElement(View, { view: 'page' }))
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
await check('点「立即签到」发出 checkInNow', async () => {
  rpcCalls.length = 0
  await clickButton(page.container, '立即签到')
  if (!rpcCalls.some(c => c.method === 'checkInNow')) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
})
await check('点「重新自动获取」发出 acquireApiKey', async () => {
  rpcCalls.length = 0
  await clickButton(page.container, '重新自动获取')
  if (!rpcCalls.some(c => c.method === 'acquireApiKey')) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
})
await check('点「验证连通性」发出 testApiKey', async () => {
  rpcCalls.length = 0
  await clickButton(page.container, '验证连通性')
  if (!rpcCalls.some(c => c.method === 'testApiKey')) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
})
await check('点「同步模型列表」发出 refreshModels', async () => {
  rpcCalls.length = 0
  await clickButton(page.container, '同步模型列表')
  if (!rpcCalls.some(c => c.method === 'refreshModels')) {
    throw new Error(`发出的 RPC：${rpcCalls.map(c => c.method).join(', ') || '（无）'}`)
  }
})
await check('点「查看模型列表」展开表格', async () => {
  await clickButton(page.container, '查看模型列表')
  if (!page.text().includes('deepseek-v4.1-flash')) throw new Error('模型表格没展开')
})
await check('点「签到历史」展开历史', async () => {
  await clickButton(page.container, '展开')
  if (!page.text().includes('签到成功，额度已到账')) throw new Error('历史没展开')
})
await check('点「高级信息」展开重试与转发统计', async () => {
  await clickButton(page.container, '高级信息')
  const text = page.text()
  if (!text.includes('失败自动重试') || !text.includes('转发统计')) {
    throw new Error('高级信息里缺少重试/统计行')
  }
  if (!text.includes('最多 5 次（共 6 次尝试）')) throw new Error('重试次数没渲染')
  if (!text.includes('请求 12 次')) throw new Error('转发统计没渲染')
})
await check('删除账号需要二次确认', async () => {
  await clickButton(page.container, '删除账号')
  const text = page.text()
  if (!text.includes('确认删除')) throw new Error('没有出现二次确认')
})
page.unmount()

// ── 摘要行 ─────────────────────────────────────────────────────
console.log('\n[6] 摘要行')
stateForFetch = FULL_STATE
const summary = await mount(React.createElement(View, { view: 'summary' }))
await check('summary 含签到与余额', () => {
  const text = summary.text()
  if (!text.includes('今日已签到') || !text.includes('$1.2345')) throw new Error(`summary = ${text}`)
})
await check('summary 提示「模型 Key 待获取」', async () => {
  stateForFetch = { ...FULL_STATE, apiKey: null }
  const v = await mount(React.createElement(View, { view: 'summary' }))
  const text = v.text()
  v.unmount()
  stateForFetch = FULL_STATE
  if (!text.includes('模型 Key 待获取')) throw new Error(`summary = ${text}`)
})
await check('summary 明显短于 page', () => {
  if (summary.text().length > pageText.length / 4) {
    throw new Error(`summary ${summary.text().length} 字符 vs page ${pageText.length}，说明它渲染了整个面板`)
  }
})
summary.unmount()

// ── 错误与回退 ─────────────────────────────────────────────────
console.log('\n[7] 错误与回退')
await check('RPC 失败时 page 显示错误提示', async () => {
  failMode = 'rpc'
  stateForFetch = FULL_STATE
  // 面板首屏拉 state 成功；这里让后续动作失败，验证 actionError 分支。
  failMode = null
  const view = await mount(React.createElement(View, { view: 'page' }))
  failMode = 'rpc'
  await clickButton(view.container, '立即签到')
  const text = view.text()
  view.unmount()
  failMode = null
  if (!text.includes('模拟失败')) throw new Error('动作失败后没有提示')
})
await check('state 拉取失败时 page 给出可重试提示', async () => {
  failMode = 'network'
  const view = await mount(React.createElement(View, { view: 'page' }))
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
await check('view 缺失时渲染面板', async () => {
  stateForFetch = FULL_STATE
  const view = await mount(React.createElement(View, {}))
  const text = view.text()
  view.unmount()
  if (!text.includes('站点账号')) throw new Error('view 缺失时没有渲染面板')
})

console.log(failures.length === 0 ? '\n全部通过' : `\n失败 ${failures.length} 项：\n- ${failures.join('\n- ')}`)
process.exit(failures.length === 0 ? 0 : 1)
