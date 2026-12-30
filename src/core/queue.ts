import type { QueueStore, TrackEvent } from '../types'
import type { SendResult } from './transport'

export interface EventQueueOptions {
  appKey: string
  store: QueueStore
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
    opts: { preferBeacon: boolean; canSend: () => boolean }
  ) => Promise<boolean | (Partial<SendResult> & { ok: boolean })>
  onDrop?: (count: number, reason: 'capacity' | 'expired') => void
  log?: (...args: unknown[]) => void
}

/**
 * 批量队列：10 条或 5s 双触发；IndexedDB（抽象）持久化，重启补发；
 * 失败指数退避（base*2^n 封顶）；容量上限丢最旧；超龄丢弃。
 * event_id 全程不变 —— 重发/补发的幂等由服务端按 event_id 去重。
 */
export class EventQueue {
  private events: TrackEvent[] = []
  private inflight: Promise<boolean> | null = null
  private attempts = 0
  private batchLimit: number
  // 独立队列在 start 前仍可手动冲刷；destroy 后必须重新 start。
  private started?: boolean
  private consentEpoch = 0
  private writes = Promise.resolve()
  private clearing?: Promise<void>
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private restorePromise: Promise<void> | null = null

  constructor(private opts: EventQueueOptions) {
    this.batchLimit = Math.max(1, opts.maxBatchSize)
  }

  private current(epoch: number): boolean {
    return this.started !== false && epoch === this.consentEpoch && this.opts.canSend?.() !== false
  }

  /** 启动：恢复持久化事件（去重、超龄丢弃、容量裁剪）后立即尝试补发，并开启定时冲刷 */
  start(): Promise<void> {
    if (this.started) return this.restorePromise ?? Promise.resolve()
    this.started = true
    const epoch = this.consentEpoch
    const restore = this.restore(epoch)
      .then(() => {
        if (this.current(epoch) && this.events.length > 0) void this.flush()
      })
      .finally(() => {
        if (this.restorePromise === restore) this.restorePromise = null
      })
    this.restorePromise = restore
    this.intervalTimer = setInterval(() => void this.flush(), this.opts.flushInterval)
    return restore
  }

  add(event: TrackEvent): void {
    if (!this.current(this.consentEpoch)) return
    if (this.events.length >= this.opts.capacity) {
      this.drop(this.events.splice(0, 1), 'capacity')
    }
    this.events.push(event)
    this.persist((store, key) => store.put(key, [event]))
    if (this.events.length >= this.opts.batchSize) void this.flush()
  }

  get size(): number {
    return this.events.length
  }

  /** 冲刷：成功则移除已发事件；失败按指数退避安排补发。返回是否全部发完 */
  flush({ preferBeacon = false }: { preferBeacon?: boolean } = {}): Promise<boolean> {
    const epoch = this.consentEpoch
    // 页面卸载/隐藏冲刷绝不被退避窗口或在途普通 fetch 阻塞，立即同步尝试 sendBeacon 兜底。
    if (preferBeacon) {
      return this.doFlush(true, () => this.current(epoch))
    }
    if (this.inflight) return this.inflight
    if (this.retryTimer !== null) return Promise.resolve(false)
    const task = this.doFlush(false, () => this.current(epoch)).finally(() => {
      if (this.inflight === task) this.inflight = null
    })
    this.inflight = task
    return task
  }

  private async doFlush(preferBeacon: boolean, canSend: () => boolean): Promise<boolean> {
    if (!preferBeacon && this.restorePromise) await this.restorePromise
    if (!canSend()) return this.events.length === 0
    this.dropExpired()
    let limit = this.batchLimit
    while (this.events.length > 0) {
      if (!canSend()) return false
      const batch = this.events.slice(0, limit)
      const sent = await this.opts.send(batch, { preferBeacon, canSend }).catch(() => false)
      if (!canSend()) return false
      const { ok, status, acceptedIds, batchMax, unconfirmed } =
        typeof sent === 'boolean' ? { ok: sent } : sent
      if (!ok && status === 413) {
        if (batch.length <= 1) {
          this.events = this.events.filter((e) => e !== batch[0])
          await this.remove(batch)
          this.opts.log?.('dropped 1 event (413)')
          limit = this.batchLimit
          continue
        }
        const max = Number.isInteger(batchMax) && batchMax! > 0 ? batchMax! : 0
        if (max && max < this.batchLimit) this.batchLimit = max
        limit = max && max < batch.length ? max : Math.floor(batch.length / 2)
        continue
      }
      if (!ok || (acceptedIds !== undefined && !Array.isArray(acceptedIds))) {
        return this.scheduleRetry(canSend)
      }
      let confirmed = batch
      if (acceptedIds !== undefined) {
        const ids = new Set(acceptedIds)
        confirmed = batch.filter((e) => ids.has(e.event_id))
        if (
          !confirmed.length ||
          ids.size !== acceptedIds.length ||
          confirmed.length !== ids.size ||
          new Set(confirmed.map((e) => e.event_id)).size !== ids.size
        ) {
          return this.scheduleRetry(canSend)
        }
      }
      const removed = new Set(confirmed)
      this.events = this.events.filter((e) => !removed.has(e))
      if (!unconfirmed) await this.remove(confirmed)
      // unconfirmed（beacon 已排队无回执）：内存里已移除，但持久化里保留整批，
      // 下次启动 restore 后按原 event_id 补发；服务端已收到则幂等去重，未收到则这次补上
      if (!canSend()) return false
      if (confirmed.length < batch.length) return this.scheduleRetry(canSend)
      limit = this.batchLimit
      this.resetRetry()
    }
    return true
  }

  /** 卸载/隐藏场景：beacon 优先冲刷 */
  async flushBeacon(): Promise<boolean> {
    return this.flush({ preferBeacon: true })
  }

  /** 清空（optOut 时调用）：内存与持久化一并清除 */
  clearAll(): Promise<void> {
    this.invalidate()
    this.events = []
    // 已进入存储的旧操作必须先完成。clear 不因再授权失效，新写入只能排在其后。
    this.clearing = this.writes.then(() => this.opts.store.clear(this.opts.appKey))
    this.writes = this.clearing.catch(() => {})
    return this.writes
  }

  /** 排队时捕获代次，真正执行前再校验。同步异常和拒绝都不阻塞下一次清理。 */
  private persist(run: (store: QueueStore, key: string) => Promise<void>): Promise<void> {
    const epoch = this.consentEpoch
    this.writes = this.writes
      .then(() => {
        if (this.current(epoch)) return run(this.opts.store, this.opts.appKey)
      })
      .catch(() => {})
    return this.writes
  }

  private remove(events: TrackEvent[]): Promise<void> {
    return this.persist((store, key) =>
      store.remove(
        key,
        events.map((e) => e.event_id)
      )
    )
  }

  destroy(): void {
    this.invalidate()
    if (this.intervalTimer !== null) clearInterval(this.intervalTimer)
    this.intervalTimer = null
    this.started = false
  }

  private invalidate(): void {
    this.consentEpoch++
    this.inflight = this.restorePromise = null
    this.resetRetry()
  }

  private resetRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.attempts = 0
  }

  private async restore(epoch: number): Promise<void> {
    let stored: TrackEvent[]
    try {
      // 快速再授权时，先等上一代 clear 提交；清理失败时不恢复旧记录。
      if (this.clearing) await this.clearing
      if (!this.current(epoch)) return
      stored = await this.opts.store.load(this.opts.appKey)
    } catch {
      return
    }
    if (!this.current(epoch) || stored.length === 0) return
    const now = this.opts.now()
    const seen = new Set(this.events.map((e) => e.event_id))
    const expired: TrackEvent[] = []
    const merged: TrackEvent[] = []
    for (const e of stored) {
      if (seen.has(e.event_id)) continue
      if (now - e.ts > this.opts.maxAge) {
        expired.push(e)
        continue
      }
      seen.add(e.event_id)
      merged.push(e)
    }
    // 持久化的是更早的事件，排在内存事件之前
    this.events = [...merged, ...this.events]
    const over = this.events.length - this.opts.capacity
    if (over > 0) this.drop(this.events.splice(0, over), 'capacity')
    this.drop(expired, 'expired')
    this.opts.log?.(`restored ${merged.length} events from store`)
  }

  private dropExpired(): void {
    const now = this.opts.now()
    const stale = this.events.filter((e) => now - e.ts > this.opts.maxAge)
    if (stale.length === 0) return
    this.events = this.events.filter((e) => now - e.ts <= this.opts.maxAge)
    this.drop(stale, 'expired')
  }

  private drop(events: TrackEvent[], reason: 'capacity' | 'expired'): void {
    if (!events.length) return
    this.remove(events)
    this.opts.onDrop?.(events.length, reason)
  }

  private scheduleRetry(canSend: () => boolean): false {
    if (this.retryTimer !== null || !canSend()) return false
    this.attempts++
    const delay = Math.min(
      this.opts.retryBaseDelay * 2 ** (this.attempts - 1),
      this.opts.retryMaxDelay
    )
    this.opts.log?.(`send failed, retry #${this.attempts} in ${delay}ms`)
    this.retryTimer = setTimeout(() => {
      if (!canSend()) return
      this.retryTimer = null
      void this.flush()
    }, delay)
    return false
  }
}
