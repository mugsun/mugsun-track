import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import profiles from './core-names.json' with { type: 'json' }
import { tune } from './tune-core.mjs'
import ts from 'typescript'

// 对独立 core 的内存构建结果做处理，不读 dist。逐个核验所有引用指向的声明集合。
function visit(node, fn) {
  fn(node)
  ts.forEachChild(node, child => visit(child, fn))
}

function bindings(code, original = pos => pos) {
  const file = ts.createSourceFile('core.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const opts = { allowJs: true, noLib: true, noResolve: true }
  const program = ts.createProgram(['core.js'], opts, {
    ...ts.createCompilerHost(opts),
    getSourceFile: path => path === file.fileName ? file : undefined
  })
  if (program.getSyntacticDiagnostics().length) throw new Error('Invalid core syntax')
  const checker = program.getTypeChecker()
  const locals = new Map()
  const globals = new Map()
  const fields = []
  const links = []
  visit(file, node => {
    if (ts.isClassExpression(node)) {
      // 这些独立类的单字母成员全部由 mangleCache 分配。仅在各自类内做双射。
      const names = new Map()
      visit(node, id => {
        if (!ts.isIdentifier(id) || id.text.length !== 1) return
        const parent = id.parent
        if (parent.name !== id || (parent.parent !== node &&
            !(ts.isPropertyAccessExpression(parent) && parent.expression.kind === ts.SyntaxKind.ThisKeyword))) return
        if (!names.has(id.text)) names.set(id.text, [])
        names.get(id.text).push(id.getStart())
      })
      fields.push([...names.values()])
    }
    if (!ts.isIdentifier(node)) return
    const p = node.parent
    const exported = ts.isExportSpecifier(p)
    const symbol = exported ? checker.getExportSpecifierLocalTargetSymbol(p)
      : ts.isShorthandPropertyAssignment(p) ? checker.getShorthandAssignmentValueSymbol(p)
      : checker.getSymbolAtLocation(node)
    const d = symbol?.valueDeclaration
    const pos = node.getStart()
    // JS 字段的首次写入可能随方法移动而改变，比较完整声明集合。
    links[original(pos)] = symbol?.declarations?.map(decl => original(decl.getStart())).sort().join(':') ?? -1
    if (!d?.name || !ts.isIdentifier(d.name) || (exported && p.name === node && p.propertyName) ||
        !(ts.isParameter(d) || ts.isVariableDeclaration(d) || ts.isBindingElement(d) ||
          ts.isFunctionDeclaration(d))) return
    let scope = ts.isFunctionDeclaration(d) ? d.parent : d
    while (!ts.isFunctionLike(scope) && scope !== file) scope = scope.parent
    const table = scope === file ? globals : locals
    if (!table.has(d)) table.set(d, { scope, positions: [] })
    const group = table.get(d)
    if ((ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Export) ||
        ts.isShorthandPropertyAssignment(p) || exported && !p.propertyName ||
        ts.isBindingElement(d) && !d.propertyName && !ts.isArrayBindingPattern(d.parent)) group.fixed = true
    group.positions.push(pos)
  })
  return { locals, globals, fields, links: links.join(','), file }
}

// 普通方法与顶层函数声明按独立组换序。类本身、执行语句和导出表不移动。
function groupsOf(file) {
  const groups = []
  visit(file, node => {
    if (ts.isClassExpression(node)) {
      groups.push(node.members.filter(m =>
        ts.isMethodDeclaration(m) && ts.isIdentifier(m.name) &&
        !m.modifiers?.some(mod => mod.kind !== ts.SyntaxKind.AsyncKeyword)
      ))
    }
  })
  groups.push(file.statements.filter(ts.isFunctionDeclaration))
  return groups
}

// 使用实际 AST 区间，并记录反向位置映射。每一次更改都必须通过绑定检查。
function reorder(code, order, choose) {
  const before = bindings(code)
  const undo = []
  const groups = groupsOf(before.file)
  for (const [index, group] of groups.entries()) {
    const ranges = group.map(n => [n.getStart(), n.end])
    const current = group.map((_, i) => i)
    const permutation = order[index] ??= [...current]
    if (permutation.length !== group.length) throw new Error('Invalid declaration count')
    for (let a = 0; a < ranges.length; a++) {
      const [i, end] = ranges[a]
      const swap = b => {
        const [j, last] = ranges[b]
        return code.slice(0, i) + code.slice(j, last) + code.slice(end, j) +
          code.slice(i, end) + code.slice(last)
      }
      const b = choose ? choose(a, ranges.length, swap) : current.indexOf(permutation[a])
      if (b === a) continue
      if (b < a || b >= ranges.length) throw new Error('Invalid declaration order')
      code = swap(b)
      const list = choose ? permutation : current
      ;[list[a], list[b]] = [list[b], list[a]]
      const [j, last] = ranges[b]
      const delta = (last - j) - (end - i)
      ranges[a][1] += delta
      for (let k = a + 1; k < b; k++) ranges[k] = ranges[k].map(pos => pos + delta)
      ranges[b][0] += delta
      undo.push(pos => pos < i || pos >= last ? pos :
        pos < end + delta ? pos + j - i : pos < j + delta ? pos - delta : i + pos - j - delta)
    }
  }
  verify(code, before, pos => undo.reduceRight((p, restore) => restore(p), pos))
  return code
}

function verify(code, before, original) {
  if (before.links !== bindings(code, original).links) throw new Error('Core minifier changed a binding')
}

// 缓存只描述标识符与声明排列，不能替换字面量、属性键、宿主 API 或表达式。
function rename(code, before, names) {
  const edits = []
  function change(positions, width, name) {
    if (typeof name !== 'string' || !/^[a-zA-Z_$][\w$]?$/.test(name))
      throw new Error('Invalid core binding name')
    for (const pos of positions) edits.push([pos, width, name])
  }
  for (const key of ['globals', 'locals']) {
    let i = 0
    for (const [d, group] of before[key]) {
      const name = names[key][i++]
      if (!group.fixed && name !== d.name.text) change(group.positions, d.name.text.length, name)
    }
  }
  for (const [i, group] of before.fields.entries()) {
    const letters = names.fields[i]
    if (letters.length !== group.length || new Set(letters).size !== group.length)
      throw new Error('Invalid private field names')
    group.forEach((points, j) => change(points, 1, letters[j]))
  }
  let result = '', start = 0
  const offsets = []
  for (const [pos, width, name] of edits.sort((a, b) => a[0] - b[0])) {
    result += code.slice(start, pos) + name
    start = pos + width
    if (width !== name.length) offsets.unshift([result.length, start - result.length])
  }
  result += code.slice(start)
  verify(result, before, pos => pos + (offsets.find(([p]) => p <= pos)?.[1] ?? 0))
  return result
}

function namesOf({ globals, locals, fields }, code) {
  const names = map => [...map.keys()].map(d => d.name.text)
  return {
    globals: names(globals),
    locals: names(locals),
    fields: fields.map(group => group.map(points => code[points[0]]).join(''))
  }
}

// 每个格式只保存输入摘要、声明排列和短名字。只在显式调优时写回仓库。
function saveProfiles() {
  const json = JSON.stringify(profiles, null, 2).replace(/\[\s*("[\w$]*"|\d+)(?:,\s*(?:"[\w$]*"|\d+))*\s*\]/g,
    list => JSON.stringify(JSON.parse(list)))
  writeFileSync('scripts/core-names.json', json + '\n')
}

export function compactCore(code) {
  const format = code.startsWith('"use strict";') ? 'cjs' : 'esm'
  const input = createHash('sha256').update(code).digest('hex')
  const refresh = process.env.TUNE_CORE === '1'
  function apply(plan) {
    const ordered = reorder(code, plan.order)
    return rename(ordered, bindings(ordered), plan)
  }

  const cached = profiles[format]
  const matches = cached?.input === input
  const start = matches ? apply(cached) : code
  if (matches && !refresh) return start

  // 源码变化时普通构建仍要快速完成。显式调优时才做完整搜索，允许从上次结果继续。
  if (!refresh) console.warn('Core changed. Refresh names with TUNE_CORE=1 ./node_modules/.bin/tsup')
  const order = matches ? cached.order : []
  const tuned = tune(start, order, { bindings, namesOf, rename, reorder }, refresh)
  const plan = { input, order, ...namesOf(bindings(tuned), tuned) }
  const result = apply(plan)
  if (result !== tuned) throw new Error('Core name profile did not reproduce the optimized bundle')
  if (refresh) {
    profiles[format] = plan
    saveProfiles()
  }
  return result
}
