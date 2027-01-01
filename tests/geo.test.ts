import { afterEach, describe, expect, it, vi } from 'vitest'
import { geoPlugin, type GeoFix } from '../src/plugins/geo'
import { allEvents, createTestClient, destroyAllClients } from './helpers'

afterEach(() => destroyAllClients())

describe('geo 插件', () => {
  it('其他标签页清空共享会话后，未收到切换通知也不能写入旧定位', async () => {
    let resolve!: (fix: GeoFix) => void
    const locate = () => new Promise<GeoFix>((done) => { resolve = done })
    const { client, kv } = createTestClient({ geoEnabled: true, plugins: [geoPlugin({ locate })] })
    const register = vi.spyOn(client, 'registerSuperProperties')
    kv.removeItem('mst:test-app:session')
    resolve({ lon: 1, lat: 1 })
    await Promise.resolve()
    expect(register).not.toHaveBeenCalled()
    expect(client.peekSessionId()).toBeNull()
  })

  it.each(['reset', 'timeout', 'optOut'])('%s 后旧定位不能覆盖新坐标或清空它', async (action) => {
    for (const result of ['success', 'empty', 'error']) {
      const pending: Array<{ resolve: (v: GeoFix | null) => void; reject: () => void }> = []
      const locate = () => new Promise<GeoFix | null>((resolve, reject) => {
        pending.push({ resolve, reject })
      })
      const { client, clock, sent } = createTestClient({
        geoEnabled: true, plugins: [geoPlugin({ locate })], sessionTimeout: 5
      })
      if (action === 'reset') client.reset()
      if (action === 'timeout') clock.advance(6)
      if (action === 'optOut') {
        client.optOut()
        client.optIn()
      }
      client.track('a')
      expect(pending).toHaveLength(2)
      pending[1].resolve({ lon: 2, lat: 3 })
      await Promise.resolve()
      if (result === 'error') pending[0].reject()
      else pending[0].resolve(result === 'empty' ? null : { lon: 1, lat: 1, accuracy: 5 })
      await Promise.resolve()
      await Promise.resolve()
      client.track('b')
      await client.flush()
      expect(allEvents(sent).find((e) => e.event === 'b')!.props).toEqual({ geo_lon: 2, geo_lat: 3 })
      client.destroy()
    }
  })

  it.each(['timeout', 'remove'])('定位触发会话起始，%s 后不携带上次坐标', async (action) => {
    const t = createTestClient({
      geoEnabled: true, sessionTimeout: 5,
      plugins: [geoPlugin({ locate: async () => ({ lon: 1, lat: 1, accuracy: 1 }) })]
    })
    await Promise.resolve()
    if (action === 'timeout') t.clock.advance(6)
    else t.kv.removeItem('mst:test-app:session')
    t.client.track('v1')
    await t.client.flush()
    const starts = allEvents(t.sent).filter((e) => e.event === '$session_start')
    expect(starts).toHaveLength(2)
    expect(starts[1].props).not.toHaveProperty('geo_lon')
    expect(allEvents(t.sent).find((e) => e.event === 'v1')!.props).not.toHaveProperty('geo_acc')
  })

  it('geoEnabled 未开时不征求定位', async () => {
    let called = 0
    const t = createTestClient({
      plugins: [
        geoPlugin({
          locate: async () => {
            called++
            return { lon: 116.397428, lat: 39.90923 }
          }
        })
      ]
    })
    t.client.track('page')
    await t.client.flush()
    expect(called).toBe(0)
    expect(allEvents(t.sent)[0]?.props.geo_lon).toBeUndefined()
  })

  it('开启后圆整超属性并随事件上报', async () => {
    const t = createTestClient({
      geoEnabled: true,
      plugins: [
        geoPlugin({
          locate: async () => ({ lon: 116.397428, lat: 39.90923, accuracy: 12.4 })
        })
      ]
    })
    await new Promise((r) => setTimeout(r, 0))
    t.client.track('located')
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'located')
    expect(ev?.props.geo_lon).toBe(116.3974)
    expect(ev?.props.geo_lat).toBe(39.9092)
    expect(ev?.props.geo_acc).toBe(12)
  })

  it('越界坐标不写超属性', async () => {
    const t = createTestClient({
      geoEnabled: true,
      plugins: [geoPlugin({ locate: async () => ({ lon: 200, lat: 30 }) })]
    })
    await new Promise((r) => setTimeout(r, 0))
    t.client.track('bad')
    await t.client.flush()
    expect(allEvents(t.sent)[0]?.props.geo_lon).toBeUndefined()
  })

  it('同一会话只征求一次定位', async () => {
    let called = 0
    const t = createTestClient({
      geoEnabled: true,
      plugins: [
        geoPlugin({
          locate: async () => {
            called++
            return { lon: 116.4, lat: 39.9 }
          }
        })
      ]
    })
    await new Promise((r) => setTimeout(r, 0))
    t.client.track('a')
    await t.client.flush()
    t.client.track('b')
    await t.client.flush()
    expect(called).toBe(1)
  })
})
