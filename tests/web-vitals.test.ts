// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { webVitalsPlugin } from '../src/plugins/web-vitals'
import { allEvents, createTestClient, destroyAllClients } from './helpers'

afterEach(() => {
  destroyAllClients()
  vi.unstubAllGlobals()
})

describe('web-vitals 插件', () => {
  it.each(['single', 'multiple'])('%s 回调的 CLS 均为 170，忽略近期输入', async (mode) => {
    type Shift = { value: number; hadRecentInput?: boolean }
    let emit!: (entries: Shift[]) => void
    vi.stubGlobal('PerformanceObserver', class {
      static supportedEntryTypes = ['layout-shift']
      constructor(cb: (list: { getEntries(): unknown[] }) => void) {
        emit = (entries) => cb({ getEntries: () => entries })
      }
      observe() {}
      disconnect() {}
    })
    const t = createTestClient({ plugins: [webVitalsPlugin()] })
    await t.client.flush()
    const shifts = [{ value: 0.1 }, { value: 0.05 }, { value: 1, hadRecentInput: true }, { value: 0.02 }]
    if (mode === 'single') emit(shifts)
    else for (const shift of shifts) emit([shift])
    window.dispatchEvent(new window.Event('pagehide'))
    const metrics = allEvents(t.sent).filter((e) => e.event === '$web_vitals')
    expect(metrics.map((e) => e.props)).toEqual([{ metric: 'cls', value: 170 }])
  })

  it('无 PerformanceObserver 环境静默跳过，不影响其他事件', async () => {
    // happy-dom 无 PerformanceObserver：插件应直接 no-op
    const t = createTestClient({ plugins: [webVitalsPlugin()] })
    t.client.track('normal')
    await t.client.flush()
    expect(allEvents(t.sent).map((e) => e.event)).toContain('normal')
    expect(allEvents(t.sent).filter((e) => e.event === '$web_vitals')).toHaveLength(0)
  })
})

describe('Web Vitals 再授权与已缓存条目', () => {
  function observers() {
    const entries: Record<string, object> = {
      paint: { name: 'first-contentful-paint', startTime: 10 },
      navigation: { responseStart: 20 },
      'largest-contentful-paint': { startTime: 30 },
      event: { duration: 40 },
      'layout-shift': { value: 0.05 }
    }
    const installed: Observer[] = []
    class Observer {
      static supportedEntryTypes = Object.keys(entries)
      type = ''
      buffered = false
      disconnect = vi.fn()
      constructor(private cb: (list: { getEntries(): unknown[] }) => void) {}
      observe(opts: { type: string; buffered: boolean }) {
        this.type = opts.type
        this.buffered = opts.buffered
        installed.push(this)
      }
      emit(value = entries[this.type]) {
        this.cb({ getEntries: () => [value] })
      }
    }
    vi.stubGlobal('PerformanceObserver', Observer)
    return installed
  }

  it('FCP 与 TTFB 各自完成时断开，五种指标再授权后均不上报第二次', async () => {
    const list = observers()
    const t = createTestClient({ plugins: [webVitalsPlugin()] })
    const track = vi.spyOn(t.client, 'track')
    expect(list).toHaveLength(5)
    const paint = list.find((po) => po.type === 'paint')!
    paint.emit({ name: 'first-paint', startTime: 1 })
    expect(paint.disconnect).not.toHaveBeenCalled()
    for (const po of list) {
      expect(po.buffered).toBe(true)
      po.emit()
      expect(po.disconnect).toHaveBeenCalledTimes(['paint', 'navigation'].includes(po.type) ? 1 : 0)
    }
    paint.emit({ name: 'first-contentful-paint', startTime: 99 })
    window.dispatchEvent(new window.Event('pagehide'))
    await t.client.flush()
    t.client.optOut()
    t.client.optIn()
    for (const po of list) po.emit()
    window.dispatchEvent(new window.Event('pagehide'))
    const calls = track.mock.calls.filter(([event]) => event === '$web_vitals')
    expect(calls.map(([, p]) => [p?.metric, p?.value])).toEqual([
      ['lcp', 30], ['inp', 40], ['cls', 50], ['fcp', 10], ['ttfb', 20]
    ])
    expect(list).toHaveLength(5)
    for (const po of list) expect(po.disconnect).toHaveBeenCalledOnce()
  })

  it('只跳过已上报指标，旧回调不复活，其他客户端独立统计', () => {
    const list = observers()
    const plugin = webVitalsPlugin()
    const a = createTestClient({ plugins: [plugin] })
    const track = vi.spyOn(a.client, 'track')
    list.find((po) => po.type === 'paint')!.emit()
    window.dispatchEvent(new window.Event('pagehide'))
    a.client.optOut()
    a.client.optIn()
    expect(list.slice(5).map((po) => po.type)).not.toContain('paint')
    const b = createTestClient({ plugins: [plugin] })
    const other = vi.spyOn(b.client, 'track')
    for (const po of list) po.emit()
    window.dispatchEvent(new window.Event('pagehide'))
    expect(track.mock.calls.map(([, p]) => p?.metric)).toEqual(['fcp', 'lcp', 'inp', 'cls', 'ttfb'])
    expect(other.mock.calls.map(([, p]) => p?.metric)).toEqual(['lcp', 'inp', 'cls', 'fcp', 'ttfb'])
  })
})
