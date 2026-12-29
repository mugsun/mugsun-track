import { normalizeKey, SENSITIVE_KEYS } from '../../core/utils'

/** POST {endpoint}/track/api-body 单条协议体（与后端约定） */
export interface ApiBodyPayload {
  app_key: string
  /** 关联 api_request 事件的 event_id（即事件 props 里的 body_ref） */
  event_id: string
  /** payload base64 解码后是否还需 gunzip；false = 明文（gzip 不可用/失败的降级路径） */
  gzip: boolean
  /** base64(响应体原文)，gzip=true 时为 base64(gzip(原文)) */
  payload: string
}

/** 发送结果三态：ok 成功；retry 可重试（网络失败/5xx）；drop 服务端拒收（4xx）直接丢弃不重试 */
export type ApiBodySendOutcome = 'ok' | 'retry' | 'drop'

export interface ApiBodyUploaderOptions {
  appKey: string
  /** 发送实现（独立通道，不占事件队列） */
  send: (payload: ApiBodyPayload) => Promise<ApiBodySendOutcome>
  /** CompressionStream 包装；缺省或失败降级明文（gzip:false 标记） */
  gzip?: (body: string) => Promise<ArrayBuffer>
  /** 个人信息字段脱敏（apiBodyMaskEnabled）：默认 false；凭证类键不论此开关始终脱敏 */
  maskEnabled?: boolean
  /** 单条失败重试次数（指数退避后丢弃），默认 3 */
  maxRetries?: number
  /** 退避基数 ms，默认 1000（base * 2^n 封顶 retryMaxDelay） */
  retryBaseDelay?: number
  /** 退避上限 ms，默认 30000 */
  retryMaxDelay?: number
  log?: (...args: unknown[]) => void
}

interface OutboxBody {
  payload: ApiBodyPayload
  /** 已安排的重试次数 */
  attempts: number
}

const B64_CHUNK = 0x8000

function base64FromBytes(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += B64_CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + B64_CHUNK))
  }
  return btoa(bin)
}

function base64FromString(s: string): string {
  return base64FromBytes(new TextEncoder().encode(s))
}

/**
 * 凭证类键：与 URL 脱敏共用 core/utils.ts 的 SENSITIVE_KEYS，**始终**整值替换 ***。
 * URL_ONLY_SENSITIVE_KEYS（code、sign、ticket 等）只用于 URL，响应体里保留原值，
 * 不受 apiBodyMaskEnabled 控制。凭证端点硬屏蔽在插件过滤链，与本清单无关、不可关
 */
const CREDENTIAL_KEYS = SENSITIVE_KEYS

/** 个人信息类键：仅 apiBodyMaskEnabled 为 true 时替换 ***（默认关，原文上传） */
const PERSONAL_KEYS = new Set(
  [
    'idcard',
    'id_card',
    'idcardno',
    'id_card_no',
    'idno',
    'id_no',
    'idnumber',
    'id_number',
    'certno',
    'cert_no',
    'cardno',
    'card_no',
    'bankcard',
    'bank_card',
    'phone',
    'mobile',
    'tel',
    'telephone',
    'email',
    'realname',
    'real_name',
    'truename',
    'true_name',
    'address',
    'homeaddress',
    'home_address',
    'openid',
    'open_id',
    'unionid',
    'union_id',
    'wechat'
  ].map(normalizeKey)
)

/** 中国大陆 11 位手机号与 18 位二代身份证号正则（避免 lookbehind，兼容旧 Safari / WebView） */
const CN_ID_CARD_RE =
  /(^|[^\d])([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?=$|[^\d])/g
const CN_MOBILE_RE = /(^|[^\d])(1[3-9]\d{9})(?=$|[^\d])/g

function maskPersonalString(v: string): string {
  return v.replace(CN_ID_CARD_RE, '$1***').replace(CN_MOBILE_RE, '$1***')
}

/** 递归深度上限：防环/防病态嵌套打爆栈；超过上限的子树整体替换为 ***（不原样放过） */
const MASK_DEPTH_LIMIT = 8

/**
 * 业务码类键（URL_ONLY 里的 code、ticket）：响应体里默认保留原值（{code:0}、{code:'E1001'}），
 * 但值**像令牌**时也替换：JWT 形态（三段 base64url，以 eyJ 开头），或长度 ≥16、只含令牌常见字符
 * （字母、数字和 `. _ ~ + / = % -`，含 URL 编码后的 4%2F0Ab…，覆盖 base64 / base64url / hex 和 Google 风格的 4/0Ab… 授权码）且同时有字母和数字的字符串。
 * 豁免只有大写下划线业务码（^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$，如 INVALID_PARAMETER_VALUE、ORDER_20261021_0001）；
 * 含 `_` 本身不再豁免。已知漏判：纯数字或纯字母的令牌不替换
 * 覆盖 OAuth 授权码、CAS ST/TGT 票据在响应体里回显的情况
 */
const TOKEN_LIKE_KEYS = new Set(['code', 'ticket'].map(normalizeKey))
const TOKEN_LIKE_MIN_LEN = 16
const JWT_RE = /^eyJ[\w-]*\.[\w-]+\.[\w-]*$/
const UPPER_SNAKE_CODE_RE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/
const TOKEN_CHARS_RE = /^[A-Za-z0-9._~+/=%-]+$/

export function looksLikeToken(v: unknown): boolean {
  if (typeof v !== 'string') return false
  if (JWT_RE.test(v)) return true
  if (v.length < TOKEN_LIKE_MIN_LEN || UPPER_SNAKE_CODE_RE.test(v)) return false
  return TOKEN_CHARS_RE.test(v) && /[a-z]/i.test(v) && /\d/.test(v)
}

function maskValue(value: unknown, depth: number, personal: boolean): unknown {
  if (typeof value === 'string') return personal ? maskPersonalString(value) : value
  if (value === null || typeof value !== 'object') return value
  if (depth >= MASK_DEPTH_LIMIT) return '***'
  if (Array.isArray(value)) return value.map((v) => maskValue(v, depth + 1, personal))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = normalizeKey(k)
    out[k] =
      CREDENTIAL_KEYS.has(key) ||
      (personal && PERSONAL_KEYS.has(key)) ||
      (TOKEN_LIKE_KEYS.has(key) && looksLikeToken(v))
        ? '***'
        : maskValue(v, depth + 1, personal)
  }
  return out
}

/** 合法 JSON 才脱敏并返回；解析失败返回 null（上传路径据此丢弃，不原文上传） */
export function maskJsonBody(raw: string, personal: boolean): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  return maskParsedBody(parsed, personal)
}

/** 已解析的 JSON 值脱敏后序列化（插件侧已解析过，避免二次 JSON.parse） */
export function maskParsedBody(parsed: unknown, personal: boolean): string | null {
  return JSON.stringify(maskValue(parsed, 0, personal)) ?? null
}

/**
 * JSON body 递归脱敏：凭证类键始终替换；personal 为 true（默认，保持导出函数原有口径）时
 * 个人信息类键也替换。解析失败**不返回原文**，整体返回 `***`（原文可能就是凭证）
 */
export function maskSensitiveBody(raw: string, personal = true): string {
  return maskJsonBody(raw, personal) ?? '***'
}

/**
 * api-body 上传器（纯逻辑，不触碰 DOM）：
 * - 与 replay 同构的独立通道：字段级 gzip + base64，自带串行发送泵与指数退避重试
 * - 绝不占用事件队列、不上 IndexedDB 离线队列（body 离线即丢，事件照发）
 * - 重试语义：retry（网络/5xx）指数退避重试 maxRetries 次后丢弃；drop（4xx）不重试直接丢弃
 */
export class ApiBodyUploader {
  private opts: Required<Omit<ApiBodyUploaderOptions, 'gzip' | 'log'>> &
    Pick<ApiBodyUploaderOptions, 'gzip' | 'log'>

  private outbox: OutboxBody[] = []
  private pumping = false
  private encodeChain: Promise<void> = Promise.resolve()
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  constructor(options: ApiBodyUploaderOptions) {
    this.opts = {
      send: options.send,
      maskEnabled: options.maskEnabled ?? false,
      maxRetries: options.maxRetries ?? 3,
      retryBaseDelay: options.retryBaseDelay ?? 1000,
      retryMaxDelay: options.retryMaxDelay ?? 30000,
      appKey: options.appKey,
      gzip: options.gzip,
      log: options.log
    }
  }

  /**
   * 读体完成后的入口：脱敏 → gzip + base64 编码（串行入链）→ 待发队列 → 发送泵。
   * parsed 为插件侧已解析的 JSON 值（JSON.parse 不会返回 undefined）；不传则这里解析 raw。
   */
  push(raw: string, eventId: string, parsed?: unknown): void {
    if (this.stopped) return
    this.encodeChain = this.encodeChain
      .then(() => this.encodeBody(raw, eventId, parsed))
      .then((payload) => {
        if (this.stopped || payload === null) return
        this.outbox.push({ payload, attempts: 0 })
        this.pump()
      })
      .catch((err) => this.log('api-body 编码失败', err))
  }

  destroy(): void {
    this.stopped = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.outbox = []
  }

  // ---------------------------------------------------------------- internal

  private log(...args: unknown[]): void {
    this.opts.log?.(...args)
  }

  private async encodeBody(
    raw: string,
    eventId: string,
    parsed?: unknown
  ): Promise<ApiBodyPayload | null> {
    // 凭证类键始终脱敏；个人信息类键由 maskEnabled（apiBodyMaskEnabled）控制。
    // 解析失败不上传（插件侧已标 body_skipped=unparsable，这里是兜底）
    const body =
      parsed === undefined
        ? maskJsonBody(raw, this.opts.maskEnabled)
        : maskParsedBody(parsed, this.opts.maskEnabled)
    if (body === null) {
      this.log(`api-body event_id=${eventId} 不是合法 JSON，丢弃`)
      return null
    }
    let gzip = false
    let encoded: string
    if (this.opts.gzip) {
      try {
        encoded = base64FromBytes(new Uint8Array(await this.opts.gzip(body)))
        gzip = true
      } catch {
        // gzip 失败降级明文标记
        encoded = base64FromString(body)
      }
    } else {
      encoded = base64FromString(body)
    }
    return { app_key: this.opts.appKey, event_id: eventId, gzip, payload: encoded }
  }

  /** 串行发送泵：逐条发送，retry 按指数退避重试，重试耗尽/4xx 丢弃后继续下一条 */
  private pump(): void {
    if (this.pumping || this.stopped || this.retryTimer) return
    const head = this.outbox[0]
    if (!head) return
    this.pumping = true
    this.opts
      .send(head.payload)
      .then((outcome) => {
        this.pumping = false
        if (this.stopped) return
        if (outcome === 'retry') {
          this.scheduleRetry(head)
          return
        }
        if (outcome === 'drop') {
          this.log(`api-body event_id=${head.payload.event_id} 服务端拒收（4xx），不重试直接丢弃`)
        }
        this.outbox.shift()
        this.pump()
      })
      .catch(() => {
        this.pumping = false
        if (!this.stopped) this.scheduleRetry(head)
      })
  }

  private scheduleRetry(head: OutboxBody): void {
    if (head.attempts >= this.opts.maxRetries) {
      this.outbox.shift()
      this.log(
        `api-body event_id=${head.payload.event_id} 重试 ${this.opts.maxRetries} 次仍失败，丢弃`
      )
      this.pump()
      return
    }
    head.attempts++
    const delay = Math.min(
      this.opts.retryBaseDelay * 2 ** (head.attempts - 1),
      this.opts.retryMaxDelay
    )
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.pump()
    }, delay)
  }
}
