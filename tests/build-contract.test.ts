import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'
import { compactCore } from '../scripts/compact-core.mjs'

it('独立 core 缓存未命中时允许空绑定组，保留别名、闭包和直接导出', async () => {
  vi.stubEnv('TUNE_CORE', undefined)
  try {
    const code = 'function a(b){return c=>b+c}export{a as add};'
    const url = (source: string) => 'data:text/javascript;base64,' + Buffer.from(compactCore(source)).toString('base64')
    const load = (source: string) => import(/* @vite-ignore */ url(source))
    expect((await load(code)).add(2)(3)).toBe(5)
    expect((await load('export const answer=42;')).answer).toBe(42)
    const cjs = compactCore('"use strict";module.exports={value:42};')
    expect(runInNewContext(cjs, { module: {} })).toEqual({ value: 42 })
    const methods = compactCore(`"use strict";var shared=3,Example=class {
      async first(a) { return this.second(a) + shared }
      second(b) { return b + shared }
    };module.exports=new Example;`)
    const example = runInNewContext(methods, { module: {} })
    expect(await example.first(2)).toBe(8)
    expect(example.second(2)).toBe(5)
  } finally {
    vi.unstubAllEnvs()
  }
})

// 在独立进程中模拟目录和缺件，不改写实际产物。
it.skipIf(!existsSync('dist/core.js'))('体积检查同时拒绝缺失入口、额外运行块和非 JS 文件', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const { readdirSync, lstatSync } = fs
    fs.readdirSync = (path, options) => path === 'dist'
      ? [...readdirSync(path, options), 'shared.js', 'v1.map'] : readdirSync(path, options)
    fs.lstatSync = (path, options) => path === 'dist/core.js' ? undefined : lstatSync(path, options)
    syncBuiltinESMExports()
    await import('./scripts/report-size.mjs')
  `], { encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('dist/core.js missing or empty artifact')
  expect(result.stderr).toContain('dist/shared.js unexpected artifact')
  expect(result.stderr).toContain('dist/v1.map unexpected artifact')
})
