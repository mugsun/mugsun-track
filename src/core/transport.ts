import { byteLength } from './utils'

/** 传输层依赖全部注入：core 不直接触碰 navigator/fetch/XHR，node 测试给 mock */
export interface TransportDeps {
  /** navigator.sendBeacon 包装，返回是否入队成功 */
  beacon?: (url: string, body: string) => boolean
  fetch?: (
    url: string,
    init: { body: string | ArrayBuffer; headers: Record<string, string>; keepalive: boolean }
  ) => Promise<SendResult>
  xhr?: (
    url: string,
    body: string | ArrayBuffer,
    headers: Record<string, string>
  ) => Promise<boolean | SendResult>
  /** CompressionStream('gzip') 包装 */
  gzip?: (body: string) => Promise<ArrayBuffer>
}

export interface SendOptions {
  /** 队列代次校验，异步压缩、降级后仍须有效 */
  canSend?: () => boolean
  /** 页面卸载/隐藏场景：优先 beacon，fetch 走 keepalive */
  preferBeacon?: boolean
}

export interface SendResult {
  ok: boolean
  /** collect 显式逐条确认的 event_id；缺省时 200/204 按 OTLP PartialSuccess 整批终态确认 */
  acceptedIds?: string[]
  /** 413 整批超限时服务端下发的单批上限，供队列立即拆批重试 */
  batchMax?: number
  /** HTTP 状态码；beacon、网络层失败、仅返回布尔值的 XHR 路径为 0 */
  status: number
  /**
   * beacon 只表示浏览器已排队发送、服务端是否收到无回执。
   * 为 true 时调用方不要把这批事件从本地队列删掉：下次启动按 event_id 补发（服务端幂等去重）
   */
  unconfirmed?: boolean
}

/** sendBeacon 硬限制 64KB，留余量取 60KB */
const BEACON_LIMIT = 60 * 1024
/** fetch keepalive 限制 64KB */
const KEEPALIVE_LIMIT = 64 * 1024
const GZIP_THRESHOLD = 1024

/**
 * 传输降级链：sendBeacon → fetch keepalive → XHR。
 * beacon 无法自定义请求头，故 gzip 只对 fetch/XHR 生效。
 * 返回 false 表示本次发送失败（队列将进入退避补发）。
 */
export class Transport {
  constructor(
    private collectUrl: string,
    private deps: TransportDeps,
    /** 额外请求头（如 Authorization），beacon 不支持自定义头 */
    private getHeaders?: () => Record<string, string>
  ) {}

  async send(payload: unknown, opts: SendOptions = {}): Promise<boolean> {
    return (await this.sendDetailed(payload, opts)).ok
  }

  /**
   * 带状态码的发送（api-body 等需要按状态裁定重试语义的独立通道：4xx 不重试、5xx/网络失败重试）。
   * 降级链与 send 一致；无状态码时返回 0。
   */
  async sendDetailed(payload: unknown, opts: SendOptions = {}): Promise<SendResult> {
    const body = JSON.stringify(payload)
    const { canSend = () => true } = opts
    if (!canSend()) return { ok: false, status: 0 }

    if (opts.preferBeacon && this.deps.beacon && byteLength(body) <= BEACON_LIMIT) {
      try {
        if (this.deps.beacon(this.collectUrl, body))
          return { ok: true, status: 0, unconfirmed: true }
      } catch {
        // beacon 抛错继续降级
      }
    }

    let out: string | ArrayBuffer = body
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.getHeaders?.() ?? {})
    }
    if (this.deps.gzip && byteLength(body) > GZIP_THRESHOLD) {
      try {
        out = await this.deps.gzip(body)
        headers['Content-Encoding'] = 'gzip'
      } catch {
        out = body
        delete headers['Content-Encoding']
      }
    }

    if (this.deps.fetch && canSend()) {
      try {
        const keepalive = !!opts.preferBeacon && byteLengthOf(out) <= KEEPALIVE_LIMIT
        // 服务端已应答（含 4xx/5xx）：降级 XHR 无意义，按失败交给调用方裁定
        return await this.deps.fetch(this.collectUrl, { body: out, headers, keepalive })
      } catch {
        // 网络层失败（超时/断网/CORS）→ 降级 XHR
      }
    }

    if (this.deps.xhr && canSend()) {
      try {
        const res = await this.deps.xhr(this.collectUrl, out, headers)
        return typeof res === 'boolean' ? { ok: res, status: 0 } : res
      } catch {
        return { ok: false, status: 0 }
      }
    }
    return { ok: false, status: 0 }
  }
}

function byteLengthOf(body: string | ArrayBuffer): number {
  return typeof body === 'string' ? byteLength(body) : body.byteLength
}
