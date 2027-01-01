import type { KeyValueStore, Props, QueueStore, RemoteConfig, TrackEvent, UnloadBudget } from './types'
import type { ConfigFetcher } from './core/config'
import type { SendResult, TransportDeps } from './core/transport'
import { bounded } from './core/transport'
import { attempt, byteLength, redactSensitiveUrl, safeParse } from './core/utils'

/**
 * 浏览器环境适配器：core 纯逻辑所需能力的真实实现集中在这里，
 * 使 core 保持零 DOM 依赖（node/测试环境注入内存实现即可）。
 */

const overlays = new WeakMap<KeyValueStore, Map<string, string | null>>()

export function createBrowserKv(): KeyValueStore {
  // 只覆盖失败的写操作。成功写入后恢复直读，避免掩盖其他标签页的变更。
  const overlay = new Map<string, string | null>()
  function write(key: string, value: string | null) {
    try {
      if (value === null) window.localStorage.removeItem(key)
      else window.localStorage.setItem(key, value)
      overlay.delete(key)
    } catch {
      overlay.set(key, value)
    }
  }
  const kv: KeyValueStore = {
    getItem(key) {
      if (overlay.has(key)) return overlay.get(key)!
      try {
        return window.localStorage.getItem(key)
      } catch {
        return null
      }
    },
    setItem: write,
    removeItem: (key) => write(key, null)
  }
  overlays.set(kv, overlay)
  return kv
}

type Subscriber = (generation: number) => void
interface PageState {
  listeners: Set<Subscriber>
  generation: number
  revoked: boolean
}

// 不同入口（包括单独发布的 replay）在同一页面也使用相同的预算对象。
const pageKey = Symbol.for('@mugsun/track-web/page')
const root = globalThis as typeof globalThis & {
  [pageKey]?: { scopes: Map<string, PageState>; budget: UnloadBudget }
}
const page = root[pageKey] ??= { scopes: new Map(), budget: { remaining: 65536 } }
export const unloadBudget: UnloadBudget = page.budget

/** replay 在发送序列化后的字符串之前同步预留，避免跨入口在一个卸载周期内超额。 */
export function reserveUnloadBytes(body: string): boolean {
  const size = byteLength(body)
  if (size > unloadBudget.remaining) return false
  unloadBudget.remaining -= size
  return true
}

/** 只广播撤回。授权必须由每个实例明确执行，迟到的通知不能回滚新授权。 */
export function browserConsent(prefix: string, kv: KeyValueStore) {
  const key = prefix + ':revoked'
  const flag = prefix + ':optout'
  const read = () => {
    const value = Number(kv.getItem(key))
    return Number.isSafeInteger(value) && value > 0 ? value : 0
  }
  const state: PageState = page.scopes.get(prefix) ?? {
    listeners: new Set(), generation: read(), revoked: false
  }
  page.scopes.set(prefix, state)
  let generation = state.generation
  let channel: BroadcastChannel | undefined
  let revoke: (() => void) | undefined
  // 旧版仅写标志。先在内存划界，实际清理 IDB 或明确授权时再落盘，
  // 避免未授权的只读接收端因收到通知而写入存储。
  function boundary() {
    if (generation > read()) kv.setItem(key, String(generation))
    return generation
  }
  // 迟到的撤回仍须停用旧实例，但不可回滚同页其他实例已完成的再授权。
  function advance(next: number) {
    if (!Number.isSafeInteger(next) || next <= generation) return false
    generation = next
    if (next > state.generation) {
      state.generation = next
      state.revoked = true
    }
    return true
  }
  function receive(next: number) {
    if (revoke && advance(next)) revoke()
  }
  function revoked(notified = false) {
    const next = read()
    const changed = advance(next)
    if (!state.revoked && (kv.getItem(flag) === '1' || notified && !next && !generation)) {
      state.revoked = true
      state.generation = Math.max(state.generation, generation) + 1
    }
    if (state.revoked) generation = Math.max(generation, state.generation)
    return changed || state.revoked
  }
  function storage(event: StorageEvent) {
    if (event.key === key) receive(Number(event.newValue))
    if (event.key === flag && event.newValue === '1' && revoked(true)) revoke?.()
  }
  return {
    generation: boundary,
    revoked,
    listen(fn: () => void) {
      revoke = fn
      state.listeners.add(receive)
      attempt(() => window.addEventListener('storage', storage))
      channel = attempt(() => new (window.BroadcastChannel ?? globalThis.BroadcastChannel)(key))
      if (channel) channel.onmessage = (event) => receive(event.data)
      if (state.revoked) fn()
      return () => {
        revoke = undefined
        state.listeners.delete(receive)
        // 失败写入只在该 KV 实例的 overlay 可见，不能据此认为撤回已落盘。
        const overlay = overlays.get(kv)
        const persisted = !overlay?.has(flag) && !overlay?.has(key) &&
          kv.getItem(flag) === '1' && read() >= state.generation
        if (!state.listeners.size && (!state.revoked || persisted)) page.scopes.delete(prefix)
        attempt(() => window.removeEventListener('storage', storage))
        if (channel) channel.onmessage = null
        attempt(() => channel?.close())
      }
    },
    change(allow: boolean) {
      state.generation = generation = Math.max(read(), generation, state.generation)
      state.revoked = !allow
      if (allow) {
        boundary()
        return
      }
      state.generation = generation = Math.max(Date.now(), generation + 1)
      kv.setItem(key, String(generation))
      for (const listener of [...state.listeners]) listener(generation)
      attempt(() => channel?.postMessage(generation))
    }
  }
}

/** Web Locks 只保护同步的会话读改写，宿主异步钩子不持锁。 */
export function browserSessionLock(prefix: string) {
  const locks = attempt(() => navigator.locks)
  if (!locks?.request) return
  return (run: () => void, stops: Set<() => void>) => {
    const controller = new AbortController()
    return bounded(
      () => locks.request(prefix + ':session', { signal: controller.signal }, run),
      2000, stops, () => controller.abort()
    )
  }
}

const DB_NAME = 'mst-track'
const STORE_NAME = 'queue_v2'
const SERIAL = 'sequence'

interface QueueRecord {
  // v2 使用字符串，v3 使用嵌套的 IDB 数组键，避免任意前缀或 ID 发生拼接碰撞。
  event_id: string | [string, string]
  scope?: string
  app_key: string
  event: TrackEvent
  seq?: number
  generation?: number
  unconfirmed?: boolean
}

function chronological(a: QueueRecord, b: QueueRecord): number {
  // 升级前的记录均先于新序号。旧行只有事件时间可用于比较。
  return (a.seq ?? 0) - (b.seq ?? 0) || a.event.ts - b.event.ts
}

/** v3 保留复合主键，并在同一个读写事务中为每个应用分配递增序号。 */
export class IdbQueueStore implements QueueStore {
  readonly ordered = true
  constructor(
    private capacity = 500,
    private generation: () => number = () => 0,
    private maxAge = 86400000,
    private prefix = 'mst',
    private kv?: KeyValueStore
  ) {}

  private dbPromise: Promise<IDBDatabase> | null = null
  private blocked?: Error
  private pendingClears = new Set<string>()

  private async open(): Promise<IDBDatabase> {
    if (this.blocked) throw this.blocked
    if (!this.dbPromise) {
      const req = indexedDB.open(DB_NAME, 3)
      this.dbPromise = new Promise((resolve, reject) => {
        // 原生 open 不可取消，旧页释放后会自动继续。阻塞期间让内存队列继续工作，
        // 不为每个事件再排一个 open，也不让无回执的 load 卡住整个 flush。
        req.onblocked = () => {
          this.blocked = new Error('mst-track: IndexedDB 升级受阻，请关闭旧版页面后重试')
          console.warn(this.blocked.message)
          this.dbPromise = null
          reject(this.blocked)
        }
        req.onupgradeneeded = () => {
          const db = req.result
          const existing = db.objectStoreNames.contains(STORE_NAME)
          const store = existing
            ? req.transaction!.objectStore(STORE_NAME)
            : db.createObjectStore(STORE_NAME, { keyPath: ['app_key', 'event_id'] })
          if (!existing) store.createIndex('by_app', 'app_key')
          if (!store.indexNames.contains('by_seq')) store.createIndex('by_seq', ['app_key', 'seq'], { unique: true })
          if (!db.objectStoreNames.contains(SERIAL)) db.createObjectStore(SERIAL)
          if (db.objectStoreNames.contains('queue')) {
            const records = req.transaction!.objectStore('queue').openCursor()
            records.onsuccess = () => {
              const cursor = records.result
              if (!cursor) return db.deleteObjectStore('queue')
              store.put(cursor.value)
              cursor.continue()
            }
          }
        }
        req.onsuccess = () => {
          this.blocked = undefined
          const db = req.result
          const connection = (this.dbPromise = Promise.resolve(db))
          const invalidate = () => {
            if (this.dbPromise === connection) this.dbPromise = null
          }
          db.onclose = invalidate
          db.onversionchange = () => {
            invalidate()
            db.close()
          }
          // 阻塞时的撤回仍需落盘。先排入读写事务，再允许后续读写。
          for (const key of this.pendingClears) void this.clear(key).catch(() => {})
          this.pendingClears.clear()
          resolve(db)
        }
        req.onerror = () => {
          this.blocked = undefined
          this.dbPromise = null
          reject(req.error ?? new Error('indexedDB open failed'))
        }
      })
    }
    return this.dbPromise
  }

  private tx<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore, tx: IDBTransaction) => IDBRequest<T> | void
  ): Promise<T | undefined> {
    let tx: IDBTransaction | undefined
    let cancelled = false
    return bounded(async () => {
      const db = await this.open()
      if (cancelled) return
      return new Promise<T | undefined>((resolve, reject) => {
        tx = db.transaction([STORE_NAME, SERIAL], mode)
        tx.oncomplete = () => resolve(req?.result)
        tx.onerror = tx.onabort = () => reject(tx?.error ?? new Error('indexedDB tx failed'))
        let req: IDBRequest<T> | void
        try {
          req = run(tx.objectStore(STORE_NAME), tx)
        } catch (error) {
          attempt(() => tx?.abort())
          reject(error)
        }
      })
    }, 1500, undefined, () => {
      cancelled = true
      attempt(() => tx?.abort())
    })
  }

  private owns(row: QueueRecord, generation: number) {
    return row.scope === this.prefix && (row.generation ?? 0) === generation
  }

  async load(appKey: string): Promise<TrackEvent[]> {
    const generation = this.generation()
    const records = await this.tx<QueueRecord[]>(this.kv ? 'readwrite' : 'readonly', (store) => {
      const request = store.index('by_app').getAll(appKey)
      // v2 没有前缀。仅在本作用域保存的匿名身份与事件相符时原子认领。
      // 证据缺失时隔离旧行，任一前缀撤回时统一清除该应用未认领的行。
      if (this.kv) request.onsuccess = () => {
        if (this.generation() !== generation) return
        const identity = safeParse<{ a?: string }>(this.kv!.getItem(this.prefix + ':' + appKey + ':identity'))
        if (!identity?.a) return
        const rows: QueueRecord[] = request.result
        const existing = new Set(rows.filter(r => r.scope === this.prefix).map(r => r.event.event_id))
        for (const row of rows) {
          if (row.scope != null || (row.generation ?? 0) !== generation || row.event.distinct_id !== identity.a) continue
          store.delete([appKey, row.event_id])
          const id = row.event.event_id
          if (existing.has(id)) continue
          row.scope = this.prefix
          row.event_id = [this.prefix, id]
          store.put(row)
        }
      }
      return request
    })
    if (this.generation() !== generation) return []
    return (records ?? []).filter((row) => this.owns(row, generation))
      .sort(chronological).map((row) => row.event)
  }

  async put(appKey: string, events: TrackEvent[]): Promise<void> {
    const generation = this.generation()
    await this.tx('readwrite', (store, tx) => {
      const serial = tx.objectStore(SERIAL)
      const counter = serial.get(appKey)
      counter.onsuccess = () => {
        // IDB 对相同 store 的 readwrite 事务串行化，连同计数器一起提交或回滚。
        if (this.generation() !== generation) return
        let seq = Number(counter.result) || 0
        for (const event of events) {
          store.put({
            event_id: [this.prefix, event.event_id], scope: this.prefix,
            app_key: appKey, event, seq: ++seq, generation
          } satisfies QueueRecord)
        }
        serial.put(seq, appKey)
        // 正常写入只计数，溢出时才加载记录并优先淘汰已过期和未确认行。
        const index = store.index('by_app')
        const count = index.count(appKey)
        count.onsuccess = () => {
          if (count.result <= this.capacity) return
          const all = index.getAll(appKey)
          all.onsuccess = () => {
            const rows = (all.result as QueueRecord[]).filter(row => row.scope === this.prefix)
            if (rows.length <= this.capacity) return
            const cutoff = Date.now() - this.maxAge
            const priority = (row: QueueRecord) =>
              row.event.ts < cutoff || (row.generation ?? 0) < generation ? 0 : row.unconfirmed ? 1 : 2
            rows.sort((a, b) => priority(a) - priority(b) || chronological(a, b))
            for (const row of rows.slice(0, rows.length - this.capacity)) store.delete([appKey, row.event_id])
          }
        }
      }
    })
  }

  async markUnconfirmed(appKey: string, eventIds: string[]) {
    const generation = this.generation()
    await this.tx('readwrite', (store) => {
      for (const id of eventIds) {
        const req = store.get([appKey, [this.prefix, id]])
        req.onsuccess = () => {
          if (req.result && this.owns(req.result, generation)) store.put({ ...req.result, unconfirmed: true })
        }
      }
    })
  }

  async remove(appKey: string, eventIds: string[]): Promise<void> {
    const generation = this.generation()
    await this.tx('readwrite', (store) => {
      for (const id of eventIds) {
        // 旧标签页的迟到 ACK 不能删除同 ID 的新授权副本。
        const key = [appKey, [this.prefix, id]]
        const row = store.get(key)
        row.onsuccess = () => {
          if (row.result && this.owns(row.result, generation)) store.delete(key)
        }
      }
    })
  }

  async clear(appKey: string): Promise<void> {
    const generation = this.generation()
    try {
      await this.tx('readwrite', (store) => {
        const rows = store.index('by_app').getAll(appKey)
        rows.onsuccess = () => {
          for (const row of rows.result as QueueRecord[]) {
            if (row.scope == null || row.scope === this.prefix && (row.generation ?? 0) < Math.max(1, generation)) {
              store.delete([appKey, row.event_id])
            }
          }
        }
      })
    } catch (err) {
      if (this.blocked && err === this.blocked) this.pendingClears.add(appKey)
      throw err
    }
  }
}

/** collect 的 ID、数量和上限既可在信封 data 内，也可在顶层。重复字段含义不明。 */
export async function collectReceipt(res: Response | XMLHttpRequest): Promise<SendResult> {
  const status = res.status
  const failed = { ok: false, status }
  if (status === 204) return { ok: true, status }
  const sizing = status === 400 || status === 413
  if (!sizing && (status < 200 || status >= 300)) return failed
  try {
    const body = 'responseText' in res ? res.responseText : await res.text()
    const json = safeParse<Record<string, unknown>>(body)
    const oversized = (value: unknown) =>
      typeof value === 'string' &&
      /(?:batch|payload)[ _-]+too[ _-]+large|too[ _-]+many[ _-]+events/i.test(value)
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return status === 400 && oversized(body) ? { ...failed, oversized: true } : failed
    }
    const parts = [json]
    if (json.data != null) {
      if (typeof json.data !== 'object' || Array.isArray(json.data)) return failed
      parts.push(json.data as Record<string, unknown>)
    }
    const read = (...keys: string[]): unknown => {
      let value: unknown
      for (const part of parts) {
        for (const key of keys) {
          if (!Object.prototype.hasOwnProperty.call(part, key)) continue
          if (value !== undefined) throw new Error('ambiguous receipt')
          value = part[key]
        }
      }
      return value
    }
    const max = read('batchMax', 'max_batch_size', 'maxBatchSize', 'batch_max')
    const batchMax = typeof max === 'number' && Number.isSafeInteger(max) && max > 0 ? max : undefined
    if (sizing) {
      const result = batchMax ? { ...failed, batchMax } : failed
      if (status === 400 && parts.some((p) => p.oversized === true ||
          [p.code, p.msg, p.message, p.error].some(oversized))) {
        return { ...result, oversized: true }
      }
      return result
    }
    if ('code' in json && json.code !== 200 && json.code !== '200') return failed
    if (parts.some((part) => part.success === false || part.ok === false)) return failed
    if (max !== undefined && !batchMax) return failed

    const ids = (...keys: string[]) => {
      const list = read(...keys)
      if (list === undefined) return
      if (!Array.isArray(list) || !list.every((id) => typeof id === 'string' && id.length)) {
        throw new Error('invalid receipt IDs')
      }
      return list as string[]
    }
    const acceptedIds = ids('accepted_ids', 'acceptedIds')
    const rejectedIds = ids('rejected_ids', 'rejectedIds')
    const count = read('received')
    const accepted = read('accepted')
    if (count !== undefined && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)) {
      return failed
    }
    let received = count
    if (typeof accepted === 'number') {
      if (!Number.isSafeInteger(accepted) || accepted < 0) return failed
      received = Math.min(accepted, count ?? accepted)
    } else if (accepted != null && typeof accepted !== 'boolean') {
      return failed
    } else if (accepted === false || (count === undefined && read('rejected') && !acceptedIds)) {
      received = 0
    }
    return { ok: true, status, received, acceptedIds, rejectedIds, batchMax }
  } catch {
    // 已收到 HTTP 响应，读体失败也不能再走 XHR 重发。
    return failed
  }
}

export function createBrowserTransportDeps(receipt?: typeof collectReceipt): TransportDeps {
  const deps: TransportDeps = {}
  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    deps.beacon = (url, body) =>
      navigator.sendBeacon(url, new Blob([body], { type: 'application/json' }))
  }
  if (typeof fetch === 'function') {
    deps.fetch = async (url, init) => {
      const res = await fetch(url, {
        method: 'POST',
        body: init.body,
        headers: init.headers,
        keepalive: init.keepalive,
        signal: init.signal,
        credentials: 'omit'
      })
      return receipt ? receipt(res) : { ok: res.ok, status: res.status }
    }
  }
  if (typeof XMLHttpRequest !== 'undefined') {
    deps.xhr = (url, body, headers, timeout = 10000, signal) =>
      new Promise<boolean | SendResult>((resolve) => {
        const xhr = new XMLHttpRequest()
        let settled = false
        const abort = () => {
          finish()
          xhr.abort()
        }
        const finish = (loaded = false) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', abort)
          if (!loaded) return resolve(false)
          const ok = xhr.status >= 200 && xhr.status < 300
          resolve(receipt ? receipt(xhr) : { ok, status: xhr.status })
        }
        try {
          xhr.open('POST', url, true)
          xhr.timeout = timeout
          for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
          xhr.onload = () => finish(true)
          xhr.onerror = xhr.ontimeout = xhr.onabort = () => finish()
          signal?.addEventListener('abort', abort)
          if (signal?.aborted) abort()
          else xhr.send(body)
        } catch {
          finish()
        }
      })
  }
  if (typeof CompressionStream === 'function') {
    deps.gzip = async (body) => {
      const stream = new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))
      return new Response(stream).arrayBuffer()
    }
  }
  return deps
}

/** GET /track/config 拉取；兼容平台 {code,data} 包装与裸对象两种返回 */
export const defaultConfigFetcher: ConfigFetcher = async (url, signal) => {
  if (typeof fetch !== 'function') return null
  try {
    const res = await fetch(url, { method: 'GET', credentials: 'omit', cache: 'no-store', signal })
    if (!res.ok) return null
    const json: unknown = await res.json()
    if (!json || typeof json !== 'object') return null
    const obj = json as Record<string, unknown>
    if ('code' in obj && Number(obj.code) !== 200) return null
    const cfg = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as RemoteConfig
    return cfg
  } catch {
    return null
  }
}

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const

/**
 * 浏览器公共属性：url_path（原始路径）/referrer/UTM（着陆页归属，启动时解析一次）/
 * screen/viewport/语言/时区/network/release。route_path 由 client 的路由模板提供者补充。
 */
export function browserContextProvider(release?: string): () => Props {
  const utm: Props = {}
  try {
    const params = new URLSearchParams(window.location.search)
    for (const key of UTM_KEYS) {
      const v = params.get(key)
      if (v) utm[key] = v
    }
  } catch {
    // search 解析失败则无 UTM
  }
  // referrer 是完整 URL（可能带 token / code 等），按 URL 敏感参数口径脱敏
  const referrer = attempt(() => redactSensitiveUrl(document.referrer || ''))
  const language = attempt(() => navigator.language)
  let timezone: string | undefined
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    // 旧版 Android WebView / X5 内核可能不支持 Intl 或抛异常
  }
  return () => ({
    url_path: window.location.pathname,
    page_title: document.title,
    referrer,
    ...utm,
    screen: typeof screen === 'undefined' ? undefined : `${screen.width}x${screen.height}`,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    language,
    timezone,
    network: (navigator as Navigator & { connection?: { effectiveType?: string } }).connection
      ?.effectiveType,
    release
  })
}

/** Global Privacy Control：navigator.globalPrivacyControl === true 视为拒绝追踪 */
export function browserIsGpc(): boolean {
  if (typeof navigator === 'undefined') return false
  return (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true
}

export function browserIsDnt(): boolean {
  if (typeof navigator === 'undefined') return false
  const nav = navigator as Navigator & { doNotTrack?: string | null }
  const win = (globalThis as { doNotTrack?: string | null }).doNotTrack
  return nav.doNotTrack === '1' || nav.doNotTrack === 'yes' || win === '1' || win === 'yes'
}
