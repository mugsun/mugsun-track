import type { PluginContext, ResolvedTrackOptions, TrackPlugin } from '../../types'
import { createBrowserTransportDeps } from '../../adapters'
import { Transport } from '../../core/transport'
import { attempt, bounded, byteLength, redactSensitiveUrl, truncate, uuid } from '../../core/utils'
import { subscribeRequests, type Result } from './hooks'
import { ApiBodyUploader, MAX_PENDING_BYTES, type ApiBodyPayload, type ApiBodySendOutcome } from './uploader'

export interface ApiMonitorPluginOptions {
  /** 测试注入：body 上传发送实现（默认内置独立 Transport 通道，不占事件队列） */
  send?: (payload: ApiBodyPayload) => Promise<ApiBodySendOutcome>
  /** 测试注入：gzip 实现；传 null 强制走明文降级路径 */
  gzip?: ((body: string) => Promise<ArrayBuffer>) | null
  /** 单条失败重试次数（指数退避后丢弃），默认 3 */
  maxRetries?: number
}

/** SDK 自身端点路径后缀：全排除（事件也不采），防自埋点循环 */
const SELF_PATH_SUFFIXES = [
  '/track/collect',
  '/track/config',
  '/track/replay',
  '/track/api-body',
  '/track/visual/draft',
  '/track/sourcemap',
  '/track/raw'
]

/**
 * 凭证端点路径片段（内置硬屏蔽，不可关，路径小写后子串匹配）：响应可能含令牌或验证码回显，
 * body 永不采集，事件元数据照发。误判只会少采一个响应体
 */
const CREDENTIAL_PATH_PARTS = [
  '/auth/login',
  '/auth/refresh',
  '/oauth/token',
  '/auth/social',
  // 注册
  '/register',
  '/signup',
  '/sign-up',
  // 找回 / 重置 / 修改密码
  '/password',
  '/forgot',
  '/reset-password',
  '/change-password',
  // 图形验证码、多因素
  '/captcha',
  '/mfa',
  '/2fa',
  '/totp',
  '/verify-code',
  '/verification-code'
]

/**
 * 通用登录 / 登出 / 令牌 / 单点登录：按**整段**匹配（左侧是 `/` 或开头，右侧是 `/`、`.`、`;` 或结尾，
 * 所以 /login.json、/login.do、/login;jsessionid=x 也算），
 * /api/login、/oauth2/token、/cas/login 命中；/monitor/loginLog、/tokens/stats、/cascade/tree、/case/list 不命中
 */
const CREDENTIAL_SEGMENT_RE = /(^|\/)(login|signin|sign-in|logout|token|sso|cas)([/.;]|$)/i

/**
 * 动词 + 短信/验证码的组合（路径小写后子串匹配）：/sendSms、/getSmsCode、/sendOtp、/resendOtp、/validateMobileCode、/sendEmailCode、/getMsgCode。
 * /smsTemplate 前面没有动词，不命中
 */
const CREDENTIAL_COMBO_RE = /(send|get|resend|check|verify|validate)(sms|otp|smscode|mobilecode|phonecode|emailcode|msgcode)/

/**
 * 令牌接口：先在原始大小写的路径上按驼峰拆词，再小写、把 - _ 换成空格（tokenWords），然后：
 * - 动词必须在词首：get / refresh / renew / issue / exchange，可选中间词 access / auth / id / session / csrf / user，再接 token。
 *   /getToken、/refresh-token、/api/get_access_token、/getSessionToken 命中；
 *   /forgetToken、/budgetTokenUsage、/widget_token 的 get 不在词首，不命中。
 * - 名词在前：token 在词首，后接 exchange / refresh，如 /tokenExchange、/token-refresh。
 * 已知误伤：/getTokenizer、/getTokenFee、/getAuthTokenConfig、/getTokenStats、/getTokenList 这类以令牌接口开头的普通接口
 */
const CREDENTIAL_TOKEN_VERB_RE = /(^|[^a-z])(get|refresh|renew|issue|exchange) ?(access|auth|id|session|csrf|user)? ?token/
const CREDENTIAL_TOKEN_NOUN_RE = /(^|[^a-z])token ?(exchange|refresh)/

/** 驼峰拆词 + 小写 + - _ 换空格：getAccessToken → get access token，refresh_token → refresh token */
function tokenWords(pathname: string): string {
  // 先拆缩写边界（APIGet → API Get），再拆驼峰（getToken → get Token）
  return pathname
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[-_]/g, ' ')
}

/** 子串匹配（够长、几乎不会误伤）：/getCaptcha、/user/verifyCode、/api/verificationCodeCheck 都命中 */
const CREDENTIAL_PATH_SUBSTRINGS = ['captcha', 'verifycode', 'verificationcode']

/**
 * 按「词」匹配：路径小写后按非字母字符（`/`、`-`、`_`、`.`、数字）切词，某个词恰好等于下列之一才算。
 * /api/sms/send、/sms-send、/send_otp、/user/getcode、/sms/sendCode（含 sms 词）命中；
 * /smsTemplate、/footprint、/barcode/getcodeList 不命中。驼峰拼在一起的 /sendSms、/sendOtp 也不命中
 * （这类由下面的动词组合规则覆盖）。
 */
const CREDENTIAL_WORDS = new Set(['sms', 'otp', 'sendcode', 'getcode', 'checkcode'])

/** 凭证端点判定（导出供测试）：pathname 小写后按片段、整段、子串、词四种规则匹配，误判只会少采一个响应体 */
export function isCredentialPath(rawPathname: string): boolean {
  // 先解码（/api/get%5Ftoken → /api/get_token）；非法转义按原文判定
  let pathname = rawPathname
  try {
    pathname = decodeURIComponent(rawPathname)
  } catch {
    // 保持原文
  }
  const p = pathname.toLowerCase()
  return (
    CREDENTIAL_PATH_PARTS.some((part) => p.includes(part)) ||
    CREDENTIAL_SEGMENT_RE.test(p) ||
    CREDENTIAL_COMBO_RE.test(p) ||
    CREDENTIAL_TOKEN_VERB_RE.test(tokenWords(pathname)) ||
    CREDENTIAL_TOKEN_NOUN_RE.test(tokenWords(pathname)) ||
    CREDENTIAL_PATH_SUBSTRINGS.some((part) => p.includes(part)) ||
    p.split(/[^a-z]+/).some((w) => CREDENTIAL_WORDS.has(w))
  )
}

/** body 安全阀缺省 1MB（远端 apiBodyMaxBytes 可调） */
const DEFAULT_BODY_MAX_BYTES = 1024 * 1024

/** 只读取副本分支。tee 的 cancel 可能等到宿主读完才结束，不能等待它。 */
function readBody(clone: Response, limit: number, timeout: number, stops: Set<() => void>) {
  if (!clone.body) return bounded(() => clone.text(), timeout, stops)
  const reader = clone.body.getReader()
  let cancelled = false
  const cancel = () => {
    cancelled = true
    attempt(() => reader.cancel().catch(() => {}))
  }
  return bounded(async () => {
    const decoder = new TextDecoder()
    let text = ''
    let bytes = 0
    try {
      while (!cancelled) {
        const { done, value } = await reader.read()
        if (done) return text + decoder.decode()
        bytes += value.byteLength
        if (bytes > limit) {
          cancel()
          return bytes
        }
        text += decoder.decode(value, { stream: true })
      }
    } finally {
      attempt(() => reader.releaseLock())
    }
  }, timeout, stops, cancel)
}

/** 默认发送：独立 Transport（不复用事件队列）；压缩在 payload 字段级完成，传输层不再二次 gzip */
function createDefaultSend(options: ResolvedTrackOptions, teardowns: Set<() => void>) {
  const deps = createBrowserTransportDeps()
  delete deps.gzip
  const getHeaders = (): Record<string, string> => {
    const h = options.headers
    return typeof h === 'function' ? h() : (h ?? {})
  }
  const transport = new Transport(`${options.endpoint}/track/api-body`, deps, getHeaders)
  return async (payload: ApiBodyPayload, canSend?: () => boolean): Promise<ApiBodySendOutcome> => {
    const res = await transport.sendDetailed(payload, {
      canSend, teardowns, requestTimeout: options.requestTimeout
    })
    if (canSend && !canSend()) return 'drop'
    if (res.ok) return 'ok'
    // 4xx（appKey 校验/限流/超限等服务端拒收）重试无意义直接丢弃；网络失败（0）与 5xx 走退避重试
    return res.status >= 400 && res.status < 500 ? 'drop' : 'retry'
  }
}

function createDefaultGzip(): ((body: string) => Promise<ArrayBuffer>) | undefined {
  if (typeof CompressionStream !== 'function') return undefined
  return async (body) => {
    const stream = new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))
    return new Response(stream).arrayBuffer()
  }
}

interface UrlInfo {
  /** 绝对化后的完整 url（含查询串，敏感键已脱敏），上报用 */
  href: string
  pathname: string
}

/** body 过滤链裁定：collect 读体上传；size/credential 跳过并标记；skip 静默跳过（非 JSON/SSE/二进制） */
type BodyAction = 'collect' | 'size' | 'credential' | 'skip'

/**
 * 解析声明为 JSON 的响应体：失败返回 undefined（不上传 body，标 body_skipped=unparsable）。
 * 解析结果交给 uploader 直接脱敏，整条链路只 JSON.parse 一次。
 */
const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/**
 * api_request：fetch / XHR 包装监控。
 * - 启停由 apiMonitorEnabled 控制（本地显式设置优先，否则远端下发，默认关）；关则不包装
 * - url 保留查询串但剥离敏感键（token/access_token 等 → ***）：事件名固定、url 只在 props 不进维度索引；业务参数保留便于排障
 * - body 采集（apiBodyEnabled）走独立上传通道，event_id 即 body_ref；过滤链：
 *   凭证端点硬屏蔽（不可关）→ 仅 content-type 含 json → content-length 超安全阀跳过
 *   → 过链后才 clone 读体（SSE/二进制/非 JSON 在 content-type 闸口统一拦截，不读体）
 *   → 实际读体长度二次校验安全阀
 * - 事件名不带 $ 前缀（$ 为服务端保留字，白名单外的 $ 事件一律拒收）
 */
export function apiMonitorPlugin(pluginOpts: ApiMonitorPluginOptions = {}): TrackPlugin {
  return {
    name: 'api-monitor',
    setup(ctx: PluginContext) {
      if (typeof window === 'undefined') return
      const { client, options, log } = ctx
      // 总开关：本地显式设置优先，否则远端缓存配置补齐；默认关（不包装 fetch/XHR）
      if (!options.apiMonitorEnabled) return
      const bodyEnabled = options.apiBodyEnabled ?? false
      // 单条配置不能放宽总上限，也不能因为配置较大就连小响应都无法预留。
      const maxBytes = Math.min(options.apiBodyMaxBytes ?? DEFAULT_BODY_MAX_BYTES, MAX_PENDING_BYTES)

      let tornDown = false
      const requests = new Set<() => void>()
      const uploader = bodyEnabled
        ? new ApiBodyUploader({
            appKey: options.appKey,
            send: pluginOpts.send ?? createDefaultSend(options, requests),
            gzip: pluginOpts.gzip === null ? undefined : (pluginOpts.gzip ?? createDefaultGzip()),
            maskEnabled: options.apiBodyMaskEnabled ?? false,
            maxRetries: pluginOpts.maxRetries,
            retryBaseDelay: options.retryBaseDelay,
            retryMaxDelay: options.retryMaxDelay,
            log
          })
        : null

      const nowMs = (): number =>
        typeof performance !== 'undefined' ? performance.now() : Date.now()

      const parseUrl = (url: string): UrlInfo | null => {
        try {
          const u = new URL(url, window.location.href)
          return { href: truncate(redactSensitiveUrl(u.href), 1024), pathname: u.pathname }
        } catch {
          return null
        }
      }
      const isSelf = (info: UrlInfo | null): boolean =>
        info !== null && SELF_PATH_SUFFIXES.some((s) => info.pathname.endsWith(s))
      const parseContentLength = (raw: string | null): number | null => {
        if (!raw) return null
        const n = Number(raw)
        return Number.isFinite(n) && n >= 0 ? n : null
      }

      /** body 过滤链：凭证硬屏蔽最先裁定（永不读体） */
      const decideBody = (
        info: UrlInfo,
        contentType: string,
        contentLength: number | null
      ): BodyAction => {
        if (isCredentialPath(info.pathname)) return 'credential'
        // SSE/二进制/非 JSON 统一在此闸口拦截（不 clone 读体，避免整响应入内存双份）
        if (!contentType.includes('json')) return 'skip'
        if (contentLength !== null && contentLength > maxBytes) return 'size'
        return 'collect'
      }

      interface EventProps {
        url: string
        method: string
        status: number
        duration_ms: number
        error_message?: string
        response_size?: number
        body_ref?: string
        body_skipped?: 'size' | 'credential' | 'unparsable'
      }

      const unsubscribe = subscribeRequests((rawUrl, method) => {
        if (tornDown || !client.isEnabled()) return
        const info = parseUrl(rawUrl)
        if (isSelf(info)) return
        const url = info?.href ?? truncate(redactSensitiveUrl(rawUrl), 1024)
        const start = nowMs()
        const snapshot = client.captureContext()
        // 首个请求只在会话缺失时建会话；保留调用前的授权及身份代次，防止同步监听器重入。
        if (snapshot.sessionId === null) {
          const sid = client.getSessionId()
          if (!sid) return
          snapshot.sessionId = sid
        }
        const current = () => !tornDown && client.isContextCurrent(snapshot)
        if (!current()) return

        return async (result: Result) => {
          if (!current()) return
          const response = 'response' in result ? result.response : undefined
          const xhr = 'xhr' in result ? result.xhr : undefined
          const status = response?.status ?? xhr?.status ?? 0
          const base: EventProps = { url, method, status, duration_ms: Math.round(nowMs() - start) }
          const props = { ...base, success: status >= 200 && status < 400 }
          const report = async (extra?: Partial<EventProps>) => {
            if (current()) client.track('api_request', { ...props, ...extra }, { context: snapshot })
          }
          if ('error' in result) {
            const err = result.error
            return report({ error_message: err instanceof Error ? err.message : String(err) })
          }
          if (xhr && status === 0) return report({ error_message: 'network error' })
          if (!uploader || !info) return report()

          const header = (key: string) => attempt(() =>
            response ? response.headers.get(key) : xhr?.getResponseHeader(key)
          ) ?? null
          const length = parseContentLength(header('content-length'))
          const action = decideBody(info, (header('content-type') ?? '').toLowerCase(), length)
          const size = { response_size: length ?? undefined }
          if (action !== 'collect') {
            return report({ ...size, body_skipped: action === 'skip' ? undefined : action })
          }
          if (!current()) return
          const release = uploader.reserve(maxBytes)
          if (!release) return report(size)
          let text: string | undefined
          let parsed: unknown
          let eventId: string
          try {
            try {
              if (response) {
                const clone = response.clone()
                if (!current()) {
                  attempt(() => clone.body?.cancel().catch(() => {}))
                  return
                }
                const body = await readBody(clone, maxBytes, options.requestTimeout, requests)
                if (typeof body === 'number') {
                  return report({ response_size: length ?? body, body_skipped: 'size' })
                }
                text = body
              } else {
                text = xhr?.responseText
              }
            } catch {
              // 已消费/非文本响应：只采元数据。
              return report(size)
            }
            if (!current()) return
            if (typeof text !== 'string') return report(size)
            const bytes = byteLength(text)
            size.response_size ??= bytes
            if (bytes > maxBytes) return report({ ...size, body_skipped: 'size' })
            parsed = parseJson(text)
            if (parsed === undefined) return report({ ...size, body_skipped: 'unparsable' })
            eventId = uuid()
            if (!current()) return
            const accepted = await client.trackWithReceipt(
              'api_request', { ...props, ...size, body_ref: eventId }, { eventId, context: snapshot }
            )
            if (!accepted) return
          } finally {
            release()
          }
          if (current()) uploader.push(text, eventId, parsed, current)
        }
      })

      return () => {
        tornDown = true
        uploader?.destroy()
        requests.forEach(attempt)
        unsubscribe()
      }
    }
  }
}

export { ApiBodyUploader, maskSensitiveBody } from './uploader'
export type { ApiBodyPayload, ApiBodySendOutcome, ApiBodyUploaderOptions } from './uploader'
