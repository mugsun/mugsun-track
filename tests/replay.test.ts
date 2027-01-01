// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { unloadBudget } from '../src/adapters'
import { isSampled } from '../src/core/sampler'
import { byteLength } from '../src/core/utils'
import { errorPlugin } from '../src/plugins/error'
import {
  replayPlugin,
  type ReplayPluginOptions,
  type ReplayRecordOptions
} from '../src/plugins/replay'
import {
  CHUNK_MAX_BYTES,
  FINAL_CHUNK_MAX_BYTES,
  FINAL_WIRE_BUDGET,
  ReplayRecorder,
  type ReplayChunkPayload
} from '../src/plugins/replay/recorder'
import type { TrackOptions, TrackPlugin } from '../src/types'
import { allEvents, createTestClient, destroyAllClients } from './helpers'

beforeEach(() => { unloadBudget.remaining = 65536 })

afterEach(() => {
  destroyAllClients()
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------- 测试桩

/** 假 rrweb 增量事件（type/timestamp 结构与 rrweb 一致） */
function fakeEvent(id: number, ts: number) {
  return { type: 3, timestamp: ts, data: { source: 1, id } }
}

/** 带填充的大事件：JSON 约 bytes 字节 */
function bigEvent(id: number, ts: number, bytes: number) {
  return { type: 3, timestamp: ts, data: { source: 1, id, pad: 'x'.repeat(bytes) } }
}

/** 与 transport 一致的 beacon 阈值（sendBeacon 硬限 64KB，留余量 60KB） */
const BEACON_LIMIT = 60 * 1024

/** 假 gzip：加 'GZIP:' 前缀模拟压缩（decodeChunk 对称还原） */
const fakeGzip = async (body: string): Promise<ArrayBuffer> =>
  new TextEncoder().encode(`GZIP:${body}`).buffer as ArrayBuffer

function decodeChunk(p: ReplayChunkPayload): Array<{ data: { id: number } }> {
  const raw = new TextDecoder().decode(Uint8Array.from(atob(p.payload), (c) => c.charCodeAt(0)))
  return JSON.parse(p.gzip ? raw.slice('GZIP:'.length) : raw)
}

interface SendCall {
  payload: ReplayChunkPayload
  preferBeacon: boolean
}

/** 回放发送捕获：fail=true 恒失败；failTimes 控制前 N 次失败 */
function captureSend() {
  const calls: SendCall[] = []
  const state = { fail: false, failTimes: 0 }
  const send = async (payload: ReplayChunkPayload, opts: { preferBeacon: boolean }) => {
    calls.push({ payload, preferBeacon: opts.preferBeacon })
    if (state.fail) return false
    if (state.failTimes > 0) {
      state.failTimes--
      return false
    }
    return true
  }
  return { calls, state, send }
}

/** rrweb.record 桩：捕获传入选项，emit 产假事件流 */
function stubRecord() {
  const calls: ReplayRecordOptions[] = []
  const record = (opts: ReplayRecordOptions) => {
    calls.push(opts)
    return () => {}
  }
  const emit = (event: unknown) => calls[0]?.emit(event)
  return { record, calls, emit }
}

/** 等编码链与发送泵的微任务落地 */
async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

// ---------------------------------------------------------------- 环形缓冲（常录滚动覆盖）

describe('replay 环形缓冲', () => {
  it('时间窗上限：超窗事件滚动丢弃，强传只带最近窗口', async () => {
    const { calls, send } = captureSend()
    const rec = new ReplayRecorder({
      appKey: 'app',
      uploadEnabled: true,
      send,
      gzip: fakeGzip,
      bufferMaxAge: 1000
    })
    for (let i = 0; i < 100; i++) rec.push(fakeEvent(i, i * 100))
    // 未选中不上传；出错强传时只带最近窗口
    rec.bindSession('s1', false)
    rec.forceUpload()
    await settle()
    // 锚定最新 ts=9900，窗口 [8900, 9900] → 保留 id 89..99
    expect(calls).toHaveLength(1)
    const events = decodeChunk(calls[0].payload)
    expect(events.map((e) => e.data.id)).toEqual([89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99])
    rec.destroy()
  })

  it('字节上限：超限丢最旧', async () => {
    const { calls, send } = captureSend()
    // 时间戳取同位数，保证每条事件序列化等长
    const perEvent = byteLength(JSON.stringify(fakeEvent(0, 1000)))
    const rec = new ReplayRecorder({
      appKey: 'app',
      uploadEnabled: true,
      send,
      gzip: fakeGzip,
      bufferMaxAge: 60_000,
      bufferMaxBytes: perEvent * 5 + 1
    })
    for (let i = 0; i < 10; i++) rec.push(fakeEvent(i, 1000 + i * 10))
    rec.bindSession('s1', true)
    rec.forceUpload()
    await settle()
    const events = decodeChunk(calls[0].payload)
    expect(events).toHaveLength(5)
    expect(events.map((e) => e.data.id)).toEqual([5, 6, 7, 8, 9])
    rec.destroy()
  })
})

// ---------------------------------------------------------------- 分块与重试（recorder 纯逻辑）

describe('replay 分块与重试', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function makeRecorder(overrides: Partial<ConstructorParameters<typeof ReplayRecorder>[0]> = {}) {
    const cap = captureSend()
    const rec = new ReplayRecorder({
      appKey: 'app',
      uploadEnabled: true,
      send: cap.send,
      gzip: fakeGzip,
      ...overrides
    })
    rec.start()
    return { rec, ...cap }
  }

  it('50 事件触发切块，seq 自增；5s 定时切走尾巴', async () => {
    const { rec, calls } = makeRecorder()
    rec.bindSession('s1', true)
    for (let i = 0; i < 50; i++) rec.push(fakeEvent(i, i))
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0].payload.seq).toBe(0)
    expect(calls[0].payload.event_count).toBe(50)
    // 再来 60：满 50 立即切第二块（seq=1），剩 10 条等 5s 定时切成第三块（seq=2）
    for (let i = 50; i < 110; i++) rec.push(fakeEvent(i, i))
    await settle()
    expect(calls).toHaveLength(2)
    expect(calls[1].payload.seq).toBe(1)
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(calls).toHaveLength(3)
    expect(calls[2].payload.seq).toBe(2)
    expect(calls[2].payload.event_count).toBe(10)
    expect(calls.every((c) => c.payload.session_id === 's1')).toBe(true)
    rec.destroy()
  })

  it('普通块编码中卸载，立即接管并且后续块不重用已分配序号', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const { rec, calls } = makeRecorder({
      eventsPerChunk: 1,
      gzip: async (body) => {
        await gate
        return fakeGzip(body)
      }
    })
    rec.bindSession('sess-1', true)
    rec.push(fakeEvent(1, 1))
    await settle()
    rec.push(fakeEvent(2, 2))
    rec.flushFinal()
    rec.flushFinal()
    expect(calls.map(({ payload }) => payload.seq)).toEqual([0, 1])
    expect(calls.every((c) => c.preferBeacon)).toBe(true)
    release()
    rec.push(fakeEvent(3, 3))
    await settle()
    expect(calls.map(({ payload }) => decodeChunk(payload)[0].data.id)).toEqual([1, 2, 3])
    expect(new Set(calls.map(({ payload }) => payload.segment_id)).size).toBe(1)
    expect(calls[2].payload.seq).toBe(2)
    rec.destroy()
  })

  it('同一宿主随机源重复时，多个录制器与会话重新绑定仍分配独立段', () => {
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(1) })
    const ids = new Set<string>()
    for (let i = 0; i < 4; i++) {
      const { rec, calls } = makeRecorder()
      for (let j = 0; j < 12; j++) {
        rec.bindSession('sess-1', true)
        rec.push(fakeEvent(j, j))
        rec.flushFinal()
        rec.bindSession(null, false)
        expect(calls[j].payload.seq).toBe(0)
        ids.add(calls[j].payload.segment_id)
      }
      rec.destroy()
    }
    expect(ids.size).toBe(48)
  })

  it('普通块退避期间卸载，沿用原段、序号和已编码内容，仅补发一次', async () => {
    const { rec, state, calls } = makeRecorder({ eventsPerChunk: 1 })
    state.failTimes = 1
    rec.bindSession('sess-1', true)
    rec.push(fakeEvent(1, 1))
    await settle()
    rec.flushFinal()
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual({ payload: calls[0].payload, preferBeacon: true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(calls).toHaveLength(2)
    rec.destroy()
  })

  it('stop 后重开同一会话使用新段，迟到的失败不影响新泵，destroy 后不重启', async () => {
    let release!: (ok: boolean) => void
    const send = vi
      .fn<NonNullable<ReplayPluginOptions['send']>>()
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            release = r
          })
      )
      .mockResolvedValue(true)
    const { rec } = makeRecorder({ send, eventsPerChunk: 1 })
    rec.bindSession('sess-1', true)
    rec.push(fakeEvent(1, 1))
    await settle()
    rec.stop()
    rec.push(fakeEvent(2, 2))
    rec.start()
    rec.start()
    rec.push(fakeEvent(3, 3))
    await settle()
    expect(send).toHaveBeenCalledTimes(2)
    release(false)
    await vi.advanceTimersByTimeAsync(1000)
    const payloads = send.mock.calls.map(([p]) => p)
    expect(payloads.map((p) => p.seq)).toEqual([0, 0])
    expect(payloads.map((p) => decodeChunk(p)[0].data.id)).toEqual([1, 3])
    expect(payloads[0].segment_id).not.toBe(payloads[1].segment_id)
    rec.destroy()
    rec.start()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('失败块指数退避重试 3 次后丢弃，后续块不受影响', async () => {
    const { rec, calls, state } = makeRecorder()
    state.fail = true
    rec.bindSession('s1', true)
    for (let i = 0; i < 50; i++) rec.push(fakeEvent(i, i))
    await settle()
    expect(calls).toHaveLength(1) // 首次发送失败
    await vi.advanceTimersByTimeAsync(1000) // 重试 1（base*2^0）
    expect(calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(2000) // 重试 2
    expect(calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(4000) // 重试 3
    expect(calls).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(60_000) // 重试耗尽已丢弃，不再有发送
    expect(calls).toHaveLength(4)
    // 丢弃不堵泵：恢复后新块照常发送
    expect(calls.map((c) => c.payload.seq)).toEqual([0, 0, 0, 0])
    state.fail = false
    for (let i = 50; i < 100; i++) rec.push(fakeEvent(i, i))
    await settle()
    expect(calls).toHaveLength(5)
    expect(calls[4].payload.seq).toBe(1)
    rec.destroy()
  })

  it('gzip 缺失/失败降级明文标记（gzip:false，payload 为 base64 明文）', async () => {
    const noGzip = makeRecorder({ gzip: undefined })
    noGzip.rec.bindSession('s1', true)
    for (let i = 0; i < 50; i++) noGzip.rec.push(fakeEvent(i, i))
    await settle()
    expect(noGzip.calls[0].payload.gzip).toBe(false)
    expect(decodeChunk(noGzip.calls[0].payload)).toHaveLength(50)
    noGzip.rec.destroy()

    const throwing = makeRecorder({
      gzip: async () => {
        throw new Error('no CompressionStream')
      }
    })
    throwing.rec.bindSession('s1', true)
    for (let i = 0; i < 50; i++) throwing.rec.push(fakeEvent(i, i))
    await settle()
    expect(throwing.calls[0].payload.gzip).toBe(false)
    expect(decodeChunk(throwing.calls[0].payload)).toHaveLength(50)
    throwing.rec.destroy()
  })

  it('协议字段：app_key/session_id/seq/event_count/gzip/payload 齐全且 payload 可还原事件流', async () => {
    const { rec, calls } = makeRecorder()
    rec.bindSession('s1', true)
    for (let i = 0; i < 50; i++) rec.push(fakeEvent(i, i))
    await settle()
    const p = calls[0].payload
    expect(Object.keys(JSON.parse(JSON.stringify(p))).sort()).toEqual([
      'app_key',
      'event_count',
      'gzip',
      'payload',
      'segment_id',
      'seq',
      'session_id'
    ])
    expect(p).toMatchObject({
      app_key: 'app',
      session_id: 's1',
      seq: 0,
      event_count: 50,
      gzip: true
    })
    expect(decodeChunk(p).map((e) => e.data.id)).toEqual(Array.from({ length: 50 }, (_, i) => i))
    rec.destroy()
  })
})

// ---------------------------------------------------------------- 插件集成（client + 钩子）

describe('replay 收尾块拆分（pagehide / 转后台）', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function makeRecorder() {
    const cap = captureSend()
    const logs: string[] = []
    const rec = new ReplayRecorder({
      appKey: 'app',
      uploadEnabled: true,
      send: cap.send,
      gzip: fakeGzip,
      eventsPerChunk: 10_000,
      log: (...a: unknown[]) => logs.push(String(a[0]))
    })
    rec.bindSession('s1', true)
    return { rec, logs, ...cap }
  }

  it('pagehide：剩余缓冲拆块，合计请求体 ≤ 44KB，seq 连续、事件按序且从最早开始', () => {
    const { rec, calls } = makeRecorder()
    for (let i = 0; i < 8; i++) rec.push(bigEvent(i, i, 10 * 1024))
    rec.flushFinal()
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) {
      expect(c.preferBeacon).toBe(true)
      expect(c.payload.gzip).toBe(false)
      expect(byteLength(JSON.stringify(c.payload))).toBeLessThan(BEACON_LIMIT)
    }
    expect(calls.map((c) => c.payload.seq)).toEqual(calls.map((_, i) => i))
    const ids = calls.flatMap((c) => decodeChunk(c.payload).map((e) => e.data.id))
    expect(ids).toEqual(ids.map((_, i) => i))
    expect(ids.length).toBe(3)
    const wire = calls.reduce((n, c) => n + byteLength(JSON.stringify(c.payload)), 0)
    expect(wire).toBeLessThanOrEqual(FINAL_WIRE_BUDGET)
  })

  it('pagehide：预算用尽后的块不做 base64 / JSON 拼接（预检估算）', () => {
    const { rec, calls } = makeRecorder()
    for (let i = 0; i < 20; i++) rec.push(bigEvent(i, i, 10 * 1024))
    const spy = vi.spyOn(globalThis, 'btoa')
    rec.flushFinal()
    expect(calls).toHaveLength(1)
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })

  it('预算取值：44KB 在 40–48KB 区间，单块上限加信封不超预算', () => {
    expect(FINAL_WIRE_BUDGET).toBeGreaterThanOrEqual(40 * 1024)
    expect(FINAL_WIRE_BUDGET).toBeLessThanOrEqual(48 * 1024)
    expect(4 * Math.ceil(FINAL_CHUNK_MAX_BYTES / 3) + 300).toBeLessThanOrEqual(FINAL_WIRE_BUDGET)
  })

  it('pagehide：总量超出卸载期额度时保留最早事件，丢弃其余并记日志', () => {
    const { rec, calls, logs } = makeRecorder()
    for (let i = 0; i < 30; i++) rec.push(bigEvent(i, i, 10 * 1024))
    rec.flushFinal()
    const ids = calls.flatMap((c) => decodeChunk(c.payload).map((e) => e.data.id))
    const wire = calls.reduce((n, c) => n + byteLength(JSON.stringify(c.payload)), 0)
    expect(wire).toBeLessThanOrEqual(FINAL_WIRE_BUDGET)
    expect(ids[0]).toBe(0)
    expect(ids).toEqual(ids.map((_, i) => i))
    expect(ids.length).toBeLessThan(30)
    expect(logs.some((l) => l.includes('丢弃'))).toBe(true)
  })

  it('pagehide：单条超过 beacon 限额的事件丢弃，不发必被拒的块', () => {
    const { rec, calls } = makeRecorder()
    rec.push(fakeEvent(1, 1))
    rec.push(bigEvent(2, 2, FINAL_CHUNK_MAX_BYTES + 100))
    rec.flushFinal()
    const ids = calls.flatMap((c) => decodeChunk(c.payload).map((e) => e.data.id))
    expect(ids).toEqual([1])
    for (const c of calls) expect(byteLength(JSON.stringify(c.payload))).toBeLessThan(BEACON_LIMIT)
  })

  it('转后台：剩余缓冲走 gzip 管道，以 beacon/keepalive（preferBeacon）发出，pagehide 不再重复发', async () => {
    const { rec, calls } = makeRecorder()
    for (let i = 0; i < 5; i++) rec.push(fakeEvent(i, i))
    rec.flushHidden()
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toHaveLength(1)
    expect(calls[0].preferBeacon).toBe(true)
    expect(calls[0].payload.gzip).toBe(true)
    expect(decodeChunk(calls[0].payload).map((e) => e.data.id)).toEqual([0, 1, 2, 3, 4])
    rec.flushFinal()
    expect(calls).toHaveLength(1)
  })

  it('pagehide：所有收尾块合计请求体 ≤ 44KB（与普通事件收尾 beacon 共用约 64KB 额度），不只是单块', () => {
    const { rec, calls } = makeRecorder()
    // 每条约 30KB：首块后剩余预算不足以容纳第二块，合计不得超过 44KB
    for (let i = 0; i < 6; i++) rec.push(bigEvent(i, i, 30 * 1024))
    rec.flushFinal()
    const wire = calls.reduce((n, c) => n + byteLength(JSON.stringify(c.payload)), 0)
    expect(wire).toBeLessThanOrEqual(FINAL_WIRE_BUDGET)
    expect(calls.length).toBe(1)
    expect(decodeChunk(calls[0].payload).map((e) => e.data.id)).toEqual([0])
  })

  it.each([false, true])('未编码块拆分只顺延未发队尾，已有重试=%s', async retry => {
    const cap = captureSend()
    let first = retry
    const rec = new ReplayRecorder({
      appKey: 'v1', uploadEnabled: true, send: cap.send, eventsPerChunk: 2,
      gzip: async value => {
        if (!first) return new Promise<never>(() => {})
        first = false
        return fakeGzip(value)
      }
    })
    rec.bindSession('s1', true)
    if (retry) {
      cap.state.failTimes = 1
      rec.push(fakeEvent(0, 0))
      rec.flushHidden()
      await vi.advanceTimersByTimeAsync(0)
      expect(cap.calls).toHaveLength(1)
    }
    rec.push(bigEvent(1, 1, FINAL_CHUNK_MAX_BYTES - 100))
    rec.push(fakeEvent(2, 2))
    rec.push(fakeEvent(3, 3))
    rec.flushHidden()
    rec.flushFinal()
    const calls = cap.calls.slice(Number(retry))
    if (retry) expect(calls[0].payload).toBe(cap.calls[0].payload)
    expect(calls.map(c => c.payload.seq)).toEqual(retry ? [0, 1, 2, 3] : [0, 1, 2])
    expect(calls.flatMap(c => decodeChunk(c.payload).map(e => e.data.id))).toEqual(retry ? [0, 1, 2, 3] : [1, 2, 3])
    unloadBudget.remaining = 65536
    rec.push(fakeEvent(4, 4))
    rec.flushFinal()
    expect(cap.calls.at(-1)!.payload.seq).toBe(calls.length)
    rec.destroy()
  })

  it('转后台后 gzip 未完成就卸载：同步明文接管、沿用原 seq，gzip 完成后不再发（不双发）', async () => {
    let release: () => void = () => {}
    const slowGzip = (body: string) =>
      new Promise<ArrayBuffer>((resolve) => {
        release = () => resolve(new TextEncoder().encode(`GZIP:${body}`).buffer as ArrayBuffer)
      })
    const cap = captureSend()
    const rec = new ReplayRecorder({
      appKey: 'app',
      uploadEnabled: true,
      send: cap.send,
      gzip: slowGzip,
      eventsPerChunk: 10_000
    })
    rec.bindSession('s1', true)
    for (let i = 0; i < 3; i++) rec.push(fakeEvent(i, i))
    rec.flushHidden()
    await vi.advanceTimersByTimeAsync(0)
    expect(cap.calls).toHaveLength(0)
    rec.push(fakeEvent(3, 3))
    rec.flushFinal()
    expect(cap.calls.map((c) => [c.payload.seq, c.payload.gzip])).toEqual([
      [0, false],
      [1, false]
    ])
    expect(cap.calls.flatMap((c) => decodeChunk(c.payload).map((e) => e.data.id))).toEqual([
      0, 1, 2, 3
    ])
    release()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(cap.calls).toHaveLength(2)
  })

  it('转后台块已压缩但还排在队里：pagehide 直接 beacon 发出压缩块', async () => {
    const cap = captureSend()
    let first = true
    const send = async (p: ReplayChunkPayload, o: { preferBeacon: boolean }) => {
      // 第一块一直在途，后面的转后台块只能排队
      if (first) {
        first = false
        cap.calls.push({ payload: p, preferBeacon: o.preferBeacon })
        return new Promise<boolean>(() => {})
      }
      return cap.send(p, o)
    }
    const rec = new ReplayRecorder({
      appKey: 'app',
      uploadEnabled: true,
      send,
      gzip: fakeGzip,
      eventsPerChunk: 2
    })
    rec.bindSession('s1', true)
    rec.push(fakeEvent(0, 0))
    rec.push(fakeEvent(1, 1)) // 满 2 条切普通块 seq0，发出后一直在途
    await vi.advanceTimersByTimeAsync(0)
    rec.push(fakeEvent(2, 2))
    rec.flushHidden() // seq1 压缩后排队
    await vi.advanceTimersByTimeAsync(0)
    expect(cap.calls).toHaveLength(1)
    rec.flushFinal()
    expect(cap.calls).toHaveLength(2)
    expect(cap.calls[1].payload.seq).toBe(1)
    expect(cap.calls[1].payload.gzip).toBe(true)
    expect(cap.calls[1].preferBeacon).toBe(true)
  })

  it('普通切块也按服务端单块上限拆分（明文 ≤1MB）', async () => {
    const { rec, calls } = makeRecorder()
    for (let i = 0; i < 3; i++) rec.push(bigEvent(i, i, 600 * 1024))
    rec.forceUpload()
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(calls.length).toBe(3)
    for (const c of calls) {
      expect(c.preferBeacon).toBe(false)
      expect(atob(c.payload.payload).length - 'GZIP:'.length).toBeLessThanOrEqual(CHUNK_MAX_BYTES)
    }
    expect(calls.map((c) => c.payload.seq)).toEqual([0, 1, 2])
  })
})

describe('replay 插件', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function setup(
    options: Partial<TrackOptions> = {},
    pluginOpts: ReplayPluginOptions = {},
    before: TrackPlugin[] = []
  ) {
    const cap = captureSend()
    const stub = stubRecord()
    const t = createTestClient({
      replayEnabled: true,
      replaySampleRate: 100,
      ...options,
      plugins: [
        ...before,
        replayPlugin({ record: stub.record, send: cap.send, gzip: fakeGzip, ...pluginOpts })
      ]
    })
    return { t, cap, stub }
  }

  it('采样命中才上传：命中切块发送，未命中缓冲随会话结束丢弃', async () => {
    const hit = setup({ replaySampleRate: 100 })
    hit.t.client.track('boot')
    for (let i = 0; i < 3; i++) hit.stub.emit(fakeEvent(i, i))
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(hit.cap.calls).toHaveLength(1)
    expect(hit.cap.calls[0].payload.session_id).toBe(hit.t.client.peekSessionId())
    expect(decodeChunk(hit.cap.calls[0].payload)).toHaveLength(3)

    const miss = setup({ replaySampleRate: 0 })
    miss.t.client.track('boot')
    for (let i = 0; i < 3; i++) miss.stub.emit(fakeEvent(i, i))
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(miss.cap.calls).toHaveLength(0)
    // 会话结束（reset 轮换）缓冲丢弃：依然无任何发送
    miss.t.client.reset()
    miss.t.client.track('next_session')
    for (let i = 3; i < 6; i++) miss.stub.emit(fakeEvent(i, i))
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(miss.cap.calls).toHaveLength(0)
  })

  it('采样判定复用 sampler：键为 appKey:session_id，会话级一致', async () => {
    const { t, cap, stub } = setup({ replaySampleRate: 37 })
    t.client.track('boot')
    const sid = t.client.peekSessionId() as string
    for (let i = 0; i < 3; i++) stub.emit(fakeEvent(i, i))
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    const expected = isSampled(`test-app:${sid}`, 37)
    expect(cap.calls.length).toBe(expected ? 1 : 0)
  })

  it('$error 无视采样强制上传（error 插件钩子），且 $error 事件照常入库', async () => {
    const { t, cap, stub } = setup({ replaySampleRate: 0 }, {}, [errorPlugin()])
    t.client.track('boot')
    for (let i = 0; i < 3; i++) stub.emit(fakeEvent(i, i))
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(cap.calls).toHaveLength(0) // 未命中采样：不上传
    const err = new Error('boom')
    window.dispatchEvent(new window.ErrorEvent('error', { message: 'boom', error: err }))
    await settle()
    // 强传：错误发生前的已录缓冲一并带出
    expect(cap.calls).toHaveLength(1)
    expect(decodeChunk(cap.calls[0].payload)).toHaveLength(3)
    // 事件主队列不受影响，$error 正常采集
    await t.client.flush()
    expect(allEvents(t.sent).map((e) => e.event)).toContain('$error')
  })

  it('replayEnabled=false（总开关关）不启动录制，$error 也不传', async () => {
    const { t, cap, stub } = setup({ replayEnabled: false })
    t.client.track('boot')
    expect(stub.calls).toHaveLength(0) // record 未被调用
    expect(t.client.replay).toBeNull() // 挂载点未注册
    window.dispatchEvent(new window.ErrorEvent('error', { message: 'x', error: new Error('x') }))
    await settle()
    expect(cap.calls).toHaveLength(0)
  })

  it('pagehide 收尾块：明文（gzip:false）+ beacon 直发剩余缓冲', async () => {
    const { t, cap, stub } = setup()
    t.client.track('boot')
    for (let i = 0; i < 5; i++) stub.emit(fakeEvent(i, i))
    window.dispatchEvent(new window.Event('pagehide'))
    expect(cap.calls).toHaveLength(1)
    expect(cap.calls[0].preferBeacon).toBe(true)
    expect(cap.calls[0].payload.gzip).toBe(false)
    expect(cap.calls[0].payload.event_count).toBe(5)
    expect(decodeChunk(cap.calls[0].payload).map((e) => e.data.id)).toEqual([0, 1, 2, 3, 4])
  })

  it('visibilitychange → hidden 触发转后台发送（gzip + preferBeacon）', async () => {
    const { t, cap, stub } = setup()
    t.client.track('boot')
    for (let i = 0; i < 3; i++) stub.emit(fakeEvent(i, i))
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    document.dispatchEvent(new window.Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    expect(cap.calls).toHaveLength(1)
    expect(cap.calls[0].preferBeacon).toBe(true)
    expect(cap.calls[0].payload.gzip).toBe(true)
    expect(cap.calls[0].payload.event_count).toBe(3)
  })

  it('回放发送持续失败不阻塞事件主队列', async () => {
    const { t, stub } = setup({}, { send: async () => false })
    t.client.track('boot')
    for (let i = 0; i < 3; i++) stub.emit(fakeEvent(i, i))
    await vi.advanceTimersByTimeAsync(5000)
    await vi.advanceTimersByTimeAsync(60_000) // 经历若干次退避重试
    t.client.track('biz_event')
    await t.client.flush()
    expect(allEvents(t.sent).map((e) => e.event)).toContain('biz_event')
  })

  it('record 隐私选项：默认遮罩输入值、页面文本录原文；password / data-track-mask / cc-* / one-time-code 始终整块不录；不采 canvas', () => {
    const { stub } = setup({ maskSelectors: ['.secret'] })
    expect(stub.calls).toHaveLength(1)
    const opts = stub.calls[0]
    expect(opts.maskAllInputs).toBe(true)
    // 显式传 false 才录输入原值
    destroyAllClients()
    expect(setup({}, { maskAllInputs: false }).stub.calls[0].maskAllInputs).toBe(false)
    destroyAllClients()
    setup({ maskSelectors: ['.secret'] })
    // password 仍由 maskInputOptions 兜底，且整块不录
    expect(opts.maskInputOptions).toEqual({ password: true })
    expect('maskTextSelector' in opts).toBe(false)
    expect(opts.blockSelector).toBe(
      'input[type="password"], [data-track-mask], [autocomplete^="cc-"], [autocomplete="one-time-code"], .secret'
    )
    expect(opts.recordCanvas).toBe(false)
  })

  it('rrweb Meta 事件的 href 按 URL 敏感参数口径脱敏（query 与 hash）', async () => {
    const { t, cap, stub } = setup()
    t.client.track('boot')
    stub.emit({
      type: 4,
      timestamp: 1,
      data: {
        href: 'https://app.example.com/cb?code=abc&page=2#access_token=t1',
        width: 1,
        height: 1
      }
    })
    stub.emit({ type: 3, timestamp: 2, data: { href: 'https://keep.example.com/?code=x' } })
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    const events = cap.calls.flatMap((c) => decodeChunk(c.payload)) as unknown as Array<{
      type: number
      data: { href?: string }
    }>
    const meta = events.find((e) => e.type === 4)
    expect(meta?.data.href).toBe('https://app.example.com/cb?code=***&page=2#access_token=***')
    // 只处理 Meta，其他事件不动
    expect(events.find((e) => e.type === 3)?.data.href).toBe('https://keep.example.com/?code=x')
  })

  it('maskAllInputs=true 时所有输入值录成 ***，始终不录的字段不变', () => {
    const opts = setup({}, { maskAllInputs: true }).stub.calls[0]
    expect(opts.maskAllInputs).toBe(true)
    expect(opts.maskInputOptions).toEqual({ password: true })
    expect(opts.blockSelector).toContain('input[type="password"]')
    expect(opts.blockSelector).toContain('[autocomplete^="cc-"]')
    expect(opts.blockSelector).toContain('[autocomplete="one-time-code"]')
  })

  it('始终不录的选择器能命中 password / data-track-mask / cc-* / one-time-code 字段，普通字段不命中', () => {
    const sel = setup().stub.calls[0].blockSelector
    const make = (html: string) => {
      const d = document.createElement('div')
      d.innerHTML = html
      return d.firstElementChild as Element
    }
    expect(make('<input type="password">').matches(sel)).toBe(true)
    expect(make('<div data-track-mask></div>').matches(sel)).toBe(true)
    expect(make('<input autocomplete="cc-number">').matches(sel)).toBe(true)
    expect(make('<input autocomplete="cc-csc">').matches(sel)).toBe(true)
    expect(make('<input autocomplete="one-time-code">').matches(sel)).toBe(true)
    expect(make('<input autocomplete="email">').matches(sel)).toBe(false)
    expect(make('<input type="text">').matches(sel)).toBe(false)
  })

  it('record 默认每 3 分钟全量快照（rrweb checkoutEveryNms），可自定义或关闭', () => {
    expect(setup().stub.calls[0].checkoutEveryNms).toBe(180_000)
    destroyAllClients()
    expect(setup({}, { checkoutEveryNms: 60_000 }).stub.calls[0].checkoutEveryNms).toBe(60_000)
    destroyAllClients()
    expect('checkoutEveryNms' in setup({}, { checkoutEveryNms: false }).stub.calls[0]).toBe(false)
  })

  it('record 可显式关闭文本遮罩（maskTextSelector=false）', () => {
    const { stub } = setup({}, { maskTextSelector: false })
    expect(stub.calls).toHaveLength(1)
    expect('maskTextSelector' in stub.calls[0]).toBe(false)
  })

  it('selfCheck：输入默认遮罩、回放未设置 maskTextSelector 时 replay 项 warn（不 fail），都设置后 ok', async () => {
    const plain = setup().t
    const r1 = (await plain.client.selfCheck()).items.find((i) => i.id === 'replay')
    expect(r1?.status).toBe('warn')
    expect(r1?.message).toContain('maskTextSelector')
    expect(r1?.message).not.toContain('maskAllInputs')
    destroyAllClients()
    const textOnly = setup({}, { maskTextSelector: '*' }).t
    const r2 = (await textOnly.client.selfCheck()).items.find((i) => i.id === 'replay')
    expect(r2?.status).toBe('ok')
    destroyAllClients()
    const both = setup({}, { maskTextSelector: '*', maskAllInputs: true }).t
    const r3 = (await both.client.selfCheck()).items.find((i) => i.id === 'replay')
    expect(r3?.status).toBe('ok')
  })

  it('record 可开启全页文本遮罩（maskTextSelector=*）', () => {
    const { stub } = setup({}, { maskTextSelector: '*' })
    expect(stub.calls[0].maskTextSelector).toBe('*')
  })

  it('record 可自定义 maskTextSelector', () => {
    const { stub } = setup({}, { maskTextSelector: '.public-ok' })
    expect(stub.calls[0].maskTextSelector).toBe('.public-ok')
  })

  it('多标签页共享同一 session_id 时各自生成独立 URL 安全 segment_id，局部 seq 从 0 递增互不冲突', async () => {
    const cap = captureSend()
    const tab = () => {
      const stub = stubRecord()
      const { client } = createTestClient(
        {
          appKey: 'seg-test',
          replayEnabled: true,
          replaySampleRate: 100,
          plugins: [
            replayPlugin({ record: stub.record, send: cap.send, eventsPerChunk: 2, gzip: null })
          ]
        },
        { kv: sharedKv }
      )
      return { client, stub }
    }
    const { MemoryKeyValueStore } = await import('../src/core/storage')
    const sharedKv = new MemoryKeyValueStore()
    const a = tab()
    const b = tab()
    const sid = a.client.getSessionId()
    b.client.track('boot')
    expect(b.client.peekSessionId()).toBe(sid)
    for (let i = 0; i < 4; i++) {
      a.stub.emit(fakeEvent(i, i))
      b.stub.emit(fakeEvent(i + 10, i))
    }
    await settle()
    const bySeg = new Map<string, number[]>()
    for (const c of cap.calls) {
      expect(c.payload.session_id).toBe(sid)
      expect(c.payload.segment_id).toMatch(/^[a-z0-9_-]{12,16}$/)
      const list = bySeg.get(c.payload.segment_id) ?? []
      list.push(c.payload.seq)
      bySeg.set(c.payload.segment_id, list)
    }
    expect(bySeg.size).toBe(2)
    for (const seqs of bySeg.values()) expect(seqs).toEqual([0, 1])

    // pagehide 同步使用当前 segment_id 与局部 seq 发出，无需异步等锁
    a.stub.emit(fakeEvent(99, 99))
    const before = cap.calls.length
    a.client.replay!.flushFinal()
    expect(cap.calls).toHaveLength(before + 1)
    expect(cap.calls[before].preferBeacon).toBe(true)
    expect(cap.calls[before].payload.seq).toBe(2)
    expect(bySeg.has(cap.calls[before].payload.segment_id)).toBe(true)
  })

  it('同会话页面刷新重启后生成新 segment_id 且 seq 归零；重试复用同一 (segment_id, seq)', async () => {
    const { t, cap, stub } = setup({}, { eventsPerChunk: 1 })
    t.client.track('boot')
    const sid = t.client.peekSessionId()
    cap.state.failTimes = 1
    stub.emit(fakeEvent(1, 1))
    await settle()
    await vi.advanceTimersByTimeAsync(1000)
    const seg1 = cap.calls[0].payload.segment_id
    expect(seg1).toMatch(/^[a-z0-9_-]{12,16}$/)
    expect(cap.calls[1].payload.segment_id).toBe(seg1)
    expect(cap.calls[0].payload.seq).toBe(0)
    expect(cap.calls[1].payload.seq).toBe(0)
    t.client.destroy()

    const next = stubRecord()
    const { client } = createTestClient(
      {
        replayEnabled: true,
        replaySampleRate: 100,
        plugins: [replayPlugin({ record: next.record, send: cap.send, gzip: fakeGzip })]
      },
      { kv: t.kv }
    )
    expect(client.peekSessionId()).toBe(sid)
    next.emit(fakeEvent(2, 2))
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    next.emit(fakeEvent(3, 3))
    client.replay!.flushFinal()
    await settle()
    const seg2 = cap.calls[2].payload.segment_id
    expect(seg2).toMatch(/^[a-z0-9_-]{12,16}$/)
    expect(seg2).not.toBe(seg1)
    expect(cap.calls[3].payload.segment_id).toBe(seg2)
    expect(cap.calls.map(({ payload }) => payload.session_id)).toEqual([sid, sid, sid, sid])
    expect(cap.calls.map(({ payload }) => payload.seq)).toEqual([0, 0, 0, 1])
    expect(cap.calls.map(({ payload }) => decodeChunk(payload)[0].data.id)).toEqual([1, 1, 2, 3])
  })

  it('会话轮换刷新 segment_id，旧会话在途后台块仍保留旧 session_id 与旧 segment_id', async () => {
    let release!: () => void
    const slowGzip = vi.fn(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          release = () => resolve(new ArrayBuffer(4))
        })
    )
    const cap = captureSend()
    const rec = new ReplayRecorder({
      appKey: 'app',
      uploadEnabled: true,
      send: cap.send,
      gzip: slowGzip
    })
    rec.bindSession('first', true)
    rec.push(fakeEvent(1, 1))
    rec.flushHidden()
    await Promise.resolve()
    rec.bindSession('second', true)
    rec.push(fakeEvent(2, 2))
    rec.flushFinal()
    release()
    await settle()
    expect(cap.calls).toHaveLength(2)
    const bySession = new Map(cap.calls.map((c) => [c.payload.session_id, c.payload]))
    expect(bySession.get('first')!.seq).toBe(0)
    expect(bySession.get('second')!.seq).toBe(0)
    expect(bySession.get('first')!.segment_id).not.toBe(bySession.get('second')!.segment_id)
    rec.destroy()
  })

  it('会话轮换：旧会话收尾块先发，新会话缓冲与 seq 重置', async () => {
    const { t, cap, stub } = setup({ sessionTimeout: 60_000 })
    t.client.track('boot')
    const sid1 = t.client.peekSessionId() as string
    for (let i = 0; i < 2; i++) stub.emit(fakeEvent(i, i))
    // 超时后首个事件触发轮换
    t.clock.advance(61_000)
    t.client.track('after_idle')
    const sid2 = t.client.peekSessionId() as string
    expect(sid2).not.toBe(sid1)
    await settle()
    // 旧会话剩余缓冲作为收尾块带走（seq=0）
    expect(cap.calls).toHaveLength(1)
    expect(cap.calls[0].payload.session_id).toBe(sid1)
    expect(cap.calls[0].payload.seq).toBe(0)
    expect(cap.calls[0].payload.event_count).toBe(2)
    // 新会话：seq 从 0 重新自增，缓冲不串旧会话事件
    for (let i = 2; i < 5; i++) stub.emit(fakeEvent(i, i))
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(cap.calls).toHaveLength(2)
    expect(cap.calls[1].payload.session_id).toBe(sid2)
    expect(cap.calls[1].payload.seq).toBe(0)
    expect(decodeChunk(cap.calls[1].payload).map((e) => e.data.id)).toEqual([2, 3, 4])
  })

  it('reset() 解绑会话：缓冲重置，下一事件开启新会话绑定', async () => {
    const { t, cap, stub } = setup()
    t.client.track('boot')
    for (let i = 0; i < 2; i++) stub.emit(fakeEvent(i, i))
    t.client.reset()
    await settle()
    expect(cap.calls).toHaveLength(1) // 旧会话收尾块
    // 无会话期间继续常录但不上传
    for (let i = 2; i < 4; i++) stub.emit(fakeEvent(i, i))
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(cap.calls).toHaveLength(1)
    // 下一事件建会话后恢复上传，缓冲含无会话期事件（同会话口径）
    t.client.track('relogin')
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(cap.calls.length).toBeGreaterThanOrEqual(2)
    expect(cap.calls[1].payload.session_id).toBe(t.client.peekSessionId())
  })

  it('client.replay 挂载点随插件注册/摘除', () => {
    const { t } = setup()
    expect(t.client.replay).not.toBeNull()
    t.client.destroy()
    expect(t.client.replay).toBeNull()
  })

  it('未建会话时连续 reset 也丢弃旧缓冲，授权重开换段，旧 emit 不复活', async () => {
    const { t, cap, stub } = setup()
    stub.emit(fakeEvent(1, 1))
    t.client.reset()
    stub.emit(fakeEvent(2, 2))
    t.client.reset()
    t.client.getSessionId()
    stub.emit(fakeEvent(3, 3))
    t.client.replay!.flushFinal()
    t.client.optOut()
    t.client.grantConsent()
    stub.emit(fakeEvent(4, 4))
    stub.calls[1].emit(fakeEvent(5, 5))
    t.client.replay!.flushFinal()
    await settle()
    const chunks = cap.calls.map(({ payload }) => payload)
    expect(chunks.flatMap((p) => decodeChunk(p).map((e) => e.data.id))).toEqual([3, 5])
    expect(chunks[0].session_id).toBe(chunks[1].session_id)
    expect(chunks[0].segment_id).not.toBe(chunks[1].segment_id)
    expect(chunks.map((p) => p.seq)).toEqual([0, 0])
  })

  it('刷新时旧会话已过期，初始快照归入首次打点创建的新段', async () => {
    const { kv, clock, client: old } = createTestClient()
    const expired = old.getSessionId()
    old.destroy()
    clock.advance(11)
    const cap = captureSend()
    const stub = stubRecord()
    const { client, sent } = createTestClient(
      {
        sessionTimeout: 10,
        replayEnabled: true,
        replaySampleRate: 100,
        plugins: [replayPlugin({ record: stub.record, send: cap.send, gzip: null })]
      },
      { kv, clock }
    )
    expect(client.peekSessionId()).toBeNull()
    stub.emit(fakeEvent(1, 1))
    const current = client.getSessionId()
    expect(current).not.toBe(expired)
    client.replay!.flushFinal()
    await client.flush()
    expect(cap.calls).toHaveLength(1)
    expect(cap.calls[0].payload).toMatchObject({ session_id: current, seq: 0 })
    expect(allEvents(sent).map((e) => [e.event, e.session_id])).toEqual([
      ['$session_end', expired],
      ['$session_start', current]
    ])
  })

  it('rrweb 停止抛错仍能移除监听器、定时器与迟到的编码任务', async () => {
    let emit!: ReplayRecordOptions['emit']
    const { t, cap } = setup(
      {},
      {
        eventsPerChunk: 1,
        record: (options) => {
          emit = options.emit
          return () => {
            throw new Error('v1')
          }
        }
      }
    )
    t.client.getSessionId()
    emit(fakeEvent(1, 1))
    t.client.optOut()
    expect(t.client.replay).toBeNull()
    t.client.grantConsent()
    window.dispatchEvent(new Event('pagehide'))
    await settle()
    t.client.destroy()
    expect(cap.calls).toHaveLength(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

// ---------------------------------------------------------------- 配置下发

describe('replay 配置下发（下次启动生效）', () => {
  const CONFIG_KEY = 'mst:test-app:config'

  it('默认：replayEnabled=false、replaySampleRate=10', () => {
    const t = createTestClient()
    expect(t.client.options.replayEnabled).toBe(false)
    expect(t.client.options.replaySampleRate).toBe(10)
  })

  it('缓存配置开启回放并下发采样率；远端可双向关停', () => {
    const t = createTestClient()
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ replayEnabled: 1, replaySampleRate: 25 }))
    const t2 = createTestClient({}, { kv: t.kv })
    expect(t2.client.options.replayEnabled).toBe(true)
    expect(t2.client.options.replaySampleRate).toBe(25)
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ replayEnabled: 0 }))
    const t3 = createTestClient({ replayEnabled: true }, { kv: t.kv })
    expect(t3.client.options.replayEnabled).toBe(false)
  })

  it('回放采样率收拢 0-100', () => {
    const t = createTestClient()
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ replayEnabled: true, replaySampleRate: 250 }))
    const t2 = createTestClient({}, { kv: t.kv })
    expect(t2.client.options.replaySampleRate).toBe(100)
  })
})

describe('回放管道背压与共享卸载预算', () => {
  it.each(['gzip', 'send'])('%s 停滞也只保留 128 块，保留在途块和最近的块', async (stage) => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const seq: number[] = []
    const gzip = vi.fn(async (body: string) => {
      if (stage === 'gzip') await gate
      return fakeGzip(body)
    })
    const rec = new ReplayRecorder({
      appKey: 'app-1', uploadEnabled: true, eventsPerChunk: 1, gzip,
      send: async (payload) => {
        seq.push(payload.seq)
        if (stage === 'send') await gate
        return true
      }
    })
    rec.bindSession('s1', true)
    rec.push(fakeEvent(0, 0))
    await settle()
    for (let i = 1; i <= 1000; i++) rec.push(fakeEvent(i, i))
    await settle(600)
    if (stage === 'gzip') expect(gzip).toHaveBeenCalledOnce()
    expect(seq).toHaveLength(stage === 'send' ? 1 : 0)
    release()
    await settle(900)
    // 发送被占用时，第二块已进入独立编码器，同样不可驱逐。
    const active = stage === 'gzip' ? [0] : [0, 1]
    const waiting = 128 - active.length
    expect(seq).toEqual([...active, ...Array.from({ length: waiting }, (_, i) => 1001 - waiting + i)])
    rec.destroy()
  })

  it('未选中会话的原始缓冲也按块数滚动淘汰', async () => {
    const cap = captureSend()
    const rec = new ReplayRecorder({
      appKey: 'app-1', uploadEnabled: true, send: cap.send, eventsPerChunk: 1
    })
    rec.bindSession('s1', false)
    for (let i = 0; i < 500; i++) rec.push(fakeEvent(i, i))
    rec.forceUpload()
    await settle(600)
    expect(cap.calls).toHaveLength(128)
    expect(decodeChunk(cap.calls[0].payload)[0].data.id).toBe(372)
    rec.destroy()
  })

  it('跨段在途、待发 base64 和原始事件共享 10 MiB，压缩膨胀后仍丢最旧的待发块', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const sent: Array<[string, number, number]> = []
    const rec = new ReplayRecorder({
      appKey: 'app-1', uploadEnabled: true, eventsPerChunk: 1,
      send: async (p) => {
        sent.push([p.session_id, p.seq, p.payload.length])
        await gate
        return true
      }
    })
    rec.bindSession('s1', true)
    rec.push(bigEvent(0, 0, CHUNK_MAX_BYTES - 256))
    await settle()
    rec.bindSession('v1', true)
    for (let i = 0; i < 12; i++) {
      rec.push(bigEvent(i, i, CHUNK_MAX_BYTES - 256))
      await settle()
    }
    expect(sent).toHaveLength(1)
    release()
    await settle(50)
    expect(sent.map(([sid, seq]) => [sid, seq])).toEqual([
      ['s1', 0], ['v1', 6], ['v1', 7], ['v1', 8], ['v1', 9], ['v1', 10], ['v1', 11]
    ])
    expect(sent.reduce((sum, row) => sum + row[2], 0)).toBeLessThanOrEqual(10 * 1024 * 1024)
    rec.destroy()
  })

  it.each(['plain', 'gzip'])('%s 单快照 Base64 超过 1,442,802 时只丢超限块，不重试', async (mode) => {
    const cap = captureSend()
    const log = vi.fn()
    const maxRaw = Math.floor(1_442_802 / 4) * 3
    const rec = new ReplayRecorder({
      appKey: 'app-1', uploadEnabled: true, eventsPerChunk: 1, send: cap.send, log,
      gzip: mode === 'gzip' ? async (body) => new TextEncoder().encode(body).buffer : undefined
    })
    rec.bindSession('s1', true)
    const snapshot = { type: 2, timestamp: 1, data: 'v1' }
    const pad = maxRaw - byteLength(JSON.stringify([snapshot]))
    rec.push({ ...snapshot, data: snapshot.data + 'v'.repeat(pad) })
    rec.push({ ...snapshot, data: snapshot.data + 'v'.repeat(pad + 1) })
    rec.push(fakeEvent(2, 2))
    await settle()
    expect(cap.calls.map((c) => c.payload.seq)).toEqual([0, 2])
    expect(cap.calls[0].payload.payload).toHaveLength(1_442_800)
    expect(log).toHaveBeenCalledOnce()
    rec.destroy()
  })

  it.each(['flushFinal', 'flushHidden'] as const)('%s 序列化后精确扣除 UTF-8，差一个字节也不能发送', async (method) => {
    const cap = captureSend()
    const rec = new ReplayRecorder({
      appKey: 'v界', uploadEnabled: true, send: cap.send
    })
    const send = async () => {
      rec.push(fakeEvent(1, 1))
      rec[method]()
      await settle()
    }
    rec.bindSession('s1', true)
    await send()
    const wire = byteLength(JSON.stringify(cap.calls[0].payload))
    expect(unloadBudget.remaining).toBe(65536 - wire)
    unloadBudget.remaining = wire - 1
    await send()
    expect(cap.calls).toHaveLength(1)
    expect(unloadBudget.remaining).toBe(wire - 1)
    unloadBudget.remaining = wire
    await send()
    expect(cap.calls).toHaveLength(2)
    expect(unloadBudget.remaining).toBe(0)
    rec.destroy()
  })

  it('普通事件和多个回放实例共用页面预算，不在 pagehide 重置', async () => {
    const t = createTestClient({}, { unloadBudget })
    t.client.track('v1')
    await t.client.flushBeacon()
    const eventBytes = t.sent.reduce((n, row) => n + byteLength(JSON.stringify(row.payload)), 0)
    expect(eventBytes).toBeGreaterThan(0)
    expect(unloadBudget.remaining).toBe(65536 - eventBytes)
    const cap = captureSend()
    for (let i = 0; i < 2; i++) {
      const rec = new ReplayRecorder({ appKey: 'app-1', uploadEnabled: true, send: cap.send })
      rec.bindSession('s1', true)
      rec.push(bigEvent(1, 1, 30 * 1024))
      rec.flushFinal()
      rec.destroy()
    }
    expect(cap.calls).toHaveLength(1)
    expect(unloadBudget.remaining).toBe(65536 - eventBytes - byteLength(JSON.stringify(cap.calls[0].payload)))
    t.client.track('v1')
    const left = unloadBudget.remaining
    await t.client.flushBeacon()
    expect(unloadBudget.remaining).toBeLessThan(left)
  })

  it('后台块重试也要重新预留额度，耗尽后停止', async () => {
    vi.useFakeTimers()
    try {
      const cap = captureSend()
      cap.state.fail = true
      const rec = new ReplayRecorder({ appKey: 'app-1', uploadEnabled: true, send: cap.send })
      rec.bindSession('s1', true)
      rec.push(fakeEvent(1, 1))
      rec.flushHidden()
      await settle()
      expect(cap.calls).toHaveLength(1)
      unloadBudget.remaining = 0
      await vi.advanceTimersByTimeAsync(1000)
      expect(vi.getTimerCount()).toBe(0)
      expect(cap.calls).toHaveLength(1)
      rec.destroy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('独立入口先启动也初始化预算和页面作用域', () => {
    const key = Symbol.for('@mugsun/track-web/page')
    const root = globalThis as typeof globalThis & {
      [key]?: { scopes: Map<string, unknown>; budget: { remaining: number } }
    }
    const previous = root[key]
    const cap = captureSend()
    const rec = new ReplayRecorder({ appKey: 'app-1', uploadEnabled: true, send: cap.send })
    try {
      delete root[key]
      rec.bindSession('s1', true)
      rec.push(fakeEvent(1, 1))
      rec.flushFinal()
      const state = Reflect.get(root, key)!
      expect(state.scopes).toBeInstanceOf(Map)
      expect(state.budget.remaining).toBe(65536 - byteLength(JSON.stringify(cap.calls[0].payload)))
    } finally {
      root[key] = previous
      rec.destroy()
    }
  })
})

describe('回放默认传输及卸载接管', () => {
  it('独立传输先尝试 beacon，失败后用 keepalive，撤回同步取消，禁止再降级', async () => {
    const stub = stubRecord()
    const beacon = vi.fn(() => false)
    const fetch = vi.fn<typeof window.fetch>(() => new Promise(() => {}))
    const xhr = vi.spyOn(XMLHttpRequest.prototype, 'send')
    vi.stubGlobal('fetch', fetch)
    vi.stubGlobal('navigator', { sendBeacon: beacon })
    try {
      const t = createTestClient({
        appKey: 'app-1', endpoint: 'https://api.example.test',
        replayEnabled: true, replaySampleRate: 100,
        plugins: [replayPlugin({ record: stub.record, gzip: null })]
      })
      t.client.getSessionId()
      stub.emit(fakeEvent(1, 1))
      t.client.replay!.flushFinal()
      expect(beacon).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledOnce()
      const [url, req] = fetch.mock.calls[0]
      expect(url).toBe('https://api.example.test/track/replay')
      expect(req).toMatchObject({ keepalive: true, method: 'POST', credentials: 'omit' })
      expect(unloadBudget.remaining).toBe(65536 - byteLength(req!.body as string))
      t.client.optOut()
      expect(req!.signal!.aborted).toBe(true)
      await settle()
      expect(xhr).not.toHaveBeenCalled()
    } finally {
      xhr.mockRestore()
    }
  })

  it('网络拒绝后降级 XHR，保留超时、请求头和同步取消', async () => {
    const stub = stubRecord()
    const abort = vi.fn()
    const send = vi.fn()
    const setRequestHeader = vi.fn()
    const xhr = { open: vi.fn(), abort, send, setRequestHeader, timeout: 0 }
    vi.stubGlobal('fetch', async () => { throw new Error('v1') })
    vi.stubGlobal('XMLHttpRequest', class { constructor() { return xhr } })
    const t = createTestClient({
      appKey: 'app-1', endpoint: 'https://api.example.test', headers: { 'X-V1': 'v1' },
      replayEnabled: true, replaySampleRate: 100, requestTimeout: 250,
      plugins: [replayPlugin({ record: stub.record, gzip: null, eventsPerChunk: 1 })]
    })
    t.client.getSessionId()
    stub.emit(fakeEvent(1, 1))
    await settle()
    expect(send).toHaveBeenCalledOnce()
    expect(setRequestHeader).toHaveBeenCalledWith('X-V1', 'v1')
    expect(xhr.timeout).toBe(250)
    t.client.destroy()
    expect(abort).toHaveBeenCalledOnce()
  })

  it('卸载同步接管后，悬挂的旧 gzip 不阻塞恢复后的新块', async () => {
    const cap = captureSend()
    const gzip = vi.fn(fakeGzip).mockImplementationOnce(() => new Promise(() => {}))
    const rec = new ReplayRecorder({
      appKey: 'app-1', uploadEnabled: true, eventsPerChunk: 1, send: cap.send, gzip
    })
    rec.bindSession('s1', true)
    rec.push(fakeEvent(1, 1))
    rec.flushFinal()
    rec.push(fakeEvent(2, 2))
    await settle()
    expect(cap.calls.map(({ payload }) => [payload.seq, payload.gzip])).toEqual([[0, false], [1, true]])
    rec.destroy()
  })
})
