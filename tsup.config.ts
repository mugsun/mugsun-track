import { defineConfig } from 'tsup'
import { compactCore } from './scripts/compact-core.mjs'


/** 不同类的私有字段可复用压缩名，保持 TS 源码的可读性。 */
const slots = [
  // client
  'queue deps teardowns optedOut disabled account identity timers life consented unlisten session props sessionId pending deactivate config sampled local flag routePath routes logout sessions errors expose dnt gpc sample activate makeEvent setConsent blocked submit touchSession clearSession bindSession',
  // queue
  'events flights opts restoring windowSize unconfirmed retryTimer batchMax guard memory writes timeout remove budget retry attempts trim reads snapshot persist interval resetRetry invalidate drain',
  // identity
  'state canPersist persist kv',
  // session
  'kv timeoutMs',
  // config
  'kv fetcher configUrl',
  // transport
  'collectUrl deps getHeaders',
  // timeEvent
  'map clock maxEntries',
  // storage
  'map bucket',
  // recorder.ts
  'opts buf outbox pending segment encoding sending retryTimer stopped bufBytes selected lastTs interval forced log takeAll sampled cutChunks shiftOldest trim cut cancelRetry pump now destroyed enqueue fits json encode retryChunk'
]
const cache: Record<string, string> = {}
for (const group of slots) {
  const names = group.split(' ')
  const used = new Set(names.map((name) => cache['_t_' + name]))
  for (const name of names) {
    const key = '_t_' + name
    if (!cache[key]) {
      cache[key] = [...'etnrisoacldumgphbfyvwkxjzqABCDEFGHIJKLMNOPQRSTUVWXYZ'].find((c) => !used.has(c))!
      used.add(cache[key])
    }
  }
  if (new Set(names.map(name => cache['_t_' + name])).size !== names.length)
    throw new Error('Private field collision in ' + group)
}

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    core: 'src/core.ts',
    'vue/index': 'src/vue/index.ts',
    'replay/index': 'src/plugins/replay/index.ts'
  },
  format: ['esm', 'cjs'],
  platform: 'browser',
  dts: true,
  minify: true,
  treeshake: false,
  // scripts/core-names.json 只存重命名与声明排列。修改 core 后，用
  // TUNE_CORE=1 ./node_modules/.bin/tsup 更新它，再用普通构建验证体积。
  // core 没有外部依赖或可变导出。仅匹配 esbuild 的具名导出表；
  // 形状变化时直接报错，绝不猜测导出或改写业务逻辑。
  plugins: [{
    name: 'standalone-core',
    renderChunk(code, chunk) {
      if (/(^|[/\\])core\.js$/.test(chunk.path)) return { code: compactCore(code) }
      if (!/(^|[/\\])core\.cjs$/.test(chunk.path)) return
      const shim = /^"use strict";var [\w$]+=Object\.defineProperty;.*?;var ([\w$]+)=\{\};[\w$]+\(\1,\{([^}]+)\}\);module\.exports=[\w$]+\(\1\);/.exec(code)
      if (!shim) throw new Error('Unrecognized core CJS prelude')
      const names = shim[2].split(',').map(pair => {
        if (!/^[\w$]+:\(\)=>[\w$]+$/.test(pair)) throw new Error('Expected a named export')
        return pair.replace(':()=>', ':')
      })
      return {
        code: compactCore('"use strict";' + code.slice(shim[0].length) +
          'module.exports={' + names.join(',') + '};')
      }
    }
  }],
  esbuildOptions(options) {
    // 只允许私有字段使用此前缀。跨入口、协议及宿主属性保持原名。
    options.mangleProps = /^_t_/
    options.mangleCache = { ...cache }
    options.minify = true
    options.legalComments = 'none'
    options.charset = 'utf8'
  },
  splitting: false,
  sourcemap: false,
  clean: true,
  target: 'es2021',
  // rrweb 保持外部依赖：replay 入口内 dynamic import 原样保留，宿主按需加载
  external: ['vue', 'rrweb']
})
