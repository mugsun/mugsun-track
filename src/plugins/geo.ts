import type { PluginContext, Props, TrackPlugin } from '../types'

export interface GeoFix {
  lon: number
  lat: number
  accuracy?: number
}

export interface GeoPluginOptions {
  /** 测试注入；缺省走 Geolocation API */
  locate?: () => Promise<GeoFix | null>
}

const SCALE = 4

function round4(n: number): number {
  return Math.round(n * 10 ** SCALE) / 10 ** SCALE
}

function defaultLocate(): Promise<GeoFix | null> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    return Promise.resolve(null)
  }
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        resolve({
          lon: pos.coords.longitude,
          lat: pos.coords.latitude,
          accuracy: pos.coords.accuracy
        })
      },
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 }
    )
  })
}

function asSuper(fix: GeoFix): Props | null {
  const lon = round4(fix.lon)
  const lat = round4(fix.lat)
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null
  if (lon < -180 || lon > 180 || lat < -90 || lat > 90) return null
  const props: Props = { geo_lon: lon, geo_lat: lat }
  if (typeof fix.accuracy === 'number' && Number.isFinite(fix.accuracy)) {
    props.geo_acc = Math.round(fix.accuracy)
  }
  return props
}

/**
 * 精确位置：开关由 /track/config geoEnabled 下发（默认关，下次启动生效）。
 * 每次启用期间每会话至多征求一次定位，成功后写入超属性 geo_lon/geo_lat；拒绝/失败静默。
 * 不在默认插件集；宿主显式注册后本开关才接管启停。
 */
export function geoPlugin(pluginOpts: GeoPluginOptions = {}): TrackPlugin {
  const locate = pluginOpts.locate ?? defaultLocate
  return {
    name: 'geo',
    setup(ctx: PluginContext) {
      const { client, options } = ctx
      if (options.geoEnabled !== true) return

      let generation = 0
      const clear = () => {
        generation++
        client.unregisterSuperProperty('geo_lon')
        client.unregisterSuperProperty('geo_lat')
        client.unregisterSuperProperty('geo_acc')
      }
      const run = async (sessionId: string | null) => {
        clear()
        if (!sessionId) return
        const origin = generation
        let fix: GeoFix | null = null
        try {
          fix = await locate()
        } catch {
          // 定位异常与拒绝同样处理。
        }
        if (origin !== generation || client.peekSessionId() !== sessionId) return
        const props = fix && asSuper(fix)
        if (props) client.registerSuperProperties(props)
      }

      void run(client.getSessionId())
      const off = client.onSessionChange(run)
      return () => {
        off()
        clear()
      }
    }
  }
}

export { round4 as roundGeoCoord, asSuper as geoFixToSuper }
