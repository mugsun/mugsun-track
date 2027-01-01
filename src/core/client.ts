import type {
  BeforeSendResult,
  Clock,
  KeyValueStore,
  PluginContext,
  Props,
  QueueStore,
  ReplayController,
  ResolvedTrackOptions,
  RouteInfo,
  TrackContext,
  UnloadBudget,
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
import { attempt, bounded, byteLength, stringify, redactSensitiveUrl, sanitizeProps, truncate, uuid } from './utils'

export interface ClientDeps {
  kv: KeyValueStore
  queueStore: QueueStore
  transport: Transport
  clock: Clock
  unloadBudget?: UnloadBudget
  consent?: {
    listen(revoke: () => void): () => void
    change(allow: boolean): void
    revoked(): boolean
  }
  withSessionLock?: (run: () => void, stops: Set<() => void>) => Promise<void> | void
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

function subscribe<T>(listeners: Set<T>, listener: T) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function notify<T>(listeners: Set<(value: T) => void>, value: T) {
  for (const fn of [...listeners]) attempt(() => fn(value))
}

interface SubmitOptions {
  eventId?: string
  /** 异步采集从请求开始到最终入队必须仍属于原上下文。 */
  context?: TrackContext
}

export class TrackClient {
  readonly options: ResolvedTrackOptions
  /** 回放插件挂载点：replay 插件 setup 时注册，teardown 摘除；未加载回放插件时恒为 null */
  replay: ReplayController | null = null

  private _t_life = 0
  private _t_account = 0
  private _t_unlisten?: () => void
  private _t_identity: IdentityManager
  private _t_session: SessionManager
  private _t_queue: EventQueue
  private _t_timers: TimeEventTracker
  private _t_config: RemoteConfigManager
  private _t_props: Props = {}
  private _t_sampled!: boolean
  private _t_local: boolean
  private _t_optedOut: boolean
  // 曾获授权的实例即使再次收到撤回，也要清理持久队列。当前授权还受 optedOut 约束。
  private _t_consented: boolean
  private _t_flag: (key: string, on?: boolean) => void
  private _t_routePath?: (() => string | undefined) | null
  private _t_routes = new Set<(info: RouteInfo) => void>()
  private _t_sessionId?: string | null
  private _t_logout?: boolean
  private _t_sessions = new Set<(sessionId: string | null) => void>()
  private _t_errors = new Set<(props: Props) => void>()
  private _t_expose?: ((el: Element, params: ExposureParams) => void) | null
  private _t_teardowns?: Set<() => void>
  private _t_pending = new Set<unknown>()
  private _t_dnt: boolean
  private _t_gpc: boolean

  private _t_deps: ClientDeps

  constructor(
    options: TrackOptions,
    deps: ClientDeps
  ) {
    this._t_deps = deps

    const config = this.options = resolveOptions(options)
    const { kv, clock } = deps
    // 保留本地开关，缓存只影响本次是否启动采集。
    const { enabled, appKey } = config

    const prefix = config.storagePrefix + ':' + appKey + ':'
    this._t_flag = (key, on) =>
      attempt(() => kv[on ? 'setItem' : 'removeItem'](prefix + key, '1'))

    // 远端配置（上次缓存）先落地到 options
    this._t_config = new RemoteConfigManager(
      kv,
      prefix + 'config',
      config.endpoint + '/track/config?app_key=' + encodeURIComponent(appKey),
      deps.configFetcher ?? null
    )
    // 上次启动缓存的远端配置本次先生效；fetchRemoteConfig 只控制是否再拉新配置
    this._t_config.applyTo(config)

    const saved = (key: string) => attempt(() => kv.getItem(prefix + key)) === '1'
    this._t_optedOut = !!deps.consent?.revoked() || saved('optout')
    this._t_consented = !config.requireConsent || saved('consent')
    this._t_dnt = config.respectDnt && !!deps.isDnt?.()
    this._t_gpc = config.respectGpc && !!deps.isGpc?.()
    this._t_local = enabled && !this._t_dnt && !this._t_gpc

    this._t_identity = new IdentityManager(kv, prefix + 'identity', !this._t_disabled)
    this._t_session = new SessionManager(kv, prefix + 'session', config.sessionTimeout)
    this._t_timers = new TimeEventTracker(clock)
    this._t_sample()

    const payload = (events: TrackEvent[]): TrackPayload => ({
      app_key: appKey,
      schema_version: SCHEMA_VERSION,
      sdk: { platform: SDK_PLATFORM, version: SDK_VERSION },
      sent_at: clock.now(),
      events
    })
    const log = (...args: unknown[]) => this.log(...args)
    this._t_queue = new EventQueue({
      ...config,
      kv,
      clearKey: prefix + 'pending',
      unloadBudget: deps.unloadBudget,
      envelopeBytes: () => byteLength(stringify(payload([]))),
      store: deps.queueStore,
      capacity: config.queueCapacity,
      maxAge: config.queueMaxAge,
      now: () => clock.now(),
      canSend: () => !this._t_disabled,
      send: (events, opts) => deps.transport.sendDetailed(payload(events), {
        ...opts,
        teardowns: this._t_teardowns,
        requestTimeout: config.requestTimeout
      }),
      onDrop: log,
      log
    })

    this._t_unlisten = deps.consent?.listen(() => this._t_deactivate(this._t_consented))
    this._t_activate()
  }

  captureContext(): TrackContext {
    return { lifecycleGen: this._t_life, identityGen: this._t_account, sessionId: this.peekSessionId() }
  }

  isLifecycleCurrent(gen: number): boolean {
    return this.isEnabled() && gen === this._t_life
  }

  isContextCurrent(ctx: TrackContext): boolean {
    return this.isLifecycleCurrent(ctx.lifecycleGen) && ctx.identityGen === this._t_account &&
      ctx.sessionId === this.peekSessionId()
  }

  /**
   * 采集自定义事件。异步钩子返回前仅分配候选 ID，决定保留后才入队。
   * opts.eventId 预生成事件 id：api-monitor 需要先把 body_ref 写进 props，再用同一 id 关联 body 上传
   */
  track(event: string, props?: Props, opts?: SubmitOptions): string | null {
    return this._t_submit(event, props, opts) as string | null
  }

  /** 返回已通过钩子并实际入队的结果。候选 ID 不代表接受。 */
  async trackWithReceipt(event: string, props?: Props, opts?: SubmitOptions): Promise<boolean> {
    return !!(await this._t_submit(event, props, opts, true))
  }

  private _t_submit(event: string, props?: Props, opts?: SubmitOptions, receipt?: boolean) {
    // 同步结果立即返回；只有异步钩子或轮换时的锁等待才需要登记。
    const options = this.options
    const pending = this._t_pending
    if (!this.isEnabled() || pending.size >= options.maxPendingBeforeSend!) return null
    const gen = this._t_life
    const account = this._t_account
    const valid = () => this.isLifecycleCurrent(gen) && account === this._t_account
    const id = opts?.eventId ?? uuid()
    const deps = this._t_deps
    const now = deps.clock.now()
    const lock = deps.withSessionLock
    const run = () => {
      if (!valid()) return null
      const session = this._t_touchSession(now)
      if (!valid()) return null
      const ev = this._t_makeEvent(event, props, session, now, id)
      const enqueue = (out?: BeforeSendResult) => {
        if (out === null || out === false || !valid()) return null
        const value = out?.props
        if (value && typeof value === 'object' && !Array.isArray(value)) ev.props = sanitizeProps(value)
        if (opts?.context && !this.isContextCurrent(opts.context)) return null
        if (!valid() || !this._t_queue.add(ev)) return null
        if (event === '$error' && session === this._t_sessionId) notify(this._t_errors, ev.props)
        return id
      }
      const failed = options.beforeSendOnError === 'keep' ? undefined : false
      const out = attempt(() => options.beforeSend?.({ ...ev, props: { ...ev.props } }), failed)
      if (!out || typeof out !== 'object' || !('then' in out)) return enqueue(out)
      const hook = Promise.resolve(out).catch(() => failed)
      return valid() ? bounded(() => hook, options.beforeSendTimeoutMs!, this._t_teardowns).then(enqueue) : null
    }
    // 在锁或钩子同步重入之前占位。异步时交给下方的 task 继续持有名额。
    pending.add(run)
    try {
      let value: ReturnType<typeof run> = null
      const result = lock && !this._t_session.current(now)
        ? Promise.resolve(lock(() => { value = run() }, this._t_teardowns!)).then(() => value)
        : run()
      if (!result || typeof result === 'string') return result
      const task = result.catch(() => null).finally(() => pending.delete(task))
      pending.add(task)
      return receipt ? task : id
    } catch {
      this.log('serialization')
      return null
    } finally {
      pending.delete(run)
    }
  }

  /** 登录绑定：$identify 事件 props 携带 user_id（服务端约定），是否落映射由服务端按 token 裁定 */
  identify(userId: string | number): void {
    if (!this.isEnabled()) return
    this._t_account++
    this._t_identity.identify(userId)
    this.track('$identify', { user_id: userId })
  }

  /** 登出/切换账号：清空登录身份、更换 anonymous_id、轮换会话 */
  reset(): void {
    this._t_account++
    this._t_timers.clear()
    // 未授权时只重置内存，再次启用后才持久化新身份并清除旧会话。
    this._t_logout = this._t_disabled
    this._t_identity.reset(!this._t_logout)
    if (!this._t_logout) this._t_clearSession()
    this._t_sample()
    // 会话失效通知（此时新会话尚未创建，listeners 收到 null）
    this._t_bindSession(null)
  }

  private _t_clearSession(): void {
    this._t_flag('session')
    this._t_logout = false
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
      biz_code: p.bizCode?.toString(),
      error_message: p.message === undefined ? undefined : truncate('' + p.message, 512),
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
    const deps = this._t_deps
    const replay = this.replay
    return deps.selfCheck?.(
      {
        options: this.options,
        disabled: this._t_disabled,
        dnt: this._t_dnt,
        gpc: this._t_gpc,
        optedOut: this._t_optedOut,
        consented: this.hasConsent(),
        sampled: this._t_sampled,
        queueSize: this.queueSize,
        replayLoaded: !!replay,
        replayTextMasked: !!replay?.textMasked,
        replayInputsMasked: !!replay?.inputsMasked,
        pluginNames: this.options.plugins.map(p => p.name)
      },
      deps.ping,
      deps.clock.now(),
      SDK_VERSION
    ) ?? Promise.reject(new Error('deps.selfCheck'))
  }

  /** timeEvent：开始计时，track 同名事件时自动带 duration_ms */
  timeEvent(name: string): void {
    if (this.isEnabled()) this._t_timers.start(name)
  }

  cancelTimeEvent(name: string): void {
    this._t_timers.cancel(name)
  }

  registerSuperProperties(props: Props): void {
    Object.assign(this._t_props, props)
  }

  unregisterSuperProperty(key: string): void {
    delete this._t_props[key]
  }

  flush(): Promise<boolean> {
    const pending = this._t_pending
    if (!pending.size) return this._t_queue.flush()
    return Promise.all(pending).then(() => pending === this._t_pending && this._t_queue.flush())
  }

  recover(): Promise<boolean> {
    return this._t_queue.recover()
  }

  flushBeacon(): Promise<boolean> {
    return this._t_queue.flushBeacon()
  }

  optOut(): void {
    this._t_setConsent(false)
  }

  optIn(): void {
    this._t_setConsent(true)
  }

  grantConsent(): void {
    this._t_setConsent(true, true)
  }

  private _t_setConsent(allow: boolean, persist = this.options.requireConsent): void {
    if (allow) this.hasConsent()
    else this._t_optedOut = true
    this._t_flag('optout', !allow)
    if (persist) this._t_flag('consent', allow)
    this._t_deps.consent?.change(allow)
    if (allow) {
      this._t_life++
      this._t_optedOut = false
      this._t_consented = true
      this._t_activate()
    } else this._t_deactivate(true)
  }

  hasConsent(): boolean {
    if (this._t_unlisten && !this._t_optedOut && this._t_deps.consent?.revoked()) this._t_deactivate(this._t_consented)
    return this._t_consented && !this._t_optedOut
  }

  isOptedOut(): boolean {
    return this._t_optedOut
  }

  getDistinctId(): string {
    return this._t_identity.distinctId
  }

  getUserId(): string | number | null {
    return this._t_identity.userId
  }

  /** 采集关闭时不创建或续期会话，返回空串。 */
  getSessionId(): string {
    return this.isEnabled() ? this._t_touchSession() : ''
  }

  /** 只读当前会话 id（不续期不创建；无会话返回 null）。回放插件启动时首绑用，避免人为续期 */
  peekSessionId(): string | null {
    return this._t_disabled ? null : this._t_session.current(this._t_deps.clock.now())?.id ?? null
  }

  /** 会话开始/轮换通知新 id、重置通知 null（replay 重置缓冲与 seq 用） */
  onSessionChange(listener: (sessionId: string | null) => void): () => void {
    return subscribe(this._t_sessions, listener)
  }

  /** $error 钩子：会话内出现错误时通知（replay 无视采样强制上传） */
  onError(listener: (props: Props) => void): () => void {
    return subscribe(this._t_errors, listener)
  }

  isEnabled(): boolean {
    return !this._t_disabled && this._t_sampled
  }

  /** vue-router 集成：提供路由模板（route_path）来源 */
  setRoutePathProvider(provider: (() => string | undefined) | null): void {
    this._t_routePath = provider
  }

  getRoutePath(): string | undefined {
    return attempt(() => this._t_routePath?.())
  }

  /** 手动路由模式（vue-router afterEach 驱动） */
  onRouteChange(listener: (info: RouteInfo) => void): () => void {
    return subscribe(this._t_routes, listener)
  }

  notifyRouteChange(info: RouteInfo): void {
    notify(this._t_routes, info)
  }

  /** 曝光插件注册观察委托；v-track:exposure 走此通道 */
  setExposureDelegate(fn: ((el: Element, params: ExposureParams) => void) | null): void {
    this._t_expose = fn
  }

  trackExposure(el: Element, params: ExposureParams): void {
    if (!this.isEnabled()) return
    attempt(() => this._t_expose?.(el, params))
  }

  get queueSize(): number {
    return this._t_queue.size
  }

  log(...args: unknown[]): void {
    if (this.options.debug) console.log('[track]', ...args)
  }

  destroy(): void {
    this._t_local = false
    this._t_unlisten?.()
    this._t_unlisten = undefined
    this._t_deactivate()
    for (const listeners of [this._t_routes, this._t_sessions, this._t_errors]) listeners.clear()
    this._t_routePath = this._t_expose = null
  }

  // ---------------------------------------------------------------- internal

  private get _t_blocked(): boolean {
    return !this._t_local || !this.hasConsent()
  }

  private get _t_disabled(): boolean {
    return this._t_blocked || !this.options.enabled
  }

  private _t_activate(refresh = true): void {
    if (this._t_teardowns || this._t_blocked) return
    const options = this.options
    const stops = this._t_teardowns = new Set<() => void>()
    const install = (setup: () => void | (() => void)) => {
      const stop = attempt(setup)
      const current = stops === this._t_teardowns
      if (typeof stop === 'function') current ? stops.add(stop) : attempt(stop)
      return current
    }
    if (options.enabled) {
      if (this._t_logout) this._t_clearSession()
      this._t_identity.enablePersist()
      void this._t_queue.start()
      const ctx: PluginContext = { client: this, options, log: this.log.bind(this) }
      for (const plugin of options.plugins) {
        if (this._t_disabled || !install(() => plugin.setup(ctx))) return
      }
      if (this._t_disabled || !install(() => this._t_deps.bindLifecycle?.(this))) return
    }
    if (refresh && options.fetchRemoteConfig) {
      install(() => this._t_config.refresh(options.enabled ? undefined : (cfg) => {
        options.enabled = true
        this._t_config.applyTo(options, cfg)
        this._t_sample()
        this._t_teardowns = undefined
        this._t_activate(false)
      }, () => !this._t_blocked))
    }
  }

  private _t_deactivate(clear?: boolean): void {
    this._t_life++
    this._t_timers.clear()
    this._t_pending = new Set()
    this._t_queue.destroy()
    if (clear != null) this._t_optedOut = true
    if (clear) void this._t_queue.clearAll()
    const stops = this._t_teardowns
    this._t_teardowns = undefined
    if (stops) notify(stops, undefined)
  }

  private _t_sample(): void {
    const o = this.options
    this._t_sampled = isSampled(o.appKey + ':' + this.getDistinctId(), o.sampleRate)
  }

  private _t_bindSession(sessionId: string | null, start?: number): void {
    if (sessionId && this._t_sessionId === sessionId) return
    if (!sessionId || this._t_sessionId) {
      const props = this._t_props
      delete props.geo_lon
      delete props.geo_lat
      delete props.geo_acc
    }
    // 先清旧会话的坐标，再创建新事件。监听器可能同步打点，必须最后通知。
    if (sessionId && start !== undefined)
      this._t_queue.add(this._t_makeEvent('$session_start', undefined, sessionId, start))
    this._t_sessionId = sessionId
    notify(this._t_sessions, sessionId)
  }

  private _t_touchSession(now = this._t_deps.clock.now()): string {
    try {
      const { session, isNew, expired } = this._t_session.touch(now)

      // 会话轮换：先发旧会话 $session_end（ts 取旧会话最后活动时刻），再发新会话 $session_start
      if (expired) {
        const end = expired.lastActivity
        this._t_queue.add(this._t_makeEvent('$session_end', { duration_ms: end - expired.startAt }, expired.id, end))
      }
      this._t_bindSession(session.id, isNew ? now : undefined)
      return session.id
    } catch {
      return ''
    }
  }

  private _t_makeEvent(
    event: string,
    props: Props | undefined,
    sessionId: string,
    ts: number,
    eventId?: string
  ): TrackEvent {
    const merged: Props = {
      route_path: this.getRoutePath() || undefined,
      release: this.options.release || undefined,
      ...attempt(() => this._t_deps.contextProvider?.()),
      ...this._t_props,
      ...props
    }
    const duration = this._t_timers.consume(event)
    if (duration !== null && merged.duration_ms === undefined) merged.duration_ms = duration
    return {
      event_id: eventId ?? uuid(),
      event,
      ts,
      distinct_id: this.getDistinctId(),
      user_id: this.getUserId(),
      session_id: sessionId,
      props: sanitizeProps(merged)
    }
  }
}
