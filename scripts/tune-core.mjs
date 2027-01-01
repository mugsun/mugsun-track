import { gzipSync } from 'node:zlib'

const alphabet = 'etnrisoacldumgphbfyvwkxjzqABCDEFGHIJKLMNOPQRSTUVWXYZ'
const size = code => gzipSync(code).length

// TUNE_CORE=1 ./node_modules/.bin/tsup 可重算两种格式的名字和声明排列。
// 先分配不同于任何局部名的短名字，再搜索等宽替换。使用固定种子保证复现。
export function tune(code, order, { bindings, namesOf, rename, reorder }, refresh) {
  const source = bindings(code)
  const used = new Set([...source.locals.keys()].map(d => d.name.text))
  for (const [decl, group] of source.globals) if (group.fixed) used.add(decl.name.text)
  const pool = [...'etnrsoac'].flatMap(a => [...'etnrisoacldumgph'].map(b => a + b))
    .filter(s => !used.has(s) && !['as', 'do', 'if', 'in', 'of'].includes(s))
  const warm = order.length > 0
  if (!warm) {
    const names = namesOf(source, code)
    names.globals = names.globals.map((name, i) => pool[i] ?? name)
    code = rename(code, source, names)
  }
  let seed = 17
  const rand = () => (seed = seed * 16807 % 2147483647) / 2147483647
  const pick = list => list[Math.floor(rand() * list.length)]
  // 每轮只改变标识符，再对可交换的声明做一次局部搜索。
  const rounds = warm ? [120000, 180000, 250000] : [50000, 60000, 80000, 140000, 200000]
  for (const steps of refresh ? rounds : [12000]) {
    const before = bindings(code)
    const { fields, locals, globals } = before
    const global = [...globals].filter(([d, g]) => !g.fixed && d.name.text.length === 2)
      .map(([, g]) => g.positions)
    const local = [...locals, ...globals].filter(([d]) => d.name.text.length === 1).map(([, g]) => g)
    // 续调时某些顶层名字已缩为单字母。只允许与不引用它的局部作用域复用。
    const conflicts = local.map(g => local.filter(r => r !== g && (g.scope === r.scope ||
      g.scope !== before.file && overlaps(g, r) || r.scope !== before.file && overlaps(r, g))))
    // TypeScript 的偏移以 UTF-16 码元为单位。计分始终对最终 UTF-8 文本使用默认 gzip。
    const data = Buffer.from(code, 'utf16le')
    const chars = new Uint16Array(data.buffer, data.byteOffset, code.length)
    const letter = points => chars[points[0]]
    const pair = points => String.fromCharCode(letter(points), chars[points[0] + 1])
    function assign(points, value) {
      if (!points) return
      for (const p of points) {
        if (typeof value === 'number') chars[p] = value
        else {
          chars[p] = value.charCodeAt(0)
          chars[p + 1] = value.charCodeAt(1)
        }
      }
    }
    let best = size(code), cost = best
    for (let k = 0; k < steps; k++) {
      let a, b, x, y
      const r = rand()
      if (r < 0.55) {
        const g = pick(local)
        if (!g || g.fixed) continue
        a = g.positions
        x = letter(a)
        y = pick(alphabet.slice(0, 18)).charCodeAt(0)
        if (x === y) continue
        // 若目标名已占用，仅在两边都不会遮蔽第三个绑定时互换。
        const other = conflicts[local.indexOf(g)].filter(u => letter(u.positions) === y)
        if (other.length) {
          if (other.length > 1 || other[0].fixed ||
              conflicts[local.indexOf(other[0])].some(u => u !== g && letter(u.positions) === x)) continue
          b = other[0].positions
        }
      } else if (r < 0.78) {
        const group = pick(fields)
        // 未命中配置时无法确认任意新类的单字母属性是私有成员。
        if (!refresh || !group?.length) continue
        a = pick(group)
        x = letter(a)
        y = pick(alphabet.slice(0, Math.max(group.length, 21))).charCodeAt(0)
        if (x === y) continue
        b = group.find(p => letter(p) === y)
      } else {
        if (!global.length || !pool.length) continue
        a = pick(global)
        x = pair(a)
        y = pick(pool)
        if (x === y) continue
        b = global.find(p => pair(p) === y)
      }
      assign(a, y)
      assign(b, x)
      const next = data.toString('utf16le')
      const bytes = size(next)
      // 模拟退火可暂时接受较大的候选，但每轮只保留最小结果。
      const temperature = 0.28 * (1 - k / steps)
      if (bytes <= cost || rand() < Math.exp((cost - bytes) / temperature)) {
        cost = bytes
        if (bytes < best) {
          code = next
          best = bytes
        }
      } else {
        assign(a, x)
        assign(b, y)
      }
    }
    if (bindings(code).links !== before.links) throw new Error('Core search changed a binding')
    code = reorder(code, order, (first, length, swap) => {
      let chosen = first
      for (let i = first + 1; i < length; i++) {
        const bytes = size(swap(i))
        if (bytes < best) {
          chosen = i
          best = bytes
        }
      }
      return chosen
    })
    code = shorten(code, bindings(code), namesOf, rename)
    console.log('core gzip', size(code))
  }
  return code
}

// 单字母不一定更省 gzip。逐个尝试，最后仍经完整的重命名与绑定校验。
function shorten(code, before, namesOf, rename) {
  const names = namesOf(before, code)
  const taken = new Set(names.globals)
  const parts = code.split('')
  let best = size(code)
  for (const [i, [d, g]] of [...before.globals].entries()) {
    if (g.fixed || d.name.text.length !== 2) continue
    const blocked = new Set(taken)
    for (const [decl, local] of before.locals) if (overlaps(local, g)) blocked.add(decl.name.text)
    const set = name => {
      for (const p of g.positions) {
        parts[p] = name
        parts[p + 1] = ''
      }
    }
    for (const c of alphabet) {
      if (blocked.has(c)) continue
      set(c)
      const bytes = size(parts.join(''))
      if (bytes < best) {
        best = bytes
        names.globals[i] = c
      }
    }
    set(names.globals[i])
    taken.add(names.globals[i])
  }
  return rename(code, before, names)
}

function overlaps(g, r) {
  return r.positions.some(p => p >= g.scope.pos && p < g.scope.end)
}
