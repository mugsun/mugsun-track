import type { KeyValueStore, QueueStore, TrackEvent, UnloadBudget } from '../types'
import { getOrCreate } from './storage'
import { attempt, bounded, requestTimeout, byteLength, stringify, uuid } from './utils'
import { BEACON_LIMIT, KEEPALIVE_LIMIT, sendResult, type SendResult } from './transport'

const id = (event: TrackEvent) => event.event_id
// 同一存储与应用只用一条写链。只有调用者的等待可以超时，底层操作始终串行。
// 清理中共享同一个等待结果。失败时保留墓碑，下一次启动重新清理。
type Writes = [tail: Promise<void>, clear?: Promise<void> | null]
const stores = new WeakMap<QueueStore, Map<string, Writes>>()
const ignore = () => {}

export function batchLimit(value = 0, fallback = 1): number {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

// 切换授权代次时主动释放等待者，即使底层存储永远不回调。
type Flight = Promise<boolean> & { done(ok: boolean): void }

export interface EventQueueOptions {
  appKey: string
  store: QueueStore
  kv?: KeyValueStore
  clearKey?: string
  storageTimeoutMs?: number
  unloadBudget?: UnloadBudget
  /** 空信封大小（含 events: []），由同一个 payload 工厂计算。 */
  envelopeBytes?: () => number
  /** 内存+持久化容量上限，超出丢最旧 */
  capacity: number
  /** 超龄丢弃 ms */
  maxAge: number
  /** 条数触发阈值 */
  batchSize: number
  /** 定时触发间隔 ms */
  flushInterval: number
  /** 单请求最大条数 */
  maxBatchSize: number
  retryBaseDelay: number
  retryMaxDelay: number
  now: () => number
  /** 当前同意与本地采集策略，跨异步边界重新检查 */
  canSend?: () => boolean
  /** 实际发送（payload 组装在 client 完成，这里只传事件数组）；返回带 unconfirmed 时表示 beacon 已排队但服务端未确认，事件留存下次补发 */
  send: (
    events: TrackEvent[],
    opts: { preferBeacon: boolean; canSend: () => boolean; beaconOnly?: boolean }
  ) => Promise<boolean | (Partial<SendResult> & { ok: boolean })>
  onDrop?: (count: number, reason: 'capacity' | 'expired' | 'serialization') => void
  log?: (...args: unknown[]) => void
}

/** 显式 ID 优先。计数只代表已接收的前缀，不能当作任意 ID 的确认。 */
function confirmedEvents(batch: TrackEvent[], ack: Partial<SendResult>): TrackEvent[] {
  const { received: n = batch.length, acceptedIds: yes = [], rejectedIds: no = [] } = ack
  if (!Number.isSafeInteger(n) || n > batch.length || !Array.isArray(no) || !Array.isArray(yes) || yes.length > n)
    return []
  if (!ack.acceptedIds && !ack.rejectedIds) {
    if (ack.received === undefined && n > (ack.batchMax ?? Infinity)) return []
    return batch.slice(0, n)
  }
  const ids = new Set(yes.concat(no))
  if (ids.size !== yes.length + no.length) return []
  const prefix = ack.acceptedIds ? 0 : ack.received ?? 0
  const confirmed = batch.filter((e, i) => ids.delete(id(e)) || i < prefix)
  return ids.size ? [] : confirmed
}

/**
 * 批量队列：10 条或 5s 双触发；IndexedDB（抽象）持久化，重启补发；
 * 失败指数退避（base*2^n 封顶）；容量上限丢最旧；超龄丢弃。
 * event_id 全程不变 —— 重发/补发的幂等由服务端按 event_id 去重。
 */
export class EventQueue {
  private _t_events: TrackEvent[] = []
  // 普通发送和卸载各至多一个任务。换代时整体替换，旧任务不能清空新任务。
  private _t_flights: Array<Flight | undefined> = []
  private _t_attempts = 0
  private _t_batchMax: number
  private _t_windowSize: number
  private _t_unconfirmed = new Set<TrackEvent>()
  private _t_reads = new Set<() => void>()
  private _t_memory?: Promise<void>
  private _t_budget: UnloadBudget
  private _t_writes: Writes
  // undefined 允许首次 start 前手动冲刷，null 代表已销毁，需重新 start。
  private _t_interval?: ReturnType<typeof setInterval> | null
  private _t_retryTimer?: ReturnType<typeof setTimeout>
  private _t_restoring?: Promise<void>
  private _t_opts: EventQueueOptions
  private _t_timeout: number

  constructor(opts: EventQueueOptions) {
    this._t_opts = opts
    const { store, appKey } = opts
    const apps = getOrCreate(stores, store, () => new Map())
    this._t_writes = getOrCreate(apps, appKey, () => [Promise.resolve()])
    this._t_timeout = requestTimeout(opts.storageTimeoutMs, 2000)
    this._t_windowSize = this._t_batchMax = batchLimit(opts.maxBatchSize)
    this._t_budget = opts.unloadBudget ?? { remaining: KEEPALIVE_LIMIT }
  }

  /** 持有本次启动的发送通道。清空或销毁时替换通道，旧回调同时失效。 */
  private _t_guard() {
    const flights = this._t_flights
    return () => flights === this._t_flights && this._t_interval !== null && this._t_opts.canSend?.() !== false
  }

  /** 恢复和清理共享代次，手动冲刷须等恢复结束，卸载冲刷例外。 */
  start(): Promise<void> {
    const o = this._t_opts
    const scope = this._t_writes
    if (this._t_interval != null || o.canSend?.() === false) return this._t_restoring ?? Promise.resolve()
    if (!scope[1] && o.clearKey && attempt(() => o.kv?.getItem(o.clearKey!))) this.clearAll()
    const current = this._t_guard()
    this._t_interval = setInterval(() => this.flush(), o.flushInterval)
    const load = async () => {
      if (scope[1]) await scope[1]
      if (!current() || scope[1] !== undefined) return
      const rows = await bounded(() => o.store.load(o.appKey), this._t_timeout, this._t_reads)
      if (!current()) return
      if (!o.store.ordered) rows.sort((a,b) => a.ts - b.ts)
      const seen = new Set(this._t_events.map(id))
      const restored: TrackEvent[] = []
      for (const row of rows) {
        if (!row?.event_id || seen.has(id(row))) continue
        const e = this._t_snapshot(row)
        if (!current()) return
        if (e) {
          restored.push(e)
          seen.add(id(e))
        } else void this._t_remove([row])
      }
      this._t_events = [...restored, ...this._t_events]
      this._t_trim()
    }
    return this._t_restoring = load().catch(ignore).then(() => {
      if (!current()) return
      this._t_restoring = undefined
      if (this.size) void this.flush()
    })
  }

  private _t_snapshot(event: TrackEvent): TrackEvent | null {
    try {
      return JSON.parse(stringify(event))
    } catch {
      this._t_opts.onDrop?.(1, 'serialization')
      return null
    }
  }

  add(input: TrackEvent): boolean {
    const current = this._t_guard()
    const o = this._t_opts
    const event = current() && this._t_snapshot(input)
    if (!event || !current() || this._t_events.some(e => id(e) === id(event)) ||
        !(event.ts >= o.now() - o.maxAge)) return false
    if (this._t_events.push(event) > o.capacity) this._t_trim()
    if (!current() || !this._t_events.includes(event)) return false
    this._t_persist([event])
    if (this.size >= o.batchSize) void this.flush()
    return true
  }

  get size(): number {
    return this._t_events.length - this._t_unconfirmed.size
  }

  async recover(): Promise<boolean> {
    const current = this._t_guard()
    if (this._t_flights[1]) await this._t_flights[1]
    if (!current()) return false
    this._t_budget.remaining = KEEPALIVE_LIMIT
    this._t_unconfirmed.clear()
    return this.flush()
  }

  /** 两个通道各自单飞，提前占位避免同步重入。 */
  flush({ preferBeacon = false }: { preferBeacon?: boolean } = {}): Promise<boolean> {
    const flights = this._t_flights
    const lane = +preferBeacon
    const active = flights[1] || flights[lane]
    if (active) return active
    if (!lane && this._t_retryTimer != null) return Promise.resolve(false)
    let done!: Flight['done']
    const task = flights[lane] = new Promise<boolean>(resolve => { done = resolve }) as Flight
    task.done = done
    void this._t_drain(preferBeacon).catch(() => false).then(ok => {
      flights[lane] = undefined
      done(ok)
    })
    return task
  }

  private async _t_drain(preferBeacon: boolean): Promise<boolean> {
    const canSend = this._t_guard()
    if (!preferBeacon && this._t_restoring) await this._t_restoring
    if (!canSend()) return !this.size
    this._t_trim()
    const o = this._t_opts
    const budget = this._t_budget
    const pending = this._t_unconfirmed
    while (this.size) {
      if (!preferBeacon && this._t_flights[1]) return this._t_flights[1]
      // 只序列化卸载批次，包含空信封和分隔符。保留放不下的项以便恢复。
      const batch: TrackEvent[] = []
      let used = preferBeacon ? o.envelopeBytes?.() ?? 2 : 0
      for (const e of this._t_events) {
        if (pending.has(e)) continue
        if (preferBeacon) {
          const bytes = byteLength(stringify(e)) + (batch.length ? 1 : 0)
          if (used + bytes > Math.min(budget.remaining, BEACON_LIMIT)) continue
          used += bytes
        }
        if (batch.push(e) === this._t_windowSize) break
      }
      const n = batch.length
      if (!n || !canSend()) return false
      budget.remaining -= used
      const beaconOnly = !!(preferBeacon && this._t_flights[0] && !this._t_restoring)
      let ack: Partial<SendResult> = {}
      try {
        ack = sendResult(await o.send(batch, { preferBeacon, canSend, beaconOnly })) ?? {}
      } catch {
        // 网络错误走普通退避。
      }
      if (!canSend()) return false
      const { ok, status } = ack
      const max = batchLimit(ack.batchMax, Infinity)
      const cap = this._t_batchMax = Math.min(this._t_batchMax, max)
      this._t_windowSize = Math.min(this._t_windowSize, cap)
      if (!ok) {
        if (beaconOnly) return false
        if (!preferBeacon && this._t_flights[1]) return this._t_flights[1]
        if (!this.size) return true
        if (!(status === 413 || status === 400 && (max < n || ack.oversized))) return this._t_retry(canSend)
        if (n > 1) {
          this._t_windowSize = max < n ? max : n >> 1
          continue
        }
        o.log?.('' + status)
        this._t_windowSize = cap
      }
      if (ack.unconfirmed) {
        for (const e of batch) if (this._t_events.includes(e)) pending.add(e)
        if (o.store.markUnconfirmed) void this._t_persist(batch, 'markUnconfirmed')
      } else {
        const confirmed = ok ? confirmedEvents(batch, ack) : batch
        if (!confirmed.length) return this._t_retry(canSend)
        await this._t_remove(confirmed)
        if (!canSend()) return false
        // AIMD 的临时窗口独立于配置与服务端上限。
        const partial = confirmed.length < n
        this._t_windowSize = Math.min(this._t_batchMax,
          partial ? ack.received || confirmed.length : this._t_windowSize + 1)
        if (partial) return this._t_retry(canSend)
      }
      this._t_resetRetry()
    }
    return true
  }

  flushBeacon(): Promise<boolean> {
    return this.flush({ preferBeacon: true })
  }

  /** 先写墓碑，已超时的旧写入也须完成后才可清理。 */
  clearAll(): Promise<void> {
    this._t_invalidate()
    return this._t_persist()!
  }

  private _t_persist(events?: TrackEvent[], action?: 'remove' | 'markUnconfirmed') {
    const current = this._t_guard()
    const { store, appKey, kv, clearKey } = this._t_opts
    const scope = this._t_writes
    const clear = scope[1]
    const token = !events && clearKey && uuid()
    if (token) attempt(() => kv?.setItem(clearKey!, token))
    if (events && clear !== undefined) {
      // 每代只挂一个回调，超时后也不积压逐条写任务。只补写仍在队列中的事件。
      if (!clear || action || this._t_memory === clear) return
      this._t_memory = clear
    }
    const next = scope[0] = scope[0].then(async () => {
      if (!events) {
        await store.clear(appKey)
        if (scope[1] !== wait) return
        scope[1] = undefined
        if (token && kv?.getItem(clearKey!) === token) kv.removeItem(clearKey!)
        return
      }
      if (scope[1] !== undefined || !current()) return
      if (action) return store[action]!(appKey, events.map(id))
      if (clear) events = this._t_events.slice()
      if (events.length) return store.put(appKey, events)
    }).catch(() => {
      if (!events && scope[1] === wait) scope[1] = null
    })
    if (events && !action) return
    const limit = () => bounded(() => next, this._t_timeout, events && this._t_reads).catch(ignore)
    if (events) return limit()
    const wait = scope[1] = Promise.resolve().then(limit)
    return wait
  }
  /** 按对象身份清理，防止迟到的回执删除复用同一 ID 的新事件。 */
  private _t_remove(events: TrackEvent[]) {
    this._t_events = this._t_events.filter(e => !events.includes(e))
    for (const event of events) this._t_unconfirmed.delete(event)
    return this._t_persist(events, 'remove')
  }

  private _t_trim() {
    const o = this._t_opts
    const cutoff = o.now() - o.maxAge
    const drop = (events: TrackEvent[], reason: 'capacity' | 'expired') => {
      if (events.length) {
        void this._t_remove(events)
        o.onDrop?.(events.length, reason)
      }
    }
    drop(this._t_events.filter(e => !(e.ts >= cutoff)), 'expired')
    const over = this._t_events.length - o.capacity
    if (over > 0) {
      const pending = this._t_unconfirmed
      drop([...this._t_events].sort((a,b) => +pending.has(b) - +pending.has(a)).slice(0, over), 'capacity')
    }
  }

  destroy(): void {
    this._t_invalidate()
    clearInterval(this._t_interval!)
    this._t_interval = null
  }

  private _t_invalidate(): void {
    this._t_events = []
    this._t_memory = undefined
    this._t_unconfirmed.clear()
    for (const cancel of this._t_reads) cancel()
    for (const task of this._t_flights) task?.done(false)
    this._t_flights = []
    this._t_restoring = undefined
    this._t_resetRetry()
  }

  private _t_resetRetry(): void {
    clearTimeout(this._t_retryTimer)
    this._t_retryTimer = undefined
    this._t_attempts = 0
  }

  private _t_retry(canSend: () => boolean): false {
    if (this._t_retryTimer != null || !canSend() || !this.size) return false
    const o = this._t_opts
    const delay = requestTimeout(Math.min(o.retryBaseDelay * 2 ** this._t_attempts++, o.retryMaxDelay), 1000)
    this._t_retryTimer = setTimeout(() => {
      this._t_retryTimer = undefined
      if (canSend()) void this.flush()
    }, delay)
    return false
  }
}
