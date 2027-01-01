import type { TrackClient } from './core/client'

/** 事件自定义属性 */
export type Props = Record<string, unknown>

/** 跨异步边界比较，读取不会创建或续期会话。 */
export interface TrackContext {
  lifecycleGen: number
  identityGen: number
  sessionId: string | null
}

/** 同一页面各卸载发送通道共用，按实际序列化的 UTF-8 字节扣减。 */
export interface UnloadBudget {
  remaining: number
}

/** 线上协议单条事件 */
export interface TrackEvent {
  event_id: string
  event: string
  /** 客户端原始时间（毫秒），服务端存 client_ts，校时在服务端完成 */
  ts: number
  /** 恒为 anonymous_id */
  distinct_id: string
  /** identify 后的登录用户；未登录为 null，服务端按 token 裁定 */
  user_id: string | number | null
  session_id: string
  props: Props
}

/** 批量上报体 */
export interface TrackPayload {
  app_key: string
  schema_version: string
  sdk: { platform: string; version: string }
  sent_at: number
  events: TrackEvent[]
}

/** 圈选规则：/track/config 下发，visual-track 插件命中上报 */
export interface VisualRule {
  /** 自定义事件名（过 CUSTOM_EVENT_NAME_RE 白名单，$ 前缀必拒） */
  event: string
  /** 圈选生成的 CSS 选择器，≤512 */
  selector: string
  /** 路由模板前缀限定；null/缺省 = 全站 */
  routePath?: string | null
  /** 元素文本包含限定；null/缺省 = 不限 */
  matchText?: string | null
}

/** GET /track/config 下发内容（R 信封 data 内，camelCase 与后端约定；下次启动生效） */
export interface RemoteConfig {
  sampleRate?: number
  enabled?: number | boolean
  maskSelectors?: string[] | string
  /** 回放总开关（0/1 或 boolean） */
  replayEnabled?: number | boolean
  /** 回放会话采样率 0-100 */
  replaySampleRate?: number
  /** 接口监控总开关（0/1 或 boolean） */
  apiMonitorEnabled?: number | boolean
  /** 响应体采集开关（0/1 或 boolean） */
  apiBodyEnabled?: number | boolean
  /** 响应体业务字段脱敏开关（0/1 或 boolean） */
  apiBodyMaskEnabled?: number | boolean
  /** 响应体安全阀（字节） */
  apiBodyMaxBytes?: number
  /** 圈选规则下发（status=1 规则，服务端限量） */
  visualRules?: VisualRule[]
  /** 精确位置采集 */
  geoEnabled?: number | boolean
  [key: string]: unknown
}

/** 同步 KV 抽象：浏览器 = localStorage，测试/node = 内存实现 */
export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** 队列持久化抽象。写操作必须在实际完成或失败后才结束 Promise，队列据此串行清理。 */
export interface QueueStore {
  /** 已按持久化顺序返回；其余实现按事件时间稳定排序。 */
  readonly ordered?: boolean
  markUnconfirmed?(appKey: string, eventIds: string[]): Promise<void>
  load(appKey: string): Promise<TrackEvent[]>
  put(appKey: string, events: TrackEvent[]): Promise<void>
  remove(appKey: string, eventIds: string[]): Promise<void>
  clear(appKey: string): Promise<void>
}

export interface Clock {
  now(): number
}

export interface PluginContext {
  client: TrackClient
  options: ResolvedTrackOptions
  log: (...args: unknown[]) => void
}

/** 插件接口：setup 返回可选 teardown。replay 等后续插件按同一契约接入 */
export interface TrackPlugin {
  name: string
  setup(ctx: PluginContext): void | (() => void)
}

/**
 * 会话回放控制面：replay 插件 setup 时挂到 client.replay，teardown 摘除。
 * $error 强传与 pagehide 收尾块由插件内部钩子自动触发，外部一般无需调用；
 * 该挂载点供调试/测试与上层定制场景手动控制。
 */
export interface ReplayController {
  /** 无视采样强制上传本会话已录缓冲 */
  forceUpload(): void
  /** 立即切收尾块并同步尝试 beacon 发送（页面卸载场景） */
  flushFinal(): void
  /** 是否设置了 maskTextSelector（页面文本遮罩）；供 selfCheck 提示 */
  textMasked?: boolean
  /** 是否设置了 maskAllInputs: true；供 selfCheck 提示 */
  inputsMasked?: boolean
}

/** SPA 路由信息（url_path 原始路径 + route_path 路由模板双写） */
export interface RouteInfo {
  url_path: string
  route_path?: string
  title?: string
}

export interface TrackOptions {
  /** 接入应用标识（浏览器可见，非机密） */
  appKey: string
  /** 服务端地址，collect = `${endpoint}/track/collect` */
  endpoint: string
  /** 应用版本号（构建注入），$error 等事件携带 */
  release?: string
  /** 本地采样率 0-100，默认 100；远端下发优先（下次启动生效） */
  sampleRate?: number
  /** 本地总开关，默认 true */
  enabled?: boolean
  /** 批量触发条数，默认 10 */
  batchSize?: number
  /** 定时触发间隔 ms，默认 5000 */
  flushInterval?: number
  /** 单次采集请求超时（含回执读取和 XHR 降级），单位 ms，默认 10000 */
  requestTimeout?: number
  /** 异步 beforeSend 最长等待时间，默认 5000ms。超时一律丢弃。 */
  beforeSendTimeoutMs?: number
  /** 单实例最多同时处理的异步钩子，默认 200。 */
  maxPendingBeforeSend?: number
  /** 单次请求最大事件数，默认 100 */
  maxBatchSize?: number
  /** 队列容量上限（超出丢最旧），默认 500 */
  queueCapacity?: number
  /** 队列事件超龄丢弃 ms，默认 24h（服务端幂等窗 25h 内） */
  queueMaxAge?: number
  /** 补发退避基数 ms，默认 1000 */
  retryBaseDelay?: number
  /** 补发退避上限 ms，默认 30000 */
  retryMaxDelay?: number
  /** 尊重 Do Not Track，默认 true */
  respectDnt?: boolean
  /** 尊重 Global Privacy Control（navigator.globalPrivacyControl），默认 false；设 true 时 GPC 开启即停用 */
  respectGpc?: boolean
  /**
   * 同意前置门控（PIPL 合规），默认 false。
   * 设 true 时，在调用 grantConsent() / optIn() 前零本地存储写入、零插件挂载、零远端配置请求
   */
  requireConsent?: boolean
  /** 自动采集屏蔽选择器（与远端下发合并） */
  maskSelectors?: string[]
  /** 回放总开关，默认 false；远端下发 replayEnabled 可开启（下次启动生效）。replay 插件据此常录 */
  replayEnabled?: boolean
  /** 回放会话采样率 0-100，默认 10；远端下发优先（下次启动生效）。只决定上传，录制不受影响 */
  replaySampleRate?: number
  /**
   * 接口监控总开关（api_request 事件元数据），默认关。
   * 本地显式设置强制覆盖远端下发；本地未设置时远端 apiMonitorEnabled 决定（下次启动生效）。
   * api-monitor 插件不在默认插件集，需显式加入 plugins 后本开关才接管启停
   */
  apiMonitorEnabled?: boolean
  /** 响应体采集开关，默认关；优先级同上。仅在 apiMonitorEnabled 开启后生效 */
  apiBodyEnabled?: boolean
  /** 响应体个人信息字段脱敏开关（phone/mobile/email/idcard/bankcard → ***），默认关；优先级同上。凭证类键（token、password、cookie 等）不论开关始终脱敏 */
  apiBodyMaskEnabled?: boolean
  /** 响应体安全阀（字节），默认 1MB；优先级同上。超限不采并标 body_skipped=size */
  apiBodyMaxBytes?: number
  /**
   * 圈选规则（visual-track 插件），默认无。
   * 本地显式设置强制覆盖远端下发；本地未设置时远端 visualRules 决定（下次启动生效）。
   * visual-track 插件不在默认插件集，需显式加入 plugins 后规则才参与命中
   */
  visualRules?: VisualRule[]
  /**
   * 精确位置采集（geo 插件），默认关。
   * 本地显式设置强制覆盖远端下发；本地未设置时远端 geoEnabled 决定（下次启动生效）。
   * geo 插件不在默认插件集，需显式加入 plugins 后本开关才接管启停
   */
  geoEnabled?: boolean
  /** 会话滑动过期 ms，默认 30min */
  sessionTimeout?: number
  /** 本地存储 key 前缀，默认 mst */
  storagePrefix?: string
  /** 插件列表；缺省由 createTracker 注入默认插件集（api-monitor 不在其中） */
  plugins?: TrackPlugin[]
  /** 默认启动时拉取远端配置；缓存停用时每分钟复查，明确开启后才启动采集 */
  fetchRemoteConfig?: boolean
  /** 上报额外请求头（如登录态 Authorization，供服务端身份裁定）；beacon 场景无法携带 */
  headers?: Record<string, string> | (() => Record<string, string>)
  debug?: boolean
  /**
   * 发送前钩子：每个业务事件入队前调用，支持 Promise；返回 null/false 丢弃该事件。
   * 异步时 track 同步返回候选 ID，flush 等待当前钩子，卸载只冲刷已入队事件。
   * 返回对象时只取其 props 合并回事件（event_id/distinct_id/ts 等身份字段不可改），非对象返回值视为不改。
   * 钩子抛错时默认丢弃该事件（fail-closed，避免脱敏钩子出错时把未脱敏的原事件发出），见 beforeSendOnError。
   * 会话事件（$session_start/$session_end）、会话回放块与接口响应体上传不经过此钩子（请用 mask 系列选项）
   */
  beforeSend?: (event: TrackEvent) => BeforeSendResult | Promise<BeforeSendResult>
  /**
   * 忽略的错误（error 插件 window error / unhandledrejection 与 Vue errorHandler 生效）：
   * 字符串按 message 子串匹配、RegExp 按 message 测试；或谓词 (error, message) => true 表示忽略
   */
  ignoreErrors?: IgnoreErrors
  /** beforeSend 抛错时的处理：'drop'（默认，丢弃事件）或 'keep'（发送钩子处理前的原事件） */
  beforeSendOnError?: 'drop' | 'keep'
  /**
   * 跳过「已处理/预期」错误，默认 false（全部上报）。设 true 时跳过：error.name === 'HttpError'，
   * 或 error.handled === true / error.expected === true（业务已提示用户的接口错误等）
   */
  skipHandledErrors?: boolean
}

export type BeforeSendResult = TrackEvent | null | false | undefined
export type IgnoreErrors = Array<string | RegExp> | ((error: unknown, message: string) => boolean)

export type ResolvedTrackOptions = Required<
  Pick<
    TrackOptions,
    | 'appKey'
    | 'endpoint'
    | 'sampleRate'
    | 'enabled'
    | 'batchSize'
    | 'flushInterval'
    | 'requestTimeout'
    | 'maxBatchSize'
    | 'queueCapacity'
    | 'queueMaxAge'
    | 'retryBaseDelay'
    | 'retryMaxDelay'
    | 'respectDnt'
    | 'respectGpc'
    | 'requireConsent'
    | 'sessionTimeout'
    | 'storagePrefix'
    | 'fetchRemoteConfig'
    | 'replayEnabled'
    | 'replaySampleRate'
    | 'debug'
  >
> &
  Pick<TrackOptions, 'beforeSendTimeoutMs' | 'maxPendingBeforeSend' | 'release' | 'headers' | 'beforeSend' | 'ignoreErrors'> & {
    skipHandledErrors: boolean
    beforeSendOnError: 'drop' | 'keep'
    maskSelectors: string[]
    plugins: TrackPlugin[]
    /**
     * 接口监控链四开关：本地显式设置优先（强制覆盖远端下发），未设置时远端缓存配置补齐；
     * 最终缺省（关/关/关/1MB）由 api-monitor 插件兜底（apiBodyMaskEnabled 默认关）
     */
    apiMonitorEnabled?: boolean
    apiBodyEnabled?: boolean
    apiBodyMaskEnabled?: boolean
    apiBodyMaxBytes?: number
    /** 圈选规则：本地显式设置优先，未设置时远端缓存配置补齐；缺省无规则（不装监听零开销） */
    visualRules?: VisualRule[]
    /** 精确位置：本地显式设置优先，未设置时远端缓存配置补齐；缺省关 */
    geoEnabled?: boolean
  }
