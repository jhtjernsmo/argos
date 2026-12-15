// The call graph behind the index: which symbol uses which. Built from the refs table (a use inside a
// symbol's body points at every definition of that name, preferring one in the same file), cached
// until the index changes. Answers impact ("what breaks if I change this"), call paths, the most
// central code and the modules a repository falls into. No LLM involved.

import { TEST_PATH } from './indexer.mjs'

const MAX_DEFS = 6 // a name defined more often than this is too ambiguous to link
const NAME_USES_MAX_DEFS = 25 // for a file target, names defined more often than this are not looked up by name
const IMPACT_DEPTH = 3
const IMPACT_SHOW = 25
const PATH_MAX_DEPTH = 10
const CLUSTER_ROUNDS = 12
const CLUSTERS_SHOWN = 10
const TOP_SHOWN = 12

const cache = new WeakMap() // db -> { key, graph }
// Languages whose code can call each other directly; a name only links within one family.
const FAMILY = { typescript: 'js', tsx: 'js', javascript: 'js', c: 'c', cpp: 'c' }
const familyOf = (lang) => FAMILY[lang] ?? lang

function indexKey(db) {
  const r = db.prepare('SELECT COUNT(*) AS n, TOTAL(mtime) AS m, TOTAL(size) AS s FROM files').get()
  return `${r.n}:${r.m}:${r.s}`
}

/** The symbol graph: nodes, name lookup, outgoing and incoming edges (with the line of the use). */
export function loadGraph(db) {
  const key = indexKey(db)
  const hit = cache.get(db)
  if (hit?.key === key) return hit.graph
  const nodes = new Map()
  const byName = new Map()
  for (const s of db
    .prepare(`SELECT s.id, s.name, s.kind, s.file_id, s.start_line, s.end_line, s.is_test, s.signature, f.path, f.lang FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.kind != 'section'`)
    .all()) {
    const node = { ...s, family: familyOf(s.lang), isTest: Boolean(s.is_test) || TEST_PATH.test(s.path) }
    nodes.set(s.id, node)
    if (!byName.has(s.name)) byName.set(s.name, [])
    byName.get(s.name).push(node)
  }
  // Edges carry the line of the first use and whether the name pointed at one definition only.
  const out = new Map()
  const inc = new Map()
  const fileUses = new Map() // symbol id -> files that use it outside any symbol (module level)
  const link = (from, to, line, sure) => {
    if (from === to) return
    if (!out.has(from)) out.set(from, new Map())
    if (!out.get(from).has(to)) out.get(from).set(to, { line, sure })
    if (!inc.has(to)) inc.set(to, new Map())
    if (!inc.get(to).has(from)) inc.get(to).set(from, { line, sure })
  }
  for (const r of db.prepare('SELECT r.file_id, r.symbol_id, r.name, r.line, f.path, f.lang FROM refs r JOIN files f ON f.id = r.file_id').all()) {
    const family = familyOf(r.lang)
    const defs = byName.get(r.name)?.filter((d) => d.family === family)
    if (!defs?.length || defs.length > MAX_DEFS) continue
    const local = defs.filter((d) => d.file_id === r.file_id)
    const targets = local.length ? local : defs
    for (const d of targets) {
      if (r.symbol_id !== null) link(r.symbol_id, d.id, r.line, targets.length === 1)
      else {
        if (!fileUses.has(d.id)) fileUses.set(d.id, new Map())
        if (!fileUses.get(d.id).has(r.path)) fileUses.get(d.id).set(r.path, r.line)
      }
    }
  }
  const graph = { nodes, byName, out, inc, fileUses }
  cache.set(db, { key, graph })
  return graph
}

const where = (n, line = n.start_line) => `${n.path}:${line}`
const label = (n) => `${n.name} (${n.kind}) ${n.path}:${n.start_line}`

/** Symbols a target names: a file path (or its tail) gives the file's symbols, otherwise a symbol name. */
export function resolveTarget(db, graph, target) {
  const t = target.trim().replace(/^\.\//, '')
  const files = db.prepare('SELECT id, path FROM files').all()
  const file = files.find((f) => f.path === t) ?? files.find((f) => f.path.endsWith(`/${t}`))
  if (file) return { kind: 'file', path: file.path, symbols: [...graph.nodes.values()].filter((n) => n.file_id === file.id) }
  const exact = graph.byName.get(t) ?? []
  if (exact.length) return { kind: 'symbol', symbols: exact }
  const lower = t.toLowerCase()
  const loose = [...graph.byName.entries()].filter(([name]) => name.toLowerCase() === lower).flatMap(([, defs]) => defs)
  return { kind: 'symbol', symbols: loose }
}

/** Symbols the given symbols use directly, with the line of each use. */
export function callees(graph, ids, limit = 30) {
  const seen = new Map()
  for (const id of ids) for (const [to, e] of graph.out.get(id) ?? []) if (!ids.includes(to) && !seen.has(to)) seen.set(to, { node: graph.nodes.get(to), line: e.line, sure: e.sure, from: graph.nodes.get(id) })
  return [...seen.values()].slice(0, limit)
}

/**
 * Symbols that depend on the start symbols, level by level (callers, their callers, ...). A link from
 * an ambiguous name counts only as a direct user and is not followed further.
 */
export function reach(graph, startIds, { depth = IMPACT_DEPTH, skipPaths = new Set() } = {}) {
  const start = new Set(startIds)
  const dist = new Map([...start].map((id) => [id, 0]))
  const via = new Map()
  let frontier = [...start]
  const levels = []
  for (let d = 1; d <= depth && frontier.length; d++) {
    const level = []
    const next = []
    for (const id of frontier) {
      for (const [from, e] of graph.inc.get(id) ?? []) {
        if (dist.has(from) || (!e.sure && d > 1)) continue
        dist.set(from, d)
        via.set(from, { to: id, line: e.line, sure: e.sure })
        // an ambiguous user is listed, but its own users are not followed
        level.push(from)
        if (e.sure) next.push(from)
      }
    }
    levels.push(level)
    frontier = next
  }
  const moduleUses = new Map()
  for (const id of start) for (const [p, line] of graph.fileUses.get(id) ?? []) if (!skipPaths.has(p)) moduleUses.set(p, line)
  return { levels, via, moduleUses }
}

/** How many definitions of `name` in `family` are not among `startIds`. */
const otherDefs = (graph, startIds, name, family) => (graph.byName.get(name) ?? []).filter((d) => d.family === family && !startIds.has(d.id)).length

/**
 * Uses of the target's names that the graph did not link: names defined too often to link at all, and
 * names whose definition elsewhere took the use. Read straight from the refs table, which is what
 * `symbol` counts, so the two agree. For a symbol target every use of its name counts; for a file
 * target a use is only "maybe", since it may mean another definition of the same name.
 */
function nameUses(db, graph, t, linked) {
  const startIds = new Set(t.symbols.map((s) => s.id))
  const families = new Map() // name -> families the target defines it in
  for (const s of t.symbols) {
    if (s.isTest && t.kind === 'file') continue
    if (!families.has(s.name)) families.set(s.name, new Set())
    families.get(s.name).add(s.family)
  }
  const others = (name, family) => otherDefs(graph, startIds, name, family)
  const skipped = []
  const names = [...families.keys()].filter((name) => {
    if (t.kind !== 'file') return true
    const many = [...families.get(name)].some((f) => others(name, f) + 1 > NAME_USES_MAX_DEFS)
    if (many) skipped.push(name)
    return !many
  })
  const uses = []
  if (!names.length) return { uses, skipped }
  const rows = db
    .prepare(`SELECT r.symbol_id, r.name, r.line, f.path, f.lang FROM refs r JOIN files f ON f.id = r.file_id WHERE r.name IN (${names.map(() => '?').join(',')}) ORDER BY f.path, r.line`)
    .all(...names)
  for (const r of rows) {
    const family = familyOf(r.lang)
    if (!families.get(r.name).has(family)) continue
    if (r.symbol_id !== null && startIds.has(r.symbol_id)) continue // the target using itself
    if (t.path && r.path === t.path) continue
    const owner = r.symbol_id === null ? null : graph.nodes.get(r.symbol_id)
    const key = owner ? `s${owner.id}` : `m${r.path}`
    if (linked.has(key)) continue
    linked.add(key)
    const elsewhere = others(r.name, family)
    uses.push({ path: r.path, line: r.line, owner, name: r.name, sure: t.kind !== 'file' || elsewhere === 0, elsewhere, followed: owner === null })
  }
  return { uses, skipped }
}

/**
 * Everything that depends on a file or symbol, by distance: direct users first, then their users.
 * Tests that reach it are listed apart, since those are the ones to run after a change. Static
 * analysis misses dynamic calls, so counts beyond the direct users are lower bounds.
 */
export function impact(db, target, { depth = IMPACT_DEPTH } = {}) {
  const graph = loadGraph(db)
  const t = resolveTarget(db, graph, target)
  if (!t.symbols.length) return { target, text: `Nothing named "${target}" in the index.`, levels: [], tests: [], files: [], direct: [] }
  const { levels, via, moduleUses } = reach(graph, t.symbols.map((s) => s.id), { depth, skipPaths: new Set(t.path ? [t.path] : []) })

  // Direct users: linked by the graph, then those only the name connects.
  const direct = []
  const linked = new Set()
  const startIds = new Set(t.symbols.map((s) => s.id))
  for (const id of levels[0] ?? []) {
    const n = graph.nodes.get(id)
    const v = via.get(id)
    const to = graph.nodes.get(v.to)
    linked.add(`s${id}`)
    const elsewhere = v.sure ? 0 : otherDefs(graph, startIds, to.name, to.family)
    // `followed`: whether this user's own users were looked at (only for links the graph is sure of)
    direct.push({ path: n.path, line: v.line, owner: n, name: to.name, sure: elsewhere === 0, elsewhere, followed: v.sure })
  }
  for (const [p, line] of moduleUses) {
    linked.add(`m${p}`)
    direct.push({ path: p, line, owner: null, name: null, sure: true, elsewhere: 0, followed: true })
  }
  const byName = nameUses(db, graph, t, linked)
  direct.push(...byName.uses)
  const isTest = (u) => (u.owner ? u.owner.isTest : TEST_PATH.test(u.path))

  const all = levels.flat().map((id) => graph.nodes.get(id))
  const extraOwners = byName.uses.map((u) => u.owner).filter(Boolean)
  // for a file, its own tests count too
  const tests = [...(t.kind === 'file' ? t.symbols.filter((n) => n.isTest) : []), ...all.filter((n) => n.isTest), ...extraOwners.filter((n) => n.isTest)]
  const code = levels.map((ids) => ids.map((id) => graph.nodes.get(id)).filter((n) => !n.isTest))
  const directFiles = new Set(direct.map((u) => u.path))
  const directTestFiles = new Set(direct.filter(isTest).map((u) => u.path))
  const files = [...new Set([...all.map((n) => n.path), ...moduleUses.keys(), ...directFiles])].filter((p) => p !== t.path)
  const maybe = direct.filter((u) => !u.sure)

  const head = t.kind === 'file' ? `${t.path} (${t.symbols.length} symbols)` : t.symbols.map(label).join(', ')
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
  const out = [`## Impact of ${head}`]
  out.push(
    `Used directly in ${plural(directFiles.size, 'file')}${directTestFiles.size ? ` (${directTestFiles.size} of them ${directTestFiles.size === 1 ? 'a test' : 'tests'})` : ''}. ` +
      `At least ${plural(files.length, 'file')} depend on it within ${depth} steps; ${plural(tests.length, 'test')} reach it.`,
  )
  if (maybe.length) {
    const names = [...new Set(maybe.map((u) => u.name))]
    const counts = names.map((n) => {
      const others = Math.max(...maybe.filter((u) => u.name === n).map((u) => u.elsewhere))
      return `${n} is also defined in ${plural(others, 'other place')}`
    })
    out.push(`${plural(maybe.length, 'use')} may mean another definition (${counts.join('; ')}).`)
  }
  const unfollowed = direct.filter((u) => !u.followed).length
  if (unfollowed) {
    out.push(`The users of ${plural(unfollowed, 'direct user')} are not followed, since the name they call is defined in several places, so the depth counts are a lower bound.`)
  }
  if (byName.skipped.length) {
    out.push(`Not looked up by name: ${byName.skipped.slice(0, 8).join(', ')} (defined in more than ${NAME_USES_MAX_DEFS} places). Uses of those may be missing.`)
  }
  const directCode = [
    ...direct
      .filter((u) => u.owner && !u.owner.isTest)
      .map((u) => `${u.path}:${u.line}  ${u.owner.name} -> ${u.name}${u.sure ? '' : '  (same name defined elsewhere too)'}`),
  ]
  code.forEach((nodes, i) => {
    const lines = i === 0 ? directCode : nodes.map((n) => `${where(n, via.get(n.id).line)}  ${n.name} -> ${graph.nodes.get(via.get(n.id).to).name}`)
    if (!lines.length) return
    out.push(`### ${i === 0 ? 'Used directly by' : `Depth ${i + 1}`} (${lines.length})`)
    out.push(...lines.slice(0, IMPACT_SHOW))
    if (lines.length > IMPACT_SHOW) out.push(`… ${lines.length - IMPACT_SHOW} more`)
  })
  if (!code.length && directCode.length) {
    out.push(`### Used directly by (${directCode.length})`, ...directCode.slice(0, IMPACT_SHOW))
  }
  const moduleLevel = [...[...moduleUses].map(([p, line]) => `${p}:${line}`), ...byName.uses.filter((u) => !u.owner).map((u) => `${u.path}:${u.line}`)]
  if (moduleLevel.length) {
    out.push(`### Used at module level (${moduleLevel.length})`)
    out.push(...moduleLevel.slice(0, IMPACT_SHOW))
  }
  if (tests.length) {
    out.push(`### Tests that reach it (${tests.length})`)
    const byFile = new Map()
    for (const n of tests) byFile.set(n.path, [...(byFile.get(n.path) ?? []), n.name])
    for (const [p, names] of [...byFile].slice(0, IMPACT_SHOW)) out.push(`${p}  ${names.slice(0, 6).join(', ')}${names.length > 6 ? ', …' : ''}`)
  }
  if (!direct.length && !all.length) out.push('Nothing in the index uses it. Calls through strings, reflection or other languages are not seen.')
  return { target, text: out.join('\n'), levels: code, tests, files, direct }
}

/** The shortest chain of uses from one symbol to another (following calls, then in either direction). */
export function callPath(db, from, to) {
  const graph = loadGraph(db)
  const a = resolveTarget(db, graph, from).symbols
  const b = new Set(resolveTarget(db, graph, to).symbols.map((n) => n.id))
  if (!a.length || !b.size) return { text: `No symbol named "${!a.length ? from : to}".`, path: [] }
  const search = (both) => {
    const prev = new Map(a.map((n) => [n.id, null]))
    let frontier = a.map((n) => n.id)
    for (let d = 0; d < PATH_MAX_DEPTH && frontier.length; d++) {
      const next = []
      for (const id of frontier) {
        const edges = [...(graph.out.get(id) ?? new Map()), ...(both ? (graph.inc.get(id) ?? new Map()) : [])]
        for (const [n, e] of edges) {
          if (prev.has(n) || !e.sure) continue
          if (graph.nodes.get(n).isTest && !b.has(n)) continue
          prev.set(n, id)
          if (b.has(n)) {
            const chain = [n]
            for (let p = id; p !== null; p = prev.get(p)) chain.unshift(p)
            return chain
          }
          next.push(n)
        }
      }
      frontier = next
    }
    return null
  }
  const direct = search(false)
  const chain = direct ?? search(true)
  if (!chain) return { text: `No chain of uses between ${from} and ${to} within ${PATH_MAX_DEPTH} steps.`, path: [] }
  const lines = [`## ${from} -> ${to}: ${chain.length - 1} steps${direct ? '' : ' (not all in the call direction)'}`]
  chain.forEach((id, i) => {
    const n = graph.nodes.get(id)
    const next = chain[i + 1]
    const callLine = next !== undefined ? (graph.out.get(id)?.get(next) ?? graph.inc.get(id)?.get(next))?.line : undefined
    lines.push(`${i + 1}. ${label(n)}${callLine ? `  (uses ${graph.nodes.get(next).name} at line ${callLine})` : ''}`)
  })
  return { text: lines.join('\n'), path: chain.map((id) => graph.nodes.get(id)) }
}

/** Groups files into modules by label propagation over the weighted file graph. */
export function fileClusters(db, graph = loadGraph(db)) {
  const weights = new Map()
  const add = (a, b, w) => {
    if (a === b) return
    for (const [x, y] of [[a, b], [b, a]]) {
      if (!weights.has(x)) weights.set(x, new Map())
      weights.get(x).set(y, (weights.get(x).get(y) ?? 0) + w)
    }
  }
  for (const [from, tos] of graph.out) {
    const a = graph.nodes.get(from)
    if (a.isTest) continue
    for (const [to, e] of tos) {
      const b = graph.nodes.get(to)
      // a symbol used from many files is shared infrastructure, not a sign that those files belong together
      if (e.sure && !b.isTest) add(a.path, b.path, 1 / Math.log2(2 + (graph.inc.get(to)?.size ?? 0)))
    }
  }
  const files = [...weights.keys()].sort()
  const labelOf = new Map(files.map((f) => [f, f]))
  for (let round = 0; round < CLUSTER_ROUNDS; round++) {
    let changed = 0
    for (const f of files) {
      const score = new Map()
      for (const [n, w] of weights.get(f)) score.set(labelOf.get(n), (score.get(labelOf.get(n)) ?? 0) + w)
      const best = [...score].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0]
      if (best && best !== labelOf.get(f)) {
        labelOf.set(f, best)
        changed++
      }
    }
    if (!changed) break
  }
  const groups = new Map()
  for (const [f, l] of labelOf) groups.set(l, [...(groups.get(l) ?? []), f])
  return [...groups.values()].filter((g) => g.length > 1).sort((x, y) => y.length - x.length).map((g) => ({ name: commonFolder(g), files: g }))
}

function commonFolder(paths) {
  const dirs = paths.map((p) => p.split('/').slice(0, -1))
  const first = dirs[0]
  let n = 0
  while (n < first.length && dirs.every((d) => d[n] === first[n])) n++
  if (n) return `${first.slice(0, n).join('/')}/`
  const counts = new Map()
  for (const d of dirs) counts.set(d.join('/') || '.', (counts.get(d.join('/') || '.') ?? 0) + 1)
  return `${[...counts].sort((x, y) => y[1] - x[1])[0][0]}/ (mostly)`
}

/** A first look at a repository: size, the most central files and symbols, and its modules. */
export function overview(db) {
  const graph = loadGraph(db)
  const stats = db.prepare('SELECT COUNT(*) AS files, TOTAL(lines) AS lines FROM files').get()
  const langs = db.prepare('SELECT lang, COUNT(*) AS n FROM files WHERE lang IS NOT NULL GROUP BY lang ORDER BY n DESC LIMIT 8').all()
  const topFiles = db.prepare(`SELECT path, lines, rank FROM files ORDER BY rank DESC LIMIT ${TOP_SHOWN}`).all()
  const usedBy = []
  for (const [id, froms] of graph.inc) {
    const n = graph.nodes.get(id)
    if (n.isTest) continue
    const files = new Set([...froms].filter(([f, e]) => e.sure && !graph.nodes.get(f).isTest).map(([f]) => graph.nodes.get(f).path).filter((p) => p !== n.path))
    if (files.size) usedBy.push({ n, files: files.size })
  }
  usedBy.sort((x, y) => y.files - x.files || x.n.name.localeCompare(y.n.name))
  const clusters = fileClusters(db, graph)
  const out = [
    `## ${stats.files} files, ${Math.round(stats.lines)} lines, ${graph.nodes.size} symbols`,
    `Languages: ${langs.map((l) => `${l.lang} ${l.n}`).join(', ')}`,
    '### Most central files (PageRank over uses)',
    ...topFiles.map((f) => `${f.path}  (${f.lines} lines)`),
    '### Most used symbols (by number of files that use them)',
    ...usedBy.slice(0, TOP_SHOWN).map(({ n, files }) => `${label(n)}  used in ${files} files`),
    `### Modules (${clusters.length} groups of files that use each other)`,
    ...clusters.slice(0, CLUSTERS_SHOWN).map((c) => `${c.name}  ${c.files.length} files, e.g. ${c.files.slice(0, 3).join(', ')}`),
  ]
  return { text: out.join('\n'), topFiles, usedBy: usedBy.slice(0, TOP_SHOWN), clusters }
}
