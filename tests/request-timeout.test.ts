import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectReceipt, createBrowserTransportDeps } from '../src/adapters'
import { Transport } from '../src/core/transport'
import { createTestClient, destroyAllClients } from './helpers'

afterEach(() => {
  destroyAllClients()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('采集请求超时', () => {
  it.each(['resolve', 'reject', 'xhr'])('%s 提前结束后立即清除截止计时器', async (mode) => {
    vi.useFakeTimers()
    const transport = new Transport('/collect', {
      fetch: async () => {
        if (mode !== 'resolve') throw new Error('v1')
        return { ok: true, status: 204 }
      },
      xhr: mode === 'xhr' ? async () => { throw new Error('v2') } : undefined
    })
    const result = await transport.sendDetailed({}, { requestTimeout: 25 })
    expect(result.ok).toBe(mode === 'resolve')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('在途请求销毁时立即取消、释放 flush，迟到的拒绝不会重发或泄漏', async () => {
    vi.useFakeTimers()
    let reject!: (error: Error) => void
    const pending = new Promise<never>((_, fail) => { reject = fail })
    const fetch = vi.fn().mockReturnValue(pending)
    const xhr = vi.fn()
    const transport = new Transport('/collect', { fetch, xhr })
    const { client } = createTestClient({ requestTimeout: 25 }, { transport })
    client.track('a')
    const flushing = client.flush()
    await vi.advanceTimersByTimeAsync(0)
    const signal = fetch.mock.calls[0][1].signal
    expect(signal.aborted).toBe(false)
    client.destroy()
    expect(signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(await flushing).toBe(false)
    reject(new Error('v1'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(xhr).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('共用 Transport 的客户端独立取消，已完成请求不再随销毁中止', async () => {
    vi.useFakeTimers()
    let complete!: () => void
    const pending = new Promise<void>((resolve) => { complete = resolve })
    const fetch = vi.fn().mockImplementation(async () => {
      await pending
      return { ok: true, status: 204 }
    })
    const transport = new Transport('/collect', { fetch })
    const a = createTestClient({}, { transport }).client
    const b = createTestClient({}, { transport }).client
    await Promise.all([a.flush(), b.flush()])
    a.track('a')
    const first = a.flush()
    b.track('b')
    const second = b.flush()
    const signals = fetch.mock.calls.map(([, init]) => init.signal)
    a.destroy()
    expect(await first).toBe(false)
    expect(signals.map((s) => s.aborted)).toEqual([true, false])
    complete()
    expect(await second).toBe(true)
    b.destroy()
    expect(signals[1].aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('无 AbortController 时仍按时失败，迟到的 fetch 异常不触发 XHR', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('AbortController', undefined)
    let reject!: () => void
    const fetch = () => new Promise<never>((_, fail) => { reject = fail })
    const xhr = vi.fn()
    const transport = new Transport('/collect', { fetch, xhr })
    const pending = transport.sendDetailed({}, { requestTimeout: 25 })
    await vi.advanceTimersByTimeAsync(25)
    expect((await pending).ok).toBe(false)
    reject()
    await Promise.resolve()
    expect(xhr).not.toHaveBeenCalled()
  })

  it.each(['fetch', 'body'])('%s 挂起时取消请求，结束共享 flush，退避后正常重试', async (phase) => {
    vi.useFakeTimers()
    const pending = new Promise<never>(() => {})
    const text = vi.fn(() => pending)
    const fetch = vi.fn()
      .mockResolvedValueOnce(phase === 'fetch' ? pending : { ok: true, status: 200, text })
      .mockResolvedValue(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetch)
    const xhr = vi.fn()
    const transport = new Transport('/collect', { ...createBrowserTransportDeps(collectReceipt), xhr })
    const { client } = createTestClient({ requestTimeout: 25, retryBaseDelay: 50 }, { transport })
    client.track('v1')
    const first = client.flush()
    expect(client.flush()).toBe(first)
    await vi.advanceTimersByTimeAsync(24)
    const signal = fetch.mock.calls[0][1].signal
    expect(signal.aborted).toBe(false)
    if (phase === 'body') expect(text).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
    expect(await first).toBe(false)
    expect(xhr).not.toHaveBeenCalled()
    expect(client.queueSize).toBe(2)
    await vi.advanceTimersByTimeAsync(50)
    expect(await client.flush()).toBe(true)
    expect(client.queueSize).toBe(0)
    expect(fetch).toHaveBeenCalledTimes(2)
    client.destroy()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['ontimeout', 'onabort', 'pending'])('XHR %s 只结算一次，迟到的 load 不解析回执', async (end) => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', undefined)
    const xhr = { open() {}, send() {}, setRequestHeader() {}, abort: vi.fn(), status: 200 }
    vi.stubGlobal('XMLHttpRequest', class { constructor() { return xhr } })
    const receipt = vi.fn()
    const transport = new Transport('/collect', createBrowserTransportDeps(receipt))
    const result = transport.sendDetailed({}, { requestTimeout: 25 })
    const req = xhr as unknown as XMLHttpRequest
    expect(req.timeout).toBe(25)
    const lateLoad = req.onload!.bind(req)
    if (end === 'pending') {
      await vi.advanceTimersByTimeAsync(25)
      expect(xhr.abort).toHaveBeenCalledOnce()
    } else {
      if (end === 'onabort') req.onabort!({} as ProgressEvent)
      else req.ontimeout!({} as ProgressEvent)
    }
    lateLoad({} as ProgressEvent)
    expect(await result).toEqual({ ok: false, status: 0 })
    expect(receipt).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([0, -1, Infinity, NaN, 2 ** 32])('无效超时 %s 回退有限默认值', (requestTimeout) => {
    expect(createTestClient({ requestTimeout }).client.options.requestTimeout).toBe(10_000)
  })
})
