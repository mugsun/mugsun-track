import type { KeyValueStore, Props, QueueStore, RemoteConfig, TrackEvent } from './types'
import type { ConfigFetcher } from './core/config'
import type { SendResult, TransportDeps } from './core/transport'
import { MemoryKeyValueStore } from './core/storage'
import { redactSensitiveUrl, safeParse } from './core/utils'

/**
 * 浏览器环境适配器：core 纯逻辑所需能力的真实实现集中在这里，
 * 使 core 保持零 DOM 依赖（node/测试环境注入内存实现即可）。
 */

export function createBrowserKv(): KeyValueStore {
  try {
    const ls = window.localStorage
    // 探测可用性（隐私模式可能抛错）
    const probe = '__mst_probe__'
    ls.setItem(probe, '1')
    ls.removeItem(probe)
    return {
      getItem: (k) => ls.getItem(k),
      setItem: (k, v) => {
        try {
          ls.setItem(k, v)
        } catch {
          // 写满/隐私模式：忽略，退化为当次内存态
        }
      },
      removeItem: (k) => ls.removeItem(k)
    }
  } catch {
    return new MemoryKeyValueStore()
  }
}

const DB_NAME = 'mst-track'
const STORE_NAME = 'queue_v2'

interface QueueRecord {
  event_id: string
  app_key: string
  event: TrackEvent
}

/** v2 以 [app_key, event_id] 为主键，升级事务内逐条搬迁 v1 数据。 */
export class IdbQueueStore implements QueueStore {
  private dbPromise: Promise<IDBDatabase> | null = null
  private blocked?: Error
  private pendingClears = new Set<string>()

  private async open(): Promise<IDBDatabase> {
    if (this.blocked) throw this.blocked
    if (!this.dbPromise) {
      const req = indexedDB.open(DB_NAME, 2)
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
          const store = db.createObjectStore(STORE_NAME, { keyPath: ['app_key', 'event_id'] })
          store.createIndex('by_app', 'app_key')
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
    run: (store: IDBObjectStore) => IDBRequest<T> | void
  ): Promise<T | undefined> {
    return this.open().then(
      (db) =>
        new Promise<T | undefined>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, mode)
          const req = run(tx.objectStore(STORE_NAME))
          tx.oncomplete = () => resolve(req?.result)
          tx.onerror = () => reject(tx.error ?? new Error('indexedDB tx failed'))
          tx.onabort = () => reject(tx.error ?? new Error('indexedDB tx aborted'))
        })
    )
  }

  async load(appKey: string): Promise<TrackEvent[]> {
    const records = await this.tx<QueueRecord[]>('readonly', (store) =>
      store.index('by_app').getAll(appKey)
    )
    return (records ?? []).map((r) => r.event)
  }

  async put(appKey: string, events: TrackEvent[]): Promise<void> {
    await this.tx('readwrite', (store) => {
      for (const event of events) {
        store.put({ event_id: event.event_id, app_key: appKey, event } satisfies QueueRecord)
      }
    })
  }

  async remove(appKey: string, eventIds: string[]): Promise<void> {
    await this.tx('readwrite', (store) => {
      for (const id of eventIds) store.delete([appKey, id])
    })
  }

  async clear(appKey: string): Promise<void> {
    try {
      await this.tx('readwrite', (store) => {
        const keys = store.index('by_app').getAllKeys(appKey)
        keys.onsuccess = () => {
          for (const key of keys.result) store.delete(key)
        }
      })
    } catch (err) {
      if (this.blocked && err === this.blocked) this.pendingClears.add(appKey)
      throw err
    }
  }
}

/**
 * collect 回执解析（对齐 OTLP PartialSuccess）：
 * - HTTP 204 整批确认；
 * - HTTP 413 提取服务端 batchMax，交队列拆批重试；
 * - HTTP 2xx 校验信封 code===200（若有）；无显式 accepted_ids 时整批终态确认（幂等去重/停用跳过不再重试），
 *   仅当显式携带合法 accepted_ids/acceptedIds 时按 ID 精确删除；畸形响应体按失败重试。
 */
function parseCollectOk(body: string, status: number): SendResult {
  const json = safeParse<Record<string, unknown>>(body)
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false, status }
  if ('code' in json && Number(json.code) !== 200) return { ok: false, status }
  const data =
    json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : json
  if ('acceptedIds' in data || 'accepted_ids' in data) {
    if ('acceptedIds' in data && 'accepted_ids' in data) return { ok: false, status }
    const ids = 'acceptedIds' in data ? data.acceptedIds : data.accepted_ids
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && id.length)) {
      return { ok: false, status }
    }
    return { ok: true, status, acceptedIds: ids }
  }
  return { ok: true, status }
}

function parseBatchMax(body: string): number | undefined {
  const json = safeParse<Record<string, unknown>>(body)
  if (!json || typeof json !== 'object') return undefined
  const data =
    json.data && typeof json.data === 'object' ? (json.data as Record<string, unknown>) : json
  const limit = data.batchMax
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined
}

export async function collectReceipt(res: Response | XMLHttpRequest): Promise<SendResult> {
  const status = res.status
  if (status === 204) return { ok: true, status }
  try {
    const body = 'responseText' in res ? res.responseText : await res.text()
    if (status === 413) {
      const batchMax = parseBatchMax(body)
      return batchMax ? { ok: false, status, batchMax } : { ok: false, status }
    }
    if (status < 200 || status >= 300) return { ok: false, status }
    return parseCollectOk(body, status)
  } catch {
    // 已收到 HTTP 响应，读体失败也不能再走 XHR 重发。
    return { ok: false, status }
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
        credentials: 'omit'
      })
      return receipt && (res.ok || res.status === 413)
        ? receipt(res)
        : { ok: res.ok, status: res.status }
    }
  }
  if (typeof XMLHttpRequest !== 'undefined') {
    deps.xhr = (url, body, headers) =>
      new Promise<boolean | SendResult>((resolve) => {
        try {
          const xhr = new XMLHttpRequest()
          xhr.open('POST', url, true)
          for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
          xhr.onload = () => {
            const ok = xhr.status >= 200 && xhr.status < 300
            resolve(
              (ok || xhr.status === 413) && receipt ? receipt(xhr) : { ok, status: xhr.status }
            )
          }
          xhr.onerror = () => resolve(false)
          xhr.ontimeout = () => resolve(false)
          xhr.send(body)
        } catch {
          resolve(false)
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
export const defaultConfigFetcher: ConfigFetcher = async (url) => {
  if (typeof fetch !== 'function') return null
  try {
    const res = await fetch(url, { method: 'GET', credentials: 'omit', cache: 'no-store' })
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
  const referrer = redactSensitiveUrl(document.referrer || '')
  const language = navigator.language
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
