import { attempt, byteLength, defined } from '../../core/utils'

/** 每次录制独立取 80 位随机数，不复用 KV 中共享的会话状态。 */
let serial = 0
function newSegmentId(): string {
  const bytes = new Uint8Array(16)
  try {
    globalThis.crypto.getRandomValues(bytes)
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.random() * 256
  }
  // 兼容随机源重复返回同一串值的宿主。
  let n = ++serial
  return Array.from(bytes, (b) => {
    const digit = (b ^ n) & 31
    n >>>= 5
    return digit.toString(32)
  }).join('')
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

interface Segment {
  session_id: string
  segment_id: string
  next: number
}

interface OutboxChunk {
  segment: Segment
  seq: number
  items: BufItem[]
  payload?: ReplayChunkPayload
  attempts: number
  urgent: boolean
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
export const MAX_PAYLOAD_BASE64_BYTES = 1_442_802
const MAX_PENDING_CHUNKS = 128
const MAX_PENDING_BYTES = 10 * 1024 * 1024

// 先加载独立 replay 入口时也要为主入口保留 scopes，不能覆盖已存在的页面状态。
const pageKey = Symbol.for('@mugsun/track-web/page')
function reserve(wire: number) {
  const root = globalThis as typeof globalThis & {
    [pageKey]?: { scopes: Map<string, unknown>; budget?: { remaining: number } }
  }
  const page = root[pageKey] ??= { scopes: new Map(), budget: undefined }
  const budget = page.budget ??= { remaining: 65536 }
  if (wire > budget.remaining) return false
  budget.remaining -= wire
  return true
}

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
 * - 分块：每 chunkIntervalMs 或 eventsPerChunk 事件切一块，seq 录制段内自增
 * - 独立通道：自带串行发送泵与指数退避重试，不占用事件队列；回放可丢，重试耗尽即丢弃
 */
export class ReplayRecorder {
  private _t_opts: Required<Omit<ReplayRecorderOptions, 'gzip' | 'now' | 'log'>> &
    Pick<ReplayRecorderOptions, 'gzip' | 'log'>
  private _t_now: () => number

  private _t_buf: BufItem[] = []
  private _t_bufBytes = 0
  private _t_lastTs = 0
  private _t_segment?: Segment
  private _t_sampled = false
  private _t_forced = false

  private _t_outbox: OutboxChunk[] = []
  private _t_sending?: OutboxChunk
  private _t_destroyed = false
  private _t_encoding?: OutboxChunk
  // 切块到发送结束只记一次。卸载接管后尚未完成的 gzip、发送也要占用额度。
  private _t_pending = new Map<object, number>()
  private _t_interval: ReturnType<typeof setInterval> | null = null
  private _t_retryTimer: ReturnType<typeof setTimeout> | null = null
  private _t_stopped = false

  constructor(options: ReplayRecorderOptions) {
    this._t_opts = {
      canRecord: () => true,
      chunkIntervalMs: 5000,
      eventsPerChunk: 50,
      bufferMaxAge: 5 * 60 * 1000,
      bufferMaxBytes: MAX_PENDING_BYTES,
      maxRetries: 3,
      retryBaseDelay: 1000,
      retryMaxDelay: 30000,
      ...defined(options)
    }
    const n = this._t_opts.eventsPerChunk
    if (!Number.isSafeInteger(n) || n < 1) this._t_opts.eventsPerChunk = 50
    this._t_now = options.now ?? Date.now
  }

  /** 开启定时切块（5s 触发：不足 50 的尾巴也切走） */
  start(): void {
    if (this._t_interval !== null || this._t_destroyed) return
    this._t_stopped = false
    this._t_interval = setInterval(() => {
      if (this._t_selected()) this._t_cutChunks(this._t_opts.eventsPerChunk, true)
    }, this._t_opts.chunkIntervalMs)
  }

  /** rrweb emit 入口：序列化入环形缓冲；选中会话达 50 事件立即切块 */
  push(event: unknown): void {
    if (this._t_stopped || !this._t_opts.canRecord()) return
    let json: string
    try {
      json = JSON.stringify(event)
    } catch {
      return
    }
    if (!json) return
    const raw = (event as { timestamp?: unknown } | null)?.timestamp
    const ts = typeof raw === 'number' ? raw : this._t_now()
    const len = byteLength(json)
    if (len > MAX_PENDING_BYTES) return this._t_log('replay 超限')
    this._t_buf.push({ ts, len, json })
    this._t_bufBytes += len
    if (ts > this._t_lastTs) this._t_lastTs = ts
    // 环形驱逐：超出时间窗（锚定最新事件时间）或字节上限，丢最旧
    while (this._t_buf.length > 0 && this._t_buf[0].ts < this._t_lastTs - this._t_opts.bufferMaxAge) {
      this._t_shiftOldest()
    }
    while (this._t_bufBytes > this._t_opts.bufferMaxBytes && this._t_buf.length > 0) {
      this._t_shiftOldest()
    }
    this._t_trim()
    if (this._t_selected() && this._t_buf.length >= this._t_opts.eventsPerChunk) {
      this._t_cutChunks(this._t_opts.eventsPerChunk, false)
    }
  }

  /**
   * 会话绑定/轮换/解绑：旧会话若已选中，先把剩余缓冲切为收尾块（走 gzip + 重试管道），
   * 再重置缓冲、segment_id 与 seq；首绑（null → sid）保留建会话前的录制，归入新会话；
   * sessionId 为 null 表示暂无会话（继续常录，等下次绑定）。
   */
  bindSession(sessionId: string | null, sampled: boolean): void {
    if (sessionId && sessionId === this._t_segment?.session_id) {
      this._t_sampled = sampled
      return
    }
    if (this._t_segment || !sessionId) {
      if (this._t_selected() && this._t_buf.length) this._t_cut(this._t_buf.length)
      this._t_takeAll()
      this._t_lastTs = 0
    }
    this._t_sampled = sampled
    this._t_forced = false
    this._t_segment = sessionId
      ? { session_id: sessionId, segment_id: newSegmentId(), next: 0 }
      : undefined
  }

  /** $error 钩子：无视采样强制上传本会话（含已录缓冲，即错误发生前的上下文） */
  forceUpload(): void {
    if (this._t_stopped || !this._t_opts.canRecord()) return
    this._t_forced = true
    if (this._t_selected()) this._t_cutChunks(this._t_opts.eventsPerChunk, true)
  }

  /**
   * 页面转后台（visibilitychange → hidden）：页面此时仍存活，剩余缓冲走正常 gzip 管道切块，
   * 标记 urgent 以 beacon / fetch keepalive 发出。压缩后通常远小于 64KB，之后即使页面直接卸载也能送达；
   * 移动端切后台不触发 pagehide，也靠这一步把尾巴传走。
   */
  flushHidden(): void {
    if (this._t_stopped || !this._t_opts.canRecord() || !this._t_selected()) return
    for (const group of splitByBytes(this._t_takeAll(), CHUNK_MAX_BYTES)) this._t_enqueue(group, true)
  }

  /**
   * pagehide 同步接管所有排队及编码中的块，跳过正在发送的队首。
   * 已编码块（含重试）复用原报文。串行编码保证未编码块全部位于未发送的队尾。
   */
  flushFinal(): void {
    if (this._t_stopped || !this._t_opts.canRecord()) return
    let budget = FINAL_WIRE_BUDGET
    let dropped = 0
    const outbox = this._t_outbox
    const fire = (payload: ReplayChunkPayload) => {
      if (outbox !== this._t_outbox || !this._t_opts.canRecord()) return
      const wire = byteLength(JSON.stringify(payload))
      if (wire > budget || !this._t_fits(wire, 1) || !reserve(wire)) {
        budget = 0
        dropped += payload.event_count
        return
      }
      budget -= wire
      this._t_pending.set(payload, wire)
      const release = () => this._t_pending.delete(payload)
      const sent = attempt(() => this._t_opts.send(payload, { preferBeacon: true }))
      if (sent) void sent.then(release, release)
      else release()
    }
    let previous: Segment | undefined
    let next = 0
    const plain = (items: BufItem[], segment: Segment, firstSeq = segment.next) => {
      const { session_id: sid, segment_id: segmentId } = segment
      // 拆分只顺延同段后续未发送的序号，保留原有的丢块空洞。
      next = segment === previous ? Math.max(next, firstSeq) : firstSeq
      previous = segment
      const groups = splitByBytes(items, FINAL_CHUNK_MAX_BYTES)
      for (const group of groups) {
        const raw = group.reduce((n, i) => n + i.len + 1, 1)
        const estimate =
          4 * Math.ceil(raw / 3) +
          byteLength(this._t_opts.appKey) +
          byteLength(sid) +
          byteLength(segmentId) +
          ENVELOPE_OVERHEAD
        if (raw > FINAL_CHUNK_MAX_BYTES || estimate > budget) {
          if (raw <= FINAL_CHUNK_MAX_BYTES) budget = 0
          dropped += group.length
          continue
        }
        const seq = next++
        segment.next = Math.max(segment.next, next)
        fire({
          app_key: this._t_opts.appKey,
          session_id: sid,
          segment_id: segmentId,
          seq,
          event_count: group.length,
          gzip: false,
          payload: base64FromString(this._t_json(group))
        })
      }
    }

    const pending = this._t_outbox.splice(this._t_sending ? 1 : 0)
    for (const chunk of pending) if (chunk !== this._t_encoding) this._t_pending.delete(chunk)
    this._t_cancelRetry()
    // 原编码任务仍记入 pending，但其晚到的结果不能阻塞下一次可见周期。
    this._t_encoding = undefined
    const current = this._t_segment
    const tail = this._t_selected() ? this._t_takeAll() : []
    for (const chunk of pending) {
      if (chunk.payload) fire(chunk.payload)
      else plain(chunk.items, chunk.segment, chunk.seq)
    }
    if (current && tail.length) plain(tail, current)
    if (dropped) this._t_log(`replay 收尾超限，丢弃 ${dropped} 条`)
  }

  /** 停止并作废旧任务；再次 start 时从同会话的新录制段开始。 */
  stop(): void {
    this._t_stopped = true
    if (this._t_interval !== null) clearInterval(this._t_interval)
    this._t_interval = null
    this._t_cancelRetry()
    this._t_takeAll()
    this._t_lastTs = 0
    this._t_forced = false
    for (const chunk of this._t_outbox) {
      if (chunk !== this._t_encoding && chunk !== this._t_sending) this._t_pending.delete(chunk)
    }
    this._t_outbox = []
    this._t_sending = this._t_encoding = undefined
    if (this._t_segment) {
      this._t_segment = { ...this._t_segment, segment_id: newSegmentId(), next: 0 }
    }
  }

  destroy(): void {
    this._t_destroyed = true
    this._t_segment = undefined
    this.stop()
    this._t_pending.clear()
  }

  private _t_cancelRetry(): void {
    if (this._t_retryTimer !== null) clearTimeout(this._t_retryTimer)
    this._t_retryTimer = null
  }

  // ---------------------------------------------------------------- internal

  private _t_log(...args: unknown[]): void {
    attempt(() => this._t_opts.log?.(...args))
  }

  /** 会话是否被选中上传：总开关开 + 已绑会话 +（命中采样 或 $error 强传） */
  private _t_selected(): boolean {
    return this._t_opts.uploadEnabled && !!this._t_segment && (this._t_sampled || this._t_forced)
  }

  private _t_takeAll(): BufItem[] {
    const items = this._t_buf.splice(0, this._t_buf.length)
    this._t_bufBytes = 0
    return items
  }

  private _t_shiftOldest(): void {
    const item = this._t_buf.shift()
    if (!item) return
    this._t_bufBytes -= item.len
  }

  /** 切块：满 maxPerChunk 的整批 + （includeRemainder 时）不足一批的尾巴 */
  private _t_cutChunks(maxPerChunk: number, includeRemainder: boolean): void {
    if (!this._t_segment) return
    while (this._t_buf.length >= maxPerChunk) this._t_cut(maxPerChunk)
    if (includeRemainder && this._t_buf.length > 0) this._t_cut(this._t_buf.length)
  }

  /** 切出 n 条（超过 CHUNK_MAX_BYTES 时再按字节拆块），进编码与发送管道 */
  private _t_cut(n: number): void {
    const items = this._t_buf.splice(0, n)
    for (const item of items) this._t_bufBytes -= item.len
    for (const group of splitByBytes(items, CHUNK_MAX_BYTES)) this._t_enqueue(group, false)
  }

  private _t_json(items: BufItem[]): string {
    return `[${items.map((item) => item.json).join(',')}]`
  }

  /** 未切块的环形缓冲按批次折算，限制特别小的事件和超大的 eventsPerChunk。 */
  private _t_fits(bytes = 0, count = 0): boolean {
    for (const size of this._t_pending.values()) bytes += size
    return bytes + this._t_bufBytes <= MAX_PENDING_BYTES &&
      count + this._t_pending.size + Math.ceil(this._t_buf.length / Math.min(128, this._t_opts.eventsPerChunk)) <= MAX_PENDING_CHUNKS
  }

  /** 优先丢最旧的可释放块，不摘走正在编码或发送的任务。 */
  private _t_trim(): void {
    while (!this._t_fits()) {
      const i = this._t_outbox.findIndex((item) => item !== this._t_sending && item !== this._t_encoding)
      if (i >= 0) {
        this._t_pending.delete(this._t_outbox.splice(i, 1)[0])
        if (!i && this._t_retryTimer !== null) {
          this._t_cancelRetry()
          void this._t_pump()
        }
      } else if (this._t_buf.length) this._t_shiftOldest()
      else break
    }
  }

  /** 切块即锁定段和序号。一个编码器按需取下一块，丢弃排队块不会留下 Promise 链。 */
  private _t_enqueue(items: BufItem[], urgent: boolean): void {
    const segment = this._t_segment!
    const chunk: OutboxChunk = { segment, seq: segment.next++, items, urgent, attempts: 0 }
    this._t_pending.set(chunk, items.reduce((n, item) => n + item.len, 0))
    this._t_outbox.push(chunk)
    this._t_trim()
    void this._t_encode()
  }

  private async _t_encode(): Promise<void> {
    if (this._t_encoding) return
    let chunk: OutboxChunk | undefined
    while ((chunk = this._t_outbox.find((item) => !item.payload))) {
      this._t_encoding = chunk
      try {
        const json = this._t_json(chunk.items)
        let compressed: ArrayBuffer | undefined
        try {
          compressed = await this._t_opts.gzip?.(json)
        } catch {
          // 压缩失败走明文
        }
        if (this._t_outbox.includes(chunk)) {
          const bytes = compressed ? new Uint8Array(compressed) : new TextEncoder().encode(json)
          if (4 * Math.ceil(bytes.length / 3) > MAX_PAYLOAD_BASE64_BYTES) throw new Error()
          const payload = base64FromBytes(bytes)
          if (payload.length > MAX_PAYLOAD_BASE64_BYTES) throw new Error()
          chunk.payload = {
            app_key: this._t_opts.appKey,
            session_id: chunk.segment.session_id,
            segment_id: chunk.segment.segment_id,
            seq: chunk.seq,
            event_count: chunk.items.length,
            gzip: !!compressed,
            payload
          }
          chunk.items = []
          this._t_pending.set(chunk, payload.length)
        }
      } catch {
        const i = this._t_outbox.indexOf(chunk)
        if (i >= 0) this._t_outbox.splice(i, 1)
        this._t_log('replay 编码失败或超限', chunk.seq)
      }
      if (!this._t_outbox.includes(chunk)) this._t_pending.delete(chunk)
      if (this._t_encoding !== chunk) return
      this._t_encoding = undefined
      this._t_trim()
      void this._t_pump()
    }
  }

  /** 编码和发送各自串行；出队前始终验证是否仍为同一个在途块。 */
  private async _t_pump(): Promise<void> {
    if (this._t_sending || this._t_stopped || this._t_retryTimer !== null) return
    while (this._t_outbox[0]?.payload) {
      const head = this._t_outbox[0]
      this._t_sending = head
      let ok = false
      try {
        if (this._t_opts.canRecord() && (!head.urgent || reserve(byteLength(JSON.stringify(head.payload))))) {
          ok = await this._t_opts.send(head.payload!, { preferBeacon: head.urgent })
        } else {
          head.attempts = this._t_opts.maxRetries
        }
      } catch {
        // 同步抛错和异步失败均进入相同的退避流程
      }
      if (this._t_sending !== head) {
        this._t_pending.delete(head)
        return
      }
      this._t_sending = undefined
      if (!ok && this._t_opts.canRecord() && head.attempts < this._t_opts.maxRetries) {
        return this._t_retryChunk(head)
      }
      this._t_outbox.shift()
      this._t_pending.delete(head)
      if (!ok) this._t_log('replay 丢弃', head.seq)
    }
  }

  private _t_retryChunk(head: OutboxChunk): void {
    head.attempts++
    const delay = Math.min(
      this._t_opts.retryBaseDelay * 2 ** (head.attempts - 1),
      this._t_opts.retryMaxDelay
    )
    this._t_retryTimer = setTimeout(() => {
      this._t_retryTimer = null
      this._t_pump()
    }, delay)
  }
}
