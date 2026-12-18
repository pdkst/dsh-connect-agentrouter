/**
 * 本机回环转发：把 DSH 的模型请求换成站点放行的 User-Agent 再发出去。
 *
 * 为什么需要它：AgentRouter 会检查请求头里的 User-Agent，只放行 claude-cli、
 * codex_cli_rs 等客户端，其它一律返回 `unauthorized client detected`（与 API Key
 * 对不对无关）。而 DSH 会把自己的 UA 写进每个请求且无法改掉，所以插件在
 * 127.0.0.1 上起一个只服务本机的转发端点。
 *
 * 顺带承担「模型请求自动重试」：站点侧偶发 429/5xx 很常见，直接把错误甩给
 * 模型层只会让用户看到一次莫名其妙的失败。这里的策略是：
 *
 * 1. **只在还没向客户端吐数据时重试**。转发是流式的（SSE），一旦开始下发
 *    就回不了头，强行重试会拼出两个半截回复。
 * 2. **认得出「假成功」**：网关偶尔用 200 包一个错误体（JSON 或 SSE 的
 *    `data: {"error":...}`），这种也按失败处理并重试。
 * 3. **重试完仍失败，给 UI 一条能看懂的错误**：HTTP 429/502 + OpenAI 形态的
 *    错误体，DSH 会把 message 直接显示在对话里，并说明重试了几次、最后一次
 *    的真实原因，方便用户判断是「稍后再发」还是「该去检查配置」。
 *
 * @module dsh-connect-agentrouter/proxy
 */

import { createServer } from 'node:http'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { randomBytes } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { Transform } from 'node:stream'

/** 逐跳头，不能原样转发。 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * 值得重试的上游状态码：限流、服务端临时故障、网关超时。
 * 4xx 里的 400/401/403/404 不重试——那是配置或额度问题，重试只会让用户多等。
 */
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529])

/** 读取上游错误体做诊断时最多保留的字节数。 */
const ERROR_PREVIEW_BYTES = 2048

/** 非流式 JSON 响应最多缓冲的字节数；超过就退回直通，不为了重试把内存吃光。 */
const JSON_BUFFER_LIMIT = 4 * 1024 * 1024

/** 等上游响应头的上限：思考模型可能很久才出第一个 token，但不该无限挂住。 */
const ATTEMPT_TIMEOUT_MS = 600_000

/** 等 SSE 第一片的额外上限（拿到响应头之后）。 */
const FIRST_CHUNK_TIMEOUT_MS = 180_000

/** 重试结束后回给 DSH 的错误体上限。 */
const MAX_REPORTED_ERROR_CHARS = 400

/**
 * 把请求头过滤成可以发给上游的集合。
 * @param {import('node:http').IncomingHttpHeaders} incoming - 客户端请求头。
 * @param {string | null} userAgent - 要伪装的 User-Agent；null 时原样透传客户端（DSH）的 UA。
 * @param {string | undefined} apiKey - 当前模型 Key。
 * @returns {Record<string, string | string[]>} 上游请求头。
 */
function forwardHeaders(incoming, userAgent, apiKey) {
  /** @type {Record<string, string | string[]>} */
  const headers = {}
  let incomingUserAgent
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower)) continue
    // host 要指向上游，authorization 由插件自己写（凭据库里的 key 才是权威）。
    if (lower === 'host' || lower === 'authorization') continue
    if (lower === 'user-agent') {
      incomingUserAgent = value
      continue
    }
    headers[lower] = value
  }
  if (userAgent !== null && userAgent !== undefined) headers['user-agent'] = userAgent
  else if (incomingUserAgent !== undefined) headers['user-agent'] = incomingUserAgent
  if (typeof apiKey === 'string' && apiKey !== '') headers.authorization = `Bearer ${apiKey}`
  return headers
}

/**
 * 把上游响应头过滤成可以回写给客户端的集合。
 * @param {import('node:http').IncomingHttpHeaders} incoming - 上游响应头。
 * @returns {Record<string, string | string[]>} 回写用头。
 */
function responseHeaders(incoming) {
  /** @type {Record<string, string | string[]>} */
  const headers = {}
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue
    if (HOP_BY_HOP.has(name.toLowerCase())) continue
    headers[name] = value
  }
  return headers
}

/**
 * 读取完整请求体。
 *
 * 重试要求请求可重放，所以即使客户端给了 Content-Length 也先读全再发
 * （模型请求是 JSON，通常几 KB，带图的也就几 MB）。
 * @param {import('node:http').IncomingMessage} req - 请求。
 * @param {number} limit - 上限字节数。
 * @returns {Promise<Buffer>} 请求体。
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('REQUEST_BODY_TOO_LARGE'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * 取一段请求体文本，用来判断它是「成功响应」还是「包着错误体的 200」。
 * @param {string} text - 响应体。
 * @returns {{ error: boolean, message: string }}
 */
function classifyJsonText(text) {
  const trimmed = text.trim()
  if (trimmed === '') return { error: false, message: '' }
  let payload
  try {
    payload = JSON.parse(trimmed)
  } catch {
    return { error: false, message: '' }
  }
  if (payload === null || typeof payload !== 'object') return { error: false, message: '' }
  // 有 choices / data 说明是正常响应；只有 error（或 success:false）才是失败。
  if (payload.choices !== undefined || payload.data !== undefined) return { error: false, message: '' }
  const rawError = payload.error
  if (rawError !== undefined && rawError !== null && rawError !== false) {
    const message = typeof rawError === 'string'
      ? rawError
      : typeof rawError?.message === 'string' ? rawError.message : '上游返回了错误'
    return { error: true, message }
  }
  if (payload.success === false) {
    return { error: true, message: typeof payload.message === 'string' ? payload.message : '上游返回了错误' }
  }
  return { error: false, message: '' }
}

/**
 * 判断 SSE 的首片是不是错误事件。
 *
 * 站点/网关在流式请求失败时常常先回 200，再用 `data: {"error":...}` 报错。
 * 这时还没有任何内容发给客户端，可以安全地重试。
 * @param {Buffer} chunk - 首片数据。
 * @returns {{ error: boolean, message: string }}
 */
function classifySseChunk(chunk) {
  const text = chunk.toString('utf8')
  if (/^\s*event:\s*error/im.test(text)) return { error: true, message: text.slice(0, MAX_REPORTED_ERROR_CHARS) }
  const lines = text.split(/\r?\n/)
  for (const line of lines) {
    const match = /^data:\s*(.*)$/i.exec(line)
    if (match === null) continue
    const data = match[1].trim()
    if (data === '' || data === '[DONE]') continue
    if (!data.startsWith('{')) continue
    const verdict = classifyJsonText(data)
    if (verdict.error) return verdict
    // 第一条 data 不是错误就是正常流，别再往下看（后面的块要原样转发）。
    return { error: false, message: '' }
  }
  return { error: false, message: '' }
}

/** 一段 delta 里的文本是否非空（字符串或分段数组）。 */
function hasText(value) {
  if (typeof value === 'string') return value.length > 0
  return Array.isArray(value) && value.length > 0
}

/** 从请求体里取 model，仅用作补发 chunk 的兜底字段。 */
function modelFromRequestBody(body) {
  try {
    const parsed = JSON.parse(body.toString('utf8'))
    return typeof parsed?.model === 'string' ? parsed.model : undefined
  } catch {
    return undefined
  }
}

/**
 * 补上 AgentRouter 流式响应里缺失的 `finish_reason`。
 *
 * 实测（2026-12）：AgentRouter 的 SSE 在正常结束时可能只发 `data: [DONE]`，
 * 之前的内容块里没有任何 `finish_reason`（纯文本回复尤其常见）。pi-ai 于是
 * 认为「流没带终止原因就结束」，抛 `Stream ended without finish_reason`，
 * DSH 把它当传输中断并重试——用户就会看到「已重试模型请求」。
 *
 * 这里逐行扫描 SSE：上游已经给了 finish_reason 就原样放行；只在上游自己
 * 发出 `[DONE]`（即上游认为本次回复完整结束）时才补一个合法的收尾块。
 * 没有 `[DONE]` 就断掉的流不补，避免把真的截断伪装成正常完成。
 */
class SseFinishPatcher {
  /**
   * @param {string | undefined} fallbackModel - 补发块里回退用的模型 id。
   */
  constructor(fallbackModel) {
    this.decoder = new StringDecoder('utf8')
    this.pending = ''
    this.model = typeof fallbackModel === 'string' && fallbackModel !== '' ? fallbackModel : undefined
    this.id = undefined
    this.created = undefined
    this.choiceIndex = 0
    /** 有没有见过带 choices 的数据块。 */
    this.sawChoice = false
    /** 上游自己给了非空 finish_reason（就不会再补）。 */
    this.sawFinishReason = false
    /** 有没有收到真正的内容 delta（文本、思考或工具调用），用来识别空流。 */
    this.sawContent = false
    this.sawToolCalls = false
    this.sawDone = false
    /** 流里出现过的错误事件文本；只有 content 提交前才会用到。 */
    this.error = undefined
  }

  get hasContent() {
    return this.sawContent
  }

  /**
   * 吃进一片上游字节，返回可以立刻下发的字节。
   * @param {Buffer} chunk - 上游数据片。
   * @returns {Buffer} 规范化后的数据。
   */
  push(chunk) {
    const text = this.pending + this.decoder.write(chunk)
    let out = ''
    let start = 0
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) !== 10) continue
      out += this.processLine(text.slice(start, i + 1))
      start = i + 1
    }
    this.pending = text.slice(start)
    return Buffer.from(out, 'utf8')
  }

  /**
   * 上游结束：处理最后一段没有换行符的尾巴。只有见过 `[DONE]` 的流才补
   * 收尾块，见类注释。
   * @returns {Buffer} 剩余需要下发的字节。
   */
  finish() {
    const tail = this.pending + this.decoder.end()
    this.pending = ''
    if (tail === '') return Buffer.alloc(0)
    return Buffer.from(this.processLine(tail), 'utf8')
  }

  /**
   * 处理一行 SSE（含行尾换行）。
   * @param {string} line - 一行文本。
   * @returns {string} 原样或补上收尾块后的文本。
   */
  processLine(line) {
    const body = line.replace(/\r?\n$/, '')
    if (!body.startsWith('data:')) return line
    const payload = body.slice(5).trim()
    if (payload === '[DONE]') {
      this.sawDone = true
      if (this.sawFinishReason || !this.sawChoice) return line
      return `data: ${JSON.stringify(this.terminalChunk())}\n\n${line}`
    }
    if (!payload.startsWith('{')) return line
    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      return line
    }
    if (chunk === null || typeof chunk !== 'object') return line
    if (chunk.error !== undefined && chunk.error !== null) {
      const verdict = classifyJsonText(payload)
      if (verdict.error) this.error = verdict.message
    }
    if (typeof chunk.id === 'string' && chunk.id !== '') this.id = chunk.id
    if (typeof chunk.model === 'string' && chunk.model !== '') this.model = chunk.model
    if (typeof chunk.created === 'number') this.created = chunk.created
    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    for (const choice of choices) {
      if (choice === null || typeof choice !== 'object') continue
      this.sawChoice = true
      if (typeof choice.index === 'number') this.choiceIndex = choice.index
      if (choice.finish_reason !== undefined && choice.finish_reason !== null && choice.finish_reason !== '') {
        this.sawFinishReason = true
      }
      const delta = choice.delta
      if (delta === null || typeof delta !== 'object') continue
      if (hasText(delta.content) || hasText(delta.reasoning_content) || hasText(delta.reasoning)) {
        this.sawContent = true
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        this.sawContent = true
        this.sawToolCalls = true
      }
      if (delta.function_call !== undefined && delta.function_call !== null) {
        this.sawContent = true
        this.sawToolCalls = true
      }
    }
    return line
  }

  /**
   * 构造替代上游缺失收尾的 chunk，字段形状跟上游的 chunk 保持一致。
   * @returns {Record<string, unknown>} OpenAI chat.completion.chunk。
   */
  terminalChunk() {
    return {
      id: this.id ?? `chatcmpl-agentrouter-${Date.now()}`,
      object: 'chat.completion.chunk',
      created: this.created ?? Math.floor(Date.now() / 1000),
      model: this.model ?? '',
      choices: [
        {
          index: this.choiceIndex,
          delta: {},
          finish_reason: this.sawToolCalls ? 'tool_calls' : 'stop',
        },
      ],
    }
  }
}

/**
 * 读 SSE 直到出现第一段有内容的 delta，或者上游结束。
 *
 * 只有「有内容」之后调用方才能给客户端写响应头：在那之前仍可安全地重试
 * （AgentRouter 偶发只回一个 usage 块 + `data: [DONE]` 的空流）。
 * 判定有内容时会立刻把上游接到补收尾的变换器上（`tail`），不能等调用方
 * 拿到返回值再 pipe——中间隔着一个微任务，上游可能已经触发过 `end`，
 * 那时再 pipe 就永远等不到结束，客户端响应会挂住。
 *
 * @param {import('node:http').IncomingMessage} stream - 上游响应。
 * @param {SseFinishPatcher} patcher - 已经吃进首片的状态。
 * @param {Buffer} first - 已经读到的首片。
 * @returns {Promise<{ kind: 'content', first: Buffer, tail: Transform | undefined } | { kind: 'empty' } | { kind: 'retry', message: string }>}
 */
function readSsePrefix(stream, patcher, first) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let settled = false
    const cleanup = () => {
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('error', onError)
    }
    const settle = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const onData = (chunk) => {
      const normalized = patcher.push(chunk)
      if (normalized.length > 0) chunks.push(normalized)
      if (patcher.error !== undefined) {
        stream.pause()
        settle({ kind: 'retry', message: patcher.error })
        return
      }
      if (patcher.hasContent) {
        stream.pause()
        cleanup()
        settled = true
        // firstChunk 拿到第一片之后，end 可能在我们重新挂上监听之前就已经
        // 发过了（上游把整条 SSE 一次写完时实测能撞上）。这时 readEnded 为
        // true，pipe 永远等不到 end；直接把剩余状态冲掉，按一次性响应收尾。
        if (stream.readableEnded) {
          const last = patcher.finish()
          if (last.length > 0) chunks.push(last)
          resolve({ kind: 'content', first: Buffer.concat(chunks), tail: undefined })
          return
        }
        const tail = createSseTail(patcher)
        stream.on('error', () => tail.destroy(new Error('上游 SSE 流读取失败')))
        stream.pipe(tail)
        resolve({ kind: 'content', first: Buffer.concat(chunks), tail })
      }
    }
    const onEnd = () => {
      const tail = patcher.finish()
      if (tail.length > 0) chunks.push(tail)
      settle(patcher.hasContent
        ? { kind: 'content', first: Buffer.concat(chunks), tail: undefined }
        : { kind: 'empty' })
    }
    const onError = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
    // firstChunk 只读不消费；这里把它交回给状态机，由它判断是不是空流。
    onData(first)
    // firstChunk 曾经 pause 过；重新挂上 data 监听并不会自动恢复流动，
    // 必须显式 resume（首片已经有内容时 onData 里已经直接 pipe 并接管）。
    // 同样地，end 也可能在这条微任务链路里已经发过：readableEnded 为 true
    // 时没有新的 end 可等，手动做结束处理；否则再 resume 等后续数据。
    if (!settled) {
      if (stream.readableEnded) onEnd()
      else stream.resume()
    }
  })
}

/**
 * 把「提交之后」的 SSE 字节交给补 finish_reason 状态机，并保留 pipe 的背压。
 * @param {SseFinishPatcher} patcher - 已经吃过前缀的状态。
 * @returns {Transform} 规范化 SSE 的变换流。
 */
function createSseTail(patcher) {
  const tail = new Transform({
    transform(chunk, _encoding, callback) {
      callback(null, patcher.push(chunk))
    },
    flush(callback) {
      callback(null, patcher.finish())
    },
  })
  // 调用方拿到 tail 之前可能就有错误；先挂个监听免得 unhandled 'error'，
  // 拿到之后还会再接一个把客户端响应 destroy 掉的监听。
  tail.on('error', () => {})
  return tail
}

/**
 * 读上游响应，最多留 `limit` 字节。
 * @param {import('node:http').IncomingMessage} stream - 上游响应。
 * @param {number} limit - 保留上限。
 * @returns {Promise<{ chunks: Buffer[], size: number, exceeded: boolean }>}
 */
function collectUpTo(stream, limit) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let settled = false
    const finish = (exceeded) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({ chunks, size, exceeded })
    }
    const onData = (chunk) => {
      chunks.push(chunk)
      size += chunk.length
      if (size > limit) {
        stream.pause()
        finish(true)
      }
    }
    const onEnd = () => finish(false)
    const onError = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    function cleanup() {
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('error', onError)
    }
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
  })
}

/**
 * 取 SSE 的首片数据。
 * @param {import('node:http').IncomingMessage} stream - 上游响应。
 * @param {number} timeoutMs - 等待上限。
 * @returns {Promise<Buffer | null>} 首片；流在给数据前就结束则为 null。
 */
function firstChunk(stream, timeoutMs) {
  return new Promise((resolve, reject) => {
    let timer
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('error', onError)
      resolve(value)
    }
    const onData = (chunk) => {
      stream.pause()
      finish(chunk)
    }
    const onEnd = () => finish(null)
    const onError = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('error', onError)
      reject(error)
    }
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      stream.destroy(new Error('首片数据超时'))
      reject(new Error('首片数据超时'))
    }, timeoutMs)
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
  })
}

/**
 * 把上游错误体压成一行诊断文本。
 * @param {Buffer} buffer - 响应体片段。
 * @returns {string} 诊断文本。
 */
function previewOf(buffer) {
  const text = buffer.toString('utf8').replace(/\s+/g, ' ').trim()
  if (text.length <= MAX_REPORTED_ERROR_CHARS) return text
  return `${text.slice(0, MAX_REPORTED_ERROR_CHARS)}…`
}

/**
 * 解析 Retry-After，取毫秒；没有或不合法返回 undefined。
 * @param {import('node:http').IncomingHttpHeaders} headers - 上游响应头。
 * @returns {number | undefined} 毫秒。
 */
function retryAfterMs(headers) {
  const raw = headers['retry-after']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000)
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return undefined
  return Math.min(Math.max(at - Date.now(), 0), 30_000)
}

/**
 * 等待指定毫秒。
 * @param {number} ms - 毫秒。
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 起一个只服务本插件的回环转发端点。
 */
export class LoopbackProxy {
  /**
   * @param {{
   *   baseUrl: string,
   *   userAgent: string | null,
   *   getApiKey: () => Promise<string | undefined>,
   *   retries?: number,
   *   retryBaseMs?: number,
   *   retryMaxDelayMs?: number,
   *   logger?: { info?: (message: string) => void, warn?: (message: string) => void },
   * }} options
   *   `baseUrl` 是站点根地址（不带尾斜杠），`userAgent` 是转发时携带的 UA
   *   （null 表示透传 DSH 自己的 UA），
   *   `getApiKey` 每次请求时解析当前 key（用户换 key 后无需重启），
   *   `retries` 是失败后的自动重试次数。
   */
  constructor(options) {
    this.baseUrl = options.baseUrl
    this.userAgent = options.userAgent
    this.getApiKey = options.getApiKey
    this.retries = Number.isFinite(Number(options.retries)) && Number(options.retries) >= 0
      ? Math.floor(Number(options.retries))
      : 5
    this.retryBaseMs = Number.isFinite(Number(options.retryBaseMs)) && Number(options.retryBaseMs) > 0
      ? Math.floor(Number(options.retryBaseMs))
      : 800
    this.retryMaxDelayMs = Number.isFinite(Number(options.retryMaxDelayMs)) && Number(options.retryMaxDelayMs) > 0
      ? Math.floor(Number(options.retryMaxDelayMs))
      : 8000
    this.logger = options.logger
    /** 路径前缀里的随机 token，防止同机其它进程蹭额度。 */
    this.secret = randomBytes(16).toString('hex')
    /** @type {import('node:http').Server | undefined} */
    this.server = undefined
    /** @type {number | undefined} */
    this.port = undefined
    /** 请求体上限：模型请求可能带图，给 64MB。 */
    this.maxBodyBytes = 64 * 1024 * 1024
    /**
     * 转发统计，给面板显示「重试是否经常触发」用。
     * 只存计数，不存请求内容。
     */
    this.stats = { requests: 0, retries: 0, exhausted: 0, lastAttempts: 0, lastError: undefined }
  }

  /** 转发端点的 baseURL，直接交给 pi-ai 的 profile。 */
  get baseURL() {
    if (this.port === undefined) throw new Error('agentrouter: 转发端点尚未启动')
    return `http://127.0.0.1:${this.port}/${this.secret}/v1`
  }

  /**
   * 启动监听。绑定 127.0.0.1 与 0 号端口（由系统分配空闲端口）。
   * @returns {Promise<string>} 转发端点的 baseURL。
   */
  async start() {
    if (this.server !== undefined) return this.baseURL
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({
            error: {
              message: `agentrouter 转发失败：${error instanceof Error ? error.message : String(error)}`,
              type: 'agentrouter_proxy_error',
            },
          }))
        } else {
          res.destroy()
        }
      })
    })
    // 长回复可能很久才结束，关掉 Node 默认的请求超时（空闲超时仍在）。
    this.server.requestTimeout = 0
    this.server.headersTimeout = 60000
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error)
      this.server.once('error', onError)
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', onError)
        const address = this.server.address()
        this.port = typeof address === 'object' && address !== null ? address.port : undefined
        resolve(undefined)
      })
    })
    return this.baseURL
  }

  /** 关闭监听。 */
  async stop() {
    const server = this.server
    this.server = undefined
    this.port = undefined
    if (server === undefined) return
    await new Promise((resolve) => server.close(() => resolve(undefined)))
  }

  /**
   * 处理一个转发请求。
   * @param {import('node:http').IncomingMessage} req - 请求。
   * @param {import('node:http').ServerResponse} res - 响应。
   */
  async handle(req, res) {
    const prefix = `/${this.secret}`
    const url = req.url ?? '/'
    if (!url.startsWith(`${prefix}/`)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: 'not found', type: 'agentrouter_proxy_error' } }))
      return
    }

    // 只放行 /v1/* 的模型接口，避免这个端点变成任意站内请求的跳板。
    const rest = url.slice(prefix.length)
    if (!rest.startsWith('/v1/')) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: 'not found', type: 'agentrouter_proxy_error' } }))
      return
    }

    const target = new URL(`${this.baseUrl}${rest}`)
    const apiKey = await this.getApiKey()
    if (apiKey === undefined) {
      // 账号池取不到 Key 时不往站点转发（forwardHeaders 本来也会丢弃客户端
      // 的 authorization，那样站点只会回一句对用户毫无信息量的 401）。这里
      // 直接拒绝并指路配置入口；发生在任何上游请求之前，也不进入下面的重试
      // 循环，所以不消耗重试次数，更没有 SSE 状态需要顾虑。
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        error: {
          message: '账号池里没有可用的模型 Key：到「设置 → AgentRouter」给账号自动获取或手动填写 Key 后再试。',
          type: 'agentrouter_proxy_error',
          code: 'NO_MODEL_KEY',
        },
      }))
      return
    }
    const headers = forwardHeaders(req.headers, this.userAgent, apiKey)
    const method = req.method ?? 'GET'

    let body
    try {
      body = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readBody(req, this.maxBodyBytes)
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === 'REQUEST_BODY_TOO_LARGE'
      res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({
        error: {
          message: tooLarge ? '请求体超过 64MB，已拒绝' : `读取请求体失败：${error instanceof Error ? error.message : String(error)}`,
          type: 'agentrouter_proxy_error',
        },
      }))
      return
    }
    if (body.length > 0) headers['content-length'] = String(body.length)
    else delete headers['content-length']

    // 客户端提前断开时不该继续重试（用户已经关掉这次对话了）。
    let clientGone = false
    res.on('close', () => {
      if (!res.writableEnded) clientGone = true
    })

    this.stats.requests += 1
    const attempts = this.retries + 1
    /** @type {{ status?: number, message?: string } | undefined} */
    let last = undefined

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (clientGone) return
      let outcome
      try {
        outcome = await this.forwardOnce(target, method, headers, body)
      } catch (error) {
        last = { message: error instanceof Error ? error.message : String(error) }
        if (attempt < attempts) {
          await this.backoff(attempt, undefined)
          continue
        }
        break
      }

      if (outcome.kind === 'retry') {
        last = { status: outcome.status, message: outcome.message }
        if (attempt < attempts) {
          this.stats.retries += 1
          this.logger?.warn?.(
            `[agentrouter] 上游失败（${outcome.status ?? 'network'}：${outcome.message || '无说明'}），第 ${attempt}/${this.retries} 次重试`,
          )
          await this.backoff(attempt, outcome.retryAfter)
          continue
        }
        break
      }

      // 成功（或不该重试的错误）：原样回给客户端。
      if (clientGone) {
        outcome.rest?.destroy()
        outcome.tail?.destroy()
        return
      }
      this.stats.lastAttempts = attempt
      res.writeHead(outcome.status, responseHeaders(outcome.headers))
      if (outcome.kind === 'buffer') {
        res.end(outcome.text)
        return
      }
      if (outcome.first !== null && outcome.first !== undefined) res.write(outcome.first)
      if (outcome.tail !== undefined) {
        outcome.tail.on('error', () => res.destroy())
        if (outcome.tail.errored) res.destroy()
        else outcome.tail.pipe(res)
      } else if (outcome.rest !== undefined) {
        outcome.rest.pipe(res)
        outcome.rest.on('error', () => res.destroy())
      } else {
        res.end()
      }
      return
    }

    this.stats.exhausted += 1
    this.stats.lastAttempts = attempts
    this.stats.lastError = last
    this.reportExhausted(res, last, attempts)
  }

  /**
   * 退避等待：指数增长 + 抖动；上游给了 Retry-After 就听它的（封顶）。
   * @param {number} attempt - 第几次（从 1 开始）。
   * @param {number | undefined} retryAfter - 上游要求的等待毫秒。
   * @returns {Promise<void>}
   */
  async backoff(attempt, retryAfter) {
    const exponential = Math.min(this.retryBaseMs * 2 ** (attempt - 1), this.retryMaxDelayMs)
    const jitter = 0.9 + Math.random() * 0.2
    const wait = retryAfter !== undefined ? Math.min(Math.max(retryAfter, this.retryBaseMs), this.retryMaxDelayMs) : Math.round(exponential * jitter)
    await sleep(wait)
  }

  /**
   * 发一次上游请求，并判断这次响应能不能重试。
   *
   * 返回 `kind === 'retry'` 时不向客户端写任何字节，调用方可以放心重发；
   * 其它 kind 都是「最终响应」，附带已经读出来的数据与剩余流。
   *
   * @param {URL} target - 上游地址。
   * @param {string} method - HTTP 方法。
   * @param {Record<string, string | string[]>} headers - 上游请求头。
   * @param {Buffer} body - 请求体。
   * @returns {Promise<any>} 转发结果。
   */
  async forwardOnce(target, method, headers, body) {
    const upstreamRes = await this.openUpstream(target, method, headers, body)
    const status = upstreamRes.statusCode ?? 502

    if (RETRYABLE_STATUS.has(status)) {
      const { chunks } = await collectUpTo(upstreamRes, ERROR_PREVIEW_BYTES).catch(() => ({ chunks: [] }))
      upstreamRes.resume()
      const preview = previewOf(Buffer.concat(chunks))
      return {
        kind: 'retry',
        status,
        message: preview === '' ? `HTTP ${status}` : `HTTP ${status}：${preview}`,
        retryAfter: retryAfterMs(upstreamRes.headers),
      }
    }

    // 其余 4xx 是调用方的问题（key 错、模型不存在、额度用尽、参数非法），
    // 重试不会变好，只会把站点真正想说的话藏起来——原样交给客户端。
    if (status >= 400 && status < 500) {
      return { status, headers: upstreamRes.headers, kind: 'stream', first: null, rest: upstreamRes }
    }

    const contentType = String(upstreamRes.headers['content-type'] ?? '')
    const base = { status, headers: upstreamRes.headers, rest: undefined }

    if (/text\/event-stream/i.test(contentType)) {
      // 流式：先确认首片不是错误事件，再确认真的有内容 delta 才提交响应。
      // 只回 usage 块 + `[DONE]` 的空流此时仍未向客户端写字节，可以放心重试。
      let first
      try {
        first = await firstChunk(upstreamRes, FIRST_CHUNK_TIMEOUT_MS)
      } catch (error) {
        upstreamRes.destroy()
        return { kind: 'retry', status, message: error instanceof Error ? error.message : String(error), retryAfter: undefined }
      }
      if (first === null) {
        return { kind: 'retry', status, message: '上游在返回任何数据前就关闭了连接', retryAfter: undefined }
      }
      const verdict = classifySseChunk(first)
      if (verdict.error) {
        upstreamRes.destroy()
        return { kind: 'retry', status, message: verdict.message, retryAfter: undefined }
      }
      const patcher = new SseFinishPatcher(modelFromRequestBody(body))
      let prefix
      try {
        prefix = await readSsePrefix(upstreamRes, patcher, first)
      } catch (error) {
        upstreamRes.destroy()
        return { kind: 'retry', status, message: error instanceof Error ? error.message : String(error), retryAfter: undefined }
      }
      if (prefix.kind === 'retry') {
        upstreamRes.destroy()
        return { kind: 'retry', status, message: prefix.message, retryAfter: undefined }
      }
      if (prefix.kind === 'empty') {
        upstreamRes.destroy()
        return { kind: 'retry', status, message: '上游返回了空响应（没有任何内容 delta）', retryAfter: undefined }
      }
      // 补 finish_reason 可能改变响应体大小，上游的 content-length 不能再照抄。
      const sseHeaders = { ...upstreamRes.headers }
      delete sseHeaders['content-length']
      // 保持 paused：由调用方接管先写首片、再 pipe 剩余部分，
      // 这里 resume 会在没有消费者时丢数据。
      return { ...base, headers: sseHeaders, kind: 'stream', first: prefix.first, tail: prefix.tail }
    }

    if (/application\/json/i.test(contentType)) {
      // 非流式：整包读出来判断是不是「200 包错误」，读不下就退回直通。
      const collected = await collectUpTo(upstreamRes, JSON_BUFFER_LIMIT).catch(() => null)
      if (collected === null) {
        upstreamRes.destroy()
        return { kind: 'retry', status, message: '读取上游响应失败', retryAfter: undefined }
      }
      const buffered = Buffer.concat(collected.chunks)
      if (collected.exceeded) {
        return { ...base, kind: 'stream', first: buffered, rest: upstreamRes }
      }
      const verdict = classifyJsonText(buffered.toString('utf8'))
      if (verdict.error) {
        return { kind: 'retry', status, message: verdict.message, retryAfter: undefined }
      }
      return { ...base, kind: 'buffer', text: buffered }
    }

    // 其它类型（音频、文件等）不猜，直接转发。
    return { ...base, kind: 'stream', first: null, rest: upstreamRes }
  }

  /**
   * 建立上游请求并等响应头。
   * @param {URL} target - 上游地址。
   * @param {string} method - HTTP 方法。
   * @param {Record<string, string | string[]>} headers - 请求头。
   * @param {Buffer} body - 请求体。
   * @returns {Promise<import('node:http').IncomingMessage>} 上游响应。
   */
  openUpstream(target, method, headers, body) {
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise((resolve, reject) => {
      const request = send(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port === '' ? undefined : target.port,
          path: `${target.pathname}${target.search}`,
          method,
          headers,
        },
        (upstreamRes) => {
          clearTimeout(timer)
          resolve(upstreamRes)
        },
      )
      const timer = setTimeout(() => {
        request.destroy(new Error('等待上游响应超时'))
      }, ATTEMPT_TIMEOUT_MS)
      request.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      request.end(body.length > 0 ? body : undefined)
    })
  }

  /**
   * 重试次数用尽：给 DSH 一条能显示在对话里的错误。
   *
   * 429/5xx 说明站点侧的问题（重试已做过），408/网络错误也归到这一类；
   * 用 429 或 502 回写，既保住语义，也让 DSH 的错误提示带上真实原因。
   * @param {import('node:http').ServerResponse} res - 响应。
   * @param {{ status?: number, message?: string } | undefined} last - 最后一次失败。
   * @param {number} attempts - 总尝试次数。
   */
  reportExhausted(res, last, attempts) {
    const status = last?.status === 429 ? 429 : 502
    const reason = last?.status !== undefined
      ? `最后一次是 HTTP ${last.status}${last.message !== undefined && last.message !== '' ? `（${last.message}）` : ''}`
      : `最后一次是网络错误${last?.message !== undefined ? `（${last.message}）` : ''}`
    const message = `AgentRouter 请求失败：已自动重试 ${attempts - 1} 次、共尝试 ${attempts} 次仍不成功。${reason}。这通常是站点侧临时故障或限流，不是你配置错了；稍后重新发送即可。若持续出现，请打开「设置 → AgentRouter」确认模型 Key 与账号状态。`
    this.logger?.warn?.(`[agentrouter] ${message}`)
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify({
      error: {
        message,
        type: 'agentrouter_retry_exhausted',
        code: 'AGENTROUTER_RETRY_EXHAUSTED',
        attempts,
        upstream_status: last?.status ?? null,
        upstream_message: last?.message ?? null,
      },
    }))
  }
}
