// Builds the context an agent asks for: exact source spans of the best matching symbols, packed
// into a token budget, followed by a compact map of the next most relevant files.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { callees, loadGraph } from './graph.mjs'
import { matchStrength, search } from './search.mjs'
import { covered } from './session-context.mjs'
import { expandTerms, loadAliases } from './aliases.mjs'
import { codeIdentifiers, queryTerms, wordsOf } from './words.mjs'

export const DEFAULT_BUDGET = 2500
const CHARS_PER_TOKEN = 3.6 // close to Claude's tokenizer on mixed code and prose
const SPAN_SHARE = 0.8 // the rest of the budget goes to the file map
const MAX_SPAN_SHARE = 0.1 // a single span may take at most this much of the budget
const HEAD_LINES = 12 // lines kept from the top of a span that is too long and has no matching lines
const SIGNATURE_LINES = 2 // a cut span always shows its first lines
const WINDOW_BEFORE = 3 // lines of context around a matching line
const WINDOW_AFTER = 6
const MAX_TERMS = 80
const IDENTIFIER_WEIGHT = 2 // an exact identifier from the query counts this many times its word weight
const SEARCH_FILES = 25
const SYMBOLS_PER_FILE = 5
const DEEP_FILES = 1 // the best files may show this many more symbols than the rest
const SYMBOLS_SHALLOW = 3
const MAP_SYMBOLS = 3

export const estimateTokens = (text) => Math.ceil(text.length / CHARS_PER_TOKEN)

function fileLines(root, rel, cache) {
  if (!cache.has(rel)) {
    let lines = null
    try {
      lines = readFileSync(path.join(root, rel), 'utf8').split('\n')
    } catch {
      // deleted since it was indexed
    }
    cache.set(rel, lines)
  }
  return cache.get(rel)
}

/** Drops symbols nested inside another chosen symbol of the same file (the outer one already shows them). */
function outermost(symbols) {
  const sorted = [...symbols].sort((a, b) => a.start_line - b.start_line || b.end_line - a.end_line)
  const out = []
  for (const s of sorted) {
    const outer = out.find((o) => o.start_line <= s.start_line && o.end_line >= s.end_line)
    if (!outer) out.push(s)
  }
  return out
}

/**
 * How much each query word says about a line: rare words in the index weigh more. Exact identifiers
 * from the query weigh extra.
 */
export function termWeights(db, query) {
  const total = db.prepare("SELECT COUNT(*) AS n FROM symbols WHERE kind != 'section'").get().n || 1
  const df = db.prepare('SELECT COUNT(*) AS n FROM symbol_fts WHERE symbol_fts MATCH ?')
  const weights = new Map()
  for (const t of expandTerms(queryTerms(query), loadAliases(db)).terms.slice(0, MAX_TERMS)) {
    let n = total
    try {
      n = df.get(`"${t}"`).n
    } catch {
      // a word FTS cannot take; treat it as common
    }
    weights.set(t, Math.log(1 + total / (1 + n)))
  }
  const ids = new Map()
  for (const id of codeIdentifiers(query)) {
    const w = Math.max(...wordsOf(id).map((x) => weights.get(x) ?? 0), 1)
    ids.set(id, IDENTIFIER_WEIGHT * w)
  }
  return { words: weights, ids }
}

function lineScore(line, weights) {
  let score = 0
  for (const w of wordsOf(line, 200)) score += weights.words.get(w) ?? 0
  for (const [id, w] of weights.ids) if (line.includes(id)) score += w
  return score
}

/** Merges sorted [start, end] ranges that touch or overlap. */
function mergeRanges(ranges) {
  const out = []
  for (const r of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1]
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
    else out.push([...r])
  }
  return out
}

function renderRanges(lines, ranges, end) {
  const parts = []
  let next = ranges[0][0]
  for (const [a, b] of ranges) {
    if (a > next) parts.push(`    … lines ${next}-${a - 1} not shown`)
    parts.push(lines.slice(a - 1, b).join('\n'))
    next = b + 1
  }
  if (next <= end) parts.push(`    … lines ${next}-${end} not shown`)
  return parts.join('\n')
}

/**
 * The text of one span. A span longer than `maxTokens` shows its first lines and the lines that best
 * match the query, and says which lines were left out so the agent can read them on purpose.
 */
function spanText(lines, start, end, maxTokens, weights) {
  const full = lines.slice(start - 1, end).join('\n')
  if (estimateTokens(full) <= maxTokens) return { text: full, start, end, cut: false, shown: [[start, end]] }
  const head = [start, Math.min(end, start + SIGNATURE_LINES - 1)]
  const scored = []
  if (weights) {
    for (let l = head[1] + 1; l <= end; l++) {
      const score = lineScore(lines[l - 1] ?? '', weights)
      if (score > 0) scored.push([l, score])
    }
  }
  scored.sort((a, b) => b[1] - a[1] || a[0] - b[0])
  let ranges = [head]
  for (const [l] of scored) {
    const next = mergeRanges([...ranges, [Math.max(start, l - WINDOW_BEFORE), Math.min(end, l + WINDOW_AFTER)]])
    if (estimateTokens(renderRanges(lines, next, end)) > maxTokens) continue
    ranges = next
  }
  if (ranges.length === 1 && ranges[0][1] === head[1]) ranges = [[start, Math.min(end, start + HEAD_LINES - 1)]]
  return { text: renderRanges(lines, ranges, end), start, end, cut: true, shown: ranges }
}

/** Symbols to show for one file: outermost ones, except that a long outer symbol gives way to the chosen symbols inside it. */
function chooseSpans(symbols, lines, maxSpan) {
  const sorted = [...symbols].sort((a, b) => a.start_line - b.start_line || b.end_line - a.end_line)
  const inside = (o, s) => o !== s && o.start_line <= s.start_line && o.end_line >= s.end_line
  const tooLong = (s) => estimateTokens(lines.slice(s.start_line - 1, s.end_line).join('\n')) > maxSpan
  const keep = sorted.filter((s) => !(tooLong(s) && sorted.some((x) => inside(s, x))))
  return outermost(keep)
}

/**
 * Context for a task or question. Returns the formatted text plus what went into it, for measuring.
 * `seedFiles` are files the agent is already working on; they rank a little higher. `known(path)` gives
 * the line ranges the agent already has in its context: spans inside them are named, not repeated.
 */
export function buildContext(db, root, query, { budget = DEFAULT_BUDGET, seedFiles = [], known = () => [] } = {}) {
  const result = search(db, query, { limit: SEARCH_FILES, symbolsPerFile: SYMBOLS_PER_FILE, seedFiles })
  const strength = matchStrength(db, result)
  const cache = new Map()
  const spanBudget = Math.floor(budget * SPAN_SHARE)
  const maxSpan = Math.floor(budget * MAX_SPAN_SHARE)
  const parts = []
  const spans = []
  const shown = new Set()
  const already = []
  let saved = 0
  let used = 0

  const weights = termWeights(db, query)
  for (const [rank, f] of result.files.entries()) {
    if (used >= spanBudget) break
    const lines = fileLines(root, f.path, cache)
    if (!lines) continue
    const symbols = f.symbols.slice(0, rank < DEEP_FILES ? SYMBOLS_PER_FILE : SYMBOLS_SHALLOW)
    for (const s of chooseSpans(symbols, lines, maxSpan)) {
      const span = spanText(lines, s.start_line, s.end_line, maxSpan, weights)
      const block = `### ${f.path}:${span.start}-${span.end}\n${span.text}\n`
      const cost = estimateTokens(block)
      if (covered(known(f.path), span.shown)) {
        already.push(`${f.path}:${span.start}-${span.end}  ${s.name}`)
        shown.add(f.path)
        saved += cost
        continue
      }
      if (used + cost > spanBudget) continue
      parts.push(block)
      spans.push({ path: f.path, start: span.start, end: span.end, shown: span.shown, symbol: s.name, cut: span.cut, tokens: cost })
      shown.add(f.path)
      used += cost
    }
  }

  const map = []
  for (const f of result.files) {
    if (shown.has(f.path)) continue
    const sigs = f.symbols.slice(0, MAP_SYMBOLS).map((s) => `  L${s.start_line}  ${s.signature}`)
    const entry = [`${f.path}  (${f.lines} lines)`, ...sigs].join('\n')
    const cost = estimateTokens(entry) + 1
    if (used + cost > budget) break
    map.push(entry)
    used += cost
  }

  const sections = []
  if (strength.weak && (parts.length || map.length)) {
    const missing = strength.missing.length ? ` Not in the code: ${strength.missing.slice(0, 8).join(', ')}.` : ''
    sections.push(`Weak match (${strength.reason}).${missing} Treat what follows as guesses.`)
  }
  if (parts.length) sections.push(parts.join('\n'))
  if (already.length) sections.push(`### Already in your context (not repeated)\n${already.join('\n')}`)
  if (map.length) sections.push(`### Also relevant\n${map.join('\n')}`)
  if (saved) sections.push(`(${saved} tokens of code you already have were not repeated)`)
  const text = sections.length ? sections.join('\n') : `No code matched "${query}".`
  return { query, text, tokens: estimateTokens(text), spans, already, savedTokens: saved, mapFiles: map.length, files: result.files.map((f) => f.path), weak: strength.weak }
}

/** Where a symbol is defined and where it is used. */
export function lookupSymbol(db, root, name, { limit = 20, withSource = true, budget = DEFAULT_BUDGET } = {}) {
  const defs = db
    .prepare(
      `SELECT s.name, s.kind, s.start_line, s.end_line, s.signature, f.path
       FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.name = ? ORDER BY f.rank DESC, f.path LIMIT ?`,
    )
    .all(name, limit)
  const refLimit = limit * 3
  const refs = db
    .prepare(
      `SELECT f.path, r.line, s.name AS inside
       FROM refs r JOIN files f ON f.id = r.file_id LEFT JOIN symbols s ON s.id = r.symbol_id
       WHERE r.name = ? ORDER BY f.rank DESC, f.path, r.line LIMIT ?`,
    )
    .all(name, refLimit)
  if (!defs.length && !refs.length) return { name, text: `No symbol named "${name}".`, defs, refs }
  const cache = new Map()
  const maxSpan = Math.floor(budget / Math.max(1, defs.length))
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`
  const out = [`## ${name}: ${plural(defs.length, 'definition')}, ${plural(refs.length, 'use')}${refs.length === refLimit ? ' (more not shown)' : ''}`]
  for (const d of defs) {
    out.push(`### ${d.path}:${d.start_line}-${d.end_line}  (${d.kind})`)
    const lines = withSource ? fileLines(root, d.path, cache) : null
    out.push(lines ? spanText(lines, d.start_line, d.end_line, maxSpan).text : d.signature)
  }
  if (refs.length) {
    out.push('### Used in')
    for (const r of refs) out.push(`${r.path}:${r.line}${r.inside ? `  in ${r.inside}` : ''}`)
  }
  const graph = loadGraph(db)
  const ids = (graph.byName.get(name) ?? []).filter((n) => defs.some((d) => d.path === n.path && d.start_line === n.start_line)).map((n) => n.id)
  const calls = callees(graph, ids, limit)
  if (calls.length) {
    out.push('### Uses')
    for (const c of calls) out.push(`${c.node.name}  ${c.node.path}:${c.node.start_line}  (line ${c.line}${c.sure ? '' : ', same name defined elsewhere too'})`)
  }
  return { name, text: out.join('\n'), defs, refs, calls }
}
