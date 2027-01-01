// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { pageleavePlugin } from '../src/plugins/pageleave'
import { pageviewPlugin } from '../src/plugins/pageview'
import { allEvents, createTestClient, destroyAllClients } from './helpers'

afterEach(() => destroyAllClients())

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('pageview 插件（SPA 路由配对）', () => {
  it('先销毁首个订阅者，后创建的实例仍能接收两种 History 导航', async () => {
    const { history } = window
    const { pushState, replaceState } = history
    const originalUrl = window.location.href
    const a = createTestClient({ plugins: [pageviewPlugin()] })
    const b = createTestClient({ plugins: [pageviewPlugin()] })
    try {
      await Promise.all([a.client.flush(), b.client.flush()])
      a.sent.length = b.sent.length = 0
      a.client.destroy()
      for (const method of ['pushState', 'replaceState'] as const) {
        history[method]({}, '', '/' + method)
        await sleep(5)
      }
      await b.client.flush()
      expect(a.sent).toHaveLength(0)
      expect(allEvents(b.sent).map((e) => e.event)).toEqual([
        '$pageleave', '$pageview', '$pageleave', '$pageview'
      ])
      b.client.destroy()
      expect(history.pushState).toBe(pushState)
      expect(history.replaceState).toBe(replaceState)
    } finally {
      replaceState.call(history, null, '', originalUrl)
    }
  })

  it('多实例共用 History 包装，反复授权后不重复，最后解绑恢复原方法和可见性监听', async () => {
    const { history } = window
    const initialUrl = window.location.href
    const { pushState, replaceState } = history
    const add = vi.spyOn(document, 'addEventListener')
    const remove = vi.spyOn(document, 'removeEventListener')
    try {
      const a = createTestClient({ plugins: [pageviewPlugin(), pageleavePlugin()] })
      const shared = history.pushState
      expect(shared).not.toBe(pushState)
      const b = createTestClient({ plugins: [pageviewPlugin()] })
      expect(history.pushState).toBe(shared)
      a.client.optOut()
      expect(history.pushState).toBe(shared)
      history.pushState({}, '', '/b-only')
      await sleep(5)
      await b.client.flush()
      expect(allEvents(b.sent).filter((e) => e.event === '$pageview')).toHaveLength(2)
      b.client.destroy()
      expect(history.pushState).toBe(pushState)
      expect(history.replaceState).toBe(replaceState)
      for (const method of ['pushState', 'replaceState'] as const) {
        a.client.optIn()
        await a.client.flush()
        a.sent.length = 0
        history[method]({}, '', '/' + method)
        await sleep(5)
        await a.client.flush()
        expect(allEvents(a.sent).map((e) => e.event)).toEqual(['$pageleave', '$pageview'])
        a.client.optOut()
        expect(history[method]).toBe(method === 'pushState' ? pushState : replaceState)
      }
      const listeners = add.mock.calls.filter(([name]) => name === 'visibilitychange')
      expect(listeners.length).toBeGreaterThan(0)
      for (const [, listener] of listeners) {
        expect(remove).toHaveBeenCalledWith('visibilitychange', listener)
      }
    } finally {
      add.mockRestore()
      remove.mockRestore()
      replaceState.call(history, null, '', initialUrl)
    }
  })

  it('首屏只发 $pageview，不带 $pageleave', async () => {
    const t = createTestClient({ plugins: [pageviewPlugin()] })
    await t.client.flush()
    const names = allEvents(t.sent).map((e) => e.event)
    expect(names).toContain('$pageview')
    expect(names).not.toContain('$pageleave')
    const pv = allEvents(t.sent).find((e) => e.event === '$pageview')
    expect(pv?.props.url_path).toBe(window.location.pathname)
  })

  it('pushState 路由切换：上一页 $pageleave（带 duration）→ 新页 $pageview 成对', async () => {
    const t = createTestClient({ plugins: [pageviewPlugin()] })
    await t.client.flush()
    await sleep(5)
    window.history.pushState({}, '', '/next')
    await sleep(10) // 插件 setTimeout(0) 等标题落定
    await t.client.flush()
    const names = allEvents(t.sent).map((e) => e.event)
    const leaveIdx = names.indexOf('$pageleave')
    const viewIdx = names.lastIndexOf('$pageview')
    expect(leaveIdx).toBeGreaterThan(-1)
    expect(viewIdx).toBeGreaterThan(leaveIdx)
    const events = allEvents(t.sent)
    expect(events[leaveIdx]?.props.url_path).toBe('/')
    expect(typeof events[leaveIdx]?.props.duration_ms).toBe('number')
    expect(events[viewIdx]?.props.url_path).toBe('/next')
  })

  it('hashchange 同样触发配对', async () => {
    const t = createTestClient({ plugins: [pageviewPlugin()] })
    await t.client.flush()
    window.location.hash = '#/sub'
    window.dispatchEvent(new Event('hashchange'))
    await sleep(10)
    await t.client.flush()
    const names = allEvents(t.sent).map((e) => e.event)
    expect(names).toContain('$pageleave')
  })

  it('同 path 重复 pushState（仅 query 变化）不重复上报', async () => {
    const t = createTestClient({ plugins: [pageviewPlugin()] })
    await t.client.flush()
    window.history.pushState({}, '', '/same?a=1')
    await sleep(10)
    window.history.pushState({}, '', '/same?a=2')
    await sleep(10)
    await t.client.flush()
    const pvs = allEvents(t.sent).filter((e) => e.event === '$pageview')
    // 首屏 '/' + 切到 '/same' 各一次；'/same?a=2' 仅 query 变化不再计
    expect(pvs).toHaveLength(2)
    expect(pvs.filter((e) => e.props.url_path === '/same')).toHaveLength(1)
  })

  it('手动模式：notifyRouteChange 驱动配对并写 route_path 模板', async () => {
    const t = createTestClient({ plugins: [pageviewPlugin({ manual: true })] })
    await t.client.flush()
    t.client.notifyRouteChange({
      url_path: '/user/42/detail',
      route_path: '/user/:id/detail',
      title: 'U'
    })
    await t.client.flush()
    const events = allEvents(t.sent)
    const leave = events.find((e) => e.event === '$pageleave')
    const view = events.filter((e) => e.event === '$pageview').at(-1)
    expect(leave).toBeTruthy()
    expect(view?.props.url_path).toBe('/user/42/detail')
    expect(view?.props.route_path).toBe('/user/:id/detail')
  })
})

describe('手动首屏和路由通知使用同一个路径', () => {
  it.each(['/v1#s1', '/#/v1?s1=v1'])('%s 首次补全模板不重置计时', async (path) => {
    const original = window.location.href
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      window.history.replaceState({}, '', path)
      const t = createTestClient({ plugins: [pageviewPlugin({ manual: true })] })
      now.mockReturnValue(1100)
      t.client.notifyRouteChange({ url_path: '/v1', route_path: '/:v1' })
      await t.client.flush()
      expect(allEvents(t.sent).filter((e) => e.event === '$pageview')).toHaveLength(1)
      expect(allEvents(t.sent).filter((e) => e.event === '$pageleave')).toHaveLength(0)
      now.mockReturnValue(1200)
      t.client.notifyRouteChange({ url_path: '/s1' })
      await t.client.flush()
      const leave = allEvents(t.sent).filter((e) => e.event === '$pageleave')
      expect(leave).toHaveLength(1)
      expect(leave[0].props).toMatchObject({ url_path: '/v1', route_path: '/:v1', duration_ms: 200 })
    } finally {
      now.mockRestore()
      window.history.replaceState({}, '', original)
    }
  })
})
