import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectReceipt, createBrowserTransportDeps, IdbQueueStore } from '../src/adapters'
import { Transport } from '../src/core/transport'
import type { TrackEvent } from '../src/types'

afterEach(() => vi.unstubAllGlobals())

describe('collect 回执（OTLP PartialSuccess + 413 拆批 + 逐条 ID）', () => {
  it.each([
    { accepted: 0, received: 0, rejected: 2 },
    { accepted: 2, received: 2, rejected: 1 },
    { accepted: true, received: 50 },
    { accepted: null, received: 50 },
    {}
  ] as const)(
    'HTTP 200 合法信封 %j 按 OTLP 语义整批终态确认，不因 accepted=0 重试',
    async (data) => {
      const body = JSON.stringify({ code: 200, data })
      expect(await collectReceipt(new Response(body))).toEqual({ ok: true, status: 200 })
      expect(
        await collectReceipt({ status: 200, responseText: JSON.stringify(data) } as XMLHttpRequest)
      ).toEqual({ ok: true, status: 200 })
    }
  )

  it.each(['accepted_ids', 'acceptedIds'])(
    '显式携带 %s 时逐条确认，损坏列表按失败重试',
    async (field) => {
      const parse = (ids: unknown) =>
        collectReceipt(new Response(JSON.stringify({ received: 1, [field]: ids })))
      expect(await parse(['b'])).toEqual({ ok: true, status: 200, acceptedIds: ['b'] })
      for (const ids of [null, 'b', [2], ['']]) expect((await parse(ids)).ok).toBe(false)
    }
  )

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

  it.each([
    '',
    '{',
    '<html>502</html>',
    '[]',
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

  it('同源同 event_id 可独立恢复、确认和清空', async () => {
    // 仅模拟适配器实际调用的 IDB 接口。用建库传入的 keyPath 生成主键，检测覆盖。
    type Row = { app_key: string; event_id: string; event: TrackEvent }
    const rows = new Map<string, Row>()
    let keyPath: (keyof Row)[]
    const byApp = (app: string) => [...rows.values()].filter((r) => r.app_key === app)
    const key = (r: Row) => keyPath.map((k) => r[k])
    const store = {
      createIndex: vi.fn(),
      put: (r: Row) => rows.set(JSON.stringify(key(r)), r),
      delete: (id: unknown) => rows.delete(JSON.stringify(id)),
      index: () => ({
        getAll: (app: string) => ({ result: byApp(app) }),
        getAllKeys(app: string) {
          const req = { result: byApp(app).map(key), onsuccess: () => {} }
          queueMicrotask(() => req.onsuccess())
          return req
        }
      })
    }
    const db = {
      objectStoreNames: { contains: () => false },
      createObjectStore(_name: string, opts: { keyPath: (keyof Row)[] }) {
        keyPath = opts.keyPath
        return store
      },
      transaction() {
        const tx = { objectStore: () => store, oncomplete: () => {} }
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
    expect(open).toHaveBeenCalledWith('mst-track', 2)
    expect(await queue.load('a')).toEqual([a])
    expect(await queue.load('b')).toEqual([b])
    await queue.remove('a', ['same'])
    expect(await queue.load('a')).toEqual([])
    expect(await queue.load('b')).toEqual([b])
    await queue.put('a', [a])
    await queue.clear('b')
    expect(await queue.load('a')).toEqual([a])
    expect(await queue.load('b')).toEqual([])
  })
})
