// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiMonitorPlugin, type ApiMonitorPluginOptions } from '../src/plugins/api-monitor'
import {
  ApiBodyUploader,
  maskSensitiveBody,
  type ApiBodyPayload,
  type ApiBodySendOutcome
} from '../src/plugins/api-monitor/uploader'
import { normalizeKey, redactSensitiveUrl } from '../src/core/utils'
import type { TrackOptions } from '../src/types'
import { allEvents, createTestClient, destroyAllClients, type TestClient } from './helpers'

afterEach(() => destroyAllClients())

// ---------------------------------------------------------------- 测试桩

/** 假 gzip：加 'GZIP:' 前缀模拟压缩（decodeBody 对称还原） */
const fakeGzip = async (body: string): Promise<ArrayBuffer> =>
  new TextEncoder().encode(`GZIP:${body}`).buffer as ArrayBuffer

function decodeBody(p: ApiBodyPayload): string {
  const raw = new TextDecoder().decode(Uint8Array.from(atob(p.payload), (c) => c.charCodeAt(0)))
  return p.gzip ? raw.slice('GZIP:'.length) : raw
}

interface BodySendCall {
  payload: ApiBodyPayload
}

/** body 上传捕获：outcome 队列控制每次发送结果（默认 ok） */
function captureBodySend() {
  const calls: BodySendCall[] = []
  const state = { outcomes: [] as ApiBodySendOutcome[] }
  const send = async (payload: ApiBodyPayload): Promise<ApiBodySendOutcome> => {
    calls.push({ payload })
    return state.outcomes.shift() ?? 'ok'
  }
  return { calls, state, send }
}

/** 等读体/编码链/发送泵的微任务落地 */
async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

/** JSON 响应桩 */
function jsonResponse(body: string, headers: Record<string, string> = {}, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers }
  })
}

/** XHR 桩：open/send 在原型上（插件包装原型方法），测试手动 fire loadend */
class FakeXHR {
  static instances: FakeXHR[] = []
  status = 200
  responseText = ''
  responseHeaders: Record<string, string> = {}
  opened: { method: string; url: string } | null = null
  sentBody: unknown
  private listeners = new Map<string, Array<() => void>>()

  constructor() {
    FakeXHR.instances.push(this)
  }
  open(method: string, url: string | URL) {
    this.opened = { method: String(method), url: String(url) }
  }
  send(body?: unknown) {
    this.sentBody = body
  }
  addEventListener(type: string, fn: () => void) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((item) => item !== fn))
  }
  getResponseHeader(name: string): string | null {
    return this.responseHeaders[name.toLowerCase()] ?? null
  }
  fire(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn.call(this)
  }
}

const OrigXHR = globalThis.XMLHttpRequest

function useFakeXhr(): void {
  FakeXHR.instances = []
  ;(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = FakeXHR
}

afterEach(() => {
  ;(globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = OrigXHR
})

function setup(
  options: Partial<TrackOptions> = {},
  pluginOpts: ApiMonitorPluginOptions = {},
  context: Record<string, unknown> = {}
): TestClient {
  return createTestClient(
    { apiMonitorEnabled: true, ...options, plugins: [apiMonitorPlugin(pluginOpts)] },
    {},
    context
  )
}

// ---------------------------------------------------------------- ① 开关与包装

describe('api-monitor 开关（默认关，本地显式设置优先）', () => {
  it('默认（无任何配置）不包装 fetch/XHR', async () => {
    const stub = async () => new Response('{}')
    window.fetch = stub as typeof fetch
    createTestClient({ plugins: [apiMonitorPlugin()] })
    expect(window.fetch).toBe(stub)
  })

  it('本地 apiMonitorEnabled=true 开启包装；远端缓存 0 关闭；本地 false 强制覆盖远端 1', async () => {
    const stub = async () => new Response('{}')

    window.fetch = stub as typeof fetch
    setup()
    expect(window.fetch).not.toBe(stub)
    destroyAllClients()

    // 远端缓存关闭：不包装
    window.fetch = stub as typeof fetch
    const t0 = createTestClient()
    t0.kv.setItem('mst:test-app:config', JSON.stringify({ apiMonitorEnabled: 0 }))
    createTestClient({ plugins: [apiMonitorPlugin()] }, { kv: t0.kv })
    expect(window.fetch).toBe(stub)
    destroyAllClients()

    // 本地显式 false 强制覆盖远端 1
    window.fetch = stub as typeof fetch
    t0.kv.setItem('mst:test-app:config', JSON.stringify({ apiMonitorEnabled: 1 }))
    createTestClient({ apiMonitorEnabled: false, plugins: [apiMonitorPlugin()] }, { kv: t0.kv })
    expect(window.fetch).toBe(stub)
  })

  it('teardown 恢复原 fetch', () => {
    const original = async () => new Response('{}')
    window.fetch = original as typeof fetch
    const t = setup()
    expect(window.fetch).not.toBe(original)
    t.client.destroy()
    expect(window.fetch).toBe(original)
  })
})

// ---------------------------------------------------------------- ② 事件字段（fetch/XHR 双路径）

describe('api-monitor 事件采集（fetch/XHR 同口径）', () => {
  it('复用 XHR 时每次只记一条，排除 SDK 圈选草稿请求', async () => {
    useFakeXhr()
    const t = setup()
    const xhr = new FakeXHR()
    for (const path of ['/a', '/b', '/track/visual/draft']) {
      xhr.open('POST', 'https://api.example.test' + path)
      xhr.send()
      xhr.fire('loadend')
    }
    await t.client.flush()
    const api = allEvents(t.sent).filter((e) => e.event === 'api_request')
    expect(api.map((e) => e.props.url)).toEqual(['https://api.example.test/a', 'https://api.example.test/b'])
  })

  it('fetch：method/url(含查询串，敏感键脱敏)/status/耗时/响应大小/page 公共属性', async () => {
    const cap = captureBodySend()
    window.fetch = (async () =>
      jsonResponse('{"ok":true}', { 'content-length': '11' })) as typeof fetch
    const t = setup(
      { apiBodyEnabled: true },
      { send: cap.send, gzip: fakeGzip },
      { url_path: '/demo' }
    )
    await window.fetch('https://api.example.com/users?token=secret&page=1')
    await settle()
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev).toBeTruthy()
    expect(ev?.props.url).toBe('https://api.example.com/users?token=***&page=1')
    expect(ev?.props.method).toBe('GET')
    expect(ev?.props.status).toBe(200)
    expect(ev?.props.success).toBe(true)
    expect(typeof ev?.props.duration_ms).toBe('number')
    expect(ev?.props.response_size).toBe(11)
    // page 关联：url_path 走 core 公共属性机制
    expect(ev?.props.url_path).toBe('/demo')
  })

  it('XHR：method/url(含查询串)/status/耗时/响应大小', async () => {
    useFakeXhr()
    const cap = captureBodySend()
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    const xhr = new FakeXHR() as unknown as XMLHttpRequest
    xhr.open('POST', 'https://api.example.com/orders?source=app')
    const fake = FakeXHR.instances[0]
    fake.status = 201
    fake.responseHeaders = { 'content-type': 'application/json', 'content-length': '9' }
    fake.responseText = '{"id":1}'
    xhr.send('payload')
    fake.fire('loadend')
    await settle()
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.url).toBe('https://api.example.com/orders?source=app')
    expect(ev?.props.method).toBe('POST')
    expect(ev?.props.status).toBe(201)
    expect(ev?.props.success).toBe(true)
    expect(typeof ev?.props.duration_ms).toBe('number')
    expect(ev?.props.response_size).toBe(9)
    // XHR body 走 responseText 上传
    expect(cap.calls).toHaveLength(1)
    expect(decodeBody(cap.calls[0].payload)).toBe('{"id":1}')
  })

  it('排除自身端点（路径后缀：collect/config/replay/api-body/sourcemap/raw），防自埋点', async () => {
    window.fetch = (async () => new Response('{}', { status: 204 })) as typeof fetch
    const t = setup()
    for (const path of ['collect', 'config', 'replay', 'api-body', 'sourcemap', 'raw']) {
      await window.fetch(`https://t.example.com/track/${path}?app_key=test-app`, { method: 'POST' })
    }
    // 同 origin 业务接口不受影响（endpoint 为裸 origin 时也不误杀）
    await window.fetch('https://t.example.com/biz/list')
    await t.client.flush()
    const events = allEvents(t.sent).filter((e) => e.event === 'api_request')
    expect(events).toHaveLength(1)
    expect(events[0].props.url).toBe('https://t.example.com/biz/list')
  })
})

// ---------------------------------------------------------------- ②b URL 敏感 query 脱敏

describe('api-monitor URL 敏感 query 脱敏', () => {
  it('剥离 token/access_token/authorization/id_token/refresh_token（大小写不敏感），保留业务参数', async () => {
    window.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch
    const t = setup()
    await window.fetch(
      'https://api.example.com/cb?Token=SECRET&page=2&access_token=a1&Authorization=Bearer%20x&id_token=i1&refresh_token=r1&q=ok'
    )
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    const url = String(ev?.props.url)
    expect(url).toContain('page=2')
    expect(url).toContain('q=ok')
    expect(url).toMatch(/Token=\*\*\*/i)
    expect(url).toMatch(/access_token=\*\*\*/i)
    expect(url).toMatch(/Authorization=\*\*\*/i)
    expect(url).toMatch(/id_token=\*\*\*/i)
    expect(url).toMatch(/refresh_token=\*\*\*/i)
    expect(url).not.toContain('SECRET')
    expect(url).not.toContain('a1')
    expect(url).not.toContain('Bearer')
    expect(url).not.toContain('i1')
    expect(url).not.toContain('r1')
  })

  it('XHR 路径同样脱敏', async () => {
    useFakeXhr()
    const t = setup()
    const xhr = new FakeXHR() as unknown as XMLHttpRequest
    xhr.open('GET', 'https://api.example.com/orders?api_key=sk-live&source=app')
    const fake = FakeXHR.instances[0]
    fake.status = 200
    fake.responseHeaders = { 'content-type': 'text/plain' }
    xhr.send()
    fake.fire('loadend')
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.url).toBe('https://api.example.com/orders?api_key=***&source=app')
  })

  it('URL 键与响应体键同一归一口径：accessToken、Refresh-Token 也替换', () => {
    expect(
      redactSensitiveUrl(
        'https://api.example.com/cb?accessToken=a1&Refresh-Token=r1&ID_TOKEN=i1&page=2'
      )
    ).toBe('https://api.example.com/cb?accessToken=***&Refresh-Token=***&ID_TOKEN=***&page=2')
    expect(normalizeKey('Refresh-Token')).toBe(normalizeKey('refresh_token'))
  })

  it('归一后精确匹配，不做子串匹配：tokenCount / passwordHint / sessionTimeout 原样保留', () => {
    const url = 'https://api.example.com/x?tokenCount=3&passwordHint=pet&sessionTimeout=30&token=t'
    expect(redactSensitiveUrl(url)).toBe(
      'https://api.example.com/x?tokenCount=3&passwordHint=pet&sessionTimeout=30&token=***'
    )
  })

  it('无敏感键时 URL 原样保留', async () => {
    window.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch
    const t = setup()
    await window.fetch('https://api.example.com/list?page=1&sort=name')
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.url).toBe('https://api.example.com/list?page=1&sort=name')
  })
})

// ---------------------------------------------------------------- ③ 网络失败

describe('api-monitor 网络失败（status=0 + error_message）', () => {
  it('fetch reject：status 0 + error_message', async () => {
    window.fetch = (async () => {
      throw new Error('conn refused')
    }) as typeof fetch
    const t = setup()
    await expect(window.fetch('https://api.example.com/down')).rejects.toThrow('conn refused')
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.status).toBe(0)
    expect(ev?.props.success).toBe(false)
    expect(ev?.props.error_message).toBe('conn refused')
  })

  it('XHR error（status 0）：status 0 + error_message', async () => {
    useFakeXhr()
    const t = setup()
    const xhr = new FakeXHR() as unknown as XMLHttpRequest
    xhr.open('GET', 'https://api.example.com/down')
    const fake = FakeXHR.instances[0]
    fake.status = 0
    xhr.send()
    fake.fire('loadend')
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.status).toBe(0)
    expect(ev?.props.success).toBe(false)
    expect(ev?.props.error_message).toBe('network error')
  })
})

// ---------------------------------------------------------------- ④-⑦ body 过滤链

describe('api-monitor body 过滤链', () => {
  function bodySetup(headers: Record<string, string>, body = '{"a":1}') {
    const cap = captureBodySend()
    window.fetch = (async () => jsonResponse(body, headers)) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    return { t, cap }
  }

  it('④ 仅 JSON 采 body：application/json 采集上传', async () => {
    const { t, cap } = bodySetup({})
    await window.fetch('https://api.example.com/a')
    await settle()
    await t.client.flush()
    expect(cap.calls).toHaveLength(1)
    expect(decodeBody(cap.calls[0].payload)).toBe('{"a":1}')
  })

  it('④ text/html 不采 body（事件照发、无 body_skipped 标记）', async () => {
    const cap = captureBodySend()
    window.fetch = (async () =>
      new Response('<html></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      })) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    await window.fetch('https://api.example.com/page')
    await settle()
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev).toBeTruthy()
    expect(ev?.props.body_ref).toBeUndefined()
    expect(ev?.props.body_skipped).toBeUndefined()
    expect(cap.calls).toHaveLength(0)
  })

  it('⑤ content-length 超 apiBodyMaxBytes：跳过并标 body_skipped=size（不读体不上传）', async () => {
    const cap = captureBodySend()
    window.fetch = (async () =>
      jsonResponse('{"a":"1234567890"}', { 'content-length': '100' })) as typeof fetch
    const t = setup(
      { apiBodyEnabled: true, apiBodyMaxBytes: 8 },
      { send: cap.send, gzip: fakeGzip }
    )
    await window.fetch('https://api.example.com/big')
    await settle()
    await t.client.flush()
    expect(cap.calls).toHaveLength(0)
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.body_skipped).toBe('size')
    expect(ev?.props.response_size).toBe(100)
  })

  it('⑤ content-length 缺失时按实际读体长度二次校验：超限标 size 不上传', async () => {
    const cap = captureBodySend()
    window.fetch = (async () => jsonResponse('{"a":"12345678901234567890"}')) as typeof fetch
    const t = setup(
      { apiBodyEnabled: true, apiBodyMaxBytes: 8 },
      { send: cap.send, gzip: fakeGzip }
    )
    await window.fetch('https://api.example.com/chunked')
    await settle()
    await t.client.flush()
    expect(cap.calls).toHaveLength(0)
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.body_skipped).toBe('size')
    expect(ev?.props.response_size).toBe(28)
  })

  it('⑥ SSE（text/event-stream）硬跳过：不读体不上传', async () => {
    const cap = captureBodySend()
    window.fetch = (async () =>
      new Response('data: hello\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' }
      })) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    await window.fetch('https://api.example.com/sse')
    await settle()
    await t.client.flush()
    expect(allEvents(t.sent).some((e) => e.event === 'api_request')).toBe(true)
    expect(cap.calls).toHaveLength(0)
  })

  it('⑥ 二进制（application/octet-stream）硬跳过：不上传', async () => {
    const cap = captureBodySend()
    window.fetch = (async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' }
      })) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    await window.fetch('https://api.example.com/file')
    await settle()
    await t.client.flush()
    expect(cap.calls).toHaveLength(0)
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.body_ref).toBeUndefined()
  })

  it('⑦ 凭证端点内置硬屏蔽：body 永不采集（标 credential），事件元数据照发', async () => {
    const cap = captureBodySend()
    window.fetch = (async () =>
      jsonResponse('{"token":"jwt-abc","refresh_token":"jwt-def"}')) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    for (const path of ['/auth/login', '/auth/refresh', '/oauth/token', '/auth/social']) {
      await window.fetch(`https://api.example.com${path}`, { method: 'POST' })
    }
    await settle()
    await t.client.flush()
    const events = allEvents(t.sent).filter((e) => e.event === 'api_request')
    expect(events).toHaveLength(4)
    for (const ev of events) {
      expect(ev.props.body_skipped).toBe('credential')
      expect(ev.props.body_ref).toBeUndefined()
    }
    // 响应含令牌也绝不上传
    expect(cap.calls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------- ⑧ body 独立上传通道

describe('api-body 独立上传通道（不占事件队列）', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function channelSetup() {
    const cap = captureBodySend()
    window.fetch = (async () => jsonResponse('{"a":1}')) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    return { t, cap }
  }

  it('503（retry）：指数退避重试 3 次后丢弃', async () => {
    const { t, cap } = channelSetup()
    cap.state.outcomes = ['retry', 'retry', 'retry', 'retry', 'retry']
    await window.fetch('https://api.example.com/a')
    await settle()
    expect(cap.calls).toHaveLength(1) // 首次失败
    await vi.advanceTimersByTimeAsync(1000) // 重试 1（base*2^0）
    expect(cap.calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(2000) // 重试 2
    expect(cap.calls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(4000) // 重试 3
    expect(cap.calls).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(60_000) // 重试耗尽已丢弃，不再有发送
    expect(cap.calls).toHaveLength(4)
    t.client.destroy()
  })

  it('4xx（drop）：不重试直接丢弃', async () => {
    const { t, cap } = channelSetup()
    cap.state.outcomes = ['drop']
    await window.fetch('https://api.example.com/a')
    await settle()
    expect(cap.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(cap.calls).toHaveLength(1)
    t.client.destroy()
  })

  it('body 发送持续失败不阻塞事件主队列', async () => {
    const { t, cap } = channelSetup()
    cap.state.outcomes = ['retry', 'retry', 'retry', 'retry', 'retry']
    await window.fetch('https://api.example.com/a')
    await settle()
    await vi.advanceTimersByTimeAsync(60_000) // 经历若干次退避重试
    t.client.track('biz_event')
    await t.client.flush()
    const events = allEvents(t.sent).map((e) => e.event)
    expect(events).toContain('api_request')
    expect(events).toContain('biz_event')
  })

  it('默认通道状态码语义：503 重试、4xx 丢弃（独立 Transport 实例）', async () => {
    const apiBodyCalls: string[] = []
    window.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/track/api-body')) {
        apiBodyCalls.push(url)
        return new Response('rejected', { status: 503 })
      }
      return jsonResponse('{"a":1}')
    }) as typeof fetch
    // 不注入 send：走插件内置独立 Transport 通道
    const t = setup({ apiBodyEnabled: true }, { gzip: fakeGzip })
    await window.fetch('https://api.example.com/a')
    await settle()
    expect(apiBodyCalls).toHaveLength(1) // 503 → retry
    await vi.advanceTimersByTimeAsync(1000)
    expect(apiBodyCalls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(2000)
    expect(apiBodyCalls).toHaveLength(3)
    await vi.advanceTimersByTimeAsync(4000)
    expect(apiBodyCalls).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(apiBodyCalls).toHaveLength(4) // 3 次重试耗尽丢弃
    t.client.destroy()

    // 4xx → 不重试
    apiBodyCalls.length = 0
    window.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/track/api-body')) {
        apiBodyCalls.push(url)
        return new Response('bad request', { status: 400 })
      }
      return jsonResponse('{"a":1}')
    }) as typeof fetch
    const t2 = setup({ apiBodyEnabled: true }, { gzip: fakeGzip })
    await window.fetch('https://api.example.com/a')
    await settle()
    expect(apiBodyCalls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(apiBodyCalls).toHaveLength(1)
    t2.client.destroy()
  })

  it('gzip 缺失降级明文标记（gzip:false，payload 为 base64 明文）', async () => {
    const cap = captureBodySend()
    window.fetch = (async () => jsonResponse('{"a":1}')) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: null })
    await window.fetch('https://api.example.com/a')
    await settle()
    expect(cap.calls).toHaveLength(1)
    expect(cap.calls[0].payload.gzip).toBe(false)
    expect(decodeBody(cap.calls[0].payload)).toBe('{"a":1}')
    t.client.destroy()
  })
})

// ---------------------------------------------------------------- ⑨ 业务字段脱敏

describe('api-body 脱敏（apiBodyMaskEnabled，默认关）', () => {
  const BODY = JSON.stringify({
    password: 'p1',
    user: { phone: '13800000000', name: '张三', Token: 't-1' },
    list: [{ email: 'a@b.c', id: 1 }, 'x'],
    ok: true
  })

  it('默认关闭：不传 apiBodyMaskEnabled 时原文上传', async () => {
    const cap = captureBodySend()
    window.fetch = (async () => jsonResponse(BODY)) as typeof fetch
    // 不显式传 apiBodyMaskEnabled：插件兜底默认 false，个人信息键原文，凭证键仍 ***
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    await window.fetch('https://api.example.com/me')
    await settle()
    expect(cap.calls).toHaveLength(1)
    const decoded = JSON.parse(decodeBody(cap.calls[0].payload)) as Record<string, unknown>
    expect(decoded.password).toBe('***')
    expect(decoded.user).toEqual({ phone: '13800000000', name: '张三', Token: '***' })
    expect(decoded.list).toEqual([{ email: 'a@b.c', id: 1 }, 'x'])
    t.client.destroy()
  })

  it('显式开启：键清单命中（大小写不敏感）替换 ***，对象/数组递归', async () => {
    const cap = captureBodySend()
    window.fetch = (async () => jsonResponse(BODY)) as typeof fetch
    const t = setup(
      { apiBodyEnabled: true, apiBodyMaskEnabled: true },
      { send: cap.send, gzip: fakeGzip }
    )
    await window.fetch('https://api.example.com/me')
    await settle()
    expect(cap.calls).toHaveLength(1)
    const decoded = JSON.parse(decodeBody(cap.calls[0].payload)) as Record<string, unknown>
    expect(decoded.password).toBe('***')
    expect(decoded.user).toEqual({ phone: '***', name: '张三', Token: '***' })
    expect(decoded.list).toEqual([{ email: '***', id: 1 }, 'x'])
    expect(decoded.ok).toBe(true)
    t.client.destroy()
  })

  it('显式关闭：个人信息键原文上传，凭证键仍替换 ***', async () => {
    const cap = captureBodySend()
    window.fetch = (async () => jsonResponse(BODY)) as typeof fetch
    const t = setup(
      { apiBodyEnabled: true, apiBodyMaskEnabled: false },
      { send: cap.send, gzip: fakeGzip }
    )
    await window.fetch('https://api.example.com/me')
    await settle()
    const decoded = JSON.parse(decodeBody(cap.calls[0].payload)) as Record<string, unknown>
    expect(decoded.password).toBe('***')
    expect(decoded.user).toEqual({ phone: '13800000000', name: '张三', Token: '***' })
    t.client.destroy()
  })
})

// ---------------------------------------------------------------- 默认配置下仍生效的保护（回归）

describe('凭证键归一、非法 JSON、超深嵌套', () => {
  it('驼峰 / 短横线 / 大写形式的凭证键在默认配置下也替换 ***', async () => {
    const cap = captureBodySend()
    const body = {
      accessToken: 'a',
      refreshToken: 'r',
      'id-token': 'i',
      client_secret: 'c',
      clientSecret: 'c2',
      'Set-Cookie': 'sid=1',
      sessionId: 's',
      session: { id: 's2' },
      JSESSIONID: 'j',
      'X-Api-Key': 'k',
      privateKey: 'p',
      passwd: 'pw',
      userName: 'kept'
    }
    window.fetch = (async () => jsonResponse(JSON.stringify(body))) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    await window.fetch('https://api.example.com/user/info')
    await settle()
    const d = JSON.parse(decodeBody(cap.calls[0].payload)) as Record<string, unknown>
    for (const k of Object.keys(body).filter((k) => k !== 'userName')) expect(d[k]).toBe('***')
    expect(d.userName).toBe('kept')
    t.client.destroy()
  })

  it('归一后精确匹配：tokenCount / passwordHint / sessionTimeout 保留原值（session 在清单里也不影响）', () => {
    const out = JSON.parse(
      maskSensitiveBody(
        JSON.stringify({ tokenCount: 3, passwordHint: 'pet', sessionTimeout: 30, session: 's' }),
        false
      )
    ) as Record<string, unknown>
    expect(out).toEqual({ tokenCount: 3, passwordHint: 'pet', sessionTimeout: 30, session: '***' })
  })

  it('响应体整条链路只 JSON.parse 一次', async () => {
    const cap = captureBodySend()
    const text = JSON.stringify({ marker: 'parse-once-7f3a', token: 't' })
    window.fetch = (async () => jsonResponse(text)) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    const spy = vi.spyOn(JSON, 'parse')
    try {
      await window.fetch('https://api.example.com/user/info')
      await settle()
      expect(spy.mock.calls.filter((c) => c[0] === text)).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
    expect(JSON.parse(decodeBody(cap.calls[0].payload))).toEqual({
      marker: 'parse-once-7f3a',
      token: '***'
    })
    t.client.destroy()
  })

  it('content-type 是 JSON 但解析失败：不上传响应体，标 body_skipped=unparsable', async () => {
    const cap = captureBodySend()
    window.fetch = (async () => jsonResponse('{"token":"leak-me", oops')) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    await window.fetch('https://api.example.com/user/info')
    await settle()
    await t.client.flush()
    expect(cap.calls).toHaveLength(0)
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.body_skipped).toBe('unparsable')
    expect(ev?.props.body_ref).toBeUndefined()
    t.client.destroy()
  })

  it('ApiBodyUploader 直接收到非法 JSON 时也丢弃（兜底）', async () => {
    const cap = captureBodySend()
    const up = new ApiBodyUploader({ appKey: 'app', send: cap.send, gzip: fakeGzip })
    up.push('token=leak-me', 'e1')
    await settle()
    expect(cap.calls).toHaveLength(0)
    up.destroy()
  })

  it('超过 8 层的子树整体替换为 ***', () => {
    let deep: Record<string, unknown> = { tokenish: 'x', refresh_token: 'r' }
    for (let i = 0; i < 10; i++) deep = { level: deep }
    const out = JSON.parse(maskSensitiveBody(JSON.stringify(deep), false)) as Record<
      string,
      unknown
    >
    let node: unknown = out
    let depth = 0
    while (node && typeof node === 'object') {
      node = (node as Record<string, unknown>).level
      depth++
    }
    expect(node).toBe('***')
    expect(depth).toBe(8)
    expect(JSON.stringify(out)).not.toContain('"r"')
  })
})

describe('ApiBodyUploader 默认值', () => {
  it('不传 maskEnabled：个人信息键原文，凭证键 ***', async () => {
    const cap = captureBodySend()
    const up = new ApiBodyUploader({ appKey: 'app', send: cap.send, gzip: fakeGzip })
    up.push(JSON.stringify({ phone: '13800000000', refresh_token: 'r', email: 'a@b.c' }), 'e1')
    await settle()
    expect(JSON.parse(decodeBody(cap.calls[0].payload))).toEqual({
      phone: '13800000000',
      refresh_token: '***',
      email: 'a@b.c'
    })
    up.destroy()
  })

  it('maskSensitiveBody 不传第二个参数时保持原口径（两类都替换）', () => {
    expect(JSON.parse(maskSensitiveBody('{"phone":"1","token":"t","id":2}'))).toEqual({
      phone: '***',
      token: '***',
      id: 2
    })
    expect(JSON.parse(maskSensitiveBody('{"phone":"1","token":"t"}', false))).toEqual({
      phone: '1',
      token: '***'
    })
  })
})

describe('默认配置下仍生效的保护（回归）', () => {
  it('默认配置：登录/凭证端点的响应体不上传', async () => {
    const cap = captureBodySend()
    window.fetch = (async () =>
      jsonResponse('{"access_token":"jwt-abc","refresh_token":"jwt-def"}')) as typeof fetch
    // 只开响应体采集，其余（含 apiBodyMaskEnabled）全部走默认
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    expect(t.client.options.apiBodyMaskEnabled).toBeUndefined()
    await window.fetch('https://api.example.com/auth/login', { method: 'POST' })
    await window.fetch('https://api.example.com/oauth/token', { method: 'POST' })
    await settle()
    await t.client.flush()
    expect(cap.calls).toHaveLength(0)
    const evs = allEvents(t.sent).filter((e) => e.event === 'api_request')
    expect(evs.map((e) => e.props.body_skipped)).toEqual(['credential', 'credential'])
    t.client.destroy()
  })

  it('默认配置：URL 里的 refresh_token 查询参数替换为 ***', async () => {
    window.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch
    const t = setup()
    await window.fetch('https://api.example.com/session?refresh_token=r-secret-1&page=1')
    await t.client.flush()
    const url = String(allEvents(t.sent).find((e) => e.event === 'api_request')?.props.url)
    expect(url).toMatch(/refresh_token=\*\*\*/)
    expect(url).toContain('page=1')
    expect(url).not.toContain('r-secret-1')
    t.client.destroy()
  })

  it('apiBodyMaskEnabled=false 时，非凭证端点响应体里的凭证键也始终 ***', async () => {
    const cap = captureBodySend()
    const body = {
      access_token: 'a',
      refresh_token: 'r',
      id_token: 'i',
      token: 't',
      password: 'p',
      pwd: 'p2',
      secret: 's',
      authorization: 'Bearer x',
      cookie: 'sid=1',
      api_key: 'k',
      apikey: 'k2',
      auth: { user: 'u' },
      nested: [{ Refresh_Token: 'r2', phone: '13800000000' }],
      ok: 1
    }
    window.fetch = (async () => jsonResponse(JSON.stringify(body))) as typeof fetch
    const t = setup(
      { apiBodyEnabled: true, apiBodyMaskEnabled: false },
      { send: cap.send, gzip: fakeGzip }
    )
    await window.fetch('https://api.example.com/user/info')
    await settle()
    expect(cap.calls).toHaveLength(1)
    const d = JSON.parse(decodeBody(cap.calls[0].payload)) as Record<string, unknown>
    for (const k of Object.keys(body).filter((k) => k !== 'nested' && k !== 'ok')) {
      expect(d[k]).toBe('***')
    }
    expect(d.nested).toEqual([{ Refresh_Token: '***', phone: '13800000000' }])
    expect(d.ok).toBe(1)
    t.client.destroy()
  })
})

// ---------------------------------------------------------------- ⑩ body_ref 关联

describe('body_ref = event_id 关联', () => {
  it('api_request 事件 props.body_ref === event_id === api-body 上传 event_id', async () => {
    const cap = captureBodySend()
    window.fetch = (async () => jsonResponse('{"a":1}')) as typeof fetch
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: fakeGzip })
    await window.fetch('https://api.example.com/a')
    await settle()
    await t.client.flush()
    const ev = allEvents(t.sent).find((e) => e.event === 'api_request')
    expect(ev?.props.body_ref).toBe(ev?.event_id)
    expect(cap.calls).toHaveLength(1)
    expect(cap.calls[0].payload.event_id).toBe(ev?.event_id)
    expect(cap.calls[0].payload.app_key).toBe('test-app')
  })
})

// ---------------------------------------------------------------- 配置下发（下次启动生效）

describe('api-monitor 配置下发（下次启动生效）', () => {
  const CONFIG_KEY = 'mst:test-app:config'

  it('缓存配置开启接口监控链并下发安全阀', () => {
    const t = createTestClient()
    t.kv.setItem(
      CONFIG_KEY,
      JSON.stringify({
        apiMonitorEnabled: 1,
        apiBodyEnabled: 1,
        apiBodyMaskEnabled: 1,
        apiBodyMaxBytes: 64
      })
    )
    const t2 = createTestClient({}, { kv: t.kv })
    expect(t2.client.options.apiMonitorEnabled).toBe(true)
    expect(t2.client.options.apiBodyEnabled).toBe(true)
    expect(t2.client.options.apiBodyMaskEnabled).toBe(true)
    expect(t2.client.options.apiBodyMaxBytes).toBe(64)
  })

  it('本地显式设置强制覆盖远端下发（双向）', () => {
    const t = createTestClient()
    t.kv.setItem(
      CONFIG_KEY,
      JSON.stringify({ apiMonitorEnabled: 1, apiBodyEnabled: 1, apiBodyMaxBytes: 64 })
    )
    const t2 = createTestClient(
      { apiMonitorEnabled: false, apiBodyEnabled: false, apiBodyMaxBytes: 128 },
      { kv: t.kv }
    )
    expect(t2.client.options.apiMonitorEnabled).toBe(false)
    expect(t2.client.options.apiBodyEnabled).toBe(false)
    expect(t2.client.options.apiBodyMaxBytes).toBe(128)
    // 反向：本地 true 覆盖远端 0
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ apiMonitorEnabled: 0 }))
    const t3 = createTestClient({ apiMonitorEnabled: true }, { kv: t.kv })
    expect(t3.client.options.apiMonitorEnabled).toBe(true)
  })

  it('远端可双向关停（本地未设置时）', () => {
    const t = createTestClient()
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ apiMonitorEnabled: 1, apiBodyEnabled: 1 }))
    const t2 = createTestClient({}, { kv: t.kv })
    expect(t2.client.options.apiMonitorEnabled).toBe(true)
    expect(t2.client.options.apiBodyEnabled).toBe(true)
    t.kv.setItem(CONFIG_KEY, JSON.stringify({ apiMonitorEnabled: 0, apiBodyEnabled: 0 }))
    const t3 = createTestClient({}, { kv: t.kv })
    expect(t3.client.options.apiMonitorEnabled).toBe(false)
    expect(t3.client.options.apiBodyEnabled).toBe(false)
  })
})

describe('API 请求上下文与独立上传', () => {
  const url = 'https://api.example.test/v1'
  const original = window.fetch
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    window.fetch = original
  })

  function streamed(chunks: Uint8Array[], stall = false) {
    const response = jsonResponse('{}')
    const text = vi.fn(async () => '{}')
    const cancel = vi.fn(() => new Promise<void>(() => {}))
    const read = vi.fn(async () => {
      const value = chunks.shift()
      if (!value && stall) return new Promise<never>(() => {})
      return { done: !value, value }
    })
    const body = { getReader: () => ({ read, cancel, releaseLock: vi.fn() }) }
    vi.spyOn(response, 'clone').mockReturnValue({ text, body } as unknown as Response)
    window.fetch = async () => response
    return { response, text, read, cancel }
  }

  it.each([false, true])('实际跨块 UTF-8 字节数超限=%s，不多读一块也不消费宿主响应', async overflow => {
    const bytes = new TextEncoder().encode('"一"')
    const chunks = [bytes.slice(0, 2), bytes.slice(2)]
    if (overflow) chunks.push(bytes)
    const { response, text, read, cancel } = streamed(chunks)
    const cap = captureBodySend()
    const t = setup({ apiBodyEnabled: true, apiBodyMaxBytes: bytes.length - Number(overflow) },
      { send: cap.send, gzip: null })
    expect(await window.fetch(url)).toBe(response)
    await settle()
    await t.client.flush()
    expect(response.bodyUsed).toBe(false)
    expect(await response.text()).toBe('{}')
    expect(text).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(overflow ? 2 : 3)
    expect(cancel).toHaveBeenCalledTimes(overflow ? 1 : 0)
    const event = allEvents(t.sent).find(e => e.event === 'api_request')!
    if (overflow) {
      expect(event.props.body_skipped).toBe('size')
      expect(cap.calls).toHaveLength(0)
    } else {
      expect(event.props.body_ref).toBe(event.event_id)
      expect(decodeBody(cap.calls[0].payload)).toBe('"一"')
    }
  })

  it.each(['timeout', 'optOut', 'destroy'] as const)('%s 立即取消停滞副本，取消本身无需完成', async end => {
    vi.useFakeTimers()
    const { response, read, cancel } = streamed([], true)
    const cap = captureBodySend()
    const t = setup({ apiBodyEnabled: true, requestTimeout: 10 }, { send: cap.send, gzip: null })
    expect(await window.fetch(url)).toBe(response)
    expect(read).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(9)
    expect(cancel).not.toHaveBeenCalled()
    if (end === 'timeout') await vi.advanceTimersByTimeAsync(1)
    else t.client[end]()
    expect(cancel).toHaveBeenCalledOnce()
    expect(response.bodyUsed).toBe(false)
    await t.client.flush()
    expect(cap.calls).toHaveLength(0)
    expect(allEvents(t.sent).filter(e => e.event === 'api_request')).toHaveLength(end === 'timeout' ? 1 : 0)
  })

  it('api_request 的回执因队龄过期而失败时不上传响应体', async () => {
    const cap = captureBodySend()
    window.fetch = async () => jsonResponse('{}')
    const t = setup({ apiBodyEnabled: true, queueMaxAge: 1, beforeSend: async event => {
      t.clock.advance(2)
      return event
    } }, { send: cap.send, gzip: null })
    await window.fetch(url)
    await settle()
    await t.client.flush()
    expect(cap.calls).toHaveLength(0)
    expect(allEvents(t.sent).some(e => e.event === 'api_request')).toBe(false)
  })

  function change(t: TestClient, boundary: string) {
    if (boundary === 'consent') {
      t.client.optOut()
      t.client.optIn()
    } else if (boundary === 'identity') {
      t.client.reset()
      t.client.identify('v2')
    } else {
      t.clock.advance(24 * 60 * 60 * 1000)
      t.client.getSessionId()
    }
  }

  it.each(['consent', 'identity', 'session'])('延迟 fetch、XHR 与已开始读体均不能跨越 %s', async (boundary) => {
    useFakeXhr()
    const cap = captureBodySend()
    let finish!: (value: Response) => void
    let read!: (value: string) => void
    const late = jsonResponse('{}')
    const clone = vi.spyOn(late, 'clone')
    const pending = jsonResponse('{}')
    const text = vi.fn(() => new Promise<string>((resolve) => { read = resolve }))
    vi.spyOn(pending, 'clone').mockReturnValue({ text } as unknown as Response)
    window.fetch = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
      .mockResolvedValueOnce(pending)
      .mockImplementation(async () => jsonResponse('{}'))
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: null })
    t.client.identify('v1')
    const track = vi.spyOn(t.client, 'track')
    const receipt = vi.spyOn(t.client, 'trackWithReceipt')
    const first = window.fetch(url)
    const xhr = new XMLHttpRequest()
    xhr.open('GET', url)
    xhr.send()
    const req = FakeXHR.instances[0]
    req.responseHeaders['content-type'] = 'application/json'
    const readXhr = vi.fn(() => '{}')
    Object.defineProperty(req, 'responseText', { get: readXhr })
    expect(await window.fetch(url)).toBe(pending)
    expect(text).toHaveBeenCalledOnce()
    change(t, boundary)
    finish(late)
    req.fire('loadend')
    read('{}')
    expect(await first).toBe(late)
    await settle()
    expect(clone).not.toHaveBeenCalled()
    expect(readXhr).not.toHaveBeenCalled()
    expect(track.mock.calls.filter(([event]) => event === 'api_request')).toHaveLength(0)
    expect(receipt).not.toHaveBeenCalled()
    expect(cap.calls).toHaveLength(0)
    await window.fetch(url)
    await settle()
    expect(cap.calls).toHaveLength(1)
  })

  it.each(['optOut', 'destroy'] as const)('%s 同步终止独立上传，迟到失败不降级也不重试', async (stop) => {
    vi.useFakeTimers()
    useFakeXhr()
    let reject!: () => void
    const signals: AbortSignal[] = []
    window.fetch = async (input, init) => {
      if (!String(input).endsWith('/track/api-body')) return jsonResponse('{}')
      signals.push(init!.signal!)
      return new Promise((_, fail) => { reject = fail })
    }
    const t = setup({ apiBodyEnabled: true, requestTimeout: 500 }, { gzip: null })
    await window.fetch(url)
    await settle()
    expect(signals[0].aborted).toBe(false)
    t.client[stop]()
    expect(signals[0].aborted).toBe(true)
    reject()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(FakeXHR.instances).toHaveLength(0)
    expect(signals).toHaveLength(1)
  })

  it('独立上传超时即 abort，不补 XHR', async () => {
    vi.useFakeTimers()
    useFakeXhr()
    let signal!: AbortSignal
    window.fetch = async (input, init) => {
      if (!String(input).endsWith('/track/api-body')) return jsonResponse('{}')
      signal = init!.signal!
      return new Promise(() => {})
    }
    setup({ apiBodyEnabled: true, requestTimeout: 250 }, { gzip: null, maxRetries: 0 })
    await window.fetch(url)
    await vi.advanceTimersByTimeAsync(249)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal.aborted).toBe(true)
    expect(FakeXHR.instances).toHaveLength(0)
  })

  it('上传开始后切换用户，迟到的拒绝不能降级或重试', async () => {
    vi.useFakeTimers()
    useFakeXhr()
    let reject!: () => void
    const body = vi.fn(() => new Promise<Response>((_, fail) => { reject = fail }))
    window.fetch = async (input) => String(input).endsWith('/track/api-body') ? body() : jsonResponse('{}')
    const t = setup({ apiBodyEnabled: true }, { gzip: null })
    await window.fetch(url)
    await settle()
    change(t, 'identity')
    reject()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(FakeXHR.instances).toHaveLength(0)
    expect(body).toHaveBeenCalledOnce()
  })

  it.each(['null', 'false', 'timeout', 'accept', 'identity', 'session'])('等待异步事件回执 %s 再决定上传', async (mode) => {
    vi.useFakeTimers()
    const cap = captureBodySend()
    window.fetch = async () => jsonResponse('{}')
    let finish!: () => void
    const t = setup({
      apiBodyEnabled: true,
      beforeSendTimeoutMs: 250,
      beforeSend: (event) => event.event !== 'api_request' ? event : new Promise((resolve) => {
        finish = () => resolve(mode === 'null' ? null : mode === 'false' ? false : event)
      })
    }, { send: cap.send, gzip: null })
    await window.fetch(url)
    await settle()
    expect(cap.calls).toHaveLength(0)
    if (mode === 'timeout') await vi.advanceTimersByTimeAsync(251)
    if (mode === 'identity' || mode === 'session') change(t, mode)
    finish()
    await settle()
    await t.client.flush()
    expect(cap.calls).toHaveLength(mode === 'accept' ? 1 : 0)
    const events = allEvents(t.sent).filter((e) => e.event === 'api_request')
    if (mode !== 'accept') expect(events).toHaveLength(0)
    if (mode === 'accept') {
      expect(events).toHaveLength(1)
      expect(events[0].event_id).toBe(cap.calls[0].payload.event_id)
      expect(events[0].props.body_ref).toBe(events[0].event_id)
    }
  })

  it('两个实例共用包装，先销毁 A，B 继续收到 fetch 和 XHR，最后精确恢复', async () => {
    useFakeXhr()
    const original = window.fetch = async () => jsonResponse('{}')
    const { open, send } = FakeXHR.prototype
    const a = setup()
    const hooked = window.fetch
    const b = setup()
    expect(window.fetch).toBe(hooked)
    await window.fetch(url)
    a.client.destroy()
    expect(window.fetch).toBe(hooked)
    await window.fetch(url)
    const xhr = new XMLHttpRequest()
    xhr.open('GET', url)
    xhr.send()
    FakeXHR.instances[0].fire('loadend')
    await b.client.flush()
    expect(allEvents(b.sent).filter((e) => e.event === 'api_request')).toHaveLength(3)
    b.client.destroy()
    expect(window.fetch).toBe(original)
    expect(FakeXHR.prototype.open).toBe(open)
    expect(FakeXHR.prototype.send).toBe(send)
  })

  it('存储、监听器、上下文和 clone 错误不改变宿主响应或网络错误，也不产生未处理拒绝', async () => {
    useFakeXhr()
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const fail = () => { throw new Error('v1') }
      const res = jsonResponse('{}')
      const clone = vi.spyOn(res, 'clone').mockImplementation(fail)
      const err = new Error('s1')
      window.fetch = vi.fn<typeof fetch>().mockResolvedValueOnce(res).mockRejectedValueOnce(err)
      const a = setup()
      vi.spyOn(a.client, 'captureContext').mockImplementation(fail)
      const contextProvider = vi.fn(fail)
      const listener = vi.fn(fail)
      const b = setup()
      const healthy = createTestClient({
        apiMonitorEnabled: true, apiBodyEnabled: true, plugins: [apiMonitorPlugin()]
      }, { contextProvider })
      healthy.client.onSessionChange(listener)
      vi.spyOn(b.kv, 'getItem').mockImplementation(fail)
      vi.spyOn(b.kv, 'removeItem').mockImplementation(fail)
      const c = setup({ apiBodyEnabled: true })
      vi.spyOn(c.client, 'track').mockImplementation(fail)
      expect(await window.fetch(url)).toBe(res)
      expect(clone).toHaveBeenCalled()
      await expect(window.fetch(url)).rejects.toBe(err)
      const xhr = new XMLHttpRequest()
      xhr.open('GET', url)
      xhr.send()
      expect(() => FakeXHR.instances[0].fire('loadend')).not.toThrow()
      b.client.reset()
      expect(listener).toHaveBeenCalled()
      expect(contextProvider).toHaveBeenCalled()
      expect(b.kv.getItem).toHaveBeenCalled()
      expect(b.kv.removeItem).toHaveBeenCalled()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it.each(['gzip', 'send'])('%s 停滞时最多保留 64 项，释放后可再次接收', async (stage) => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const send = vi.fn(async () => {
      if (stage === 'send') await gate
      return 'ok' as const
    })
    const uploader = new ApiBodyUploader({
      appKey: 'app-1', send,
      gzip: async (raw) => {
        if (stage === 'gzip') await gate
        return fakeGzip(raw)
      }
    })
    for (let i = 0; i < 1000; i++) uploader.push('{}', 'v1')
    await settle()
    expect(send).toHaveBeenCalledTimes(stage === 'gzip' ? 0 : 1)
    release()
    await settle(600)
    expect(send).toHaveBeenCalledTimes(64)
    uploader.push('{}', 'v1')
    await settle()
    expect(send).toHaveBeenCalledTimes(65)
    uploader.destroy()
  })

  it('单条配置超过总预算时仍可采集小响应', async () => {
    const cap = captureBodySend()
    window.fetch = async () => jsonResponse('{}')
    setup({ apiBodyEnabled: true, apiBodyMaxBytes: 16 * 1024 * 1024 }, { send: cap.send, gzip: null })
    await window.fetch(url)
    await settle()
    expect(cap.calls).toHaveLength(1)
  })

  it('读体停滞时在 clone 前限流，超限请求仍有元数据', async () => {
    const cap = captureBodySend()
    const read = vi.fn(() => new Promise<string>(() => {}))
    const response = jsonResponse('{}')
    const clone = vi.spyOn(response, 'clone').mockReturnValue({ text: read } as unknown as Response)
    window.fetch = async () => response
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: null })
    for (let i = 0; i < 10; i++) expect(await window.fetch(url)).toBe(response)
    await t.client.flush()
    expect(clone).toHaveBeenCalledTimes(8)
    expect(cap.calls).toHaveLength(0)
    const overflow = allEvents(t.sent).filter((e) => e.event === 'api_request')
    expect(overflow).toHaveLength(2)
    expect(overflow.every((e) => !e.props.body_ref)).toBe(true)
  })

  it.each(['identity', 'consent'])('退避中的请求与排队体不跨越 %s，新请求可继续上传', async (boundary) => {
    vi.useFakeTimers()
    const cap = captureBodySend()
    cap.state.outcomes.push('retry')
    window.fetch = async () => jsonResponse('{}')
    const t = setup({ apiBodyEnabled: true }, { send: cap.send, gzip: null })
    await window.fetch(url)
    await window.fetch(url)
    await settle()
    expect(cap.calls).toHaveLength(1)
    change(t, boundary)
    await vi.advanceTimersByTimeAsync(5000)
    expect(cap.calls).toHaveLength(1)
    await window.fetch(url)
    await settle()
    expect(cap.calls).toHaveLength(2)
  })

  it('同一订阅者读体拒绝、事件回执拒绝和发送实现抛错都不改变宿主结果', async () => {
    const failed = new Error('v1')
    const response = jsonResponse('{}')
    vi.spyOn(response, 'clone')
      .mockReturnValueOnce({ text: async () => { throw failed } } as unknown as Response)
      .mockReturnValue({ text: async () => '{}' } as unknown as Response)
    const send = vi.fn(() => { throw failed })
    const result = Promise.resolve(response)
    window.fetch = () => result
    const t = setup({ apiBodyEnabled: true }, { gzip: null, send, maxRetries: 0 })
    vi.spyOn(t.client, 'trackWithReceipt').mockRejectedValueOnce(failed)
    for (let i = 0; i < 3; i++) {
      const host = window.fetch(url)
      expect(host).toBe(result)
      expect(await host).toBe(response)
      await settle()
    }
    expect(send).toHaveBeenCalledOnce()
    await t.client.flush()
    expect(allEvents(t.sent).filter((e) => e.event === 'api_request')).toHaveLength(2)
  })

  it('XHR 同步失败保留原异常，复用时不会触发遗留回调', async () => {
    useFakeXhr()
    const failed = new Error('s1')
    vi.spyOn(FakeXHR.prototype, 'send').mockImplementationOnce(() => { throw failed })
    const t = setup()
    const xhr = new XMLHttpRequest()
    xhr.open('GET', url)
    expect(() => xhr.send()).toThrow(failed)
    xhr.open('GET', url)
    xhr.send()
    FakeXHR.instances[0].fire('loadend')
    await t.client.flush()
    expect(allEvents(t.sent).filter((e) => e.event === 'api_request')).toHaveLength(1)
  })

  it('发送中已膨胀的 base64 和待编码体共享 8 MiB', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const send = vi.fn(async () => { await gate; return 'ok' as const })
    const uploader = new ApiBodyUploader({ appKey: 'app-1', send })
    const raw = JSON.stringify('v'.repeat(1024 * 1024 - 2))
    uploader.push(raw, 's1')
    await settle()
    for (let i = 0; i < 10; i++) uploader.push(raw, 'v1')
    release()
    await settle(100)
    expect(send).toHaveBeenCalledTimes(7)
    uploader.destroy()
  })
})
