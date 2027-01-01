import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryKeyValueStore, MemoryQueueStore } from '../src/core/storage'
import { Transport } from '../src/core/transport'
import type { TrackEvent } from '../src/types'
import { allEvents, createTestClient, destroyAllClients, type SendRecord } from './helpers'

afterEach(() => {
  destroyAllClients()
  vi.useRealTimers()
})

it('异步钩子占位达到上限后拒绝，超时回执失败并释放下一条的名额', async () => {
  vi.useFakeTimers()
  const beforeSend = vi.fn(async (e: TrackEvent) => {
    if (e.event === 's1') return new Promise<never>(() => {})
    return e
  })
  const { client, sent } = createTestClient({
    beforeSend, maxPendingBeforeSend: 1, beforeSendTimeoutMs: 10, beforeSendOnError: 'keep'
  })
  const pending = client.trackWithReceipt('s1')
  expect(await client.trackWithReceipt('v1')).toBe(false)
  expect(beforeSend).toHaveBeenCalledOnce()
  const flushing = client.flush()
  await vi.advanceTimersByTimeAsync(10)
  expect(await pending).toBe(false)
  expect(await flushing).toBe(true)
  expect(await client.trackWithReceipt('v1')).toBe(true)
  await client.flush()
  expect(allEvents(sent).map(e => e.event)).toEqual(['$session_start', 'v1'])
})

it.each(['sync', 'throw', 'resolve', 'reject'])('同步重入不能绕过 beforeSend 上限，%s 后归还名额', async mode => {
  let nested: string | null | undefined
  const { client } = createTestClient({
    maxPendingBeforeSend: 1, beforeSendOnError: 'drop',
    beforeSend(event) {
      if (event.event !== 'v1') return event
      nested = client.track('s1')
      if (mode === 'throw') throw new Error('v1')
      if (mode === 'reject') return Promise.reject(new Error('v1'))
      return mode === 'resolve' ? Promise.resolve(event) : event
    }
  })
  const accepted = client.trackWithReceipt('v1')
  expect(nested).toBeNull()
  const sync = mode === 'sync' || mode === 'throw'
  expect(!!client.track('tok-a')).toBe(sync)
  expect(await accepted).toBe(mode === 'sync' || mode === 'resolve')
  expect(await client.trackWithReceipt('s1')).toBe(true)
})

it('异步钩子跨过最大队龄后不给入队回执，正常事件仍入队', async () => {
  const { client, clock, store } = createTestClient({ queueMaxAge: 1, beforeSend: async e => e })
  const put = vi.spyOn(store, 'put')
  const late = client.trackWithReceipt('s1')
  clock.advance(2)
  expect(await late).toBe(false)
  expect(await client.trackWithReceipt('v1')).toBe(true)
  await client.flush()
  expect(put.mock.calls.flatMap(([, rows]) => rows.map(r => r.event))).not.toContain('s1')
})

describe('采集边界与会话', () => {
  it('顶层 toJSON 访问器在展开属性时抛错也只丢弃本条', async () => {
    const { client, sent, attempts } = createTestClient()
    const log = vi.spyOn(client, 'log')
    client.track('a')
    expect(client.track('bad', { get toJSON() { throw new Error('v1') } })).toBeNull()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('serialization'))
    client.track('b')
    expect(await client.flush()).toBe(true)
    expect(attempts).toHaveLength(1)
    expect(allEvents(sent).map((e) => e.event)).toEqual(['$session_start', 'a', 'b'])
  })

  it('授权前零写入，首次访问与超时后的访问各只产生一次会话起始', async () => {
    const kv = new MemoryKeyValueStore()
    const set = vi.spyOn(kv, 'setItem')
    const remove = vi.spyOn(kv, 'removeItem')
    const { client, clock, sent } = createTestClient({ requireConsent: true, sessionTimeout: 10 }, { kv })
    expect(client.getSessionId()).toBe('')
    expect(client.peekSessionId()).toBeNull()
    expect(client.track('skip')).toBeNull()
    client.reset()
    expect(set).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    client.optIn()
    const first = client.getSessionId()
    client.track('a')
    clock.advance(11)
    const second = client.getSessionId()
    client.track('b')
    await client.flush()
    expect(first).toBeTruthy()
    expect(second).not.toBe(first)
    expect(allEvents(sent).map((e) => [e.event, e.session_id])).toEqual([
      ['$session_start', first], ['a', first], ['$session_end', first],
      ['$session_start', second], ['b', second]
    ])
  })

  it('beforeSend 引入的坏值只丢弃本条，后续事件仍可正常发送', async () => {
    const t = createTestClient({
      beforeSend: (e) => e.event === 'bad' ? { ...e, props: { n: BigInt(1) } } : e
    })
    t.client.track('a')
    expect(t.client.track('bad')).toBeNull()
    t.client.track('b')
    expect(await t.client.flush()).toBe(true)
    expect(allEvents(t.sent).map((e) => e.event)).toEqual(['$session_start', 'a', 'b'])
  })

  it('首次取会话和超时轮换各只发一次生命周期事件，peek 不续期', async () => {
    const { client, clock, sent } = createTestClient({ sessionTimeout: 10 })
    expect(client.peekSessionId()).toBeNull()
    const a = client.getSessionId()
    clock.advance(5)
    expect(client.getSessionId()).toBe(a)
    clock.advance(9)
    expect(client.peekSessionId()).toBe(a)
    clock.advance(2)
    const b = client.getSessionId()
    expect(b).not.toBe(a)
    client.track('v1')
    await client.flush()
    expect(allEvents(sent).map((e) => [e.event, e.session_id])).toEqual([
      ['$session_start', a], ['$session_end', a], ['$session_start', b], ['v1', b]
    ])
    expect(allEvents(sent)[1].props.duration_ms).toBe(5)
  })

  it('会话监听器同步打点时起始事件已入队', async () => {
    const { client, sent } = createTestClient()
    client.onSessionChange(() => client.track('v1'))
    client.getSessionId()
    await client.flush()
    expect(allEvents(sent).map((e) => e.event)).toEqual(['$session_start', 'v1'])
  })

  it('撤回后登出立即清空内存身份，重新同意后持久化并轮换会话', () => {
    const { client, kv } = createTestClient()
    client.identify('v1')
    const previous = client.getSessionId()
    client.optOut()
    const set = vi.spyOn(kv, 'setItem')
    const remove = vi.spyOn(kv, 'removeItem')
    client.reset()
    expect(client.getUserId()).toBeNull()
    expect(set).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    client.optIn()
    expect(client.getSessionId()).not.toBe(previous)
    expect(createTestClient({}, { kv }).client.getUserId()).toBeNull()
  })

  it.each(['consent', 'optOut', 'disabled', 'destroy'])('%s 下访问会话和重置不写 KV', (mode) => {
    const kv = new MemoryKeyValueStore()
    const set = vi.spyOn(kv, 'setItem')
    const remove = vi.spyOn(kv, 'removeItem')
    const { client } = createTestClient({
      requireConsent: mode === 'consent', enabled: mode !== 'disabled'
    }, { kv })
    if (mode === 'optOut' || mode === 'destroy') {
      client.getSessionId()
      client[mode]()
      set.mockClear()
      remove.mockClear()
    }
    expect(client.getSessionId()).toBe('')
    expect(client.peekSessionId()).toBeNull()
    client.identify('v1')
    client.track('a')
    client.reset()
    expect(set).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    if (mode === 'consent') {
      client.grantConsent()
      expect(client.getSessionId()).toBeTruthy()
      expect(set).toHaveBeenCalled()
    }
  })

  it.each(['reset', 'optOut'] as const)('%s 清掉进行中的计时', async (action) => {
    const { client, clock, sent } = createTestClient()
    client.timeEvent('v1')
    clock.advance(15)
    client[action]()
    if (action === 'optOut') client.optIn()
    client.track('v1')
    await client.flush()
    expect(allEvents(sent).find((e) => e.event === 'v1')!.props).not.toHaveProperty('duration_ms')
  })

  it.each([/v1/g, /v1/y])('忽略规则 %s 连续匹配且保留调用方 lastIndex', (pattern) => {
    pattern.lastIndex = 1
    const { client } = createTestClient({ ignoreErrors: [pattern] })
    expect(client.isIgnoredError(null, 'v1')).toBe(true)
    expect(client.isIgnoredError(null, 'v1')).toBe(true)
    expect(pattern.lastIndex).toBe(1)
  })
})

describe('生命周期、身份与入队回执', () => {
  it('采样和授权拒绝返回 false，跨代回调丢弃', async () => {
    const skipped = createTestClient({ sampleRate: 0 })
    expect(await skipped.client.trackWithReceipt('v1')).toBe(false)
    const { client } = createTestClient({ requireConsent: true })
    expect(await client.trackWithReceipt('v1')).toBe(false)
    client.optIn()
    const empty = client.captureContext()
    expect(empty.sessionId).toBeNull()
    expect(await client.trackWithReceipt('v1')).toBe(true)
    const original = client.captureContext()
    expect(client.isContextCurrent(original)).toBe(true)
    client.identify('s1')
    expect(client.isContextCurrent(original)).toBe(false)
    const loggedIn = client.captureContext()
    client.reset()
    client.identify('v1')
    expect(client.isContextCurrent(loggedIn)).toBe(false)
    expect(client.isLifecycleCurrent(loggedIn.lifecycleGen)).toBe(true)
    client.optOut()
    client.optIn()
    expect(client.isLifecycleCurrent(loggedIn.lifecycleGen)).toBe(false)
    const active = client.captureContext()
    client.destroy()
    expect(client.isLifecycleCurrent(active.lifecycleGen)).toBe(false)
  })

  it('超量与超时都丢弃，即使设置 keep，迟到的结果也不再入队', async () => {
    vi.useFakeTimers()
    let release!: (value: undefined) => void
    const beforeSend = vi.fn(() => new Promise<undefined>((done) => { release = done }))
    const t = createTestClient({ beforeSend, beforeSendOnError: 'keep', maxPendingBeforeSend: 1, beforeSendTimeoutMs: 20 })
    const first = t.client.trackWithReceipt('v1')
    expect(await t.client.trackWithReceipt('s1')).toBe(false)
    expect(beforeSend).toHaveBeenCalledOnce()
    const flush = t.client.flush()
    await vi.advanceTimersByTimeAsync(20)
    expect(await first).toBe(false)
    expect(await flush).toBe(true)
    release(undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(allEvents(t.sent).map(e => e.event)).toEqual(['$session_start'])
    expect(t.client.queueSize).toBe(0)
  })

  it('异步回执以最终钩子决定为准，撤回立即结束等待', async () => {
    const t = createTestClient({ beforeSend: async (event) => {
      if (event.event === 'v1') return null
      if (event.event === 's1') return event
      return new Promise<never>(() => {})
    } })
    expect(await t.client.trackWithReceipt('v1')).toBe(false)
    expect(await t.client.trackWithReceipt('s1')).toBe(true)
    const waiting = t.client.trackWithReceipt('tok-a')
    t.client.optOut()
    expect(await waiting).toBe(false)
  })

  it('存储、上下文、插件与监听器异常相互隔离', async () => {
    const fail = () => { throw new Error('v1') }
    const { client } = createTestClient({ plugins: [{name: 's1', setup: () => fail}] }, {
      contextProvider: fail, kv: { getItem: fail, setItem: fail, removeItem: fail }
    })
    const session = vi.fn()
    client.onSessionChange(fail)
    client.onSessionChange(session)
    client.onRouteChange(fail)
    client.onError(fail)
    client.setRoutePathProvider(fail)
    expect(client.track('v1')).toBeTruthy()
    expect(session).toHaveBeenCalledOnce()
    expect(await client.trackWithReceipt('$error')).toBe(true)
    expect(() => client.notifyRouteChange({ url_path: 's1' })).not.toThrow()
    expect(() => client.reset()).not.toThrow()
    expect(() => client.destroy()).not.toThrow()
  })

  it('清空失败后重启，恢复前重试清空，旧记录不会补发', async () => {
    const kv = new MemoryKeyValueStore()
    const queueStore = new MemoryQueueStore()
    const first = createTestClient({ appKey: 'app-1' }, { kv, queueStore })
    await first.client.flush()
    first.state.fail = true
    first.client.track('v1')
    await first.client.flush()
    const clear = vi.spyOn(queueStore, 'clear').mockRejectedValueOnce(new Error('v1'))
    first.client.optOut()
    first.client.destroy()
    await vi.waitFor(() => expect(clear).toHaveBeenCalledOnce())
    expect(kv.getItem('mst:app-1:pending')).toBeTruthy()
    const next = createTestClient({ appKey: 'app-1' }, { kv, queueStore })
    next.client.optIn()
    await next.client.flush()
    expect(clear).toHaveBeenCalledTimes(2)
    expect(kv.getItem('mst:app-1:pending')).toBeNull()
    expect(next.attempts).toHaveLength(0)
    expect(await queueStore.load('app-1')).toEqual([])
  })
})

describe('撤回同意时作废在途操作', () => {
  it.each(['optOut', 'destroy'] as const)('%s 作废未完成的恢复、冲刷与定时器', async (end) => {
    vi.useFakeTimers()
    const store = new MemoryQueueStore()
    let release!: (events: TrackEvent[]) => void
    vi.spyOn(store, 'load').mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r
        })
    )
    const { client, clock, attempts } = createTestClient(
      { requireConsent: true },
      { queueStore: store }
    )
    client.grantConsent()
    const flushing = client.flush()
    client[end]()
    expect(vi.getTimerCount()).toBe(0)
    release([
      {
        event: 'old',
        event_id: 'evt-1',
        ts: clock.now(),
        session_id: 'sess-1',
        distinct_id: 'a',
        user_id: null,
        props: {}
      }
    ])
    await flushing
    await client.flushBeacon()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(client.queueSize).toBe(0)
    expect(attempts).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('第二次恢复先完成，迟到的旧副本不得复活或触发重试', async () => {
    vi.useFakeTimers()
    const store = new MemoryQueueStore()
    const releases: Array<(events: TrackEvent[]) => void> = []
    vi.spyOn(store, 'load').mockImplementation(() => new Promise((r) => releases.push(r)))
    const { client, clock, sent } = createTestClient(
      { requireConsent: true },
      { queueStore: store }
    )
    const event = {
      event: 'new',
      event_id: 'evt-1',
      ts: clock.now(),
      session_id: 'sess-1',
      distinct_id: 'a',
      user_id: null,
      props: {}
    }
    client.grantConsent()
    const first = client.flush()
    client.optOut()
    client.grantConsent()
    await vi.advanceTimersByTimeAsync(0)
    releases[1]([event])
    await client.flush()
    releases[0]([{ ...event, event: 'old' }])
    await first
    await vi.advanceTimersByTimeAsync(60_000)
    expect(allEvents(sent)).toEqual([event])
    expect(vi.getTimerCount()).toBe(1)
    client.destroy()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['optOut', 'destroy', 'regrant'] as const)('异步 beforeSend 跨 %s 失效', async (end) => {
    vi.useFakeTimers()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const { client, sent, store } = createTestClient({
      requireConsent: true,
      beforeSend: async (e) => {
        await gate
        return { ...e, event_id: 'x', props: { k: 'v1' } }
      }
    })
    const error = vi.fn()
    client.onError(error)
    client.grantConsent()
    client.getSessionId()
    await client.flush()
    client.track('$error', { k: 'v2' })
    expect(client.queueSize).toBe(0)
    const first = client.flush()
    if (end === 'destroy') client.destroy()
    else client.optOut()
    if (end === 'regrant') {
      client.grantConsent()
      client.track('new', {}, { eventId: 'evt-1' })
    }
    const second = client.flush()
    release()
    await Promise.all([first, second])
    expect(error).not.toHaveBeenCalled()
    const events = allEvents(sent).slice(1)
    expect(events).toHaveLength(end === 'regrant' ? 1 : 0)
    if (end === 'regrant') {
      expect(events[0]).toMatchObject({ event: 'new', event_id: 'evt-1', props: { k: 'v1' } })
    }
    expect(await store.load('test-app')).toEqual([])
    client.destroy()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['keep', 'drop'] as const)(
    '异步 beforeSend 拒绝时遵守 %s，未决事件不提前发送',
    async (policy) => {
      let reject!: (err: Error) => void
      const promise = new Promise<never>((_, fail) => {
        reject = fail
      })
      const { client, sent } = createTestClient({
        beforeSend: () => promise,
        beforeSendOnError: policy
      })
      client.track('evt-1')
      await client.flushBeacon()
      expect(allEvents(sent).map((e) => e.event)).toEqual(['$session_start'])
      const pending = client.flush()
      reject(new Error('v1'))
      await pending
      expect(
        allEvents(sent)
          .slice(1)
          .map((e) => e.event)
      ).toEqual(policy === 'keep' ? ['evt-1'] : [])
    }
  )

  it('同步钩子内撤回再授权也不能将原事件带入新队列', async () => {
    const { client, sent } = createTestClient({
      beforeSend: (e) => {
        client.optOut()
        client.grantConsent()
        return e
      }
    })
    expect(client.track('old')).toBeNull()
    await client.flush()
    expect(allEvents(sent)).toEqual([])
  })

  it('插件启动时同步撤回，立即清理当前插件并停止后续挂载', () => {
    vi.useFakeTimers()
    const teardown = vi.fn()
    const setup = vi.fn()
    const { client } = createTestClient({
      plugins: [
        {
          name: 'a',
          setup: ({ client }) => {
            client.optOut()
            return teardown
          }
        },
        { name: 'b', setup }
      ]
    })
    expect(teardown).toHaveBeenCalledOnce()
    expect(setup).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    client.destroy()
  })

  it.each(['destroy', 'optOut'] as const)('%s 释放等待未决钩子的 flush', async (end) => {
    vi.useFakeTimers()
    const { client, attempts } = createTestClient({
      beforeSend: () => new Promise<never>(() => {})
    })
    client.track('evt-1')
    const waiting = client.flush()
    client[end]()
    expect(await waiting).toBe(false)
    expect(client.queueSize).toBe(0)
    expect(attempts).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('压缩超时后迟到结果不得发送，销毁取消唯一的重试', async () => {
    vi.useFakeTimers()
    let finish!: (value: ArrayBuffer) => void
    const fetch = vi.fn()
    const xhr = vi.fn()
    const gzip = vi.fn(
      () =>
        new Promise<ArrayBuffer>((r) => {
          finish = r
        })
    )
    const transport = new Transport('/collect', { gzip, fetch, xhr })
    const { client } = createTestClient({ requestTimeout: 25 }, { transport })
    client.track('evt-1', { k: 'a'.repeat(1024) })
    const waiting = client.flush()
    await vi.advanceTimersByTimeAsync(25)
    expect(gzip).toHaveBeenCalledOnce()
    expect(await waiting).toBe(false)
    expect(vi.getTimerCount()).toBe(2)
    finish(new ArrayBuffer(1))
    await vi.advanceTimersByTimeAsync(0)
    expect(fetch).not.toHaveBeenCalled()
    expect(xhr).not.toHaveBeenCalled()
    client.destroy()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('普通请求在途且 beacon 拒绝入队，不启动重复 fetch 或第二个重试', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const pending = new Promise<void>((r) => {
      finish = r
    })
    const fetch = vi.fn(async () => {
      await pending
      return { ok: false, status: 429 }
    })
    const beacon = vi.fn(() => false)
    const transport = new Transport('/collect', { fetch, beacon })
    const { client } = createTestClient({}, { transport })
    await client.flush()
    client.track('evt-1')
    const normal = client.flush()
    expect(await client.flushBeacon()).toBe(false)
    expect(fetch).toHaveBeenCalledOnce()
    expect(beacon).toHaveBeenCalledOnce()
    finish()
    expect(await normal).toBe(false)
    expect(client.queueSize).toBe(2)
    expect(vi.getTimerCount()).toBe(2)
    client.destroy()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('旧确认的 remove 在途时撤回再授权，不会删除同 ID 的新副本', async () => {
    vi.useFakeTimers()
    const store = new MemoryQueueStore()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const remove = store.remove.bind(store)
    vi.spyOn(store, 'remove').mockImplementationOnce(async (key, ids) => {
      await gate
      await remove(key, ids)
    })
    const t = createTestClient({ requireConsent: true }, { queueStore: store })
    t.client.grantConsent()
    t.client.getSessionId()
    t.client.track('old', {}, { eventId: 'shared' })
    const first = t.client.flush()
    await vi.advanceTimersByTimeAsync(0)
    expect(store.remove).toHaveBeenCalledOnce()
    t.client.optOut()
    t.client.grantConsent()
    t.state.fail = true
    t.client.track('new', {}, { eventId: 'shared' })
    await vi.advanceTimersByTimeAsync(0)
    expect((await store.load('test-app')).map((e) => e.event)).toEqual(['$session_start', 'old'])
    release()
    expect(await first).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect((await store.load('test-app')).map((e) => e.event)).toEqual(['new'])
    expect(t.client.queueSize).toBe(1)
  })

  it('已安排的失败重试在撤回后失效，不提前发送再授权的新事件', async () => {
    vi.useFakeTimers()
    const t = createTestClient()
    await t.client.flush()
    t.state.fail = true
    t.client.track('old')
    expect(await t.client.flush()).toBe(false)
    t.client.optOut()
    await vi.advanceTimersByTimeAsync(500)
    t.client.grantConsent()
    await t.client.flush()
    t.state.fail = false
    t.client.track('new')
    await vi.advanceTimersByTimeAsync(500)
    expect(t.attempts).toHaveLength(1)
    expect(await t.client.flush()).toBe(true)
    expect(allEvents(t.sent).map((e) => e.event)).toEqual(['new'])
  })

  it.each([false, true])('旧 load 在撤回后返回，再授权=%s', async (grantAgain) => {
    vi.useFakeTimers()
    const store = new MemoryQueueStore()
    let release!: (events: TrackEvent[]) => void
    const load = vi.spyOn(store, 'load').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const t = createTestClient({ requireConsent: true }, { queueStore: store })
    const { client } = t
    expect(load).not.toHaveBeenCalled()
    client.grantConsent()
    expect(load).toHaveBeenCalledOnce()
    const pending = client.flush()
    client.optOut()
    if (grantAgain) {
      client.grantConsent()
      client.track('new')
      await client.flush()
      expect(allEvents(t.sent).map((e) => e.event)).toEqual(['$session_start', 'new'])
    }
    release([
      {
        event_id: 'old',
        ts: t.clock.now(),
        event: 'old',
        session_id: 's',
        distinct_id: 'a',
        user_id: null,
        props: {}
      }
    ])
    await pending
    await client.flushBeacon()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(client.hasConsent()).toBe(grantAgain)
    expect(client.queueSize).toBe(0)
    expect(t.attempts).toHaveLength(grantAgain ? 1 : 0)
    expect(await store.load('test-app')).toEqual([])
  })

  it('再授权先等 clear 提交，不抢读旧记录', async () => {
    const store = new MemoryQueueStore()
    let finish!: () => void
    let entered!: () => void
    const clearing = new Promise<void>((resolve) => {
      entered = resolve
    })
    const clear = store.clear.bind(store)
    vi.spyOn(store, 'clear').mockImplementation(
      (key) =>
        new Promise((resolve) => {
          finish = () => resolve(clear(key))
          entered()
        })
    )
    const load = vi.spyOn(store, 'load')
    const t = createTestClient({}, { queueStore: store })
    await t.client.flush()
    t.client.track('old')
    t.client.optOut()
    t.client.optIn()
    await clearing
    expect(load).toHaveBeenCalledOnce()
    finish()
    await t.client.flush()
    expect(load).toHaveBeenCalledTimes(2)
    expect(t.attempts).toHaveLength(0)
  })

  it.each(['gzip', 'fetch'])('%s 等待期间撤回再授权，禁止旧请求继续发送或降级', async (phase) => {
    vi.useFakeTimers()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetch = vi.fn(async () => {
      await gate
      throw new Error('offline')
    })
    const xhr = vi.fn(async () => true)
    const gzip = vi.fn(async () => {
      await gate
      return new ArrayBuffer(1)
    })
    const transport = new Transport('/collect', {
      fetch,
      xhr,
      gzip: phase === 'gzip' ? gzip : undefined
    })
    const { client } = createTestClient({}, { transport })
    client.track('old', { long: 'x'.repeat(1024) })
    const pending = client.flush()
    await vi.advanceTimersByTimeAsync(0)
    expect(phase === 'gzip' ? gzip : fetch).toHaveBeenCalledOnce()
    client.optOut()
    client.grantConsent()
    release()
    await pending
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetch).toHaveBeenCalledTimes(phase === 'gzip' ? 0 : 1)
    expect(xhr).not.toHaveBeenCalled()
    expect(client.queueSize).toBe(0)
  })
})

describe('身份与客户端行为', () => {
  it('anonymous_id 用 crypto.randomUUID 生成并持久化，二次启动复用', () => {
    const t1 = createTestClient()
    const id1 = t1.client.getDistinctId()
    expect(id1).toMatch(/^[0-9a-f-]{36}$/)
    const t2 = createTestClient({}, { kv: t1.kv })
    expect(t2.client.getDistinctId()).toBe(id1)
  })

  it('identify 设置 user_id 并上报 $identify 事件（user_id 放 props，服务端裁定口径）', async () => {
    const t = createTestClient()
    t.client.identify(1001)
    await t.client.flush()
    const identify = allEvents(t.sent).find((e) => e.event === '$identify')
    expect(identify).toBeTruthy()
    expect(identify?.user_id).toBe(1001)
    expect(identify?.props.user_id).toBe(1001)
    // 后续事件携带 user_id
    t.client.track('after_login')
    await t.client.flush()
    expect(allEvents(t.sent).find((e) => e.event === 'after_login')?.user_id).toBe(1001)
  })

  it('reset 清空 user_id 并更换 anonymous_id', () => {
    const t = createTestClient()
    const before = t.client.getDistinctId()
    t.client.identify(1)
    t.client.reset()
    expect(t.client.getUserId()).toBeNull()
    expect(t.client.getDistinctId()).not.toBe(before)
  })

  it('track 事件结构符合协议：event_id/ts/distinct_id/session_id/props', async () => {
    const t = createTestClient()
    t.client.track('buy', { price: 9.9 })
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'buy')
    expect(ev).toBeTruthy()
    expect(ev?.event_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(ev?.ts).toBe(t.clock.now())
    expect(ev?.distinct_id).toBe(t.client.getDistinctId())
    expect(ev?.session_id).toBeTruthy()
    expect(ev?.props.price).toBe(9.9)
  })

  it('首个事件前自动补 $session_start，且顺序在其之前', async () => {
    const t = createTestClient()
    t.client.track('first')
    await t.client.flush()
    const events = allEvents(t.sent)
    const names = events.map((e) => e.event)
    expect(names.indexOf('$session_start')).toBeGreaterThanOrEqual(0)
    expect(names.indexOf('$session_start')).toBeLessThan(names.indexOf('first'))
  })

  it('会话超时轮换：$session_end（旧会话带 duration）→ $session_start（新会话）', async () => {
    const t = createTestClient()
    t.client.track('first')
    await t.client.flush()
    const oldSession = t.client.getSessionId()
    t.clock.advance(31 * 60 * 1000)
    t.client.track('after_timeout')
    await t.client.flush()
    const events = allEvents(t.sent)
    const end = events.find((e) => e.event === '$session_end')
    const startIdx = events.findIndex(
      (e) => e.event === '$session_start' && e.session_id !== oldSession
    )
    const trackIdx = events.findIndex((e) => e.event === 'after_timeout')
    expect(end?.session_id).toBe(oldSession)
    expect(end?.props.duration_ms).toBe(0)
    expect(startIdx).toBeGreaterThan(-1)
    expect(startIdx).toBeLessThan(trackIdx)
    expect(events[trackIdx]?.session_id).not.toBe(oldSession)
  })

  it('timeEvent 计时挂到同名事件 props.duration_ms', async () => {
    const t = createTestClient()
    t.client.timeEvent('pay')
    t.clock.advance(2500)
    t.client.track('pay')
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'pay')
    expect(ev?.props.duration_ms).toBe(2500)
  })

  it('registerSuperProperties 合并进所有事件，可被注销', async () => {
    const t = createTestClient()
    t.client.registerSuperProperties({ tenant: 't1', plan: 'pro' })
    t.client.track('e1')
    t.client.unregisterSuperProperty('plan')
    t.client.track('e2')
    await t.client.flush()
    const events = allEvents(t.sent)
    expect(events.find((e) => e.event === 'e1')?.props).toMatchObject({ tenant: 't1', plan: 'pro' })
    expect(events.find((e) => e.event === 'e2')?.props).toMatchObject({ tenant: 't1' })
    expect(events.find((e) => e.event === 'e2')?.props.plan).toBeUndefined()
  })

  it('identify 传入数值型 user_id 经 KV 持久化重启后保持原类型与原值', async () => {
    const kv = new MemoryKeyValueStore()
    const t1 = createTestClient({}, { kv })
    t1.client.identify(240593)
    const t2 = createTestClient({}, { kv })
    expect(t2.client.getUserId()).toBe(240593)
    t2.client.track('page_open')
    await t2.client.flush()
    expect(allEvents(t2.sent).find((e) => e.event === 'page_open')?.user_id).toBe(240593)
  })

  it('event_id 跨重发稳定：失败后重发同一 event_id', async () => {
    vi.useFakeTimers()
    const t = createTestClient({ batchSize: 1 })
    t.state.fail = true
    t.client.track('retry_me')
    await t.client.flush()
    expect(t.sent).toHaveLength(0)
    t.state.fail = false
    expect(await t.client.flush()).toBe(false)
    expect(t.attempts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.attempts).toHaveLength(2)
    // 每次尝试发送的事件集合完全一致（event_id 稳定，服务端按此幂等去重）
    const idsOf = (r: SendRecord) => r.payload.events.map((e) => e.event_id).sort()
    const first = idsOf(t.attempts[0]!)
    for (const a of t.attempts) expect(idsOf(a)).toEqual(first)
    expect(t.sent.length).toBeGreaterThan(0)
  })

  it('sampleRate 0 全部丢弃；上报体含 app_key/schema_version/sdk/sent_at', async () => {
    const t = createTestClient({ sampleRate: 0 })
    t.client.track('never')
    await t.client.flush()
    expect(t.sent).toHaveLength(0)

    const t2 = createTestClient()
    t2.client.track('hello')
    await t2.client.flush()
    const payload = t2.sent[0]?.payload
    expect(payload?.app_key).toBe('test-app')
    expect(payload?.schema_version).toBe('1')
    expect(payload?.sdk.platform).toBe('web')
    expect(payload?.sdk.version).toBeTruthy()
    expect(typeof payload?.sent_at).toBe('number')
  })

  it('optOut 停采并清空队列，optIn 恢复', async () => {
    const t = createTestClient()
    t.client.optOut()
    t.client.track('blocked')
    await t.client.flush()
    expect(t.sent).toHaveLength(0)
    expect(t.client.isOptedOut()).toBe(true)
    t.client.optIn()
    t.client.track('allowed')
    await t.client.flush()
    expect(allEvents(t.sent).map((e) => e.event)).toContain('allowed')
  })

  it('respectDnt：DNT 开启时不采集', async () => {
    const t = createTestClient({}, { isDnt: () => true })
    t.client.track('dnt_event')
    await t.client.flush()
    expect(t.sent).toHaveLength(0)
  })

  it('公共属性合并 + route_path 提供者 + release', async () => {
    const t = createTestClient({ release: '1.2.3' }, {}, { url_path: '/home', language: 'zh-CN' })
    t.client.setRoutePathProvider(() => '/user/:id/detail')
    t.client.track('view')
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'view')
    expect(ev?.props).toMatchObject({
      url_path: '/home',
      route_path: '/user/:id/detail',
      release: '1.2.3',
      language: 'zh-CN'
    })
  })

  it('props 清洗：键/字符串值截断，undefined 剔除', async () => {
    const t = createTestClient()
    t.client.track('dirty', {
      ['k'.repeat(100)]: 'v',
      long: 'x'.repeat(2000),
      gone: undefined
    })
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'dirty')
    const keys = Object.keys(ev?.props ?? {})
    expect(keys.some((k) => k.length > 64)).toBe(false)
    expect((ev?.props.long as string).length).toBe(1024)
    expect('gone' in (ev?.props ?? {})).toBe(false)
  })

  it('props 清洗：顶层 stack 保留到 4096（与服务端一致），其它字符串仍 1024', async () => {
    const t = createTestClient()
    t.client.track('stacky', { stack: 's'.repeat(3000), message: 'm'.repeat(2000) })
    t.client.track('stacky2', { stack: 't'.repeat(5000), nested: { stack: 'n'.repeat(2000) } })
    await t.client.flush()
    const a = allEvents(t.sent).find((e) => e.event === 'stacky')
    const b = allEvents(t.sent).find((e) => e.event === 'stacky2')
    expect((a?.props.stack as string).length).toBe(3000)
    expect((a?.props.message as string).length).toBe(1024)
    expect((b?.props.stack as string).length).toBe(4096)
  })

  it('不同 anonymous_id 序列化进新 KV 时互不影响（identify 持久化）', () => {
    const kv = new MemoryKeyValueStore()
    const t = createTestClient({}, { kv })
    t.client.identify('u-9')
    const t2 = createTestClient({}, { kv })
    expect(t2.client.getUserId()).toBe('u-9')
  })
})
