import type { KeyValueStore } from '../types'

export const stringify = JSON.stringify
const encoder = new TextEncoder()

/** 通用工具：core 纯逻辑，不触碰 DOM */

/** 仅复制自有且非空的配置。保留 0、false 和空字符串。 */
export function defined<T extends object>(options: T): T {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value != null)) as T
}

export const abortController = () => globalThis.AbortController && new AbortController()

export function requestTimeout(ms = 0, fallback = 10000): number {
  return ms === (ms | 0) && ms > 0 ? ms : fallback
}

/** 同步启动，统一截止、取消和清理。迟到的结果不会进入调用方的 then 分支。 */
export function bounded<T>(
  work: () => Promise<T>,
  ms: number,
  stops?: Set<() => void>,
  abort?: () => void
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  let cancel: () => void
  const finish = () => {
    clearTimeout(timer)
    stops?.delete(cancel)
  }
  return new Promise<T>((resolve, reject) => {
    cancel = () => {
      finish()
      reject()
      abort?.()
    }
    timer = setTimeout(cancel, ms)
    stops?.add(cancel)
    work().then(resolve, reject)
  }).finally(finish)
}

/** 不信任宿主回调及同步存储。异常仅影响这一次调用。 */
export function attempt<T, F = undefined>(run: () => T, fallback?: F): T | F | undefined {
  try {
    return run()
  } catch {
    return fallback
  }
}

/** 固定一个 JSON 存储键。调用时再读，保持多标签页之间的可见性。 */
export function jsonSlot<T>(kv: KeyValueStore, key: string) {
  return (value?: T) => attempt(() => {
    if (value === undefined) return safeParse<T>(kv.getItem(key))
    kv.setItem(key, stringify(value))
  }) ?? null
}

export function uuid(): string {
  // 低版本/非安全上下文兜底
  return globalThis.crypto?.randomUUID?.() ?? 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.random() * 16 | 0
    return (ch === 'y' ? (r & 3) | 8 : r).toString(16)
  })
}

/** FNV-1a 32bit，采样分桶与错误指纹共用 */
export function fnv1a(str: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 0x01000193)
  }
  return h >>> 0
}

export function hashHex(str: string): string {
  return fnv1a(str).toString(16).padStart(8, '0')
}

/** 稳定 JSON 序列化（键排序），用于曝光去重参数指纹 */
export function stableStringify(value: unknown): string {
  if (!value || typeof value !== 'object') return stringify(value) ?? ''
  if (Array.isArray(value)) return '[' + value.map(stableStringify) + ']'
  return '{' + Object.keys(value).sort().map(k =>
    stringify(k) + ':' + stableStringify((value as Record<string, unknown>)[k])) + '}'
}

/** 按 UTF-16 码元截断，不拆代理对（截断点落在高位代理之后时再退一位，避免产生孤立代理） */
export function truncate(str: string, max: number): string {
  return str.length <= max ? str : str.slice(0, max).replace(/[\ud800-\udbff]$/, '')
}

/** 按 UTF-8 字节截断，不拆字符（码点为单位） */
export function truncateBytes(str: string, maxBytes: number): string {
  if (maxBytes >= str.length * 3) return str
  return str.slice(0, encoder.encodeInto(str, new Uint8Array(Math.max(0, maxBytes))).read)
}

/**
 * 堆栈帧 URL 去掉 query / hash（常带 token、签名），保留末尾的 :行:列。
 * 例：`https://cdn.x/app.js?token=abc:10:5` → `https://cdn.x/app.js:10:5`
 */
export const stripStackUrlQuery = (stack: string): string =>
  stack.replace(/(\b[a-z][\w+.-]*:\/\/[^\s?#()]*)[?#][^\s()]*?(:\d+(?::\d+)?)?(?=[\s()]|$)/gi, '$1$2')

/** 自定义事件名白名单（$ 为服务端保留字；远端圈选规则过滤与圈选面板校验共用） */
export const CUSTOM_EVENT_NAME_RE = /^[a-z]\w{0,63}$/i

export const byteLength = (str: string): number => encoder.encode(str).length

export function safeParse<T>(raw: string | null): T | null {
  return attempt(() => JSON.parse(raw!) as T) ?? null
}

/** 对齐服务端的字符串长度、堆栈长度与单事件 JSON UTF-8 字节上限。 */
const enum PropLimit {
  Value = 1024,
  Stack = 4096,
  Bytes = 16384
}
export const PROP_VALUE_MAX_LEN = PropLimit.Value
export const PROP_STACK_MAX_LEN = PropLimit.Stack
export const PROPS_TOTAL_MAX_BYTES = PropLimit.Bytes

/**
 * 属性清洗：键 ≤64、字符串值 ≤1024（顶层 stack ≤4096，且去掉帧 URL 的 query），剔除 undefined。
 * 总量超过 16KB 时**先缩 stack**（按字节，不拆字符），仍超再由服务端从尾部摘键。
 */
export function sanitizeProps(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined) continue
    const key = truncate(k, 64)
    out[key] = typeof v !== 'string' ? v : key === 'stack'
      ? truncate(stripStackUrlQuery(v), PropLimit.Stack)
      : truncate(v, PropLimit.Value)
  }
  const stack = out.stack
  if (typeof stack === 'string') attempt(() => {
    // 删除 n 个原始字节至少也会删除 n 个 JSON 字节（转义只会更长）。
    const excess = byteLength(stringify(out)) - PropLimit.Bytes
    if (excess > 0) out.stack = truncateBytes(stack, byteLength(stack) - excess)
  })
  return out
}

/**
 * 敏感键名归一：去掉 - 和 _ 再小写，accessToken / access-token / ACCESS_TOKEN 都归为 accesstoken。
 * URL 查询键与响应体键共用这一口径；归一后精确匹配，不做子串匹配（tokenCount、sessionTimeout 不算）。
 */
export const normalizeKey = (k: string): string => k.replace(/[-_]/g, '').toLowerCase()

/**
 * 凭证键清单：URL 查询 / hash 参数、referrer 与响应体 JSON 键**共用这一份**。
 * 按 normalizeKey 归一后精确匹配，不做子串匹配（tokenCount、sessionTimeout 都不算）。
 * 命中则值整值替换为 ***；响应体里不受 apiBodyMaskEnabled 控制。
 */
const enum UrlKeys {
  Credentials = 'token accesstoken refreshtoken idtoken authorization auth jwt apikey xapikey secret clientsecret privatekey accesskey secretkey xamzsignature xamzsecuritytoken xgoogsignature password passwd pwd cookie setcookie session sessionid jsessionid',
  UrlOnly = 'code sign signature ticket otp sig qsignature xosssignature xosssecuritytoken xcossecuritytoken'
}

function keySet(keys: string): ReadonlySet<string> {
  return new Set(keys.split(' '))
}

export const SENSITIVE_KEYS = /* @__PURE__ */ keySet(UrlKeys.Credentials)
/** 授权码、签名等仅在 URL 中脱敏，响应体中的同名业务字段保留。 */
export const URL_ONLY_SENSITIVE_KEYS = /* @__PURE__ */ keySet(UrlKeys.UrlOnly)
const urlKeys = new Set((UrlKeys.Credentials + ' ' + UrlKeys.UrlOnly).split(' '))
const isSensitiveUrlKey = (key: string) => urlKeys.has(normalizeKey(key))

/**
 * 对 `k=v&k2=v2` 形式的参数串做敏感键替换。
 * 按 & 切分，只替换命中键的值，其他参数逐字保留（不经 URLSearchParams 重新编码，%20、/ 不变）
 */
function redactParamString(qs: string): string {
  return qs.replace(/(^|&)([^=&]+)(?:=[^&]*)?/g, (part, sep, raw) => {
    const key = (attempt(() => decodeURIComponent(raw)) ?? raw).replace(/^\?+/, '')
    return isSensitiveUrlKey(key) ? sep + raw + '=***' : part
  })
}

/** 归一 endpoint，避免重复斜杠。 */
export const normalizeEndpoint = (endpoint: string): string => endpoint.trim().replace(/\/+$/, '')

/**
 * 剥离 URL 中的敏感信息（键名经 normalizeKey 归一，忽略大小写与 -、_）：userinfo、路径参数、查询串与 hash 参数。
 * 无命中原样返回；命中键的值替换为 ***（与 api-body 脱敏口径一致），其他参数逐字保留。
 */
export function redactSensitiveUrl(url: string): string {
  // 只改 userinfo、路径参数（;key=v）、查询串和 hash，其余部分（协议、主机、相对路径、// 前缀）逐字保留
  if (typeof url !== 'string') return url
  // 浏览器解析 URL 时会删掉 TAB/LF/CR（to\nken=x 等价于 token=x）：先删掉再匹配，命中时返回删后的形态
  // 开头的空白与 C0 控制字符包含 TAB/LF/CR，可在同一次替换中先处理。
  const src = url.replace(/^[\x00-\x20]+|[\t\n\r]/g, '')
  // 特殊协议与协议相对 URL 接受反斜杠，其他协议只认双斜杠。
  // 仅处理带双斜杠的 authority，保留其他地址的原始路径。
  // 只按第一个 ? 与 # 划分；保留路径、路由片段和非敏感参数的原始转义。
  const [, base, query, hash] = /^([^?#]*)([^#]*)(.*)$/s.exec(src)!
  // 特殊协议与协议相对 URL 的反斜杠也终止 authority。贪婪匹配到最后一个 @。
  const userinfo = /^(?:https?|wss?|ftp|file):|^[\\/]{2}/i.test(base)
    ? /^((?:[a-z]+:)?[\\/]{2})[^/\\]+@/i
    : /^([a-z][a-z0-9+.-]*:\/\/)[^/]+@/i
  const path = base.replace(userinfo, '$1***@').replace(/;([^;=/]+)=[^;/]*/g,
    (match, key) => isSensitiveUrlKey(key) ? ';' + key + '=***' : match)
  const start = hash.indexOf('?') + 1 || 1
  const masked = path + redactParamString(query) + (hash.includes('=')
    ? hash.slice(0, start) + redactParamString(hash.slice(start)) : hash)
  return masked === src ? url : masked
}
