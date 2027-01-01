import { readFileSync, readdirSync, lstatSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { gzipSync } from 'node:zlib'

const CORE_LIMIT = 8192
const CORE_TARGET = 7680
const REPLAY_LIMIT = 6144
const entries = ['index', 'core', 'vue/index', 'replay/index']
let runnable = true
const artifacts = new Set(entries.flatMap((entry) =>
  ['js', 'cjs', 'd.ts', 'd.cts'].map((ext) => `dist/${entry}.${ext}`)
))

function fail(file, reason) {
  console.error(file, reason)
  process.exitCode = 1
}

// 声明还可能引用 tsup 生成的带哈希文件。跟随本地依赖，不能只检查入口外壳。
for (const file of artifacts) {
  if (!file.startsWith('dist/')) {
    fail(file, 'unexpected declaration path')
    continue
  }
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || !stat.size) {
    runnable = false
    fail(file, 'missing or empty artifact')
    continue
  }
  const buf = readFileSync(file)
  const size = gzipSync(buf).length
  console.log(`${file.padEnd(36)} ${buf.length} B  gzip ${size} B`)
  const source = buf.toString('utf8')
  if (!source.trim()) {
    runnable = false
    fail(file, 'empty artifact')
  }
  if (/\.d\.c?ts$/.test(file)) {
    if (/\b_t_/.test(source.replace(/private\s+(?:(?:get|set)\s+)?_t_\w+/g, ''))) fail(file, 'internal name in declaration')
    for (const [, path] of source.matchAll(/(?:from\s*|import\s*(?:\(\s*)?)['"](\.[^'"]+)['"]/g)) {
      artifacts.add(join(dirname(file), path.replace(/\.(c?)js$/, '.d.$1ts')).replaceAll('\\', '/'))
    }
    continue
  }
  if (/(?:\bfrom\s*|\b(?:import|require)\s*\(?\s*)['"`]\.{1,2}\//.test(source)) {
    runnable = false
    fail(file, 'relative runtime import in standalone entry')
  }
  if (/\b_t_/.test(source)) fail(file, 'unmangled internal field')
  if (/^dist\/core\.c?js$/.test(file)) {
    console.log(`  target ${CORE_TARGET} B  headroom ${CORE_TARGET - size} B`)
    if (size > CORE_TARGET) fail(file, `gzip > ${CORE_TARGET} B standalone target`)
    if (size > CORE_LIMIT) fail(file, `gzip > ${CORE_LIMIT} B`)
  }
  if (/^dist\/replay\/index\.c?js$/.test(file)) {
    if (size > REPLAY_LIMIT) fail(file, `gzip > ${REPLAY_LIMIT} B`)
    if (/rrweb-snapshot|IncrementalSource/.test(source)) fail(file, 'rrweb must remain external')
  }
}

const directories = new Set([...artifacts].map(file => dirname(file).replaceAll('\\', '/')))
for (const name of readdirSync('dist', { recursive: true })) {
  const file = 'dist/' + name.replaceAll('\\', '/')
  if (!artifacts.has(file) && !directories.has(file)) fail(file, 'unexpected artifact')
}

// 分别从 ESM 和 CJS 实际加载，检查所有公开符号及一次完整采集。
if (runnable) {
  const require = createRequire(import.meta.url)
  const names = 'TrackClient Transport EventQueue SessionManager IdentityManager TimeEventTracker SystemClock MemoryKeyValueStore MemoryQueueStore bucketOf isSampled RemoteConfigManager resolveOptions SDK_PLATFORM SDK_VERSION SCHEMA_VERSION fnv1a hashHex safeParse sanitizeProps stableStringify truncate uuid'.split(' ')
  for (const ext of ['js', 'cjs']) {
    const file = 'dist/core.' + ext
    const core = ext === 'js' ? await import(pathToFileURL(file)) : require('../' + file)
    for (const name of names) if (core[name] == null) fail(file, 'missing export ' + name)
    if (Object.keys(core).length !== names.length) fail(file, 'unexpected export count')
    let delivered = false
    const client = new core.TrackClient({
      appKey: 'app-1', endpoint: 'https://api.example.test', fetchRemoteConfig: false, requireConsent: true
    }, {
      clock: new core.SystemClock(), kv: new core.MemoryKeyValueStore(),
      queueStore: new core.MemoryQueueStore(),
      transport: new core.Transport('https://api.example.test', { fetch: async (_, { body }) => {
        delivered = JSON.parse(body).events.some(({ event }) => event === 'v1')
        return { ok: true, status: 204 }
      } })
    })
    try {
      if (client.isEnabled() || client.track('v1') !== null) fail(file, 'consent gate')
      client.optIn()
      if (!client.track('v1') || !await client.trackWithReceipt('s1') || !await client.flush() || !delivered) fail(file, 'collect smoke test')
    } finally {
      client.destroy()
      console.log(file, names.length, 'exports checked')
    }
  }
  // 源码测试不会经过构建时的私有字段压缩。两个格式都实际执行一次失败重试。
  for (const ext of ['js', 'cjs']) {
    const file = 'dist/replay/index.' + ext
    const { ReplayRecorder } = ext === 'js' ? await import(pathToFileURL(file)) : require('../' + file)
    const sent = []
    let finish
    const retried = new Promise(resolve => { finish = resolve })
    const recorder = new ReplayRecorder({
      appKey: 'app-1', uploadEnabled: true, eventsPerChunk: 1, retryBaseDelay: 1,
      send: async data => {
        sent.push(data)
        if (sent.length === 2) finish()
        return sent.length > 1
      }
    })
    let timer
    try {
      recorder.bindSession('s1', true)
      recorder.push({ type: 2, data: 'v1' })
      await Promise.race([retried, new Promise(resolve => { timer = setTimeout(resolve, 1000) })])
      if (sent.length !== 2 || sent[0] !== sent[1] || sent[0].seq !== 0) fail(file, 'replay retry smoke test')
      else console.log(file, 'replay retry checked')
    } finally {
      clearTimeout(timer)
      recorder.destroy()
    }
  }
}
