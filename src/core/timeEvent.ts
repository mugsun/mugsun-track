import type { Clock } from '../types'

/**
 * timeEvent：记录事件开始时刻，track 同名事件时带出 duration_ms 并消费。
 * 纯内存实现（页面刷新即失效，计时语义本就限于单次停留）。
 */
export class TimeEventTracker {
  private _t_map = new Map<string, number>()

  private _t_clock: Clock
  private _t_maxEntries: number

  constructor(
    clock: Clock,
    maxEntries = 1000
  ) {
    this._t_clock = clock
    this._t_maxEntries = maxEntries
  }

  start(name: string): void {
    const entries = this._t_map
    if (entries.size < this._t_maxEntries || entries.has(name)) entries.set(name, this._t_clock.now())
  }

  /** 取出并清除计时，返回时长 ms；未计时返回 null */
  consume(name: string): number | null {
    const start = this._t_map.get(name)
    return this._t_map.delete(name) ? Math.max(0, this._t_clock.now() - start!) : null
  }

  cancel(name: string): void {
    this._t_map.delete(name)
  }

  clear(): void {
    this._t_map.clear()
  }
}
