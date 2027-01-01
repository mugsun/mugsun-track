import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventQueue, type EventQueueOptions } from '../src/core/queue'
import { MemoryKeyValueStore, MemoryQueueStore } from '../src/core/storage'
import type { TrackEvent } from '../src/types'
import type { SendResult } from '../src/core/transport'
import { FakeClock } from './helpers'

function ev(id: string, ts?: number): TrackEvent {
  return {
    event_id: id,
    event: 'test',
    ts: ts ?? 1_700_000_000_000,
    distinct_id: 'anon',
    user_id: null,
    session_id: 'sess',
    props: {}
  }
}

interface Setup {
  queue: EventQueue
  store: MemoryQueueStore
  clock: FakeClock
  sent: TrackEvent[][]
  state: { fail: boolean }
}

function setup(overrides: Partial<EventQueueOptions> = {}): Setup {
  const store = new MemoryQueueStore()
  const clock = new FakeClock()
  const sent: TrackEvent[][] = []
  const state = { fail: false }
  const queue = new EventQueue({
    appKey: 'app',
    store,
    capacity: 5,
    maxAge: 24 * 3600 * 1000,
    batchSize: 3,
    flushInterval: 5000,
    maxBatchSize: 100,
    retryBaseDelay: 1000,
    retryMaxDelay: 8000,
    now: () => clock.now(),
    send: async (events) => {
      if (state.fail) return false
      sent.push([...events])
      return true
    },
    ...overrides
  })
  return { queue, store, clock, sent, state }
}

describe('EventQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('原型同名的应用键各自持久化，同一应用跨实例按写入顺序清空', async () => {
    const store = new MemoryQueueStore()
    const first = setup({ store, appKey: '__proto__' }).queue
    const second = setup({ store, appKey: 'constructor' }).queue
    const peer = setup({ store, appKey: '__proto__' }).queue
    expect(first.add(ev('v1'))).toBe(true)
    expect(second.add(ev('v1'))).toBe(true)
    await peer.clearAll()
    await vi.advanceTimersByTimeAsync(0)
    expect(await store.load('__proto__')).toEqual([])
    expect(await store.load('constructor')).toEqual([ev('v1')])
    await store.remove('constructor', ['v1'])
    expect(await store.load('constructor')).toEqual([])
    first.destroy()
    second.destroy()
    peer.destroy()
  })

  it.each(['put', 'remove', 'clear'] as const)('两队列共用 %s 屏障，失败墓碑直到成功清理才释放', async phase => {
    const store = new MemoryQueueStore()
    const kv = new MemoryKeyValueStore()
    const clearKey = 'mst:v1:pending'
    const opts = { store, kv, clearKey, appKey: 'v1', storageTimeoutMs: 10 }
    const a = setup(opts).queue
    const b = setup(opts).queue
    await Promise.all([a.start(), b.start()])
    let resume!: () => void
    const gate = new Promise<void>(r => { resume = r })
    const put = store.put.bind(store)
    const remove = store.remove.bind(store)
    const clear = store.clear.bind(store)
    if (phase === 'put') vi.spyOn(store, 'put').mockImplementationOnce(async (...args) => {
      await gate
      await put(...args)
    })
    if (phase === 'remove') vi.spyOn(store, 'remove').mockImplementationOnce(async (...args) => {
      await gate
      await remove(...args)
    })
    const clearing = vi.spyOn(store, 'clear').mockImplementationOnce(async key => {
      if (phase === 'clear') await gate
      await clear(key)
    }).mockRejectedValueOnce(new Error('v1'))
    a.add(ev('v1'))
    if (phase === 'remove') void a.flush()
    await vi.advanceTimersByTimeAsync(0)
    void a.clearAll()
    await vi.advanceTimersByTimeAsync(0)
    void b.clearAll()
    const other = setup({ store, appKey: 's1' }).queue
    other.add(ev('s1'))
    await vi.advanceTimersByTimeAsync(11)
    expect(await store.load('s1')).toEqual([ev('s1')])
    expect(clearing).toHaveBeenCalledTimes(phase === 'clear' ? 1 : 0)
    expect(kv.getItem(clearKey)).toBeTruthy()
    resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(clearing).toHaveBeenCalledTimes(2)
    expect(kv.getItem(clearKey)).toBeTruthy()
    const next = setup(opts)
    await next.queue.start()
    expect(clearing).toHaveBeenCalledTimes(3)
    expect(kv.getItem(clearKey)).toBeNull()
    expect(await store.load('v1')).toEqual([])
    expect(next.sent).toHaveLength(0)
    for (const q of [a, b, other, next.queue]) q.destroy()
  })

  it('共用存储的新实例在清理进行中启动，只等待已有清理，不覆盖墓碑或新授权事件', async () => {
    const store = new MemoryQueueStore()
    const kv = new MemoryKeyValueStore()
    const clearKey = 'mst:v1:pending'
    const opts = { store, kv, clearKey, appKey: 'v1', storageTimeoutMs: 10 }
    let resume!: () => void
    const clear = vi.spyOn(store, 'clear').mockImplementationOnce(() => new Promise<void>(r => { resume = r }))
    const a = setup(opts).queue
    const b = setup(opts).queue
    void a.clearAll()
    const token = kv.getItem(clearKey)
    a.add(ev('v1'))
    const restart = b.start()
    await vi.advanceTimersByTimeAsync(11)
    await restart
    expect(kv.getItem(clearKey)).toBe(token)
    expect(clear).toHaveBeenCalledOnce()
    b.add(ev('s1'))
    resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(await store.load('v1')).toEqual([ev('v1'), ev('s1')])
    expect(kv.getItem(clearKey)).toBeNull()
    a.destroy()
    b.destroy()
  })

  it.each(['keep', 'ack', 'revoke'])('首次 clear 超时未结束，再授权后的事件按 %s 处理', async mode => {
    const store = new MemoryQueueStore()
    const clear = store.clear.bind(store)
    let resume!: () => void
    vi.spyOn(store, 'clear').mockImplementationOnce(async key => {
      await new Promise<void>(r => { resume = r })
      await clear(key)
    })
    const put = vi.spyOn(store, 'put')
    const { queue } = setup({ store, storageTimeoutMs: 10, capacity: 2, batchSize: 10 })
    const first = queue.clearAll()
    await vi.advanceTimersByTimeAsync(11)
    await first
    const second = queue.clearAll()
    const start = queue.start()
    await vi.advanceTimersByTimeAsync(11)
    await Promise.all([second, start])
    queue.add(ev('tok-a'))
    queue.add(ev('v1'))
    queue.add(ev('s1'))
    expect(queue.size).toBe(2)
    if (mode === 'ack') expect(await queue.flush()).toBe(true)
    if (mode === 'revoke') void queue.clearAll()
    expect(put).not.toHaveBeenCalled()
    resume()
    await vi.advanceTimersByTimeAsync(0)
    expect(await store.load('app')).toEqual(mode === 'keep' ? [ev('v1'), ev('s1')] : [])
    expect(put).toHaveBeenCalledTimes(mode === 'keep' ? 1 : 0)
    queue.destroy()
  })

  it('入队前拒绝过期项，不误删同 ID 的持久记录', async () => {
    const onDrop = vi.fn()
    const { queue, store, clock } = setup({ maxAge: 1, onDrop })
    const saved = ev('s1', clock.now())
    await store.put('app', [saved])
    const put = vi.spyOn(store, 'put')
    const remove = vi.spyOn(store, 'remove')
    expect(queue.add(ev('s1', clock.now() - 2))).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(queue.size).toBe(0)
    expect(onDrop).not.toHaveBeenCalled()
    expect(put).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(await store.load('app')).toEqual([saved])
    queue.destroy()
  })

  it('入队前拒绝过期项和立即淘汰项，恰好到期仍可接收', async () => {
    const { queue, store, clock } = setup({ maxAge: 1 })
    const put = vi.spyOn(store, 'put')
    const full = setup({ store, capacity: 0 }).queue
    expect(queue.add(ev('s1', clock.now() - 2))).toBe(false)
    expect(full.add(ev('tok-a'))).toBe(false)
    expect(queue.add(ev('v1', clock.now() - 1))).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(put).toHaveBeenCalledOnce()
    expect(await store.load('app')).toEqual([ev('v1', clock.now() - 1)])
    queue.destroy()
    full.destroy()
  })

  it.each([1, 2])('零接收后首个重试立即遵守 batchMax=%i', async batchMax => {
    const send = vi.fn<EventQueueOptions['send']>().mockResolvedValueOnce({ ok: true, received: 0, batchMax })
      .mockResolvedValue(true)
    const { queue } = setup({ send, batchSize: 10 })
    for (const id of ['v1','s1','tok-a']) queue.add(ev(id))
    expect(await queue.flush()).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(send.mock.calls.map(([b]) => b.length)).toEqual(batchMax === 1 ? [3, 1, 1, 1] : [3, 2, 1])
    queue.destroy()
  })

  it.each([
    [1, 1, false, false], [1, 2, false, false], [2, 2, false, false],
    [2, 1, false, true], [1, 2, true, true]
  ] as const)('400 收到 %i 条，上限 %i，超限=%s，立即处理=%s', async (count, batchMax, oversized, ok) => {
    const send = vi.fn<EventQueueOptions['send']>().mockResolvedValueOnce({ ok: false, status: 400, batchMax, oversized })
      .mockResolvedValue(true)
    const { queue, store } = setup({ send })
    queue.add(ev('v1'))
    if (count === 2) queue.add(ev('s1'))
    expect(await queue.flush()).toBe(ok)
    await vi.advanceTimersByTimeAsync(999)
    expect(await store.load('app')).toHaveLength(ok ? 0 : count)
    expect(send.mock.calls.map(([b]) => b.length)).toEqual(ok && count === 2 ? [2, 1, 1] : [count])
    await vi.advanceTimersByTimeAsync(1)
    expect(queue.size).toBe(0)
    queue.destroy()
  })

  it('入队前隔离不可序列化的事件，并固定可发送的快照', async () => {
    const onDrop = vi.fn()
    const { queue, sent, store } = setup({ onDrop, capacity: 2 })
    const put = vi.spyOn(store, 'put')
    await queue.start()
    const nested: Record<string, unknown> = { value: 'v1' }
    queue.add({ ...ev('a'), props: { nested } })
    nested.self = nested
    queue.add({ ...ev('b'), props: { nested } })
    queue.add({ ...ev('c'), props: { value: BigInt(1) } })
    queue.add(ev('d'))
    expect(await queue.flush()).toBe(true)
    expect(put).toHaveBeenCalledTimes(2)
    expect(onDrop.mock.calls).toEqual([[1, 'serialization'], [1, 'serialization']])
    expect(sent[0].map((e) => e.event_id)).toEqual(['a', 'd'])
    expect(sent[0][0].props).toEqual({ nested: { value: 'v1' } })
    expect(queue.size).toBe(0)
    queue.destroy()
  })

  it('多个坏值夹在正常事件中间，逐条记录原因且不进入退避', async () => {
    const onDrop = vi.fn()
    const { queue, sent, store } = setup({ onDrop })
    await queue.start()
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    const bad = [
      BigInt(1),
      cycle,
      { toJSON() { throw new Error('v1') } },
      { get toJSON() { throw new Error('v2') } }
    ]
    queue.add(ev('a'))
    for (const value of bad) {
      expect(queue.add({ ...ev('bad'), props: { value } })).toBe(false)
    }
    queue.add(ev('b'))
    expect(await queue.flush()).toBe(true)
    expect(onDrop.mock.calls).toEqual(bad.map(() => [1, 'serialization']))
    expect(sent.map((batch) => batch.map((e) => e.event_id))).toEqual([['a', 'b']])
    expect(await store.load('app')).toEqual([])
    expect(vi.getTimerCount()).toBe(1) // 仅周期冲刷
    queue.destroy()
  })

  it('恢复时移除旧坏记录，继续发送前后有效事件', async () => {
    const onDrop = vi.fn()
    const { queue, sent, store } = setup({ onDrop })
    await store.put('app', [ev('a'), { ...ev('b'), props: { n: BigInt(1) } }, ev('c')])
    await queue.start()
    expect(await queue.flush()).toBe(true)
    expect(onDrop).toHaveBeenCalledWith(1, 'serialization')
    expect(sent[0].map((e) => e.event_id)).toEqual(['a', 'c'])
    expect(await store.load('app')).toEqual([])
    queue.destroy()
  })

  it('达到批量阈值立即触发发送', async () => {
    const { queue, sent } = setup()
    await queue.start()
    queue.add(ev('a'))
    queue.add(ev('b'))
    expect(sent).toHaveLength(0)
    queue.add(ev('c'))
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.map((e) => e.event_id)).toEqual(['a', 'b', 'c'])
    queue.destroy()
  })

  it('未满阈值时按 5s 定时触发', async () => {
    const { queue, sent } = setup()
    await queue.start()
    queue.add(ev('a'))
    await vi.advanceTimersByTimeAsync(4999)
    expect(sent).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(sent).toHaveLength(1)
    queue.destroy()
  })

  it('容量上限：超出丢最旧', async () => {
    const { queue, sent } = setup({ batchSize: 100, capacity: 5 })
    await queue.start()
    for (let i = 0; i < 7; i++) queue.add(ev(`e${i}`))
    expect(queue.size).toBe(5)
    await queue.flush()
    expect(sent.flat().map((e) => e.event_id)).toEqual(['e2', 'e3', 'e4', 'e5', 'e6'])
    queue.destroy()
  })

  it('持久化恢复：重启后补发且 event_id 稳定', async () => {
    const store = new MemoryQueueStore()
    await store.put('app', [ev('old-1'), ev('old-2')])
    const { queue, sent } = setup({ store })
    await queue.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.length).toBeGreaterThan(0)
    const ids = sent.flat().map((e) => e.event_id)
    expect(ids).toContain('old-1')
    expect(ids).toContain('old-2')
    expect(await store.load('app')).toHaveLength(0)
    queue.destroy()
  })

  it('恢复时超龄事件丢弃', async () => {
    const store = new MemoryQueueStore()
    const clock = new FakeClock()
    await store.put('app', [ev('stale', clock.now() - 25 * 3600 * 1000), ev('fresh', clock.now())])
    const dropped: number[] = []
    const { queue, sent } = setup({
      store,
      now: () => clock.now(),
      onDrop: (n, reason) => reason === 'expired' && dropped.push(n)
    })
    await queue.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent.length).toBeGreaterThan(0)
    const ids = sent.flat().map((e) => e.event_id)
    expect(ids).toEqual(['fresh'])
    expect(dropped.reduce((a, b) => a + b, 0)).toBe(1)
    queue.destroy()
  })

  it('失败指数退避补发：1s/2s/4s，成功后重置', async () => {
    const { queue, sent, state } = setup()
    await queue.start()
    state.fail = true
    queue.add(ev('a'))
    queue.add(ev('b'))
    queue.add(ev('c'))
    // 阈值触发 flush → 失败 → 1s 后重试
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(999)
    expect(sent).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1) // 第 1 次重试（1s）失败
    await vi.advanceTimersByTimeAsync(1999)
    expect(sent).toHaveLength(0)
    state.fail = false
    await vi.advanceTimersByTimeAsync(1) // 到达 2s 重试点，成功
    expect(sent).toHaveLength(1)
    expect(sent[0]!.map((e) => e.event_id)).toEqual(['a', 'b', 'c'])
    queue.destroy()
  })

  it('退避上限封顶 retryMaxDelay', async () => {
    const { queue, state } = setup({ retryBaseDelay: 1000, retryMaxDelay: 3000 })
    await queue.start()
    state.fail = true
    queue.add(ev('a'))
    queue.add(ev('b'))
    queue.add(ev('c'))
    for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(3000)
    state.fail = false
    await vi.advanceTimersByTimeAsync(3000)
    expect(queue.size).toBe(0)
    queue.destroy()
  })

  it('失败时共用一个排空任务，间隔、满批和手动冲刷均等到第 7 秒', async () => {
    const send = vi.fn(async () => false)
    const { queue } = setup({ send, batchSize: 2 })
    await queue.start()
    queue.add(ev('a'))
    const first = queue.flush()
    expect(queue.flush()).toBe(first)
    expect(queue.flush()).toBe(first)
    expect(await first).toBe(false)
    expect(send).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(3000)
    expect(send).toHaveBeenCalledTimes(3)
    queue.add(ev('b'))
    expect(await queue.flush()).toBe(false)
    await vi.advanceTimersByTimeAsync(3999)
    expect(send).toHaveBeenCalledTimes(3)
    send.mockResolvedValue(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(send).toHaveBeenCalledTimes(4)
    expect(queue.size).toBe(0)
    queue.destroy()
  })

  it('发送期间到达的新事件由原任务串行排空，每次不超过 maxBatchSize', async () => {
    let finish!: (ok: boolean) => void
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      .mockResolvedValue(true)
    const { queue } = setup({ send, maxBatchSize: 1 })
    await queue.start()
    queue.add(ev('a'))
    const pending = queue.flush()
    await vi.advanceTimersByTimeAsync(0)
    queue.add(ev('b'))
    queue.add(ev('c'))
    const second = queue.flush()
    expect(send).toHaveBeenCalledOnce()
    finish(true)
    expect(await Promise.all([pending, second])).toEqual([true, true])
    expect(send.mock.calls.map(([events]) => events)).toEqual([[ev('a')], [ev('b')], [ev('c')]])
    queue.destroy()
  })

  it('卸载冲刷可提前发送，beacon 保留持久副本并取消旧重试', async () => {
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ ok: true, unconfirmed: true })
      .mockResolvedValue(true)
    const { queue, store } = setup({ send })
    await queue.start()
    queue.add(ev('a'))
    await queue.flush()
    expect(await queue.flushBeacon()).toBe(true)
    expect(queue.size).toBe(0)
    expect(await store.load('app')).toEqual([ev('a')])
    queue.add(ev('b'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(send).toHaveBeenCalledTimes(2)
    queue.destroy()
  })

  it('旧发送回执不得删除新一代的同 ID 事件，也不得重试', async () => {
    let finish!: (ok: boolean) => void
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      .mockResolvedValue(true)
    const { queue, store } = setup({ send })
    await queue.start()
    queue.add(ev('same'))
    const pending = queue.flush()
    await vi.advanceTimersByTimeAsync(0)
    await queue.clearAll()
    queue.add(ev('same'))
    finish(true)
    await pending
    await vi.advanceTimersByTimeAsync(1000)
    expect(send).toHaveBeenCalledOnce()
    expect(queue.size).toBe(1)
    expect(await store.load('app')).toEqual([ev('same')])
    queue.destroy()
  })

  it.each(['put', 'remove', 'capacity', 'expired', 'clear'] as const)(
    '慢 %s 完成后再清空，新授权同 ID 写入排在最后',
    async (phase) => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const store = new MemoryQueueStore()
      const ops: string[] = []
      const put = store.put.bind(store)
      const remove = store.remove.bind(store)
      const clear = store.clear.bind(store)
      vi.spyOn(store, 'put').mockImplementation(async (key, events) => {
        ops.push(events[0].event)
        if (phase === 'put' && events[0].event === 'old') await gate
        await put(key, events)
      })
      vi.spyOn(store, 'remove').mockImplementation(async (key, ids) => {
        ops.push('remove')
        await gate
        await remove(key, ids)
      })
      vi.spyOn(store, 'clear').mockImplementation(async (key) => {
        ops.push('clear')
        if (phase === 'clear') await gate
        await clear(key)
      })
      const send = vi.fn<EventQueueOptions['send']>().mockResolvedValue(false)
      if (phase === 'remove') send.mockResolvedValueOnce(true)
      const { queue, clock } = setup({ store, capacity: 1, send })
      await queue.start()
      queue.add({ ...ev('same'), event: 'old' })
      await vi.advanceTimersByTimeAsync(0)
      if (phase === 'expired') clock.advance(86400001)
      if (phase === 'capacity' || phase === 'put') queue.add({ ...ev('queued'), event: 'stale' })
      const sending = phase === 'remove' || phase === 'expired' ? queue.flush() : null
      await vi.advanceTimersByTimeAsync(0)
      queue.destroy()
      const clearing = queue.clearAll()
      const restarting = queue.start()
      const fresh = { ...ev('same', clock.now()), event: 'new' }
      queue.add(fresh)
      await vi.advanceTimersByTimeAsync(0)
      const expected = ['old']
      if (phase !== 'put' && phase !== 'clear') expected.push('remove')
      expect(ops).toEqual(phase === 'clear' ? [...expected, 'clear'] : expected)
      release()
      await Promise.all([sending, clearing, restarting])
      await vi.advanceTimersByTimeAsync(0)
      // 新一代故意模拟离线，确保同 ID 副本在五种时序下都能保存。
      expect(ops).toEqual([...expected, 'clear', 'new'])
      expect(await store.load('app')).toEqual([fresh])
      expect(queue.size).toBe(1)
      queue.destroy()
    }
  )

  it('连续撤回时作废中间代写入；clear 失败不恢复旧数据，后续操作仍能落盘', async () => {
    const store = new MemoryQueueStore()
    const { queue } = setup({ store, send: async () => false })
    await queue.start()
    const load = vi.spyOn(store, 'load')
    const put = vi.spyOn(store, 'put')
    const clear = vi.spyOn(store, 'clear').mockRejectedValueOnce(new Error('offline'))
    await store.put('app', [ev('old')])
    queue.destroy()
    void queue.clearAll()
    await queue.start()
    expect(load).not.toHaveBeenCalled()
    expect(queue.size).toBe(0)
    queue.add(ev('middle'))
    queue.destroy()
    await queue.clearAll()
    await queue.start()
    queue.add(ev('fresh'))
    await vi.advanceTimersByTimeAsync(0)
    expect(clear).toHaveBeenCalledTimes(2)
    expect(put.mock.calls.map(([, events]) => events[0].event_id)).toEqual(['old', 'fresh'])
    expect(await store.load('app')).toEqual([ev('fresh')])
    queue.destroy()
  })

  it('旧 put 同步抛错或异步拒绝不阻断清理和新代写入', async () => {
    const store = new MemoryQueueStore()
    vi.spyOn(store, 'put')
      .mockImplementationOnce(() => {
        throw new Error('unavailable')
      })
      .mockRejectedValueOnce(new Error('offline'))
    const clear = vi.spyOn(store, 'clear')
    const { queue } = setup({ store })
    await queue.start()
    queue.add(ev('x'))
    queue.add(ev('y'))
    await vi.advanceTimersByTimeAsync(0)
    await queue.clearAll()
    queue.add(ev('new'))
    await vi.advanceTimersByTimeAsync(0)
    expect(clear).toHaveBeenCalledOnce()
    expect(await store.load('app')).toEqual([ev('new')])
    queue.destroy()
  })

  it('逐条 ID 回执只清理已确认的非连续事件，按原顺序重试其余 ID', async () => {
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockResolvedValueOnce({ ok: true, acceptedIds: ['d', 'b'] })
      .mockResolvedValue(true)
    const { queue, store } = setup({ send, batchSize: 4 })
    await queue.start()
    for (const id of ['a', 'b', 'c', 'd']) queue.add(ev(id))
    expect(await queue.flush()).toBe(false)
    expect(await store.load('app')).toEqual([ev('a'), ev('c')])
    expect(queue.size).toBe(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(send.mock.calls[1][0]).toEqual([ev('a'), ev('c')])
    expect(await store.load('app')).toEqual([])
    queue.destroy()
  })

  it.each([
    { acceptedIds: [] },
    { acceptedIds: ['other'] },
    { acceptedIds: ['b', 'b'] },
    { acceptedIds: ['a', 'other'] }
  ])('逐条回执 %j 有歧义时保留整批', async (ack) => {
    const { queue, store } = setup({ send: async () => ({ ok: true, ...ack }) })
    await queue.start()
    queue.add(ev('a'))
    queue.add(ev('b'))
    expect(await queue.flush()).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(queue.size).toBe(2)
    expect(await store.load('app')).toEqual([ev('a'), ev('b')])
    queue.destroy()
  })

  it('HTTP 413 携带 batchMax 时按上限拆批并记忆上限，无 batchMax 时折半拆批', async () => {
    const sizes: number[] = []
    const send = vi.fn<EventQueueOptions['send']>(async (batch) => {
      sizes.push(batch.length)
      if (batch.length > 2) return { ok: false, status: 413, batchMax: 2 }
      return { ok: true, status: 200 }
    })
    const { queue, store } = setup({ send, maxBatchSize: 10, batchSize: 10 })
    await queue.start()
    for (let i = 0; i < 5; i++) queue.add(ev(String(i)))
    expect(await queue.flush()).toBe(true)
    expect(sizes).toEqual([5, 2, 2, 1])
    expect(queue.size).toBe(0)
    expect(await store.load('app')).toEqual([])
    // 记忆 batchMax=2 后不再发送 >2 条的批次
    for (let i = 5; i < 8; i++) queue.add(ev(String(i)))
    expect(await queue.flush()).toBe(true)
    expect(sizes).toEqual([5, 2, 2, 1, 2, 1])
    queue.destroy()
  })

  it('HTTP 413 无 batchMax 时折半重试；单条仍 413 警告丢弃不堵后续事件', async () => {
    const seen: string[][] = []
    const log = vi.fn()
    const send = vi.fn<EventQueueOptions['send']>(async (batch) => {
      seen.push(batch.map((e) => e.event_id))
      if (batch.some((e) => e.event_id === 'huge')) return { ok: false, status: 413 }
      return { ok: true, status: 200 }
    })
    const { queue, store } = setup({ send, maxBatchSize: 4, batchSize: 10, log })
    await queue.start()
    for (const id of ['huge', 'ok1', 'ok2', 'ok3']) queue.add(ev(id))
    expect(await queue.flush()).toBe(true)
    expect(seen).toEqual([
      ['huge', 'ok1', 'ok2', 'ok3'],
      ['huge', 'ok1'],
      ['huge'],
      ['ok1', 'ok2', 'ok3']
    ])
    expect(queue.size).toBe(0)
    expect(await store.load('app')).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('413'))
    queue.destroy()
  })

  it.each([undefined, 20])(
    '100 条仅确认前 50 条，上限 %s，尾部按原 ID 持久化补发',
    async (batchMax) => {
      const send = vi
        .fn<EventQueueOptions['send']>()
        .mockResolvedValueOnce({ ok: true, status: 200, received: 50, batchMax })
        .mockResolvedValue(true)
      const { queue, store } = setup({ capacity: 120, batchSize: 120, send })
      await queue.start()
      const events = Array.from({ length: 100 }, (_, i) => ev('e' + i))
      for (const event of events) queue.add(event)
      expect(await queue.flush()).toBe(false)
      expect(queue.size).toBe(50)
      expect(await store.load('app')).toEqual(events.slice(50))
      queue.add(ev('tail'))
      await vi.advanceTimersByTimeAsync(999)
      expect(send).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(1)
      const retry = send.mock.calls.slice(1).map(([batch]) => batch)
      expect(retry.flat()).toEqual([...events.slice(50), ev('tail')])
      expect(retry.map((b) => b.length)).toEqual(batchMax ? [20, 20, 11] : [50, 1])
      expect(await store.load('app')).toEqual([])
      queue.destroy()
    }
  )

  it.each<[Partial<SendResult>, string[]]>([
    [{ received: 1, acceptedIds: ['c'], rejectedIds: ['a'] }, ['b', 'd']],
    [{ received: 1, rejectedIds: ['c'] }, ['b', 'd']],
    [{ received: 2, rejectedIds: [] }, ['c', 'd']],
    [{ rejectedIds: ['b'] }, ['a', 'c', 'd']],
    [{ received: 0 }, ['a', 'b', 'c', 'd']],
    [{ received: 5 }, ['a', 'b', 'c', 'd']],
    [{ received: -1 }, ['a', 'b', 'c', 'd']],
    [{ received: 1.5 }, ['a', 'b', 'c', 'd']],
    [{ received: 1, acceptedIds: ['a', 'b'] }, ['a', 'b', 'c', 'd']],
    [{ rejectedIds: ['x'] }, ['a', 'b', 'c', 'd']],
    [{ acceptedIds: ['a'], rejectedIds: ['a'] }, ['a', 'b', 'c', 'd']],
    [{ batchMax: 2 }, ['a', 'b', 'c', 'd']]
  ])('回执 %j 只移除明确确认的 ID，畸形回执保留整批', async (ack, ids) => {
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockResolvedValueOnce({ ok: true, ...ack })
      .mockResolvedValue(true)
    const { queue, store } = setup({ send, batchSize: 10 })
    await queue.start()
    for (const id of ['a', 'b', 'c', 'd']) queue.add(ev(id))
    expect(await queue.flush()).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(queue.size).toBe(ids.length)
    expect(await store.load('app')).toEqual(ids.map((id) => ev(id)))
    expect(vi.getTimerCount()).toBe(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(queue.size).toBe(0)
    queue.destroy()
  })

  describe('Collect 部分回执矩阵', () => {
    const ids = ['a', 'b', 'c', 'd']
    type Case = [ack: Partial<SendResult>, pending: string[]]
    const valid: Case[] = []
    // 每个 ID 独立取「待重试、已接收、永久拒收」，以分配结果为预期，反向构造回执。
    for (let mask = 0; mask < 3 ** ids.length; mask++) {
      const group = (state: number) => ids.filter((_, i) => Math.floor(mask / 3 ** i) % 3 === state)
      const pending = group(0)
      const accepted = group(1)
      const rejected = group(2)
      const prefix = accepted.every((id, i) => id === ids[i])
      // 无计数时乱序传 ID。仅有拒收时可以省略 acceptedIds，空数组则明确表示零接收。
      valid.push([{
        ...(!accepted.length && rejected.length ? {} : { acceptedIds: [...accepted].reverse() }),
        rejectedIds: rejected
      }, pending])
      // 仅连续前缀可以省略 acceptedIds，其他情况计数不能代替明确的 ID。
      valid.push([{
        received: accepted.length,
        ...(prefix ? {} : { acceptedIds: accepted }),
        ...(rejected.length ? { rejectedIds: [...rejected].reverse() } : {})
      }, pending])
    }
    const malformed: Partial<SendResult>[] = [
      { received: -1 },
      { received: 5 },
      { received: 1.5 },
      { received: 1, acceptedIds: ['a', 'b'] },
      { acceptedIds: ['a', 'b'], rejectedIds: ['b'] },
      { acceptedIds: ['a', 'a'] },
      { received: 1, rejectedIds: ['b', 'b'] },
      { acceptedIds: ['a', 'x'] },
      { received: 2, rejectedIds: ['x'] },
      { received: 1, acceptedIds: 'a' as unknown as string[] }
    ]

    async function check(ack: Partial<SendResult>, pending: string[]) {
      const batches: string[][] = []
      const { queue, store } = setup({
        batchSize: 10,
        send: async events => {
          batches.push(events.map(e => e.event_id))
          return batches.length === 1 ? { ok: true, ...ack } : true
        }
      })
      try {
        await queue.start()
        for (const id of ids) queue.add(ev(id))
        expect(await queue.flush()).toBe(!pending.length)
        await vi.advanceTimersByTimeAsync(999)
        expect(batches).toEqual([ids])
        expect(queue.size).toBe(pending.length)
        expect(await store.load('app')).toEqual(pending.map(id => ev(id)))
        await vi.advanceTimersByTimeAsync(1)
        expect(batches.slice(1).flat()).toEqual(pending)
        expect(queue.size).toBe(0)
        expect(await store.load('app')).toEqual([])
      } finally {
        queue.destroy()
      }
    }

    it.each(valid)('有效回执 %# %j', check)
    it.each(malformed)('畸形回执 %# %j 保留整批', ack => check(ack, ids))
  })

  it.each([400, 413])('HTTP %i 立即按更小的提示拆批，保留原顺序', async (status) => {
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockResolvedValueOnce({ ok: false, status, batchMax: 2 })
      .mockResolvedValue(true)
    const { queue, store } = setup({ send, batchSize: 10 })
    await queue.start()
    const events = [ev('a'), ev('b'), ev('c')]
    events.forEach((event) => queue.add(event))
    expect(await queue.flush()).toBe(true)
    expect(send.mock.calls.map(([b]) => b)).toEqual([events, events.slice(0, 2), events.slice(2)])
    expect(await store.load('app')).toEqual([])
    queue.destroy()
  })

  it.each([400, 429, 503, 0, -1])('状态 %i 或网络异常保留整批、共享退避', async (status) => {
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockImplementationOnce(() => {
        if (status < 0) throw new Error('offline')
        if (!status) return Promise.reject(new Error('offline'))
        return Promise.resolve({ ok: false, status })
      })
      .mockResolvedValue(true)
    const { queue, store } = setup({ send, batchSize: 2, flushInterval: 100 })
    await queue.start()
    queue.add(ev('a'))
    const task = queue.flush()
    expect(queue.flush()).toBe(task)
    expect(await task).toBe(false)
    queue.add(ev('b'))
    await vi.advanceTimersByTimeAsync(999)
    expect(send).toHaveBeenCalledOnce()
    expect(await store.load('app')).toEqual([ev('a'), ev('b')])
    expect(vi.getTimerCount()).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(send).toHaveBeenCalledTimes(2)
    expect(queue.size).toBe(0)
    queue.destroy()
  })

  it('连续 hidden 和 pagehide 共用一次卸载冲刷，旧请求失败也不重复退避', async () => {
    let finish!: (ok: boolean) => void
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      .mockResolvedValue({ ok: true, unconfirmed: true })
    const { queue, store } = setup({ send, maxBatchSize: 1 })
    await queue.start()
    queue.add(ev('a'))
    queue.add(ev('b'))
    const first = queue.flush()
    await Promise.all([queue.flushBeacon(), queue.flushBeacon()])
    finish(false)
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(send.mock.calls.map(([b]) => b[0].event_id)).toEqual(['a', 'a', 'b'])
    expect(vi.getTimerCount()).toBe(1)
    expect(await store.load('app')).toEqual([ev('a'), ev('b')])
    queue.destroy()
  })

  it('HTTP 503 保留指数退避重试', async () => {
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, status: 200 })
    const { queue, store } = setup({ send, batchSize: 10 })
    await queue.start()
    queue.add(ev('a'))
    expect(await queue.flush()).toBe(false)
    expect(queue.size).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(send).toHaveBeenCalledTimes(2)
    expect(queue.size).toBe(0)
    expect(await store.load('app')).toEqual([])
    queue.destroy()
  })

  it('明确过大的单条 400 隔离后继续发送，普通 400 仍退避', async () => {
    const send = vi.fn<EventQueueOptions['send']>(async (events) =>
      events.some((e) => e.event_id === 'v1') ? { ok: false, status: 400, oversized: true } : true)
    const { queue, store } = setup({ send, batchSize: 10 })
    await queue.start()
    for (const id of ['v1', 's1', 'tok-a', 'app-1']) queue.add(ev(id))
    expect(await queue.flush()).toBe(true)
    expect(send.mock.calls.map(([b]) => b.length)).toEqual([4, 2, 1, 3])
    expect(await store.load('app')).toHaveLength(0)
    expect(queue.size).toBe(0)
    expect(vi.getTimerCount()).toBe(1)
    queue.destroy()
  })

  it.each([0, -1, NaN, Infinity, 0.5])('无效上限 %s 不产生空批次或死循环', async (maxBatchSize) => {
    const { queue, sent } = setup({ maxBatchSize })
    await queue.start()
    queue.add(ev('a'))
    queue.add(ev('b'))
    expect(await queue.flush()).toBe(true)
    expect(sent).toEqual([[ev('a')], [ev('b')]])
    queue.destroy()
  })

  it('普通发送期间同步重入 flush 不再发同批，回执只处理一次', async () => {
    const send = vi
      .fn<EventQueueOptions['send']>()
      .mockImplementationOnce(async () => {
        void queue.flush()
        return true
      })
      .mockResolvedValue(true)
    const { queue } = setup({ send })
    await queue.start()
    queue.add(ev('a'))
    expect(await queue.flush()).toBe(true)
    expect(send).toHaveBeenCalledOnce()
    queue.destroy()
  })

  it('普通 fetch 在途时，pagehide 触发 flushBeacon 不被阻塞、立即同步尝试 beacon', async () => {
    let finishFetch!: (ok: boolean) => void
    const calls: boolean[] = []
    const send = vi.fn<EventQueueOptions['send']>((_events, opts) => {
      calls.push(opts.preferBeacon)
      if (!opts.preferBeacon) {
        return new Promise((resolve) => {
          finishFetch = resolve
        })
      }
      return Promise.resolve({ ok: true, status: 0, unconfirmed: true })
    })
    const { queue, store } = setup({ send, batchSize: 10 })
    await queue.start()
    queue.add(ev('x'))
    const normal = queue.flush()
    expect(calls).toEqual([false])
    // 页面卸载：即使普通 fetch 仍在途，flushBeacon 仍立刻发出 beacon！
    const beaconOk = await queue.flushBeacon()
    expect(beaconOk).toBe(true)
    expect(calls).toEqual([false, true])
    expect(queue.size).toBe(0)
    // beacon 保留持久副本；若原 fetch 随后完成则从存储清理
    expect(await store.load('app')).toEqual([ev('x')])
    finishFetch(true)
    await normal
    expect(await store.load('app')).toEqual([])
    queue.destroy()
  })

  it.each(['load', 'send'] as const)('销毁释放等待未决 %s 的调用方，新一代可独立发送', async (phase) => {
    const never = new Promise<never>(() => {})
    const store = new MemoryQueueStore()
    const send = vi.fn<EventQueueOptions['send']>().mockResolvedValue(true)
    if (phase === 'load') vi.spyOn(store, 'load').mockReturnValueOnce(never)
    else send.mockReturnValueOnce(never)
    const { queue } = setup({ store, send })
    const start = queue.start()
    if (phase === 'send') await start
    queue.add(ev('a'))
    const waiting = queue.flush()
    queue.destroy()
    await start
    expect(await waiting).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    await queue.clearAll()
    await queue.start()
    queue.add(ev('b'))
    expect(await queue.flush()).toBe(true)
    expect(send.mock.calls.at(-1)![0]).toEqual([ev('b')])
    queue.destroy()
  })

  it('恢复与内存事件按 event_id 去重', async () => {
    const store = new MemoryQueueStore()
    await store.put('app', [ev('dup'), ev('other')])
    const { queue, sent } = setup({ store, batchSize: 100 })
    const startPromise = queue.start()
    queue.add(ev('dup')) // 恢复完成前先进入内存队列
    await startPromise
    await queue.flush()
    const ids = sent.flat().map((e) => e.event_id)
    expect(ids.filter((id) => id === 'dup')).toHaveLength(1)
    expect(ids).toContain('other')
    queue.destroy()
  })

  it.each([0, -1, Infinity, NaN])('持续零接收与异常退避 %s 也不忙循环，超龄后停止', async (retryBaseDelay) => {
    const send = vi.fn<EventQueueOptions['send']>().mockResolvedValue({ ok: true, received: 0 })
    const { queue, clock, store } = setup({ send, retryBaseDelay, retryMaxDelay: Infinity, maxAge: 5 })
    await queue.start()
    queue.add(ev('a'))
    expect(await queue.flush()).toBe(false)
    await vi.advanceTimersByTimeAsync(999)
    expect(send).toHaveBeenCalledOnce()
    expect(await store.load('app')).toEqual([ev('a')])
    clock.advance(6)
    await vi.advanceTimersByTimeAsync(1001)
    expect(queue.size).toBe(0)
    expect(await store.load('app')).toEqual([])
    expect(vi.getTimerCount()).toBe(1)
    queue.destroy()
  })

  it('旧记录先按时间稳定排序再裁剪，不依赖事件 ID', async () => {
    const store = new MemoryQueueStore()
    const now = new FakeClock().now()
    vi.spyOn(store, 'load').mockResolvedValueOnce([ev('s1', now), ev('v1', now - 1), ev('app-1', now)])
    const { queue, sent } = setup({ capacity: 2, store })
    await queue.start()
    await queue.flush()
    expect(sent.flat().map(e => e.event_id)).toEqual(['s1', 'app-1'])
    queue.destroy()
  })

  it('部分确认后缩窗，完整确认后逐次加一，最终恢复配置上限', async () => {
    const send = vi.fn<EventQueueOptions['send']>().mockResolvedValueOnce({ok:true, received:1}).mockResolvedValue(true)
    const { queue } = setup({ send, capacity: 20, maxBatchSize: 4, batchSize: 20 })
    await queue.start()
    for (let i = 0; i < 11; i++) queue.add(ev(String(i)))
    expect(await queue.flush()).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(send.mock.calls.map(([batch]) => batch.length)).toEqual([4,1,2,3,4])
    queue.destroy()
  })

  it('UTF-8 预算允许尾部事件绕过过大的单条，恢复时以原 ID 发送', async () => {
    const small = ev('s1')
    const large = { ...ev('v1'), props: { s1: '界'.repeat(80) } }
    const budget = { remaining: new TextEncoder().encode(JSON.stringify([small])).length }
    const send = vi.fn<EventQueueOptions['send']>(async (_, opts) => opts.preferBeacon ? { ok:true, unconfirmed:true } : true)
    const { queue } = setup({ send, unloadBudget: budget })
    await queue.start()
    queue.add(large)
    queue.add(small)
    expect(await queue.flushBeacon()).toBe(false)
    expect(budget.remaining).toBe(0)
    expect(send.mock.calls[0][0]).toEqual([small])
    expect(await queue.recover()).toBe(true)
    expect(send.mock.calls[1][0]).toEqual([large, small])
    expect(budget.remaining).toBe(65536)
    queue.destroy()
  })

  it('未确认副本纳入容量，过期后即使页面重新可见也不补发', async () => {
    const send = vi.fn<EventQueueOptions['send']>().mockResolvedValue({ ok: true, unconfirmed: true })
    const { queue, store, clock } = setup({ send, capacity: 2, maxAge: 20 })
    await queue.start()
    queue.add(ev('v1'))
    queue.add(ev('s1'))
    await queue.flushBeacon()
    queue.add(ev('app-1'))
    await vi.advanceTimersByTimeAsync(0)
    expect((await store.load('app')).map(e => e.event_id)).toEqual(['s1','app-1'])
    clock.advance(21)
    await queue.recover()
    await vi.advanceTimersByTimeAsync(0)
    expect(await store.load('app')).toEqual([])
    expect(send).toHaveBeenCalledOnce()
    queue.destroy()
  })

  it.each(['load','put','remove','clear'] as const)('存储 %s 未决不阻断内存冲刷', async (phase) => {
    const store = new MemoryQueueStore()
    vi.spyOn(store, phase).mockReturnValueOnce(new Promise<never>(() => {}))
    const { queue, sent } = setup({ store, storageTimeoutMs: 20 })
    if (phase === 'clear') void queue.clearAll()
    void queue.start()
    queue.add(ev('v1'))
    const flush = queue.flush()
    await vi.advanceTimersByTimeAsync(25)
    expect(await flush).toBe(true)
    expect(sent.flat()).toEqual([ev('v1')])
    queue.destroy()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('超时写入在撤回后才完成，必须排在清理之前', async () => {
    const store = new MemoryQueueStore()
    const put = store.put.bind(store)
    let release!: () => void
    vi.spyOn(store, 'put').mockImplementationOnce(async (key, events) => {
      await new Promise<void>((resolve) => { release = resolve })
      await put(key, events)
    })
    const { queue } = setup({ store, storageTimeoutMs: 20 })
    await queue.start()
    queue.add(ev('v1'))
    await vi.advanceTimersByTimeAsync(21)
    const clearing = queue.clearAll()
    await vi.advanceTimersByTimeAsync(1)
    release()
    await clearing
    expect(await store.load('app')).toEqual([])
    queue.destroy()
  })

  it('过大时连续减半，完整确认后加一至硬上限，普通 400 保留单条重试', async () => {
    const send = vi.fn<EventQueueOptions['send']>()
      .mockResolvedValueOnce({ok:false, status:413})
      .mockResolvedValueOnce({ok:false, status:400, oversized:true})
      .mockResolvedValue(true)
    const { queue, store } = setup({ capacity: 20, maxBatchSize: 4, batchSize: 20, send })
    await queue.start()
    for (let i = 0; i < 10; i++) queue.add(ev(String(i)))
    expect(await queue.flush()).toBe(true)
    expect(send.mock.calls.map(([batch]) => batch.length)).toEqual([4, 2, 1, 2, 3, 4])
    send.mockResolvedValueOnce({ok:false, status:400})
    queue.add(ev('s1'))
    expect(await queue.flush()).toBe(false)
    await vi.advanceTimersByTimeAsync(999)
    expect(await store.load('app')).toEqual([ev('s1')])
    expect(send).toHaveBeenCalledTimes(7)
    await vi.advanceTimersByTimeAsync(1)
    expect(await store.load('app')).toHaveLength(0)
    queue.destroy()
  })
})
