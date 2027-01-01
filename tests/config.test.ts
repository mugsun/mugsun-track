import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveOptions, type ConfigFetcher } from '../src/core/config'
import { MemoryKeyValueStore } from '../src/core/storage'
import { allEvents, createTestClient, destroyAllClients } from './helpers'

afterEach(() => {
  destroyAllClients()
  vi.useRealTimers()
})

const CONFIG_KEY = 'mst:test-app:config'

it('缺少任一必填项时同时提示 appKey 和 endpoint', () => {
  expect(() => resolveOptions({ appKey: '', endpoint: 'https://api.example.test' })).toThrow(/appKey.*endpoint/)
  expect(() => resolveOptions({ appKey: 'v1', endpoint: '' })).toThrow(/appKey.*endpoint/)
})

it('合并默认配置保留显式 0、false 和空字符串，各实例独立持有遮罩列表', () => {
  const input = {
    appKey: 'defaults',
    endpoint: ' https://t.example.com/ ',
    sampleRate: 0,
    enabled: false,
    storagePrefix: '',
    maskSelectors: ['.a'],
    debug: undefined
  }
  const first = resolveOptions(input)
  const second = resolveOptions(input)
  expect(first).toMatchObject({
    endpoint: 'https://t.example.com',
    sampleRate: 0,
    enabled: false,
    storagePrefix: '',
    debug: false,
    requireConsent: false,
    respectDnt: true,
    replayEnabled: false
  })
  first.maskSelectors.push('.b')
  expect(second.maskSelectors).toEqual(['.a'])
  expect(input.maskSelectors).toEqual(['.a'])
})

describe('配置下发（下次启动生效）', () => {
  it('关闭、重启、离线、重新开启：明确收到开启前不采集，恢复后不再轮询', async () => {
    vi.useFakeTimers()
    const configFetcher = vi
      .fn<ConfigFetcher>()
      .mockResolvedValueOnce({ enabled: 0, sampleRate: 0 })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ enabled: false })
      .mockResolvedValueOnce({ enabled: 1, sampleRate: 100, maskSelectors: ['.private'] })
    const first = createTestClient({ fetchRemoteConfig: true }, { configFetcher })
    await vi.advanceTimersByTimeAsync(0)
    first.client.destroy()
    const { kv } = first
    const setup = vi.fn()
    const { client, sent } = createTestClient(
      { fetchRemoteConfig: true, plugins: [{ name: 'spy', setup }] },
      { configFetcher, kv }
    )
    await vi.advanceTimersByTimeAsync(60_000)
    expect(JSON.parse(kv.getItem(CONFIG_KEY)!)).toEqual({ enabled: 0, sampleRate: 0 })
    await vi.advanceTimersByTimeAsync(119_999)
    expect(client.track('blocked')).toBeNull()
    expect(setup).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(client.isEnabled()).toBe(true)
    expect(setup).toHaveBeenCalledOnce()
    client.track('resumed')
    await client.flush()
    expect(allEvents(sent).map((e) => e.event)).toContain('resumed')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(configFetcher).toHaveBeenCalledTimes(5)
    expect(JSON.parse(kv.getItem(CONFIG_KEY)!).enabled).toBe(1)
    expect(client.options.maskSelectors).toEqual(['.private'])
  })

  it('本地禁止、DNT/GPC、未授权或禁止拉配置时不复查', async () => {
    vi.useFakeTimers()
    const kv = new MemoryKeyValueStore()
    kv.setItem(CONFIG_KEY, '{"enabled":false}')
    const configFetcher = vi.fn(async () => ({ enabled: true }))
    const deps = { kv, configFetcher }
    const opts = { fetchRemoteConfig: true }
    createTestClient({ ...opts, enabled: false }, deps)
    createTestClient(opts, { ...deps, isDnt: () => true })
    createTestClient({ ...opts, respectGpc: true }, { ...deps, isGpc: () => true })
    createTestClient({ fetchRemoteConfig: false }, deps)
    const { client } = createTestClient({ ...opts, requireConsent: true }, deps)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(configFetcher).not.toHaveBeenCalled()
    client.grantConsent()
    await vi.advanceTimersByTimeAsync(0)
    expect(configFetcher).toHaveBeenCalledOnce()
    expect(client.isEnabled()).toBe(true)
  })

  it.each(['optOut', 'destroy'] as const)('%s 后迟到的复查响应不重启采集', async (action) => {
    vi.useFakeTimers()
    const kv = new MemoryKeyValueStore()
    kv.setItem(CONFIG_KEY, '{"enabled":false}')
    const configFetcher = vi.fn(async () => ({ enabled: true }))
    const { client } = createTestClient({ fetchRemoteConfig: true }, { kv, configFetcher })
    client[action]()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(configFetcher).toHaveBeenCalledOnce()
    expect(client.isEnabled()).toBe(false)
    expect(kv.getItem(CONFIG_KEY)).toBe('{"enabled":false}')
  })

  it('缓存的 sampleRate=0 在启动时生效：全部丢弃', async () => {
    const t = createTestClient()
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ sampleRate: 0 }))
    const t2 = createTestClient({}, { kv: t.kv })
    t2.client.track('sampled_out')
    await t2.client.flush()
    expect(t2.sent).toHaveLength(0)
  })

  it('缓存的 enabled=false 关闭采集', async () => {
    const t = createTestClient()
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ enabled: false }))
    const t2 = createTestClient({}, { kv: t.kv })
    t2.client.track('disabled_event')
    await t2.client.flush()
    expect(t2.sent).toHaveLength(0)
    expect(t2.client.isEnabled()).toBe(false)
  })

  it('缓存的 maskSelectors 合并进配置', () => {
    const t = createTestClient({ maskSelectors: ['.local'] })
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ maskSelectors: '.remote-a, .remote-b' }))
    const t2 = createTestClient({ maskSelectors: ['.local'] }, { kv: t.kv })
    expect(t2.client.options.maskSelectors).toEqual(['.local', '.remote-a', '.remote-b'])
  })

  it('拉取的新配置只写缓存，本次不生效（下次启动生效）', async () => {
    let fetchedUrl = ''
    const t = createTestClient(
      { fetchRemoteConfig: true },
      {
        configFetcher: async (url) => {
          fetchedUrl = url
          return { sampleRate: 0 }
        }
      }
    )
    await new Promise((r) => setTimeout(r, 0))
    expect(fetchedUrl).toBe('https://t.example.com/track/config?app_key=test-app')
    // 已写入缓存
    expect(t.kv.getItem(CONFIG_KEY)).toContain('"sampleRate":0')
    // 本次仍按 sampleRate=100 采集
    t.client.track('still_tracked')
    await t.client.flush()
    expect(allEvents(t.sent).map((e) => e.event)).toContain('still_tracked')
    // 下次启动生效
    const t2 = createTestClient({}, { kv: t.kv })
    t2.client.track('next_boot')
    await t2.client.flush()
    expect(t2.sent).toHaveLength(0)
  })

  it('配置拉取失败不影响采集', async () => {
    const t = createTestClient(
      { fetchRemoteConfig: true },
      {
        configFetcher: async () => {
          throw new Error('config down')
        }
      }
    )
    await new Promise((r) => setTimeout(r, 0))
    t.client.track('ok')
    await t.client.flush()
    expect(allEvents(t.sent).map((e) => e.event)).toContain('ok')
  })

  it('缓存的 geoEnabled=true 在启动时落到 options', () => {
    const t = createTestClient()
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ geoEnabled: true }))
    const t2 = createTestClient({}, { kv: t.kv })
    expect(t2.client.options.geoEnabled).toBe(true)
  })
})

it('异步钩子非法限制回归有限默认值，保留显式本地开关和零值', () => {
  const config = resolveOptions({
    appKey: 'app-1', endpoint: 'https://api.example.test', beforeSendTimeoutMs: Infinity,
    maxPendingBeforeSend: 0, geoEnabled: false, apiBodyMaxBytes: 0, release: ''
  })
  expect(config).toMatchObject({ beforeSendTimeoutMs: 5000, maxPendingBeforeSend: 200,
    geoEnabled: false, apiBodyMaxBytes: 0, release: '' })
})
