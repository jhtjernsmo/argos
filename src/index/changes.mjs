// What the current change touches: the diff against HEAD (or a base branch), the symbols whose lines
// changed, the code outside the change that depends on them, and the tests that reach them.

import { git } from '../repo.mjs'
import { loadGraph, reach } from './graph.mjs'

const SHOW = 25

/** Changed line ranges per file from `git diff --unified=0` output (new-side line numbers). */
export function parseDiff(text) {
  const files = new Map()
  let file = null
  for (const line of text.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line === '+++ /dev/null' ? null : line.slice(4).replace(/^b\//, '')
      if (file && !files.has(file)) files.set(file, [])
      continue
    }
    const hunk = file && line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/)
    if (!hunk) continue
    const start = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    // a pure deletion has no new lines; mark the line it happened at
    files.get(file).push(count === 0 ? [Math.max(1, start), Math.max(1, start)] : [start, start + count - 1])
  }
  return files
}

/** Changed files and line ranges: tracked changes against `base` (default HEAD) plus untracked files. */
export function changedRanges(root, base = 'HEAD') {
  let diff
  try {
    diff = git(root, ['diff', '--unified=0', '--no-color', '--no-ext-diff', base, '--'])
  } catch {
    throw new Error(`cannot diff against "${base}" (unknown branch or commit, or no commits yet)`)
  }
  const files = parseDiff(diff)
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
  for (const p of untracked) files.set(p, 'new')
  return files
}

const overlaps = (ranges, a, b) => ranges === 'new' || ranges.some(([x, y]) => x <= b && a <= y)

/** The innermost symbols whose lines a change touches, per file. */
function touchedSymbols(graph, files) {
  const byFile = new Map()
  for (const n of graph.nodes.values()) {
    const ranges = files.get(n.path)
    if (!ranges || !overlaps(ranges, n.start_line, n.end_line)) continue
    byFile.set(n.path, [...(byFile.get(n.path) ?? []), n])
  }
  const out = []
  for (const nodes of byFile.values()) {
    // keep a symbol only if no smaller touched symbol sits inside it: the change is in the inner one
    for (const n of nodes) {
      const inner = nodes.some((m) => m !== n && m.start_line >= n.start_line && m.end_line <= n.end_line && (m.start_line !== n.start_line || m.end_line !== n.end_line))
      if (!inner || files.get(n.path) === 'new') out.push(n)
    }
  }
  return out
}

/** The current change and what it can break. Needs a fresh index (refresh it first). */
export function changes(db, root, { base = 'HEAD' } = {}) {
  const files = changedRanges(root, base)
  if (!files.size) return { text: `No changes against ${base}.`, files: [], symbols: [], dependents: [], tests: [] }
  const graph = loadGraph(db)
  const symbols = touchedSymbols(graph, files)
  const changedIds = new Set(symbols.map((n) => n.id))
  const { levels, via, moduleUses } = reach(graph, [...changedIds], { skipPaths: new Set(files.keys()) })
  const reached = levels.flat().map((id) => graph.nodes.get(id))
  const dependents = reached.filter((n) => !n.isTest && !files.has(n.path))
  const tests = [...symbols.filter((n) => n.isTest), ...reached.filter((n) => n.isTest)]

  const out = [`## ${files.size} files changed against ${base}, ${symbols.filter((n) => !n.isTest).length} symbols touched`]
  out.push('### Changed')
  for (const [p, ranges] of files) {
    const names = symbols.filter((n) => n.path === p && !n.isTest).map((n) => n.name)
    const where = ranges === 'new' ? 'new file' : ranges.map(([a, b]) => (a === b ? `L${a}` : `L${a}-${b}`)).join(', ')
    out.push(`${p}  (${where})${names.length ? `: ${[...new Set(names)].slice(0, 12).join(', ')}` : ''}`)
  }
  if (dependents.length || moduleUses.size) {
    out.push(`### Can break: code outside the change that uses it (${dependents.length + moduleUses.size})`)
    for (const n of dependents.slice(0, SHOW)) {
      const v = via.get(n.id)
      out.push(`${n.path}:${v.line}  ${n.name} -> ${graph.nodes.get(v.to).name}${v.sure ? '' : '  (same name defined elsewhere too)'}`)
    }
    for (const [p, line] of [...moduleUses].slice(0, Math.max(0, SHOW - dependents.length))) out.push(`${p}:${line}  (module level)`)
    if (dependents.length > SHOW) out.push(`… ${dependents.length - SHOW} more`)
  }
  if (tests.length) {
    out.push(`### Tests to run (${tests.length})`)
    const byFile = new Map()
    for (const n of tests) byFile.set(n.path, [...new Set([...(byFile.get(n.path) ?? []), n.name])])
    for (const [p, names] of byFile) out.push(`${p}  ${names.slice(0, 8).join(', ')}${names.length > 8 ? ', …' : ''}`)
  } else {
    out.push('### Tests to run\nNo test in the index reaches the changed code.')
  }
  return { text: out.join('\n'), files: [...files.keys()], symbols, dependents, tests }
}
