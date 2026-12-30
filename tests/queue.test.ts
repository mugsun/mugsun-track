import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventQueue, type EventQueueOptions } from '../src/core/queue'
import { MemoryQueueStore } from '../src/core/storage'
import type { TrackEvent } from '../src/types'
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
      const { queue } = setup({ store, capacity: 1, send })
      await queue.start()
      queue.add({ ...ev('same', phase === 'expired' ? 1 : undefined), event: 'old' })
      await vi.advanceTimersByTimeAsync(0)
      if (phase === 'capacity' || phase === 'put') queue.add({ ...ev('queued'), event: 'stale' })
      const sending = phase === 'remove' || phase === 'expired' ? queue.flush() : null
      await vi.advanceTimersByTimeAsync(0)
      queue.destroy()
      const clearing = queue.clearAll()
      const restarting = queue.start()
      const fresh = { ...ev('same'), event: 'new' }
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
})
