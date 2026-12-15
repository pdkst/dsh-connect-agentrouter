/**
 * dsh-connect-agentrouter —— 把 AgentRouter（agentrouter.org）接进 DSH。
 *
 * 提供两件事：
 * 1. **每日签到**：站点没有独立的签到接口，每日额度由「登录」动作本身触发。
 *    插件保存站点账号密码，每天自动登录一次并读出余额。
 * 2. **模型供应商**：把 AgentRouter 注册成 DSH 的 LLM 供应商（OpenAI 兼容）。
 *    因为站点按 User-Agent 拦截客户端，而 DSH 会强制覆盖 UA，所以请求先经过
 *    插件起的本机回环转发，由它补上站点放行的 UA（详见 lib/proxy.js）。
 *
 * @module dsh-connect-agentrouter
 */

import { DEFAULT_CONFIG, normalizeConfig } from './config.js'
import { AgentRouterService } from './service.js'
import { ROUTE_PREFIX, createRouteHandler } from './routes.js'

/** 插件名，也是配置里的 bundle 名。 */
export const name = 'dsh-connect-agentrouter'

/** 不导出 `Config`：见 lib/config.js 顶部关于 schemastery 解析的说明。 */

/**
 * 插件入口。
 *
 * `inject` 刻意为空：签到只需要 `credentials`（尽力而为）和 `webServer`
 * （尽力而为），两者都用 `ctx.get` 动态探测。这样在 headless 或裁剪过的
 * 组合里插件仍能激活，只是少了对应能力，而不是整体加载失败。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文。
 * @param {Record<string, unknown>} [rawConfig] - Loader 传入的配置。
 */
export function apply(ctx, rawConfig) {
  const logger = ctx.logger ?? console
  const config = normalizeConfig(rawConfig, message => logger.warn?.(`[agentrouter] ${message}`))
  const service = new AgentRouterService(ctx, config)

  ctx.effect(() => {
    let disposed = false
    // 启动是异步的，但 apply 不该阻塞插件加载；失败只记录，不影响插件可用性。
    service.start().catch((error) => {
      if (!disposed) {
        logger.warn?.(`[agentrouter] 启动失败：${error instanceof Error ? error.message : String(error)}`)
      }
    })
    return async () => {
      disposed = true
      await service.stop().catch(() => {})
    }
  })

  // RPC 路由：面板读写状态都走这里。
  //
  // 用 ctx.inject 而不是 ctx.get 探测：apply 阶段 webServer 往往还没激活，
  // ctx.get 会拿到 undefined 导致路由永远注册不上；inject 会等它真正就绪。
  // 路由沿用 webServer 默认的 auth（required），面板是同源 fetch，天然带上
  // 页面自己的凭据，不需要放开匿名访问。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (sub) => {
      sub.effect(() => sub.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        handler: createRouteHandler(service),
      }))
    })
  } else if (ctx.get?.('webServer') !== undefined) {
    // 兜底：没有 ctx.inject 的宿主形态。
    const webServer = ctx.get('webServer')
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: createRouteHandler(service),
    }))
  }
}

/** 导出默认配置，便于用户在 cordis.yml 里参照。 */
export { DEFAULT_CONFIG }
