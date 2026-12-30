import type {
  KeyValueStore,
  RemoteConfig,
  ResolvedTrackOptions,
  TrackOptions,
  VisualRule
} from '../types'
import { CUSTOM_EVENT_NAME_RE, normalizeEndpoint, safeParse, withDefaults } from './utils'

export function resolveOptions(options: TrackOptions): ResolvedTrackOptions {
  if (!options.appKey) throw new Error('[track] appKey 必填')
  if (!options.endpoint) throw new Error('[track] endpoint 必填')
  const resolved = withDefaults<ResolvedTrackOptions>(
    {
      appKey: options.appKey,
      endpoint: options.endpoint,
      release: undefined,
      headers: undefined,
      sampleRate: 100,
      enabled: true,
      batchSize: 10,
      flushInterval: 5000,
      maxBatchSize: 100,
      queueCapacity: 500,
      queueMaxAge: 24 * 60 * 60 * 1000,
      retryBaseDelay: 1000,
      retryMaxDelay: 30000,
      respectDnt: true,
      respectGpc: false,
      requireConsent: false,
      maskSelectors: [],
      replayEnabled: false,
      replaySampleRate: 10,
      // 接口监控链四开关：不透传默认值，undefined 留给远端缓存配置补齐（本地显式设置优先）
      apiMonitorEnabled: undefined,
      apiBodyEnabled: undefined,
      apiBodyMaskEnabled: undefined,
      apiBodyMaxBytes: undefined,
      // 圈选规则：同上，undefined 留给远端缓存配置补齐
      visualRules: undefined,
      geoEnabled: undefined,
      sessionTimeout: 30 * 60 * 1000,
      storagePrefix: 'mst',
      plugins: [],
      fetchRemoteConfig: true,
      debug: false,
      beforeSend: undefined,
      ignoreErrors: undefined,
      skipHandledErrors: false,
      beforeSendOnError: 'drop'
    },
    options
  )
  if (resolved.beforeSendOnError !== 'keep') resolved.beforeSendOnError = 'drop'
  resolved.endpoint = normalizeEndpoint(resolved.endpoint)
  resolved.maskSelectors = [...resolved.maskSelectors]
  return resolved
}

export type ConfigFetcher = (url: string) => Promise<RemoteConfig | null>

/** 远端开关 0/1 与 boolean 双形态归一（与 replayEnabled 同口径）；非开关形态返回 undefined */
function asBool(v: unknown): boolean | undefined {
  if (v === true || v === 1) return true
  if (v === false || v === 0) return false
  return undefined
}

/** 远端圈选规则过滤：event/selector 必为字符串且 event 过白名单正则；routePath/matchText 非字符串归 null */
function parseVisualRules(raw: unknown[]): VisualRule[] {
  const out: VisualRule[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    if (typeof r.event !== 'string' || typeof r.selector !== 'string') continue
    if (!CUSTOM_EVENT_NAME_RE.test(r.event)) continue
    out.push({
      event: r.event,
      selector: r.selector,
      routePath: typeof r.routePath === 'string' ? r.routePath : null,
      matchText: typeof r.matchText === 'string' ? r.matchText : null
    })
  }
  return out
}

/**
 * 远端配置：启动时先用上次缓存的配置生效，再异步拉新配置写缓存 ——
 * 新配置在下次启动生效；缓存停用时例外，低频复查直到服务端明确重新开启。
 */
export class RemoteConfigManager {
  constructor(
    private kv: KeyValueStore,
    private storageKey: string,
    private configUrl: string,
    private fetcher: ConfigFetcher | null
  ) {}

  /** 上次启动缓存的配置（本次生效） */
  cached(): RemoteConfig | null {
    return safeParse<RemoteConfig>(this.kv.getItem(this.storageKey))
  }

  /** 把缓存配置应用到 options（采样率/总开关/屏蔽选择器/回放配置；字段名与后端 camelCase 约定） */
  applyTo(options: ResolvedTrackOptions, cfg = this.cached()): void {
    if (!cfg) return
    // 停用快照只做门控，恢复时以新快照补齐本地未设置的选项。
    if (asBool(cfg.enabled) === false) {
      options.enabled = false
      return
    }
    if (typeof cfg.sampleRate === 'number') {
      options.sampleRate = Math.min(100, Math.max(0, cfg.sampleRate))
    }
    // 回放开关双向生效（可由后端开启）；采样率同主采样口径收拢 0-100
    const replay = asBool(cfg.replayEnabled)
    if (replay !== undefined) options.replayEnabled = replay
    if (typeof cfg.replaySampleRate === 'number') {
      options.replaySampleRate = Math.min(100, Math.max(0, cfg.replaySampleRate))
    }
    // 本地显式设置优先，未设置时由远端下发补齐，双向可开关
    for (const key of [
      'apiMonitorEnabled',
      'apiBodyEnabled',
      'apiBodyMaskEnabled',
      'geoEnabled'
    ] as const) {
      if (options[key] === undefined) options[key] = asBool(cfg[key])
    }
    if (
      options.apiBodyMaxBytes === undefined &&
      typeof cfg.apiBodyMaxBytes === 'number' &&
      cfg.apiBodyMaxBytes > 0
    ) {
      options.apiBodyMaxBytes = Math.floor(cfg.apiBodyMaxBytes)
    }
    // 圈选规则：本地显式设置优先，未设置（undefined）时远端下发补齐；非法项过滤
    if (options.visualRules === undefined && Array.isArray(cfg.visualRules)) {
      options.visualRules = parseVisualRules(cfg.visualRules)
    }
    const masks = Array.isArray(cfg.maskSelectors)
      ? cfg.maskSelectors
      : typeof cfg.maskSelectors === 'string'
        ? cfg.maskSelectors.split(',')
        : []
    for (const m of masks) {
      const trimmed = String(m).trim()
      if (trimmed && !options.maskSelectors.includes(trimmed)) options.maskSelectors.push(trimmed)
    }
  }

  /** 返回取消函数，同时作废迟到的响应。停用期间不允许无开关的响应冲掉缓存。 */
  refresh(onEnabled?: (cfg: RemoteConfig) => void): () => void {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      if (!this.fetcher) return
      let cfg: RemoteConfig | null = null
      try {
        cfg = await this.fetcher(this.configUrl)
      } catch {
        // 保持当前状态
      }
      if (stopped) return
      const enabled = asBool(cfg?.enabled)
      if (cfg && typeof cfg === 'object' && (!onEnabled || enabled !== undefined)) {
        try {
          this.kv.setItem(this.storageKey, JSON.stringify(cfg))
        } catch {
          // 存储不可用时仅本次生效
        }
      }
      if (onEnabled) {
        if (enabled && cfg) onEnabled(cfg)
        else timer = setTimeout(read, 60_000)
      }
    }
    void read()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }
}
