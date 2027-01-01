import type { KeyValueStore, QueueStore, TrackEvent } from '../types'

/** 内存 KV：node/测试环境默认实现；浏览器端用 localStorage 包装版 */
export class MemoryKeyValueStore implements KeyValueStore {
  private _t_map = new Map<string, string>()

  getItem(key: string): string | null {
    return this._t_map.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this._t_map.set(key, value)
  }

  removeItem(key: string): void {
    this._t_map.delete(key)
  }
}

/** 同时用于 Map 和 WeakMap。只在缺少对应键时创建值。 */
export function getOrCreate<K, V extends object>(
  map: { get(key: K): V | undefined; set(key: K, value: V): void },
  key: K,
  create: () => V
): V {
  let value = map.get(key)
  if (!value) map.set(key, value = create())
  return value
}

/** 内存队列持久化：node 无 IndexedDB 时的替代实现 */
export class MemoryQueueStore implements QueueStore {
  private _t_map = new Map<string, Map<string, TrackEvent>>()

  async load(appKey: string): Promise<TrackEvent[]> {
    return [...this._t_map.get(appKey)?.values() ?? []]
  }

  async put(appKey: string, events: TrackEvent[]): Promise<void> {
    const bucket = getOrCreate(this._t_map, appKey, () => new Map())
    for (const e of events) bucket.set(e.event_id, e)
  }

  async remove(appKey: string, eventIds: string[]): Promise<void> {
    const bucket = this._t_map.get(appKey)
    for (const id of eventIds) bucket?.delete(id)
  }

  async clear(appKey: string): Promise<void> {
    this._t_map.delete(appKey)
  }
}
