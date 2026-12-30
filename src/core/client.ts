import type {
  Clock,
  KeyValueStore,
  PluginContext,
  Props,
  QueueStore,
  ReplayController,
  ResolvedTrackOptions,
  RouteInfo,
  TrackEvent,
  TrackOptions,
  TrackPayload
} from '../types'
import { SCHEMA_VERSION, SDK_PLATFORM, SDK_VERSION } from '../version'
import { RemoteConfigManager, resolveOptions, type ConfigFetcher } from './config'
import { IdentityManager } from './identity'
import { EventQueue } from './queue'
import { isSampled } from './sampler'
import { SessionManager } from './session'
import { TimeEventTracker } from './timeEvent'
import { Transport } from './transport'
import { isIgnoredError } from './errorFilter'
import type { Pinger, SelfCheckReport, SelfCheckRunner } from './selfCheck'
import { redactSensitiveUrl, sanitizeProps, truncate, uuid } from './utils'

export interface ClientDeps {
  kv: KeyValueStore
  queueStore: QueueStore
  transport: Transport
  clock: Clock
  /** 浏览器公共属性（url/referrer/UTM/screen 等），core 之外注入 */
  contextProvider?: () => Props
  configFetcher?: ConfigFetcher
  /** 浏览器入口在插件之后绑定卸载事件，停用时配对解绑 */
  bindLifecycle?: (client: TrackClient) => () => void
  /** DNT 探测，默认false（不启用 DNT 限制）由外层注入真实实现 */
  isDnt?: () => boolean
  /** Global Privacy Control 检测（浏览器注入 browserIsGpc） */
  isGpc?: () => boolean
  /** selfCheck 连通性探测（GET /track/config，仅带 app_key）；缺省时 ping 项为 warn */
  ping?: Pinger
  /**
   * 自检实现注入（createTracker 默认注入 runSelfCheck）。core 入口不内置，
   * 保持 core 体积；纯 core 用法可 `import { runSelfCheck } from '@mugsun/track-web'` 后注入
   */
  selfCheck?: SelfCheckRunner
}

/** trackApiError 入参：手动上报一次接口失败（拦截器里业务码非成功、或 HttpError 被 skip 后仍想统计时） */
export interface ApiErrorParams {
  url: string
  method?: string
  /** HTTP 状态码；业务失败但 HTTP 200 时传 200 */
  status?: number
  /** 业务错误码 */
  bizCode?: string | number
  message?: string
  durationMs?: number
}

export interface ExposureParams {
  event?: string
  props?: Props
}

const OPTOUT_SUFFIX = 'optout'
const CONSENT_SUFFIX = 'consent'

export class TrackClient {
  readonly options: ResolvedTrackOptions
  /** 回放插件挂载点：replay 插件 setup 时注册，teardown 摘除；未加载回放插件时恒为 null */
  replay: ReplayController | null = null

  private identity: IdentityManager
  private session: SessionManager
  private queue: EventQueue
  private timeEvents: TimeEventTracker
  private remoteConfig: RemoteConfigManager
  private superProps: Props = {}
  private sampled: boolean
  private locallyEnabled: boolean
  private bindLifecycle?: ClientDeps['bindLifecycle']
  private optedOut: boolean
  private consented: boolean
  private started = false
  private prefix: string
  private routePathProvider: (() => string | undefined) | null = null
  private routeListeners = new Set<(info: RouteInfo) => void>()
  private boundSession?: string | null
  private sessionListeners = new Set<(sessionId: string | null) => void>()
  private errorListeners = new Set<(props: Props) => void>()
  private exposureDelegate: ((el: Element, params: ExposureParams) => void) | null = null
  private teardowns: Array<() => void> = []
  private contextProvider?: () => Props
  private clock: Clock
  private kv: KeyValueStore
  private transport: Transport
  private dnt: boolean
  private gpc: boolean
  private ping?: Pinger
  private selfCheckRunner?: SelfCheckRunner

  constructor(options: TrackOptions, deps: ClientDeps) {
    this.options = resolveOptions(options)
    this.clock = deps.clock
    this.contextProvider = deps.contextProvider
    this.kv = deps.kv
    this.transport = deps.transport
    this.bindLifecycle = deps.bindLifecycle
    this.locallyEnabled = this.options.enabled

    const prefix = `${this.options.storagePrefix}:${this.options.appKey}`
    this.prefix = prefix

    // 远端配置（上次缓存）先落地到 options
    this.remoteConfig = new RemoteConfigManager(
      deps.kv,
      `${prefix}:config`,
      `${this.options.endpoint}/track/config?app_key=${encodeURIComponent(this.options.appKey)}`,
      deps.configFetcher ?? null
    )
    // 上次启动缓存的远端配置本次先生效；fetchRemoteConfig 只控制是否再拉新配置
    this.remoteConfig.applyTo(this.options)

    this.optedOut = deps.kv.getItem(`${prefix}:${OPTOUT_SUFFIX}`) === '1'
    this.consented =
      !this.options.requireConsent || deps.kv.getItem(`${prefix}:${CONSENT_SUFFIX}`) === '1'
    this.dnt = this.options.respectDnt && (deps.isDnt?.() ?? false)
    this.gpc = this.options.respectGpc && (deps.isGpc?.() ?? false)
    this.ping = deps.ping
    this.selfCheckRunner = deps.selfCheck

    this.identity = new IdentityManager(deps.kv, `${prefix}:identity`, !this.disabled)
    this.session = new SessionManager(deps.kv, `${prefix}:session`, this.options.sessionTimeout)
    this.timeEvents = new TimeEventTracker(deps.clock)
    this.sampled = this.sample()

    this.queue = new EventQueue({
      appKey: this.options.appKey,
      store: deps.queueStore,
      capacity: this.options.queueCapacity,
      maxAge: this.options.queueMaxAge,
      batchSize: this.options.batchSize,
      flushInterval: this.options.flushInterval,
      maxBatchSize: this.options.maxBatchSize,
      retryBaseDelay: this.options.retryBaseDelay,
      retryMaxDelay: this.options.retryMaxDelay,
      now: () => this.clock.now(),
      canSend: () => !this.disabled,
      send: (events, opts) => this.sendBatch(events, opts),
      onDrop: (n, reason) => this.log(`dropped ${n} events (${reason})`),
      log: (...a) => this.log(...a)
    })

    this.activate()
  }

  /**
   * 采集自定义事件；返回 event_id（被采样/停用时返回 null）。
   * opts.eventId 预生成事件 id：api-monitor 需要先把 body_ref 写进 props，再用同一 id 关联 body 上传
   */
  track(event: string, props?: Props, opts?: { eventId?: string }): string | null {
    if (!this.canTrack()) return null
    const ev = this.applyBeforeSend(this.buildEvent(event, props, opts?.eventId))
    if (!ev) return null
    this.queue.add(ev)
    // $error 钩子：error 插件、vue errorHandler、手动 track 统一在此出口通知（replay 出错强传）
    if (event === '$error') this.notifyError(ev.props)
    return ev.event_id
  }

  /** 登录绑定：$identify 事件 props 携带 user_id（服务端约定），是否落映射由服务端按 token 裁定 */
  identify(userId: string | number): void {
    if (!this.canTrack()) return
    this.identity.identify(userId)
    const ev = this.applyBeforeSend(this.buildEvent('$identify', { user_id: userId }))
    if (ev) this.queue.add(ev)
  }

  /** 登出/切换账号：清空登录身份、更换 anonymous_id、轮换会话 */
  reset(): void {
    this.identity.reset()
    // 上一名用户的地理超属性必须清掉：否则换人后 $session_start 与后续事件还挂着旧坐标（约 11 米精度）
    this.unregisterSuperProperty('geo_lon')
    this.unregisterSuperProperty('geo_lat')
    this.unregisterSuperProperty('geo_acc')
    // SessionManager 每次 touch 都读 KV；清除共享会话即可使其他标签页一并轮换。
    this.kv.removeItem(`${this.prefix}:session`)
    this.sampled = this.sample()
    // 会话失效通知（此时新会话尚未创建，listeners 收到 null）
    this.notifySessionChange(null)
  }

  /**
   * 手动上报接口失败：进正常事件队列，事件名与 api-monitor 一致（api_request，success=false, source=manual），
   * 服务端接口分析可统一聚合。返回 event_id（未采集返回 null）
   */
  trackApiError(p: ApiErrorParams): string | null {
    return this.track('api_request', {
      // 与 api-monitor 同口径：token/access_token 等敏感 query 值替换为 ***，再截断
      url: truncate(redactSensitiveUrl(String(p.url ?? '')), 512),
      method: (p.method ?? 'GET').toUpperCase(),
      status: p.status ?? 0,
      duration_ms: p.durationMs,
      biz_code: p.bizCode === undefined ? undefined : String(p.bizCode),
      error_message: p.message === undefined ? undefined : truncate(String(p.message), 512),
      success: false,
      source: 'manual'
    })
  }

  /** 错误是否被 ignoreErrors / skipHandledErrors 过滤（error 插件与 Vue errorHandler 共用） */
  isIgnoredError(error: unknown, message: string): boolean {
    return isIgnoredError(this.options, error, message)
  }

  /** 接入自检（结构化报告，不发送用户数据、不入事件队列）；ping 项会真实请求一次 /track/config */
  selfCheck(): Promise<SelfCheckReport> {
    if (!this.selfCheckRunner)
      return Promise.reject(new Error('[track] selfCheck unavailable: inject deps.selfCheck'))
    return this.selfCheckRunner(
      {
        options: this.options,
        disabled: this.disabled,
        dnt: this.dnt,
        gpc: this.gpc,
        optedOut: this.optedOut,
        consented: this.consented,
        sampled: this.sampled,
        queueSize: this.queue.size,
        replayLoaded: this.replay !== null,
        replayTextMasked: this.replay?.textMasked ?? false,
        replayInputsMasked: this.replay?.inputsMasked ?? false,
        pluginNames: this.options.plugins.map((p) => p.name)
      },
      this.ping,
      this.clock.now(),
      SDK_VERSION
    )
  }

  /** timeEvent：开始计时，track 同名事件时自动带 duration_ms */
  timeEvent(name: string): void {
    this.timeEvents.start(name)
  }

  cancelTimeEvent(name: string): void {
    this.timeEvents.cancel(name)
  }

  registerSuperProperties(props: Props): void {
    Object.assign(this.superProps, props)
  }

  unregisterSuperProperty(key: string): void {
    delete this.superProps[key]
  }

  flush(): Promise<boolean> {
    return this.queue.flush()
  }

  flushBeacon(): Promise<boolean> {
    return this.queue.flushBeacon()
  }

  optOut(): void {
    this.optedOut = true
    try {
      if (this.options.requireConsent) {
        this.consented = false
        this.kv.removeItem(`${this.prefix}:${CONSENT_SUFFIX}`)
      }
      this.kv.setItem(`${this.prefix}:${OPTOUT_SUFFIX}`, '1')
    } catch {
      // 存储失败仅影响持久化
    }
    this.deactivate()
    void this.queue.clearAll()
  }

  optIn(): void {
    this.allow(this.options.requireConsent)
  }

  /** PIPL 同意授权：解除 requireConsent 门控并持久化授权态，随后启动队列、插件与远端配置 */
  grantConsent(): void {
    this.allow(true)
  }

  private allow(persist: boolean): void {
    this.optedOut = false
    this.consented = true
    this.kv.removeItem(`${this.prefix}:${OPTOUT_SUFFIX}`)
    if (persist) {
      try {
        this.kv.setItem(`${this.prefix}:${CONSENT_SUFFIX}`, '1')
      } catch {
        // 存储失败仅影响持久化
      }
    }
    this.activate()
  }

  hasConsent(): boolean {
    return this.consented && !this.optedOut
  }

  isOptedOut(): boolean {
    return this.optedOut
  }

  getDistinctId(): string {
    return this.identity.distinctId
  }

  getUserId(): string | number | null {
    return this.identity.userId
  }

  getSessionId(): string {
    const { id } = this.session.touch(this.clock.now()).session
    this.notifySessionChange(id)
    return id
  }

  /** 只读当前会话 id（不续期不创建；无会话返回 null）。回放插件启动时首绑用，避免人为续期 */
  peekSessionId(): string | null {
    return this.session.current()?.id ?? null
  }

  /** 会话开始/轮换通知新 id、重置通知 null（replay 重置缓冲与 seq 用） */
  onSessionChange(listener: (sessionId: string | null) => void): () => void {
    this.sessionListeners.add(listener)
    return () => this.sessionListeners.delete(listener)
  }

  /** $error 钩子：会话内出现错误时通知（replay 无视采样强制上传） */
  onError(listener: (props: Props) => void): () => void {
    this.errorListeners.add(listener)
    return () => this.errorListeners.delete(listener)
  }

  isEnabled(): boolean {
    return this.canTrack()
  }

  /** vue-router 集成：提供路由模板（route_path）来源 */
  setRoutePathProvider(provider: (() => string | undefined) | null): void {
    this.routePathProvider = provider
  }

  getRoutePath(): string | undefined {
    return this.routePathProvider?.()
  }

  /** 手动路由模式（vue-router afterEach 驱动） */
  onRouteChange(listener: (info: RouteInfo) => void): () => void {
    this.routeListeners.add(listener)
    return () => this.routeListeners.delete(listener)
  }

  notifyRouteChange(info: RouteInfo): void {
    for (const fn of [...this.routeListeners]) fn(info)
  }

  /** 曝光插件注册观察委托；v-track:exposure 走此通道 */
  setExposureDelegate(fn: ((el: Element, params: ExposureParams) => void) | null): void {
    this.exposureDelegate = fn
  }

  trackExposure(el: Element, params: ExposureParams): void {
    if (!this.canTrack()) return
    if (this.exposureDelegate) this.exposureDelegate(el, params)
    else this.log('exposure 插件未启用，trackExposure 忽略')
  }

  get queueSize(): number {
    return this.queue.size
  }

  log(...args: unknown[]): void {
    if (this.options.debug) console.log('[track]', ...args)
  }

  destroy(): void {
    this.locallyEnabled = false
    this.deactivate()
    this.routeListeners.clear()
    this.exposureDelegate = null
  }

  // ---------------------------------------------------------------- internal

  private get locallyDisabled(): boolean {
    return !this.locallyEnabled || this.dnt || this.gpc || !this.hasConsent()
  }

  private get disabled(): boolean {
    return this.locallyDisabled || !this.options.enabled
  }

  private activate(refresh = true): void {
    if (this.started || this.locallyDisabled) return
    this.started = true
    if (!this.options.enabled) {
      if (this.options.fetchRemoteConfig) {
        this.teardowns.push(
          this.remoteConfig.refresh((cfg) => {
            this.options.enabled = true
            this.remoteConfig.applyTo(this.options, cfg)
            this.sampled = this.sample()
            this.started = false
            this.activate(false)
          })
        )
      }
      return
    }
    this.identity.enablePersist()
    void this.queue.start()
    const ctx: PluginContext = {
      client: this,
      options: this.options,
      log: (...a) => this.log(...a)
    }
    for (const plugin of this.options.plugins) {
      try {
        const teardown = plugin.setup(ctx)
        if (typeof teardown === 'function') this.teardowns.push(teardown)
      } catch (err) {
        this.log(`plugin ${plugin.name} setup failed`, err)
      }
    }
    if (this.disabled) return
    if (this.bindLifecycle) this.teardowns.push(this.bindLifecycle(this))
    if (refresh && this.options.fetchRemoteConfig) this.teardowns.push(this.remoteConfig.refresh())
  }

  private deactivate(): void {
    for (const fn of this.teardowns.splice(0)) {
      try {
        fn()
      } catch {
        // teardown 失败忽略
      }
    }
    this.queue.destroy()
    this.started = false
  }

  private sample(): boolean {
    return isSampled(`${this.options.appKey}:${this.identity.distinctId}`, this.options.sampleRate)
  }

  private canTrack(): boolean {
    return !this.disabled && this.sampled
  }

  /**
   * beforeSend 钩子：返回 null/false 丢弃；返回对象只合并其 props（身份字段不可改）；
   * 抛错按 beforeSendOnError 处理（默认丢弃，fail-closed）
   */
  private applyBeforeSend(ev: TrackEvent): TrackEvent | null {
    const hook = this.options.beforeSend
    if (!hook) return ev
    let out: TrackEvent | null | false | undefined
    try {
      // 钩子拿副本：就地改 props 后抛错也不会污染 keep 模式下发出的原事件
      out = hook({ ...ev, props: { ...ev.props } })
    } catch (err) {
      this.log('beforeSend threw', err)
      return this.options.beforeSendOnError === 'keep' ? ev : null
    }
    if (out === null || out === false) return null
    if (!out || typeof out !== 'object') return ev
    const props = out.props
    if (!props || typeof props !== 'object' || Array.isArray(props)) return ev
    return { ...ev, props: sanitizeProps(props as Props) }
  }

  private notifySessionChange(sessionId: string | null): void {
    if (this.boundSession === sessionId) return
    this.boundSession = sessionId
    for (const fn of [...this.sessionListeners]) fn(sessionId)
  }

  private notifyError(props: Props): void {
    for (const fn of [...this.errorListeners]) fn(props)
  }

  private buildEvent(event: string, props?: Props, eventId?: string): TrackEvent {
    const now = this.clock.now()
    const { session, isNew, expired } = this.session.touch(now)

    // 会话轮换：先发旧会话 $session_end（ts 取旧会话最后活动时刻），再发新会话 $session_start
    if (expired) {
      this.queue.add(
        this.makeEvent(
          '$session_end',
          { duration_ms: expired.lastActivity - expired.startAt },
          expired.id,
          expired.lastActivity
        )
      )
    }
    if (isNew) {
      this.queue.add(this.makeEvent('$session_start', undefined, session.id, now))
    }
    // 其他标签页可能已经创建或轮换共享会话，此时 isNew 为 false。
    this.notifySessionChange(session.id)

    return this.makeEvent(event, props, session.id, now, eventId)
  }

  private makeEvent(
    event: string,
    props: Props | undefined,
    sessionId: string,
    ts: number,
    eventId?: string
  ): TrackEvent {
    const merged: Props = {
      ...this.commonProps(),
      ...this.superProps,
      ...props
    }
    const duration = this.timeEvents.consume(event)
    if (duration !== null && merged.duration_ms === undefined) merged.duration_ms = duration
    return {
      event_id: eventId ?? uuid(),
      event,
      ts,
      distinct_id: this.identity.distinctId,
      user_id: this.identity.userId,
      session_id: sessionId,
      props: sanitizeProps(merged)
    }
  }

  private commonProps(): Props {
    const base = this.contextProvider?.() ?? {}
    const routePath = this.getRoutePath()
    if (routePath && base.route_path === undefined) base.route_path = routePath
    if (this.options.release && base.release === undefined) base.release = this.options.release
    return base
  }

  private sendBatch(events: TrackEvent[], opts: { preferBeacon: boolean; canSend: () => boolean }) {
    if (!opts.canSend()) return Promise.resolve(false)
    const payload: TrackPayload = {
      app_key: this.options.appKey,
      schema_version: SCHEMA_VERSION,
      sdk: { platform: SDK_PLATFORM, version: SDK_VERSION },
      sent_at: this.clock.now(),
      events
    }
    return this.transport.sendDetailed(payload, opts)
  }
}
