import type {
  KeyValueStore,
  RemoteConfig,
  ResolvedTrackOptions,
  TrackOptions,
  VisualRule
} from '../types'
import { abortController, requestTimeout, CUSTOM_EVENT_NAME_RE, normalizeEndpoint, jsonSlot, defined } from './utils'
import { batchLimit } from './queue'

export function resolveOptions(options: TrackOptions): ResolvedTrackOptions {
  if (!options.appKey || !options.endpoint) throw new Error('appKey / endpoint')
  return {
    sampleRate: 100,
    enabled: true,
    batchSize: 10,
    flushInterval: 5000,
    queueCapacity: 500,
    queueMaxAge: 86_400_000,
    retryBaseDelay: 1000,
    retryMaxDelay: 30000,
    respectDnt: true,
    respectGpc: false,
    requireConsent: false,
    replayEnabled: false,
    replaySampleRate: 10,
    sessionTimeout: 1_800_000,
    storagePrefix: 'mst',
    plugins: [],
    fetchRemoteConfig: true,
    debug: false,
    skipHandledErrors: false,
    ...defined(options),
    endpoint: normalizeEndpoint(options.endpoint),
    requestTimeout: requestTimeout(options.requestTimeout),
    maxBatchSize: batchLimit(options.maxBatchSize ?? 100),
    beforeSendTimeoutMs: requestTimeout(options.beforeSendTimeoutMs, 5000),
    maxPendingBeforeSend: batchLimit(options.maxPendingBeforeSend, 200),
    beforeSendOnError: options.beforeSendOnError === 'keep' ? 'keep' : 'drop',
    maskSelectors: [...options.maskSelectors ?? []]
  }
}

export type ConfigFetcher = (url: string, signal?: AbortSignal) => Promise<RemoteConfig | null>

/** 远端开关 0/1 与 boolean 双形态归一（与 replayEnabled 同口径）；非开关形态返回 undefined */
function asBool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean' || v === 0 || v === 1) return !!v
}

/** 远端圈选规则过滤：event/selector 必为字符串且 event 过白名单正则；routePath/matchText 非字符串归 null */
function parseVisualRules(raw: unknown[]): VisualRule[] {
  const text = (value: unknown) => typeof value === 'string' ? value : null
  const rules: VisualRule[] = []
  for (const item of raw) {
    const { event, selector, routePath, matchText } = (item ?? {}) as VisualRule
    if (typeof event === 'string' && typeof selector === 'string' && CUSTOM_EVENT_NAME_RE.test(event))
      rules.push({ event, selector, routePath: text(routePath), matchText: text(matchText) })
  }
  return rules
}

/**
 * 远端配置：启动时先用上次缓存的配置生效，再异步拉新配置写缓存 ——
 * 新配置在下次启动生效；缓存停用时例外，低频复查直到服务端明确重新开启。
 */
export class RemoteConfigManager {
  private _t_kv: ReturnType<typeof jsonSlot<RemoteConfig>>
  private _t_configUrl: string
  private _t_fetcher: ConfigFetcher | null

  constructor(
    kv: KeyValueStore,
    storageKey: string,
    configUrl: string,
    fetcher: ConfigFetcher | null
  ) {
    this._t_kv = jsonSlot(kv, storageKey)
    this._t_configUrl = configUrl
    this._t_fetcher = fetcher
  }

  /** 上次启动缓存的配置（本次生效） */
  cached(): RemoteConfig | null {
    return this._t_kv()
  }

  /** 把缓存配置应用到 options（采样率/总开关/屏蔽选择器/回放配置；字段名与后端 camelCase 约定） */
  applyTo(options: ResolvedTrackOptions, cfg = this.cached()): void {
    if (!cfg) return
    // 停用快照只做门控，恢复时以新快照补齐本地未设置的选项。
    if (asBool(cfg.enabled) === false) {
      options.enabled = false
      return
    }
    for (const key of ['sampleRate', 'replaySampleRate'] as const) {
      const rate = cfg[key]
      if (typeof rate === 'number') options[key] = Math.min(100, Math.max(0, rate))
    }
    options.replayEnabled = asBool(cfg.replayEnabled) ?? options.replayEnabled
    // 本地显式设置优先，未设置时由远端下发补齐，双向可开关
    for (const key of ['apiMonitorEnabled', 'apiBodyEnabled', 'apiBodyMaskEnabled', 'geoEnabled'] as const)
      options[key] ??= asBool(cfg[key])
    const { apiBodyMaxBytes, visualRules, maskSelectors } = cfg
    if (typeof apiBodyMaxBytes === 'number' && apiBodyMaxBytes > 0)
      options.apiBodyMaxBytes ??= Math.floor(apiBodyMaxBytes)
    if (Array.isArray(visualRules)) options.visualRules ??= parseVisualRules(visualRules)
    const masks = typeof maskSelectors === 'string' ? maskSelectors.split(',') : maskSelectors
    const target = options.maskSelectors
    if (Array.isArray(masks)) for (const value of masks) {
      const key = String(value).trim()
      if (key && !target.includes(key)) target.push(key)
    }
  }

  /** 返回取消函数，同时作废迟到的响应。停用期间不允许无开关的响应冲掉缓存。 */
  refresh(onEnabled?: (cfg: RemoteConfig) => void, active = () => true): () => void {
    let stopped: boolean
    const controller = abortController()
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      if (!this._t_fetcher || !active()) return
      let cfg: RemoteConfig | null | undefined
      try {
        cfg = await this._t_fetcher(this._t_configUrl, controller?.signal)
      } catch {
        // 保持当前状态
      }
      if (stopped || !active()) return
      const enabled = asBool(cfg?.enabled)
      if (cfg && typeof cfg === 'object' && (!onEnabled || enabled != null)) {
        this._t_kv(cfg)
        if (enabled) return onEnabled?.(cfg)
      }
      if (onEnabled) timer = setTimeout(read, 60_000)
    }
    void read()
    return () => {
      stopped = true
      controller?.abort()
      clearTimeout(timer)
    }
  }
}
