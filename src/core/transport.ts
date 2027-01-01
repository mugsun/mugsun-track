import { abortController, attempt, byteLength, bounded, requestTimeout, stringify } from './utils'

export { bounded, requestTimeout } from './utils'

/** 传输层依赖全部注入：core 不直接触碰 navigator/fetch/XHR，node 测试给 mock */
export interface TransportDeps {
  /** navigator.sendBeacon 包装，返回是否入队成功 */
  beacon?: (url: string, body: string) => boolean
  fetch?: (
    url: string,
    init: {
      body: string | ArrayBuffer
      headers: Record<string, string>
      keepalive: boolean
      signal?: AbortSignal
    }
  ) => Promise<SendResult>
  xhr?: (
    url: string,
    body: string | ArrayBuffer,
    headers: Record<string, string>,
    timeout?: number,
    signal?: AbortSignal
  ) => Promise<boolean | SendResult>
  /** CompressionStream('gzip') 包装 */
  gzip?: (body: string) => Promise<ArrayBuffer>
}

export interface SendOptions {
  /** 仅向发起请求的客户端注册取消操作，可安全共用 Transport。 */
  teardowns?: Set<() => void>
  requestTimeout?: number
  /** 队列代次校验，异步压缩、降级后仍须有效 */
  canSend?: () => boolean
  /** 页面卸载/隐藏场景：优先 beacon，fetch 走 keepalive */
  preferBeacon?: boolean
  /** 普通请求尚在途时只尝试 beacon，不并发再发相同的 fetch。 */
  beaconOnly?: boolean
}

export interface SendResult {
  ok: boolean
  /** collect 数量回执，只确认按发送顺序接收的前缀。 */
  received?: number
  /** 显式逐条确认时优先按 ID，不能从数量推断其余 ID。 */
  acceptedIds?: string[]
  /** 明确永久拒收的 event_id。 */
  rejectedIds?: string[]
  /** 成功回执或 HTTP 400/413 下发的单批上限。 */
  batchMax?: number
  /** HTTP 400 明确提示超限，但没有指定可接受的数量。 */
  oversized?: boolean
  /** HTTP 状态码；beacon、网络层失败、仅返回布尔值的 XHR 路径为 0 */
  status: number
  /**
   * beacon 只表示浏览器已排队发送、服务端是否收到无回执。
   * 为 true 时调用方不要把这批事件从本地队列删掉：下次启动按 event_id 补发（服务端幂等去重）
   */
  unconfirmed?: boolean
}

/** sendBeacon 硬限制 64KB，留余量取 60KB */
export const BEACON_LIMIT = 61_440
/** fetch keepalive 限制 64KB */
export const KEEPALIVE_LIMIT = 65_536

export function sendResult<T extends Partial<SendResult>>(res: T | boolean) {
  return typeof res === 'boolean' ? { ok: res, status: 0 } : res
}

/**
 * 传输降级链：sendBeacon → fetch keepalive → XHR。
 * beacon 无法自定义请求头，故 gzip 只对 fetch/XHR 生效。
 * 返回 false 表示本次发送失败（队列将进入退避补发）。
 */
export class Transport {
  private _t_collectUrl: string
  private _t_deps: TransportDeps
  private _t_getHeaders?: () => Record<string, string>

  constructor(
    collectUrl: string,
    deps: TransportDeps,
    /** 额外请求头（如 Authorization），beacon 不支持自定义头 */
    getHeaders?: () => Record<string, string>
  ) {
    this._t_collectUrl = collectUrl
    this._t_deps = deps
    this._t_getHeaders = getHeaders
  }

  async send(payload: unknown, opts?: SendOptions): Promise<boolean> {
    return (await this.sendDetailed(payload, opts)).ok
  }

  /**
   * 带状态码的发送（api-body 等需要按状态裁定重试语义的独立通道：4xx 不重试、5xx/网络失败重试）。
   * 降级链与 send 一致；无状态码时返回 0。
   */
  async sendDetailed(payload: unknown, opts: SendOptions = {}): Promise<SendResult> {
    const body = stringify(payload)
    let canSend = () => opts.canSend?.() ?? true
    const deps = this._t_deps, collectUrl = this._t_collectUrl
    let size = byteLength(body)
    const failed = sendResult<SendResult>(false)
    if (!canSend()) return failed

    if (opts.preferBeacon && size <= BEACON_LIMIT && attempt(() => deps.beacon?.(collectUrl, body))) {
      return { ok: true, status: 0, unconfirmed: true }
    }
    if (opts.beaconOnly || !canSend()) return failed
    let out: string | ArrayBuffer = body
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this._t_getHeaders?.()
    }
    if (!canSend()) return failed
    const timeout = requestTimeout(opts.requestTimeout)
    const controller = abortController()
    const signal = controller?.signal
    return bounded(async () => {
      if (deps.gzip && size > 1024) {
        const encoding = 'Content-Encoding'
        try {
          out = await deps.gzip(body)
          size = out.byteLength
          headers[encoding] = 'gzip'
        } catch {
          delete headers[encoding]
        }
      }
      if (deps.fetch && canSend()) {
        try {
          const keepalive = !!opts.preferBeacon && size <= KEEPALIVE_LIMIT
          return await deps.fetch(collectUrl, { body: out, headers, keepalive, signal })
        } catch {
          // 仅在截止前的网络异常降级，超时后不能再发第二次。
        }
      }
      if (deps.xhr && canSend()) {
        return sendResult(await deps.xhr(collectUrl, out, headers, timeout, signal))
      }
      return failed
    }, timeout, opts.teardowns, () => {
      // 即使宿主忽略 signal，也必须释放队列且禁止迟到的降级请求。
      canSend = () => false
      controller?.abort()
    }).catch(() => failed)
  }
}
