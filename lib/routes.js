/**
 * Client ↔ Host 的 JSON RPC 路由。
 *
 * 为什么自建 HTTP 路由而不是用 Remote 命名空间：DSH 的 Client 只能调用
 * 构建期生成的 Remote 方法，第三方 bundle 无法在运行时注册新的 Remote 方法。
 * webServer 路由是官方允许的插件自有 HTTP 面，同源 fetch 即可。
 *
 * 安全边界：webServer 默认只监听 127.0.0.1，且这里所有方法都是本机用户
 * 操作自己的账号，不涉及跨用户数据。
 *
 * @module dsh-connect-agentrouter/routes
 */

/** 路由前缀。 */
export const ROUTE_PREFIX = '/plugin/dsh-connect-agentrouter'

/** 请求体上限。凭据与配置都很小，256KB 足够。 */
const MAX_BODY_BYTES = 256 * 1024

/**
 * 读取完整请求体。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @returns {Promise<string>} UTF-8 文本。
 */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      const error = new Error('请求体过大')
      error.code = 'BODY_TOO_LARGE'
      throw error
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * 写一个 JSON 响应。
 * @param {import('node:http').ServerResponse} res - 响应。
 * @param {number} status - HTTP 状态码。
 * @param {unknown} payload - 响应体。
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 创建路由处理函数。
 * @param {import('./service.js').AgentRouterService} service - 插件服务。
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createRouteHandler(service) {
  return async function handler(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname.replace(/\/+$/, '') || ROUTE_PREFIX

    // 健康检查：面板启动时用它确认 Host 半区已激活。
    if (req.method === 'GET' && pathname === `${ROUTE_PREFIX}/health`) {
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname !== `${ROUTE_PREFIX}/rpc`) {
      sendJson(res, 404, { ok: false, error: '未知路由' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '只支持 POST' })
      return
    }

    let payload
    try {
      payload = JSON.parse(await readBody(req))
    } catch (error) {
      sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : '请求体无法解析' })
      return
    }

    const method = typeof payload?.method === 'string' ? payload.method : ''
    const params = payload?.params ?? {}

    try {
      switch (method) {
        case 'state':
          sendJson(res, 200, { ok: true, result: await service.state() })
          return
        case 'saveAccount':
          sendJson(res, 200, { ok: true, result: await service.saveAccount(params) })
          return
        case 'clearAccount':
          sendJson(res, 200, { ok: true, result: await service.clearAccount(params) })
          return
        case 'addAccount':
          sendJson(res, 200, { ok: true, result: await service.addAccount(params) })
          return
        case 'setActiveAccount':
          sendJson(res, 200, { ok: true, result: await service.setActiveAccount(params) })
          return
        case 'reorderAccounts':
          sendJson(res, 200, { ok: true, result: await service.reorderAccounts(params) })
          return
        case 'setAccountEnabled':
          sendJson(res, 200, { ok: true, result: await service.setAccountEnabled(params) })
          return
        case 'checkInAll':
          sendJson(res, 200, { ok: true, result: await service.checkInAll() })
          return
        case 'refreshBalance':
          sendJson(res, 200, { ok: true, result: await service.refreshBalance(params) })
          return
        case 'saveSettings':
          sendJson(res, 200, { ok: true, result: await service.saveSettings(params) })
          return
        case 'saveApiKey':
          sendJson(res, 200, { ok: true, result: await service.saveApiKey(params) })
          return
        case 'clearApiKey':
          sendJson(res, 200, { ok: true, result: await service.clearApiKey(params) })
          return
        case 'acquireApiKey':
          sendJson(res, 200, { ok: true, result: await service.acquireApiKey(params) })
          return
        case 'checkInNow':
          sendJson(res, 200, { ok: true, result: await service.checkInNow(params) })
          return
        case 'refreshModels':
          sendJson(res, 200, { ok: true, result: await service.refreshModels() })
          return
        case 'refreshModelStatus':
          sendJson(res, 200, { ok: true, result: await service.refreshModelStatus() })
          return
        case 'testApiKey':
          sendJson(res, 200, { ok: true, result: await service.testApiKey(params) })
          return
        case 'testSiteConfig':
          sendJson(res, 200, { ok: true, result: await service.testSiteConfig(params) })
          return
        case 'setEnabled':
          sendJson(res, 200, { ok: true, result: await service.setEnabled(params) })
          return
        case 'setCheckInEnabled':
          sendJson(res, 200, { ok: true, result: await service.setCheckInEnabled(params) })
          return
        default:
          sendJson(res, 400, { ok: false, error: `未知方法：${method}` })
      }
    } catch (error) {
      sendJson(res, 200, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        code: error?.code,
      })
    }
  }
}
