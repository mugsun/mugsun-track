// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserContextProvider } from '../src/adapters'
import { MemoryKeyValueStore } from '../src/core/storage'
import { maskSensitiveBody } from '../src/plugins/api-monitor/uploader'
import type { TrackPlugin } from '../src/types'
import { allEvents, createTestClient, destroyAllClients } from './helpers'

afterEach(() => {
  destroyAllClients()
  vi.restoreAllMocks()
})

describe('PIPL 合规：optOut 重载零副作用与 requireConsent 同意门控', () => {
  it('optOut() 持久化后重载：零 localStorage 落盘、零插件挂载、零 /track/config 外联', () => {
    const kv = new MemoryKeyValueStore()
    kv.setItem('mst:test-app:optout', '1')
    const setSpy = vi.spyOn(kv, 'setItem')
    const setupSpy = vi.fn()
    const configFetcher = vi.fn(async () => ({ enabled: true }))
    const plugin: TrackPlugin = { name: 'spy', setup: setupSpy }

    const t = createTestClient(
      { fetchRemoteConfig: true, plugins: [plugin] },
      { kv, configFetcher }
    )
    expect(t.client.isOptedOut()).toBe(true)
    expect(t.client.isEnabled()).toBe(false)
    expect(setSpy).not.toHaveBeenCalled()
    expect(kv.getItem('mst:test-app:identity')).toBeNull()
    expect(setupSpy).not.toHaveBeenCalled()
    expect(configFetcher).not.toHaveBeenCalled()
    expect(t.client.track('blocked')).toBeNull()
  })

  it('会话内 optOut() 卸载已挂载插件，optIn() 后重新启动插件并恢复采集', async () => {
    const teardownSpy = vi.fn()
    const setupSpy = vi.fn(() => teardownSpy)
    const plugin: TrackPlugin = { name: 'spy', setup: setupSpy }
    const t = createTestClient({ plugins: [plugin] })

    expect(setupSpy).toHaveBeenCalledTimes(1)
    t.client.optOut()
    expect(teardownSpy).toHaveBeenCalledTimes(1)
    expect(t.client.isEnabled()).toBe(false)

    t.client.optIn()
    expect(setupSpy).toHaveBeenCalledTimes(2)
    expect(t.client.isEnabled()).toBe(true)
    t.client.track('resumed')
    await t.client.flush()
    expect(allEvents(t.sent).map((e) => e.event)).toContain('resumed')
  })

  it('requireConsent=true：授权前零落盘/零挂载/零外联；grantConsent() 后平滑启动且重载保持', async () => {
    const kv = new MemoryKeyValueStore()
    const setSpy = vi.spyOn(kv, 'setItem')
    const setupSpy = vi.fn()
    const configFetcher = vi.fn(async () => ({ enabled: true }))
    const plugin: TrackPlugin = { name: 'spy', setup: setupSpy }

    const t = createTestClient(
      { requireConsent: true, fetchRemoteConfig: true, plugins: [plugin] },
      { kv, configFetcher, ping: async () => ({ status: 200, enabled: true }) }
    )

    expect(t.client.hasConsent()).toBe(false)
    expect(t.client.isEnabled()).toBe(false)
    expect(setSpy).not.toHaveBeenCalled()
    expect(kv.getItem('mst:test-app:identity')).toBeNull()
    expect(setupSpy).not.toHaveBeenCalled()
    expect(configFetcher).not.toHaveBeenCalled()
    expect(t.client.track('before_consent')).toBeNull()

    const reportBefore = await t.client.selfCheck()
    const consentItem = reportBefore.items.find((i) => i.id === 'consent')
    expect(consentItem?.status).toBe('warn')
    expect(consentItem?.message).toContain('requireConsent=true')

    t.client.grantConsent()
    expect(t.client.hasConsent()).toBe(true)
    expect(t.client.isEnabled()).toBe(true)
    expect(kv.getItem('mst:test-app:consent')).toBe('1')
    expect(kv.getItem('mst:test-app:identity')).toBeTruthy()
    expect(setupSpy).toHaveBeenCalledTimes(1)
    expect(configFetcher).toHaveBeenCalledTimes(1)

    t.client.track('after_consent')
    await t.client.flush()
    expect(allEvents(t.sent).map((e) => e.event)).toContain('after_consent')

    // 重载：已持久化 consent，自动启动
    const setupReload = vi.fn()
    const t2 = createTestClient(
      { requireConsent: true, plugins: [{ name: 'spy2', setup: setupReload }] },
      { kv }
    )
    expect(t2.client.hasConsent()).toBe(true)
    expect(setupReload).toHaveBeenCalledTimes(1)
  })
})

describe('中国大陆 PII 脱敏扩展（键名 + 11位手机号/18位身份证正则）', () => {
  it('扩展后的 PERSONAL_KEYS 在 personal=true 时全部替换为 ***', () => {
    const raw = JSON.stringify({
      idNo: '110101199001011234',
      idNumber: '11010119900101123X',
      certNo: 'C001',
      cardNo: '6222021234567890',
      realName: '张三',
      trueName: '李四',
      tel: '010-88886666',
      telephone: '021-66668888',
      address: '北京市朝阳区',
      homeAddress: '上海市浦东新区',
      openId: 'wx_open_1',
      unionId: 'wx_union_1',
      wechat: 'wxid_demo',
      safeField: 'hello'
    })
    const out = JSON.parse(maskSensitiveBody(raw, true)) as Record<string, unknown>
    for (const k of Object.keys(out)) {
      if (k === 'safeField') expect(out[k]).toBe('hello')
      else expect(out[k]).toBe('***')
    }
  })

  it('任意文本值中的中国 11 位手机号与 18 位身份证号在 personal=true 时脱敏，不误伤 13 位时间戳', () => {
    const raw = JSON.stringify({
      remark: '联系人 13812345678，证件号 11010119900307999X',
      ts: '1735430400000',
      orderNo: 'ORD202612290001'
    })
    const out = JSON.parse(maskSensitiveBody(raw, true)) as Record<string, string>
    expect(out.remark).toBe('联系人 ***，证件号 ***')
    expect(out.ts).toBe('1735430400000')
    expect(out.orderNo).toBe('ORD202612290001')

    // personal=false 时不触发正则脱敏（保持默认向后兼容）
    const rawOff = JSON.parse(maskSensitiveBody(raw, false)) as Record<string, string>
    expect(rawOff.remark).toContain('13812345678')
  })
})

describe('同源 endpoint 自检与旧 WebView 时区兜底', () => {
  it('selfCheck 允许 / 开头的同源 endpoint，拒绝协议相对地址 //evil.com', async () => {
    const ping = vi.fn(async () => ({ status: 200, enabled: true }))
    const rel = createTestClient({ endpoint: '/api' }, { ping })
    const r = await rel.client.selfCheck()
    expect(r.items.find((i) => i.id === 'config.endpoint')?.status).toBe('ok')
    expect(ping).toHaveBeenCalledWith('/api/track/config?app_key=test-app')

    const protoRel = createTestClient({ endpoint: '//evil.com' }, { ping })
    const r2 = await protoRel.client.selfCheck()
    expect(r2.items.find((i) => i.id === 'config.endpoint')?.status).toBe('fail')
  })

  it('Intl.DateTimeFormat 抛异常时 browserContextProvider 降级返回 undefined timezone', () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
      throw new Error('Intl unsupported')
    })
    const ctx = browserContextProvider()()
    expect(ctx.timezone).toBeUndefined()
    expect(ctx.url_path).toBeDefined()
  })
})
