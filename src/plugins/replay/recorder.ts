import { byteLength, uuid, withDefaults } from '../../core/utils'

/** 生成 16 位 URL 安全录制段标识（[a-z0-9_-]），用于跨页/多标签页隔离同一会话下的回放流 */
function newSegmentId(): string {
  return uuid().replace(/-/g, '').slice(0, 16).toLowerCase()
}

/** POST {endpoint}/track/replay 单块协议体（与后端约定） */
export interface ReplayChunkPayload {
  app_key: string
  session_id: string
  /** 录制段标识：每个录制实例/会话独立生成，隔离多标签页与刷新后的局部 seq */
  segment_id: string
  /** 录制段内自增块序号，0 起；切块时分配，丢块留空洞，服务端按 segment_id + seq 组装 */
  seq: number
  event_count: number
  /** payload base64 解码后是否还需 gunzip；false = 明文 JSON 数组（pagehide 收尾块/降级路径） */
  gzip: boolean
  /** base64(gzip(rrweb 事件 JSON 数组))，gzip=false 时为 base64(明文 JSON 数组) */
  payload: string
}

export interface ReplayRecorderOptions {
  appKey: string
  /** 回放总开关（本地或远端下发，下次启动生效）；false 永不切块上传 */
  uploadEnabled: boolean
  /** 发送实现；preferBeacon 在 pagehide 收尾块与转后台块时为 true */
  send: (payload: ReplayChunkPayload, opts: { preferBeacon: boolean }) => Promise<boolean>
  /** CompressionStream 包装；缺省或失败降级明文（gzip:false 标记） */
  gzip?: (body: string) => Promise<ArrayBuffer>
  /** 采集门控：false 时不入缓冲、待发块直接丢弃（对齐 optOut/停用即停语义），默认恒 true */
  canRecord?: () => boolean
  /** 切块间隔 ms，默认 5000 */
  chunkIntervalMs?: number
  /** 单块事件数阈值，默认 50 */
  eventsPerChunk?: number
  /** 环形缓冲时长上限 ms（以事件自身 timestamp 为锚），默认 5min */
  bufferMaxAge?: number
  /** 环形缓冲字节上限，默认 10MB */
  bufferMaxBytes?: number
  /** 单块失败重试次数（指数退避后丢弃），默认 3 */
  maxRetries?: number
  /** 退避基数 ms，默认 1000（base * 2^n 封顶 retryMaxDelay） */
  retryBaseDelay?: number
  /** 退避上限 ms，默认 30000 */
  retryMaxDelay?: number
  now?: () => number
  log?: (...args: unknown[]) => void
}

interface BufItem {
  ts: number
  len: number
  json: string
}

interface OutboxChunk {
  payload: ReplayChunkPayload
  /** 已安排的重试次数 */
  attempts: number
  /** 页面转后台时切出的块：走 beacon / fetch keepalive，页面随后卸载也尽量送达 */
  urgent: boolean
}

/** 转后台块的编码凭据：gzip 未完成前页面就卸载时，flushFinal 接管其事件同步明文发出并作废凭据 */
interface PendingUrgent {
  items: BufItem[]
  sessionId: string
  segmentId: string
  seq: number
  /** true = 已被 flushFinal 接管，gzip 完成后不得再入 outbox（防双发） */
  superseded: boolean
}

/**
 * pagehide 收尾总预算（请求体字节，即 JSON.stringify(payload) 的 UTF-8 长度）：sendBeacon 与
 * fetch keepalive 共用每个文档约 64KB 的在途额度，而 pagehide 时普通事件队列的收尾 beacon、
 * 以及可能仍在途的回放块也占这份额度，回放收尾只取 44KB。
 * 按 seq 顺序发送，第一块放不下即停止，后面的全部丢弃（保留最早的事件、不在中间留空洞）。
 */
export const FINAL_WIRE_BUDGET = 44 * 1024
/**
 * pagehide 收尾块单块明文上限（JSON 字节）：base64 膨胀 4/3 后约 42.7KB，加信封仍在
 * FINAL_WIRE_BUDGET 内，单块总能放进预算。
 */
export const FINAL_CHUNK_MAX_BYTES = 32 * 1024
/** 收尾块信封（app_key/session_id/segment_id/seq/event_count/gzip 等字段名与引号）估算余量 */
const ENVELOPE_OVERHEAD = 200
/**
 * 普通/后台块单块明文上限（JSON 字节）：服务端 base64 上限 1,442,802 字符（≈1.08MB 原文），
 * gzip 失败降级明文时也不能超；压缩时再受服务端解压上限 4MB 约束，取 1MB 两者都满足。
 */
export const CHUNK_MAX_BYTES = 1024 * 1024

/** 按字节预算切组（保持顺序）：单条超出 max 的事件自成一组，由调用方决定是否丢弃 */
function splitByBytes(items: BufItem[], max: number): BufItem[][] {
  const groups: BufItem[][] = []
  let cur: BufItem[] = []
  let size = 2
  for (const item of items) {
    const add = item.len + (cur.length > 0 ? 1 : 0)
    if (cur.length > 0 && size + add > max) {
      groups.push(cur)
      cur = []
      size = 2
    }
    cur.push(item)
    size += item.len + (cur.length > 1 ? 1 : 0)
  }
  if (cur.length > 0) groups.push(cur)
  return groups
}

const B64_CHUNK = 0x8000

function base64FromBytes(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + B64_CHUNK))
  }
  return btoa(bin)
}

function base64FromString(s: string): string {
  return base64FromBytes(new TextEncoder().encode(s))
}

/**
 * 回放录制器（纯逻辑，不触碰 DOM）：
 * - 常录：事件入内存环形缓冲（时间窗/字节双上限，滚动覆盖丢最旧）
 * - 选择性上传：会话被选中（命中采样或 $error 强传）才切块；未选中缓冲滚动覆盖、随会话结束丢弃
 * - 分块：每 chunkIntervalMs 或 eventsPerChunk 事件切一块，seq 会话内自增
 * - 独立通道：自带串行发送泵与指数退避重试，不占用事件队列；回放可丢，重试耗尽即丢弃
 */
export class ReplayRecorder {
  private opts: Required<Omit<ReplayRecorderOptions, 'gzip' | 'now' | 'log'>> &
    Pick<ReplayRecorderOptions, 'gzip' | 'log'>
  private now: () => number

  private buf: BufItem[] = []
  private bufBytes = 0
  private lastTs = 0
  private seq = 0
  private segmentId = newSegmentId()
  private sessionId: string | null = null
  private sampled = false
  private forced = false

  private outbox: OutboxChunk[] = []
  private pendingUrgent: PendingUrgent[] = []
  private pumping = false
  private encodeChain: Promise<void> = Promise.resolve()
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  constructor(options: ReplayRecorderOptions) {
    this.opts = withDefaults<ReplayRecorder['opts']>(
      {
        appKey: options.appKey,
        uploadEnabled: options.uploadEnabled,
        send: options.send,
        canRecord: () => true,
        chunkIntervalMs: 5000,
        eventsPerChunk: 50,
        bufferMaxAge: 5 * 60 * 1000,
        bufferMaxBytes: 10 * 1024 * 1024,
        maxRetries: 3,
        retryBaseDelay: 1000,
        retryMaxDelay: 30000,
        gzip: undefined,
        log: undefined
      },
      options
    )
    this.now = options.now ?? Date.now
  }

  /** 开启定时切块（5s 触发：不足 50 的尾巴也切走） */
  start(): void {
    if (this.intervalTimer) return
    this.intervalTimer = setInterval(() => {
      if (this.selected()) this.cutChunks(this.opts.eventsPerChunk, true)
    }, this.opts.chunkIntervalMs)
  }

  /** rrweb emit 入口：序列化入环形缓冲；选中会话达 50 事件立即切块 */
  push(event: unknown): void {
    if (this.stopped || !this.opts.canRecord()) return
    let json: string
    try {
      json = JSON.stringify(event)
    } catch {
      return
    }
    if (!json) return
    const raw = (event as { timestamp?: unknown }).timestamp
    const ts = typeof raw === 'number' ? raw : this.now()
    const len = byteLength(json)
    this.buf.push({ ts, len, json })
    this.bufBytes += len
    if (ts > this.lastTs) this.lastTs = ts
    // 环形驱逐：超出时间窗（锚定最新事件时间）或字节上限，丢最旧
    while (this.buf.length > 0 && this.buf[0].ts < this.lastTs - this.opts.bufferMaxAge) {
      this.shiftOldest()
    }
    while (this.bufBytes > this.opts.bufferMaxBytes && this.buf.length > 0) {
      this.shiftOldest()
    }
    if (this.selected() && this.buf.length >= this.opts.eventsPerChunk) {
      this.cutChunks(this.opts.eventsPerChunk, false)
    }
  }

  /**
   * 会话绑定/轮换/解绑：旧会话若已选中，先把剩余缓冲切为收尾块（走 gzip + 重试管道），
   * 再重置缓冲、segment_id 与 seq；首绑（null → sid）保留建会话前的录制，归入新会话；
   * sessionId 为 null 表示暂无会话（继续常录，等下次绑定）。
   */
  bindSession(sessionId: string | null, sampled: boolean): void {
    if (sessionId === this.sessionId) {
      this.sampled = sampled
      return
    }
    const rotating = this.sessionId !== null
    if (rotating && this.selected() && this.buf.length) this.cut(this.buf.length)
    if (rotating) {
      // 旧会话的后台块继续走编码链，不能被新会话的 pagehide 接管。
      this.pendingUrgent = []
      this.buf = []
      this.bufBytes = 0
      this.lastTs = 0
    }
    this.sessionId = sessionId
    this.sampled = sampled
    this.forced = false
    this.seq = 0
    this.segmentId = newSegmentId()
  }

  /** $error 钩子：无视采样强制上传本会话（含已录缓冲，即错误发生前的上下文） */
  forceUpload(): void {
    this.forced = true
    if (this.selected()) this.cutChunks(this.opts.eventsPerChunk, true)
  }

  /**
   * 页面转后台（visibilitychange → hidden）：页面此时仍存活，剩余缓冲走正常 gzip 管道切块，
   * 标记 urgent 以 beacon / fetch keepalive 发出。压缩后通常远小于 64KB，之后即使页面直接卸载也能送达；
   * 移动端切后台不触发 pagehide，也靠这一步把尾巴传走。
   */
  flushHidden(): void {
    if (this.stopped || !this.opts.canRecord() || !this.selected()) return
    if (this.buf.length === 0) return
    const sessionId = this.sessionId as string
    const segmentId = this.segmentId
    for (const group of splitByBytes(this.takeAll(), CHUNK_MAX_BYTES)) {
      const token: PendingUrgent = {
        items: group,
        sessionId,
        segmentId,
        seq: this.seq++,
        superseded: false
      }
      this.pendingUrgent.push(token)
      this.enqueue(group, true, token)
    }
  }

  /**
   * pagehide 收尾：全部同步发出，不进重试管道：
   * ① outbox 里已压缩好、尚未发出的转后台块，直接 beacon；
   * ② 转后台块 gzip 还没完成的：作废其凭据（gzip 完成后不再入队，防双发），事件改为同步明文发出，
   *    单块放得下沿用原 seq，拆分出来的后续块另行递增 seq；
   * ③ 缓冲剩余事件，明文按 FINAL_CHUNK_MAX_BYTES 拆块。
   * 所有块合计请求体不超过 FINAL_WIRE_BUDGET，放不下即停止并记日志。
   */
  flushFinal(): void {
    if (this.stopped || !this.opts.canRecord() || !this.selected()) return
    let budget = FINAL_WIRE_BUDGET
    let dropped = 0
    const fire = (payload: ReplayChunkPayload) => {
      const wire = byteLength(JSON.stringify(payload))
      if (wire > budget) {
        budget = 0
        dropped += payload.event_count
        return
      }
      budget -= wire
      try {
        void this.opts.send(payload, { preferBeacon: true }).catch(() => {
          // 卸载时不重试
        })
      } catch {
        // 卸载时不重试
      }
    }
    const plain = (items: BufItem[], sid: string, segmentId: string, firstSeq?: number) => {
      const groups = splitByBytes(items, FINAL_CHUNK_MAX_BYTES)
      for (const group of groups) {
        const raw = group.reduce((n, i) => n + i.len + 1, 1)
        const estimate =
          4 * Math.ceil(raw / 3) +
          byteLength(this.opts.appKey) +
          byteLength(sid) +
          byteLength(segmentId) +
          ENVELOPE_OVERHEAD
        if (raw > FINAL_CHUNK_MAX_BYTES || estimate > budget) {
          if (raw <= FINAL_CHUNK_MAX_BYTES) budget = 0
          dropped += group.length
          continue
        }
        const seq = firstSeq !== undefined ? firstSeq : this.seq++
        firstSeq = undefined
        fire({
          app_key: this.opts.appKey,
          session_id: sid,
          segment_id: segmentId,
          seq,
          event_count: group.length,
          gzip: false,
          payload: base64FromString(this.json(group))
        })
      }
    }

    // ① 已编码未发出的转后台块（在途的队首块不动，避免重复）
    const inFlight = this.pumping ? this.outbox[0] : undefined
    const ready = this.outbox.filter((c) => c.urgent && c !== inFlight)
    this.outbox = this.outbox.filter((c) => !ready.includes(c))
    for (const c of ready) fire(c.payload)

    // ② gzip 未完成的转后台块：接管为同步明文
    for (const token of this.pendingUrgent.splice(0)) {
      token.superseded = true
      plain(token.items, token.sessionId, token.segmentId, token.seq)
    }
    // ③ 缓冲剩余：同步明文发走
    plain(this.takeAll(), this.sessionId as string, this.segmentId)
    if (dropped) this.log(`replay 收尾超限，丢弃 ${dropped} 条`)
  }

  destroy(): void {
    this.stopped = true
    if (this.intervalTimer) clearInterval(this.intervalTimer)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.intervalTimer = null
    this.retryTimer = null
    this.buf = []
    this.bufBytes = 0
    this.outbox = []
    this.pendingUrgent = []
  }

  // ---------------------------------------------------------------- internal

  private log(...args: unknown[]): void {
    this.opts.log?.(...args)
  }

  /** 会话是否被选中上传：总开关开 + 已绑会话 +（命中采样 或 $error 强传） */
  private selected(): boolean {
    return this.opts.uploadEnabled && this.sessionId !== null && (this.sampled || this.forced)
  }

  private takeAll(): BufItem[] {
    const items = this.buf.splice(0, this.buf.length)
    this.bufBytes = 0
    return items
  }

  private shiftOldest(): void {
    const item = this.buf.shift()
    if (!item) return
    this.bufBytes -= item.len
  }

  /** 切块：满 maxPerChunk 的整批 + （includeRemainder 时）不足一批的尾巴 */
  private cutChunks(maxPerChunk: number, includeRemainder: boolean): void {
    if (!this.sessionId) return
    while (this.buf.length >= maxPerChunk) this.cut(maxPerChunk)
    if (includeRemainder && this.buf.length > 0) this.cut(this.buf.length)
  }

  /** 切出 n 条（超过 CHUNK_MAX_BYTES 时再按字节拆块），进编码与发送管道 */
  private cut(n: number): void {
    const items = this.buf.splice(0, n)
    for (const item of items) this.bufBytes -= item.len
    for (const group of splitByBytes(items, CHUNK_MAX_BYTES)) this.enqueue(group, false)
  }

  private json(items: BufItem[]): string {
    return `[${items.map((item) => item.json).join(',')}]`
  }

  /** 切块即锁定 (session_id, segment_id, seq)，编码串行入链，保证 outbox 顺序与 seq 一致 */
  private enqueue(items: BufItem[], urgent: boolean, token?: PendingUrgent): void {
    const session_id = token?.sessionId ?? (this.sessionId as string)
    const segment_id = token?.segmentId ?? this.segmentId
    const seq = token?.seq ?? this.seq++
    this.encodeChain = this.encodeChain
      .then(async () => {
        if (this.stopped || token?.superseded) return
        const json = this.json(items)
        let bytes: ArrayBuffer | undefined
        try {
          bytes = await this.opts.gzip?.(json)
        } catch {
          // 压缩失败走明文
        }
        if (token) {
          this.pendingUrgent = this.pendingUrgent.filter((t) => t !== token)
          if (token.superseded) return
        }
        if (this.stopped) return
        const payload: ReplayChunkPayload = {
          app_key: this.opts.appKey,
          session_id,
          segment_id,
          seq,
          event_count: items.length,
          gzip: !!bytes,
          payload: bytes ? base64FromBytes(new Uint8Array(bytes)) : base64FromString(json)
        }
        this.outbox.push({ payload, attempts: 0, urgent })
        this.pump()
      })
      .catch((err) => this.log('replay 编码失败', err))
  }

  /** 串行发送泵：逐块发送，失败按指数退避重试，重试耗尽丢弃后继续下一块 */
  private async pump(): Promise<void> {
    if (this.pumping || this.stopped || this.retryTimer) return
    this.pumping = true
    while (!this.stopped && this.outbox.length) {
      const head = this.outbox[0]
      if (this.opts.canRecord()) {
        let ok = false
        try {
          ok = await this.opts.send(head.payload, { preferBeacon: head.urgent })
        } catch {
          // 同步抛错和异步失败均进入相同的退避流程
        }
        if (!ok && !this.stopped && head.attempts < this.opts.maxRetries) {
          this.scheduleRetry(head)
          break
        }
        if (!ok) this.log('replay 丢弃', head.payload.seq)
      }
      this.outbox.shift()
    }
    this.pumping = false
  }

  private scheduleRetry(head: OutboxChunk): void {
    head.attempts++
    const delay = Math.min(
      this.opts.retryBaseDelay * 2 ** (head.attempts - 1),
      this.opts.retryMaxDelay
    )
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.pump()
    }, delay)
  }
}
