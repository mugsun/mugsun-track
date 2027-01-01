import { attempt } from '../../core/utils'

export type Result = { response: Response } | { xhr: XMLHttpRequest } | { error: unknown }
type Finish = (result: Result) => Promise<void>
type Start = (url: string, method: string) => Finish | undefined

// 每个 Window 只安装一组包装。请求开始时冻结订阅者，迟到的响应不能分发给新实例。
const hooks = new WeakMap<Window, { listeners: Set<Start>; restore: (() => void)[] }>()

function install() {
  const listeners = new Set<Start>()
  const restore: (() => void)[] = []
  const begin = (url: string, method: string) => {
    const pending: Finish[] = []
    for (const start of [...listeners]) {
      const finish = attempt(() => start(url, method.toUpperCase()))
      if (finish) pending.push(finish)
    }
    if (!pending.length) return
    return (result: Result) => {
      for (const finish of pending) attempt(() => void finish(result).catch(() => {}))
    }
  }

  attempt(() => {
    const original = window.fetch
    if (typeof original !== 'function') return
    const wrapped: typeof fetch = function (...args) {
      const [input, init] = args
      const finish = attempt(() => {
        const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
        return begin(request ? request.url : String(input), init?.method ?? request?.method ?? 'GET')
      })
      // 返回宿主自己的 Promise。旁路处理不能改变 Response、同步异常或拒绝原因。
      const result = original.apply(window, args)
      if (finish) attempt(() => void result.then(
        (response) => finish({ response }),
        (error: unknown) => finish({ error })
      ).catch(() => {}))
      return result
    }
    window.fetch = wrapped
    restore.push(() => {
      if (window.fetch === wrapped) window.fetch = original
    })
  })

  attempt(() => {
    const proto = XMLHttpRequest.prototype
    const open = proto.open
    const send = proto.send
    type RequestMeta = { method: string; url: string; detach?: () => void }
    const requests = new WeakMap<XMLHttpRequest, RequestMeta>()
    type OpenArgs = [string, string | URL] | Parameters<typeof open>
    const wrappedOpen: typeof open = function (this: XMLHttpRequest, ...args: OpenArgs) {
      requests.get(this)?.detach?.()
      requests.delete(this)
      const result = Reflect.apply(open, this, args)
      attempt(() => requests.set(this, { method: String(args[0]), url: String(args[1]) }))
      return result
    }
    const wrappedSend: typeof send = function (this: XMLHttpRequest, ...args) {
      const meta = requests.get(this)
      const finish = meta && attempt(() => begin(meta.url, meta.method))
      const remove = () => {
        if (meta?.detach === remove) meta.detach = undefined
        attempt(() => this.removeEventListener('loadend', onEnd))
      }
      const onEnd = () => {
        remove()
        if (requests.get(this) === meta) finish?.({ xhr: this })
      }
      if (finish && meta) attempt(() => {
        this.addEventListener('loadend', onEnd)
        meta.detach ??= remove
      })
      try {
        return send.apply(this, args)
      } catch (error) {
        remove()
        throw error
      }
    }
    proto.open = wrappedOpen
    restore.push(() => {
      if (proto.open === wrappedOpen) proto.open = open
    })
    proto.send = wrappedSend
    restore.push(() => {
      if (proto.send === wrappedSend) proto.send = send
    })
  })
  return { listeners, restore }
}

export function subscribeRequests(start: Start): () => void {
  let entry = hooks.get(window)
  if (!entry) {
    entry = install()
    hooks.set(window, entry)
  }
  const { listeners, restore } = entry
  listeners.add(start)
  return () => {
    if (!listeners.delete(start) || listeners.size) return
    hooks.delete(window)
    restore.forEach(attempt)
  }
}
