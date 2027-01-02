import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserConsent, browserSessionLock, createBrowserKv, collectReceipt, createBrowserTransportDeps, IdbQueueStore } from '../src/adapters'
import { createTracker, reserveUnloadBytes, unloadBudget } from '../src/index'
import { MemoryKeyValueStore, MemoryQueueStore } from '../src/core/storage'
import { Transport } from '../src/core/transport'
import type { TrackEvent } from '../src/types'
import { createTestClient, destroyAllClients } from './helpers'

afterEach(() => { destroyAllClients(); vi.unstubAllGlobals() })

describe('collect 回执（数量、拆批与逐条 ID）', () => {
  it.each([{ oversized: true }, { message: 'payload too large' }, { code: 'batch_too_large' }])(
    '400 保留上限和显式超限 %j', async (detail) => {
      const parse = (data: object) => collectReceipt(new Response(JSON.stringify({ batchMax: 1, data }), { status: 400 }))
      expect(await parse(detail)).toEqual({ status: 400, ok: false, batchMax: 1, oversized: true })
      expect(await parse({ oversized: false })).toEqual({ status: 400, ok: false, batchMax: 1 })
    }
  )
  it.each([
    { accepted: 0, received: 0, rejected: 2 },
    { accepted: 2, received: 2, rejected: 1 },
    { accepted: true, received: 50 },
    { accepted: null, received: 50 },
    {}
  ] as const)('HTTP 200 合法信封 %j 向队列传递实际接收数量，含零值', async (data) => {
    const body = JSON.stringify({ code: 200, data })
    const result = {
      ok: true,
      status: 200,
      received: 'received' in data ? data.received : undefined
    }
    expect(await collectReceipt(new Response(body))).toEqual(result)
    expect(
      await collectReceipt({ status: 200, responseText: JSON.stringify(data) } as XMLHttpRequest)
    ).toEqual(result)
  })

  it.each(['accepted_ids', 'acceptedIds'])(
    '显式携带 %s 时逐条确认，损坏列表按失败重试',
    async (field) => {
      const parse = (ids: unknown) =>
        collectReceipt(new Response(JSON.stringify({ received: 1, [field]: ids })))
      expect(await parse(['b'])).toEqual({ ok: true, status: 200, acceptedIds: ['b'], received: 1 })
      for (const ids of [null, 'b', [2], ['']]) expect((await parse(ids)).ok).toBe(false)
    }
  )

  it.each([200, 400, 413])('HTTP %i 的 fetch 和 XHR 都能读取上限与逐条回执', async (status) => {
    const data = { max_batch_size: 2, received: 1, accepted_ids: ['a'], rejected_ids: ['c'] }
    const body = JSON.stringify({ code: status, data })
    const expected =
      status === 200
        ? { ok: true, status, batchMax: 2, received: 1, acceptedIds: ['a'], rejectedIds: ['c'] }
        : { ok: false, status, batchMax: 2 }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { status })))
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        status = status
        responseText = body
        onload!: () => void
        open() {}
        setRequestHeader() {}
        send() {
          this.onload()
        }
      }
    )
    const deps = createBrowserTransportDeps(collectReceipt)
    const transport = new Transport('/collect', deps)
    expect(await transport.sendDetailed({})).toEqual(expected)
    delete deps.fetch
    expect(await transport.sendDetailed({})).toEqual(expected)
  })

  it('HTTP 413 提取 batchMax，fetch 与 XHR 降级路径行为一致', async () => {
    const res413 = new Response(
      JSON.stringify({ code: 413, data: { accepted: 0, received: 0, batchMax: 50 } }),
      { status: 413 }
    )
    expect(await collectReceipt(res413)).toEqual({ ok: false, status: 413, batchMax: 50 })
    expect(await collectReceipt(new Response('too large', { status: 413 }))).toEqual({
      ok: false,
      status: 413
    })

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    vi.stubGlobal(
      'XMLHttpRequest',
      class {
        status = 413
        responseText = '{"code":413,"data":{"batchMax":25}}'
        onload!: () => void
        open() {}
        setRequestHeader() {}
        send() {
          this.onload()
        }
      }
    )
    const transport = new Transport('/collect', createBrowserTransportDeps(collectReceipt))
    expect(await transport.sendDetailed({})).toEqual({ ok: false, status: 413, batchMax: 25 })
  })

  it.each(['too many events', '{"code":"BATCH_TOO_LARGE"}', '{"message":"payload too large"}'])(
    'HTTP 400 明确超限提示 %s 与普通参数错误区分',
    async (body) => {
      expect(await collectReceipt(new Response(body, { status: 400 }))).toEqual({
        ok: false,
        status: 400,
        oversized: true
      })
      expect(await collectReceipt(new Response('{}', { status: 400 }))).toEqual({
        ok: false,
        status: 400
      })
    }
  )

  it.each([
    [{ accepted: false }, 0],
    [{ accepted: 1 }, 1],
    [{ received: 2, accepted: 1 }, 1],
    [{ rejected: 1 }, 0]
  ] as const)('计数或否定回执 %j 不退回整批确认', async (data, received) => {
    expect(await collectReceipt(new Response(JSON.stringify(data)))).toMatchObject({
      ok: true,
      received
    })
  })

  it.each([
    '',
    '{',
    '<html>502</html>',
    '[]',
    '{"received":null}',
    '{"data":{"ok":false}}',
    '{"data":{"success":false}}',
    '{"received":1.5}',
    '{"received":-1}',
    '{"data":{"received":"2"}}',
    '{"data":[]}',
    '{"rejected_ids":[null]}',
    '{"rejectedIds":[],"rejected_ids":[]}',
    '{"received":0,"data":{"received":1}}',
    '{"code":500,"data":{"received":2}}',
    '{"acceptedIds":["a"],"accepted_ids":["b"],"received":1}'
  ])('非法或错误信封回执 %s 返回 ok=false 触发重试', async (body) => {
    expect((await collectReceipt(new Response(body))).ok).toBe(false)
  })

  it('204 整批确认；读体出错不降级 XHR 重发', async () => {
    expect(await collectReceipt(new Response(null, { status: 204 }))).toEqual({
      ok: true,
      status: 204
    })
    const res = new Response('unreadable')
    await res.text()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res))
    const xhr = vi.fn()
    const transport = new Transport('/collect', {
      ...createBrowserTransportDeps(collectReceipt),
      xhr
    })
    expect((await transport.sendDetailed({})).ok).toBe(false)
    expect(xhr).not.toHaveBeenCalled()
  })
})

describe('IndexedDB 应用隔离', () => {
  it.each(['optOut', 'destroy'] as const)(
    '真实适配器在 %s 后完成读取不触发发送或计时',
    async (end) => {
      vi.useFakeTimers()
      const rows = [
        {
          event: {
            event: 'old',
            event_id: 'evt-1',
            ts: 1_700_000_000_000,
            session_id: 'sess-1',
            distinct_id: 'a',
            user_id: null,
            props: {}
          }
        }
      ]
      const getAll = vi.fn(() => ({ result: rows }))
      const index = () => ({ getAll, getAllKeys: () => ({ result: [] }) })
      const read = { objectStore: () => ({ index }), oncomplete: () => {} }
      const db = {
        transaction: (_name: string, mode: string) => {
          if (mode === 'readonly') return read
          const write = { ...read }
          queueMicrotask(() => write.oncomplete())
          return write
        }
      }
      const request = { result: db, onsuccess: () => {} }
      vi.stubGlobal('indexedDB', { open: () => request })
      const { client, attempts } = createTestClient(
        { requireConsent: true },
        { queueStore: new IdbQueueStore() }
      )
      try {
        client.grantConsent()
        request.onsuccess()
        await vi.advanceTimersByTimeAsync(0)
        expect(getAll).toHaveBeenCalledOnce()
        const flush = client.flush()
        client[end]()
        read.oncomplete()
        await flush
        await vi.advanceTimersByTimeAsync(60_000)
        expect(attempts).toHaveLength(0)
        expect(client.queueSize).toBe(0)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        client.destroy()
        vi.useRealTimers()
      }
    }
  )

  function mockOpen() {
    const connections: ReturnType<typeof connection>[] = []
    function connection() {
      const db = {
        close: vi.fn(),
        onclose: () => {},
        onversionchange: () => {},
        transaction() {
          const index = () => ({ getAll: () => ({ result: [] }) })
          const tx = { objectStore: () => ({ index }), oncomplete: () => {} }
          queueMicrotask(() => tx.oncomplete())
          return tx
        }
      }
      return {
        result: db,
        onblocked: () => {},
        onsuccess: () => {},
        onerror: () => {},
        error: new Error('upgrade aborted')
      }
    }
    const open = vi.fn(() => {
      const req = connection()
      connections.push(req)
      return req
    })
    vi.stubGlobal('indexedDB', { open })
    return { queue: new IdbQueueStore(), open, connections }
  }

  it('升级 blocked 快速报错，旧连接释放后沿用原请求，不排队重复 open', async () => {
    const { queue, open, connections } = mockOpen()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pending = queue.load('a')
    connections[0].onblocked()
    await expect(pending).rejects.toThrow('升级受阻')
    await expect(queue.load('a')).rejects.toThrow('升级受阻')
    expect(warn).toHaveBeenCalledOnce()
    connections[0].onsuccess()
    expect(await queue.load('a')).toEqual([])
    expect(open).toHaveBeenCalledOnce()
  })

  it('阻塞后升级回滚，下一次操作可重新打开', async () => {
    const { queue, open, connections } = mockOpen()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const pending = queue.load('a')
    connections[0].onblocked()
    await expect(pending).rejects.toThrow('升级受阻')
    connections[0].onerror()
    const next = queue.load('a')
    connections[1].onsuccess()
    expect(await next).toEqual([])
    expect(open).toHaveBeenCalledTimes(2)
  })

  it('打开失败后重试，versionchange、异常 close 后重建，旧连接的回调不清掉新缓存', async () => {
    const { queue, open, connections } = mockOpen()
    const failed = queue.load('a')
    connections[0].onerror()
    await expect(failed).rejects.toThrow('upgrade aborted')
    const first = queue.load('a')
    connections[1].onsuccess()
    await first
    connections[1].result.onversionchange()
    expect(connections[1].result.close).toHaveBeenCalledOnce()
    const second = Promise.all([queue.load('a'), queue.load('b')])
    connections[2].onsuccess()
    await second
    connections[1].result.onclose()
    await queue.load('a')
    expect(open).toHaveBeenCalledTimes(3)
    connections[2].result.onclose()
    const third = queue.load('a')
    connections[3].onsuccess()
    await third
    expect(open).toHaveBeenCalledTimes(4)
  })

  function mockQueueDb() {
    // 仅模拟适配器实际调用的 IDB 接口。用建库传入的 keyPath 生成主键，检测覆盖。
    type Row = { app_key: string; event_id: string | string[]; event: TrackEvent
      seq?: number; scope?: string; generation?: number; unconfirmed?: boolean }
    const rows = new Map<string, Row>()
    let keyPath: (keyof Row)[]
    const byApp = (app: string) => [...rows.values()].filter((r) => r.app_key === app)
    const key = (r: Row) => keyPath.map((k) => r[k])
    const counters = new Map<string, number>()
    const serial = {
      get(app: string) {
        const req = { result: counters.get(app), onsuccess: () => {} }
        queueMicrotask(() => req.onsuccess())
        return req
      },
      put: (seq: number, app: string) => counters.set(app, seq)
    }
    const store = {
      indexNames: { contains: () => false },
      createIndex: vi.fn(),
      get(id: unknown) {
        const req = { result: rows.get(JSON.stringify(id)), onsuccess: () => {} }
        queueMicrotask(() => req.onsuccess())
        return req
      },
      put: (r: Row) => rows.set(JSON.stringify(key(r)), r),
      delete: (id: unknown) => rows.delete(JSON.stringify(id)),
      index: () => ({
        count(app: string) {
          const req = { result: byApp(app).length, onsuccess: () => {} }
          queueMicrotask(() => req.onsuccess())
          return req
        },
        getAll(app: string) {
          const req = { result: byApp(app).sort((a,b) => String(a.event_id).localeCompare(String(b.event_id))), onsuccess: () => {} }
          queueMicrotask(() => req.onsuccess())
          return req
        },
        getAllKeys(app: string) {
          const req = { result: byApp(app).map(key), onsuccess: () => {} }
          queueMicrotask(() => req.onsuccess())
          return req
        }
      })
    }
    const db = {
      objectStoreNames: { contains: () => false },
      createObjectStore(_name: string, opts?: { keyPath: (keyof Row)[] }) {
        if (opts) keyPath = opts.keyPath
        return store
      },
      transaction() {
        const tx = { objectStore: (name: string) => name === 'sequence' ? serial : store, oncomplete: () => {} }
        setTimeout(() => tx.oncomplete(), 0)
        return tx
      }
    }
    const open = vi.fn(() => {
      const req = { result: db, onupgradeneeded: () => {}, onsuccess: () => {} }
      queueMicrotask(() => {
        req.onupgradeneeded()
        req.onsuccess()
      })
      return req
    })
    vi.stubGlobal('indexedDB', { open })
    return { open, store, byApp }
  }

  it('同源同 event_id 可独立恢复、确认和清空', async () => {
    const { open, store, byApp } = mockQueueDb()
    const queue = new IdbQueueStore()
    const a: TrackEvent = {
      event_id: 'same',
      event: 'first',
      ts: 1,
      distinct_id: 'anon',
      session_id: 'sid',
      user_id: null,
      props: {}
    }
    const b = { ...a, event: 'second' }
    await queue.put('a', [a])
    await queue.put('b', [b])
    expect(open).toHaveBeenCalledWith('mst-track', 3)
    expect(store.createIndex).toHaveBeenCalledWith('by_seq', ['app_key', 'seq'], { unique: true })
    expect(await queue.load('a')).toEqual([a])
    expect(await queue.load('b')).toEqual([b])
    await queue.remove('a', ['same'])
    expect(await queue.load('a')).toEqual([])
    expect(await queue.load('b')).toEqual([b])
    await queue.put('a', [a])
    const newer = { ...a, event_id: 's1' }
    await queue.put('a', [newer])
    expect(await queue.load('a')).toEqual([a, newer])
    expect(byApp('a').map(r => r.seq)).toEqual([2, 3])
    await queue.remove('a', ['s1'])
    await queue.clear('b')
    expect(await queue.load('a')).toEqual([a])
    expect(await queue.load('b')).toEqual([])
  })

  const sample = (event_id: string, distinct_id = 'v1'): TrackEvent => ({
    event_id, event: 'v1', ts: Date.now(), distinct_id, session_id: 's1', user_id: null, props: {}
  })

  it.each(['live', 'cold'])('只写 optout 的 %s 撤回跨过已有代次，再授权与迟到通知均不恢复旧行', async mode => {
    const { byApp } = mockQueueDb()
    const win = new EventTarget()
    vi.stubGlobal('window', win)
    vi.stubGlobal('BroadcastChannel', undefined)
    const kv = new MemoryKeyValueStore()
    const key = 'mst:v1:revoked'
    const flag = 'mst:v1:optout'
    kv.setItem(key, '1')
    const mount = () => {
      const consent = browserConsent('mst:v1', kv)
      const queueStore = new IdbQueueStore(10, consent.generation, undefined, 'mst', kv)
      return { ...createTestClient({ appKey: 'v1' }, { kv, consent, queueStore }), queueStore }
    }
    let t = mount()
    await t.client.flush()
    await t.queueStore.put('v1', [sample('v1')])
    expect(byApp('v1')[0].generation).toBe(1)
    if (mode === 'cold') t.client.destroy()
    kv.setItem(flag, '1')
    const notify = () => win.dispatchEvent(Object.assign(new Event('storage'), { key: flag, newValue: '1' }))
    if (mode === 'cold') t = mount()
    else notify()
    expect(t.client.isEnabled()).toBe(false)
    t.client.optIn()
    await t.client.flush()
    expect(Number(kv.getItem(key))).toBeGreaterThan(1)
    expect(byApp('v1')).toHaveLength(0)
    expect(t.attempts).toHaveLength(0)
    await t.queueStore.put('v1', [sample('s1')])
    notify()
    expect(t.client.isEnabled()).toBe(true)
    expect((await t.queueStore.load('v1')).map(e => e.event_id)).toEqual(['s1'])
  })

  it.each(['mst', 's1'])('前缀 %s 撤回只删除自己的 v3 行和该应用未认领的旧行', async prefix => {
    const { open, store, byApp } = mockQueueDb()
    const kv = new MemoryKeyValueStore()
    const make = (scope: string) => new IdbQueueStore(1, () => 0, undefined, scope, kv)
    const a = make(prefix)
    const other = prefix === 'mst' ? 's1' : 'mst'
    const b = make(other)
    const event = sample('v1')
    await a.put('v1', [event])
    await b.put('v1', [{ ...event, event: 's1' }])
    expect(open).toHaveBeenCalledTimes(2)
    for (const n of [1, 2]) expect(open).toHaveBeenNthCalledWith(n, 'mst-track', 3)
    await a.markUnconfirmed('v1', ['v1'])
    expect(byApp('v1').filter(r => r.unconfirmed).map(r => r.scope)).toEqual([prefix])
    expect(await a.load('v1')).toEqual([event])
    await a.remove('v1', ['v1'])
    expect(await a.load('v1')).toHaveLength(0)
    await a.put('v1', [event])
    await a.put('v1', [sample('tok-a')])
    expect((await a.load('v1')).map(e => e.event_id)).toEqual(['tok-a'])
    for (const app_key of ['s1', 'v1']) store.put({ app_key, event_id: 's1', event: sample('s1') })
    expect(await b.load('v1')).toEqual([{ ...event, event: 's1' }])
    await a.clear('v1')
    expect(byApp('v1').map(r => r.scope)).toEqual([other])
    expect(byApp('s1')).toHaveLength(1)
    expect(await b.load('v1')).toEqual([{ ...event, event: 's1' }])
  })

  it('旧代次的标记、删除与清理均不能改变新授权的同 ID 行', async () => {
    const { byApp } = mockQueueDb()
    const old = new IdbQueueStore(10, () => 0)
    const fresh = new IdbQueueStore(10, () => 1)
    const row = sample('v1')
    await fresh.put('v1', [row])
    await old.markUnconfirmed('v1', ['v1'])
    expect(byApp('v1')[0].unconfirmed).toBeUndefined()
    await old.remove('v1', ['v1'])
    await old.clear('v1')
    expect(await old.load('v1')).toEqual([])
    expect(await fresh.load('v1')).toEqual([row])
  })

  it('v2 按持久身份认领一次，归属未知时默认前缀不接收，缺省代次按 0 确认', async () => {
    const { store, byApp } = mockQueueDb()
    const kv = new MemoryKeyValueStore()
    const primary = new IdbQueueStore(10, () => 0, undefined, 'mst', kv)
    const custom = new IdbQueueStore(10, () => 0, undefined, 's1', kv)
    await primary.load('v1')
    const event = sample('tok-a', 's1')
    store.put({ app_key: 'v1', event_id: event.event_id, event })
    kv.setItem('mst:v1:identity', JSON.stringify({ a: 'v1' }))
    expect(await primary.load('v1')).toEqual([])
    expect(await custom.load('v1')).toEqual([])
    kv.setItem('s1:v1:identity', JSON.stringify({ a: 's1' }))
    expect(await custom.load('v1')).toEqual([event])
    kv.setItem('mst:v1:identity', JSON.stringify({ a: 's1' }))
    expect(await primary.load('v1')).toEqual([])
    await custom.markUnconfirmed('v1', ['tok-a'])
    expect(byApp('v1')).toMatchObject([{ scope: 's1', unconfirmed: true }])
    await custom.remove('v1', ['tok-a'])
    expect(byApp('v1')).toEqual([])
  })
})

describe('浏览器存储与授权代次', () => {
  function browser() {
    const map = new Map<string, string>()
    const localStorage = {
      getItem: vi.fn((k: string) => map.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => { map.set(k, v) }),
      removeItem: vi.fn((k: string) => { map.delete(k) })
    }
    const win = Object.assign(new EventTarget(), { localStorage })
    vi.stubGlobal('window', win)
    return { win, map, localStorage }
  }

  it.each(['flag', 'both'])('撤回写入失败 %s，最后一个实例释放资源后重挂仍停用，明确授权后恢复', async mode => {
    const { win, localStorage, map } = browser()
    const close = vi.fn()
    vi.stubGlobal('BroadcastChannel', class { close = close })
    const remove = vi.spyOn(win, 'removeEventListener')
    const make = () => {
      const kv = createBrowserKv()
      return createTestClient({ appKey: 'v1' }, { kv, consent: browserConsent('mst:v1', kv) }).client
    }
    const first = make()
    localStorage.setItem.mockImplementation((key, value) => {
      if (mode === 'both' || key.endsWith(':optout')) throw new DOMException('v1', 'QuotaExceededError')
      map.set(key, value)
    })
    first.optOut()
    first.destroy()
    expect(close).toHaveBeenCalledOnce()
    expect(remove).toHaveBeenCalledWith('storage', expect.any(Function))
    localStorage.setItem.mockImplementation((k, v) => { map.set(k, v) })
    const second = make()
    expect(second.track('v1')).toBeNull()
    expect(second.isOptedOut()).toBe(true)
    second.optIn()
    expect(second.track('v1')).toBeTruthy()
    expect(Number(map.get('mst:v1:revoked'))).toBeGreaterThan(0)
    second.destroy()
    expect(make().isEnabled()).toBe(true)
  })

  it.each(['optout', 'revoked'])('要求同意的浏览器实例在授权前收到 %s 时零写入，显式撤回仍清理', async suffix => {
    const { win, map, localStorage } = browser()
    const open = vi.fn(() => { throw new Error('v1') })
    vi.stubGlobal('indexedDB', { open })
    vi.stubGlobal('BroadcastChannel', undefined)
    const client = createTracker({ appKey: 'v1', endpoint: 'https://api.example.test',
      plugins: [], fetchRemoteConfig: false, requireConsent: true })
    try {
      const key = 'mst:v1:' + suffix
      map.set(key, '1')
      win.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: '1' }))
      await client.flush()
      expect(client.isOptedOut()).toBe(true)
      expect(localStorage.setItem).not.toHaveBeenCalled()
      expect(localStorage.removeItem).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
      client.optOut()
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce())
      expect(localStorage.setItem).toHaveBeenCalledWith('mst:v1:pending', expect.any(String))
    } finally { client.destroy() }
  })

  it('只读存储中的拒绝标记有效，初始化不做写探测', async () => {
    const { map, localStorage } = browser()
    map.set('mst:app-1:optout', '1')
    const fail = () => { throw new DOMException('v1', 'QuotaExceededError') }
    localStorage.setItem.mockImplementation(fail)
    localStorage.removeItem.mockImplementation(fail)
    const kv = createBrowserKv()
    const t = createTestClient({ appKey: 'app-1' }, { kv })
    expect(t.client.isEnabled()).toBe(false)
    expect(t.client.track('v1')).toBeNull()
    await t.client.flush()
    expect(t.attempts).toHaveLength(0)
    expect(localStorage.setItem).not.toHaveBeenCalled()
    expect(localStorage.removeItem).not.toHaveBeenCalled()
    kv.setItem('s1', 'v1')
    expect(kv.getItem('s1')).toBe('v1')
    kv.removeItem('s1')
    localStorage.getItem.mockImplementation(fail)
    expect(kv.getItem('s1')).toBeNull()
    expect(kv.getItem('v1')).toBeNull()
  })

  it('同页撤回立即停用、清空并隔离其他应用；监听器在销毁后解绑', async () => {
    const { win, localStorage } = browser()
    const remove = vi.spyOn(win, 'removeEventListener')
    const make = (appKey: string) => {
      const kv = createBrowserKv()
      return createTestClient({ appKey, requireConsent: true }, {
        kv, consent: browserConsent('mst:' + appKey, kv)
      }).client
    }
    const a = make('app-1'), b = make('app-1'), c = make('s1')
    expect(localStorage.setItem).not.toHaveBeenCalled()
    expect(localStorage.removeItem).not.toHaveBeenCalled()
    for (const client of [a,b,c]) client.optIn()
    b.track('v1')
    const ctx = b.captureContext()
    a.optOut()
    expect(b.isOptedOut()).toBe(true)
    expect(b.queueSize).toBe(0)
    expect(c.isEnabled()).toBe(true)
    b.optIn()
    expect(b.isContextCurrent(ctx)).toBe(false)
    win.dispatchEvent(Object.assign(new Event('storage'), { key: 'mst:app-1:optout', newValue: '1' }))
    b.destroy()
    expect(remove).toHaveBeenCalledWith('storage', expect.any(Function))
  })

  it('广播与存储事件可单独撤回，旧代通知不撤回新授权', () => {
    const { win } = browser()
    const close = vi.fn()
    let channel!: { onmessage: (event: { data: number }) => void }
    vi.stubGlobal('BroadcastChannel', class {
      close = close
      onmessage = () => {}
      constructor() { channel = this }
    })
    const kv = createBrowserKv()
    const { client } = createTestClient({ appKey: 'app-1' }, { kv, consent: browserConsent('mst:app-1', kv) })
    win.dispatchEvent(Object.assign(new Event('storage'), { key: 'mst:app-1:optout', newValue: '1' }))
    expect(client.isEnabled()).toBe(false)
    client.optIn()
    channel.onmessage({ data: 2 })
    expect(client.isEnabled()).toBe(false)
    client.optIn()
    channel.onmessage({ data: 2 })
    expect(client.isEnabled()).toBe(true)
    client.destroy()
    expect(close).toHaveBeenCalledOnce()
  })

  it.each(['storage', 'read'])('另一实例通过 %s 获知旧撤回时，新授权仍有效', (mode) => {
    const { win, map } = browser()
    const make = () => {
      const kv = createBrowserKv()
      return createTestClient({ appKey: 'app-1', requireConsent: true }, {
        kv, consent: browserConsent('mst:app-1', kv)
      }).client
    }
    const a = make(), b = make()
    a.optIn()
    b.optIn()
    const key = 'mst:app-1:revoked'
    map.set(key, '1')
    map.set('mst:app-1:optout', '1')
    a.optIn()
    if (mode === 'storage') win.dispatchEvent(Object.assign(new Event(mode), { key, newValue: '1' }))
    expect(b.isEnabled()).toBe(false)
    expect(a.isEnabled()).toBe(true)
    expect(a.track('v1')).toBeTruthy()
  })

  it('在浏览器锁内完成会话轮换，异步回执等待事件入队', async () => {
    const request = vi.fn(async (_key, _opts, run) => run())
    vi.stubGlobal('navigator', { locks: { request } })
    const { client, sent } = createTestClient({}, { withSessionLock: browserSessionLock('s1') })
    expect(await client.trackWithReceipt('v1')).toBe(true)
    expect(request).toHaveBeenCalledOnce()
    await client.flush()
    expect(sent.flatMap(({payload}) => payload.events.map(e => e.event))).toEqual(['$session_start', 'v1'])
  })
})

it('浏览器入口共用卸载预算，同页撤回取消另一实例在途请求', async () => {
  const localStorage = new Map<string,string>()
  const win = Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (k: string) => localStorage.get(k) ?? null,
      setItem: (k: string, v: string) => localStorage.set(k, v),
      removeItem: (k: string) => localStorage.delete(k)
    },
    location: { search: '', pathname: 's1' }
  })
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    referrer: '', visibilityState: 'visible'
  }))
  vi.stubGlobal('indexedDB', undefined)
  let signal: AbortSignal | undefined
  vi.stubGlobal('fetch', vi.fn((_url, init) => {
    signal = init.signal
    return new Promise<never>(() => {})
  }))
  const options = {
    appKey: 'app-1', endpoint: 'https://api.example.test', plugins: [], fetchRemoteConfig: false
  }
  const a = createTracker(options)
  const b = createTracker(options)
  try {
    await b.flush()
    expect(reserveUnloadBytes('界')).toBe(true)
    expect(unloadBudget.remaining).toBe(65533)
    expect(reserveUnloadBytes('v1'.repeat(32768))).toBe(false)
    win.dispatchEvent(new Event('pageshow'))
    expect(unloadBudget.remaining).toBe(65536)
    await b.flush()
    b.track('v1')
    const sending = b.flush()
    // 有 Web Locks 时首次建会话是异步的，等 fetch 启动再撤回。
    await vi.waitFor(() => expect(signal?.aborted).toBe(false))
    a.optOut()
    expect(signal?.aborted).toBe(true)
    expect(await sending).toBe(false)
    expect(b.queueSize).toBe(0)
    expect(b.isEnabled()).toBe(false)
  } finally {
    a.destroy()
    b.destroy()
    unloadBudget.remaining = 65536
  }
})

describe('多实例生命周期边界', () => {
  it('活跃会话同步发送 pageleave，超时后两页持锁只轮换一次', async () => {
    let tail = Promise.resolve()
    const request = vi.fn((_name: string, _opts: unknown, run: () => void) => {
      tail = tail.then(run)
      return tail
    })
    vi.stubGlobal('navigator', { locks: { request } })
    const kv = new MemoryKeyValueStore()
    const events: TrackEvent[] = []
    const record = (body: string) => events.push(...JSON.parse(body).events)
    const beacon = vi.fn((_url: string, body: string) => { record(body); return true })
    const transport = new Transport('https://api.example.test', {
      beacon,
      fetch: async (_, { body }) => {
        record(String(body))
        return { ok: true, status: 204 }
      }
    })
    const tab = () => createTestClient({ sessionTimeout: 10 }, {
      kv, transport, withSessionLock: browserSessionLock('s1')
    })
    const a = tab(), b = tab()
    const first = a.client.getSessionId()
    await Promise.all([a.client.flush(), b.client.flush()])
    events.length = 0
    expect(b.client.track('$pageleave')).toBeTruthy()
    expect(b.client.queueSize).toBe(1)
    const flush = b.client.flushBeacon()
    expect(beacon).toHaveBeenCalledOnce()
    expect(request).not.toHaveBeenCalled()
    expect(events[0]).toMatchObject({ event: '$pageleave', session_id: first })
    await flush
    events.length = 0
    a.clock.advance(11)
    b.clock.advance(11)
    expect(await Promise.all([a.client.trackWithReceipt('s1'), b.client.trackWithReceipt('v1')]))
      .toEqual([true, true])
    expect(request).toHaveBeenCalledTimes(2)
    await Promise.all([a.client.flush(), b.client.flush()])
    expect(events.filter(e => e.event === '$session_end')).toHaveLength(1)
    expect(events.filter(e => e.event === '$session_start')).toHaveLength(1)
    expect(new Set(events.filter(e => e.event !== '$session_end').map(e => e.session_id)).size).toBe(1)
    expect(a.client.peekSessionId()).not.toBe(first)
    expect(b.client.peekSessionId()).toBe(a.client.peekSessionId())
  })

  it('跨页连续撤回遇到在途写入，旧代和中间代都不能恢复', async () => {
    const win = new EventTarget()
    vi.stubGlobal('window', win)
    vi.stubGlobal('BroadcastChannel', undefined)
    const kv = new MemoryKeyValueStore()
    const store = new MemoryQueueStore()
    const put = store.put.bind(store)
    let finish!: () => void
    let entered!: () => void
    const started = new Promise<void>(done => { entered = done })
    vi.spyOn(store, 'put').mockImplementationOnce(async (key, rows) => {
      entered()
      await new Promise<void>(done => { finish = done })
      await put(key, rows)
    })
    const clear = vi.spyOn(store, 'clear')
    const { client, attempts } = createTestClient({ appKey: 'app-1' }, {
      kv, queueStore: store, consent: browserConsent('mst:app-1', kv)
    })
    const revoke = (generation: string) => {
      kv.setItem('mst:app-1:revoked', generation)
      win.dispatchEvent(Object.assign(new Event('storage'), {
        key: 'mst:app-1:revoked', newValue: generation
      }))
    }
    await client.flush()
    client.track('v1')
    await started
    revoke('1')
    client.optIn()
    client.track('s1')
    revoke('2')
    expect(client.isOptedOut()).toBe(true)
    expect(client.queueSize).toBe(0)
    expect(clear).not.toHaveBeenCalled()
    finish()
    client.optIn()
    await client.flush()
    expect(clear).toHaveBeenCalledTimes(2)
    expect(await store.load('app-1')).toEqual([])
    expect(attempts).toHaveLength(0)
  })

  it.each([false, true])('v2 升级保留历史顺序并在裁剪前按序号排序，已建索引=%s', async (exists) => {
    const event = (event_id: string, ts: number) => ({
      event_id, event: 'v1', ts, session_id: 's1', distinct_id: 's1', user_id: null, props: {}
    })
    const now = 1_700_000_000_000
    const rows = [
      { event: event('app-1', now), seq: 2 },
      { event: event('s1', now - 1) },
      { event: event('tok-a', now - 2) },
      { event: event('v1', now), seq: 1 }
    ]
    const store = {
      indexNames: { contains: (key: string) => key === 'by_seq' && exists },
      createIndex: vi.fn(), delete: vi.fn(), put: vi.fn(),
      index: () => ({ getAll() {
        const req = { result: rows, onsuccess: () => {} }
        queueMicrotask(() => req.onsuccess())
        return req
      } })
    }
    const db = {
      objectStoreNames: { contains: (key: string) => key === 'queue_v2' || key === 'sequence' && exists },
      createObjectStore: vi.fn(),
      transaction() {
        const tx = { objectStore: () => store, oncomplete: () => {} }
        queueMicrotask(() => tx.oncomplete())
        return tx
      }
    }
    const open = vi.fn(() => {
      const req = { result: db, transaction: { objectStore: () => store },
        onupgradeneeded: () => {}, onsuccess: () => {} }
      queueMicrotask(() => { req.onupgradeneeded(); req.onsuccess() })
      return req
    })
    vi.stubGlobal('indexedDB', { open })
    const kv = new MemoryKeyValueStore()
    kv.setItem('mst:app-1:identity', JSON.stringify({ a: 's1' }))
    const queueStore = new IdbQueueStore(10, () => 0, undefined, 'mst', kv)
    expect((await queueStore.load('app-1')).map(e => e.event_id)).toEqual(['tok-a','s1','v1','app-1'])
    expect(open).toHaveBeenCalledWith('mst-track', 3)
    expect(store.createIndex).toHaveBeenCalledTimes(exists ? 0 : 1)
    expect(db.createObjectStore).toHaveBeenCalledTimes(exists ? 0 : 1)
    const t = createTestClient({ appKey: 'app-1', queueCapacity: 2 }, { queueStore })
    await t.client.flush()
    expect(t.sent.flatMap(send => send.payload.events)).toEqual([rows[3].event, rows[0].event])
  })
})
