import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import * as source from '../src/core'
import type { TrackEvent, TrackPayload } from '../src/types'

type Core = typeof import('../src/core')
const load = createRequire(import.meta.url)
const entries = ['../dist/core.js', '../dist/core.cjs']
// CI 先测源码再构建。若已有任一产物，缺少另一格式也应报错。
const built = entries.some(path => existsSync(new URL(path, import.meta.url)))

for (const path of entries) {
  describe.skipIf(!built)(path + ' (先运行 tsup 构建)', () => {
    // Node >= 22.13 原生加载两种格式，避免 Vite 重新转换压缩后的 JS。
    const core = () => load(path) as Core

    it('压缩后保留源码中的公开导出、原型方法和 getter', () => {
      const bundle = core()
      expect(Object.keys(bundle).sort()).toEqual(Object.keys(source).sort())
      expect(Object.keys(bundle)).toHaveLength(23)
      let publicMembers = 0
      for (const name of Object.keys(source) as Array<keyof Core>) {
        const original = source[name]
        const built = bundle[name]
        if (typeof original !== 'function' || !original.prototype) continue
        expect(typeof built, name).toBe('function')
        if (typeof built !== 'function') continue
        for (const key of Object.getOwnPropertyNames(original.prototype)) {
          if (key === 'constructor' || key.startsWith('_t_')) continue
          const expected = Object.getOwnPropertyDescriptor(original.prototype, key)!
          const actual = Object.getOwnPropertyDescriptor(built.prototype, key)
          expect(typeof (expected.get ? actual?.get : actual?.value), name + '.' + key).toBe('function')
          publicMembers++
        }
      }
      expect(publicMembers).toBe(70)
    })

    it('授权、实际入队回执、上下文失效与最终载荷脱敏', async () => {
      const { TrackClient, MemoryKeyValueStore, MemoryQueueStore, Transport, SystemClock, sanitizeProps } = core()
      const sent: TrackEvent[] = []
      const kv = new MemoryKeyValueStore()
      const client = new TrackClient({
        endpoint: 'https://api.example.test', appKey: 'v1', requireConsent: true,
        fetchRemoteConfig: false, batchSize: 100,
        beforeSend: async e => e.event === 'drop' ? false : e
      }, {
        kv, queueStore: new MemoryQueueStore(), clock: new SystemClock(),
        transport: new Transport('https://api.example.test', {
          fetch: async (_, { body }) => {
            const payload: TrackPayload = JSON.parse(String(body))
            sent.push(...payload.events)
            return { ok: true, status: 204 }
          }
        })
      })
      try {
        expect(client.track('blocked')).toBeNull()
        expect(await client.trackWithReceipt('blocked')).toBe(false)
        expect(kv.getItem('mst:v1:identity')).toBeNull()
        client.grantConsent()
        expect(await client.trackWithReceipt('keep', {}, { eventId: 'a' })).toBe(true)
        expect(await client.trackWithReceipt('drop')).toBe(false)
        const context = client.captureContext()
        expect(client.isContextCurrent(context)).toBe(true)
        client.trackApiError({ url: '/a;sessionid=v1?access%5Ftoken=tok-a&x=v1#p?code=v1' })
        expect(await client.flush()).toBe(true)
        expect(sent.map(e => e.event)).toEqual(['$session_start', 'keep', 'api_request'])
        expect(sent[1].event_id).toBe('a')
        expect(sent[2].props.url).toBe('/a;sessionid=***?access%5Ftoken=***&x=v1#p?code=***')
        expect(sanitizeProps({ stack: 'at / (https://api.example.test/a?x=v1:2:3)',
          missing: undefined, value: 'x'.repeat(1023) + '🌍' })).toEqual({
          stack: 'at / (https://api.example.test/a:2:3)', value: 'x'.repeat(1023)
        })
        client.identify('v1')
        expect(client.peekSessionId()).toBe(context.sessionId)
        expect(client.isLifecycleCurrent(context.lifecycleGen)).toBe(true)
        expect(client.isContextCurrent(context)).toBe(false)
        const signedIn = client.captureContext()
        client.reset()
        expect(client.isContextCurrent(signedIn)).toBe(false)
        const pending = client.trackWithReceipt('late')
        const next = client.captureContext()
        expect(client.isContextCurrent(next)).toBe(true)
        client.optOut()
        expect(await pending).toBe(false)
        expect(client.isLifecycleCurrent(next.lifecycleGen)).toBe(false)
        expect(client.isContextCurrent(next)).toBe(false)
        expect(await client.trackWithReceipt('blocked')).toBe(false)
        expect(client.queueSize).toBe(0)
        expect(sent).toHaveLength(3)
      } finally {
        client.destroy()
      }
    })

    it('413 折半、成功加一，单条 400 超限只隔离该条', async () => {
      const { EventQueue, MemoryQueueStore } = core()
      const batches: string[][] = []
      const store = new MemoryQueueStore()
      const queue = new EventQueue({
        appKey: 'v1', store, now: () => 1, capacity: 20, maxAge: 1000,
        batchSize: 20, maxBatchSize: 4, flushInterval: 5000, retryBaseDelay: 1000, retryMaxDelay: 2000,
        send: async batch => {
          const ids = batch.map(e => e.event_id)
          batches.push(ids)
          if (batches.length < 3) return { ok: false, status: 413 }
          return ids.includes('bad') ? { ok: false, status: 400, oversized: true } : true
        }
      })
      const add = (id: string) => queue.add({
        event_id: id, event: 'v1', distinct_id: 'v1', user_id: null, session_id: 'v1', ts: 1, props: {}
      })
      try {
        await queue.start()
        for (let i = 0; i < 10; i++) add(String(i))
        expect(await queue.flush()).toBe(true)
        expect(batches.map(b => b.length)).toEqual([4, 2, 1, 2, 3, 4])
        for (const id of ['bad', 'a', 'b', 'c']) add(id)
        expect(await queue.flush()).toBe(true)
        expect(batches.slice(6)).toEqual([['bad', 'a', 'b', 'c'], ['bad', 'a'], ['bad'], ['a', 'b', 'c']])
        expect(await store.load('v1')).toEqual([])
        expect(queue.size).toBe(0)
      } finally {
        queue.destroy()
      }
    })
  })
}
