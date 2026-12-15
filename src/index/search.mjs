// Ranked search over the index: lexical (BM25 over identifier words and bodies), exact identifier
// hits and file-level matches, fused with reciprocal rank fusion and nudged by file importance.

import { TEST_PATH } from './indexer.mjs'
import { expandTerms, loadAliases } from './aliases.mjs'
import { codeIdentifiers, queryTerms, taskText } from './words.mjs'

const RRF_K = 20
const CANDIDATES = 300
const FILE_CANDIDATES = 150
const WEIGHT = { lexical: 1, exact: 2, file: 0.6, history: Number(process.env.ARGOS_W_HISTORY ?? 0.6) }
const HISTORY_CANDIDATES = 100
const RANK_PRIOR = 0.35
const CHURN_PRIOR = 0.04
const SEED_BOOST = 1.3
const TEST_PENALTY = 0.8
const TEST_SYMBOL_PENALTY = 0.35 // test helpers share every word with the code they test
const NON_SOURCE = /(^|\/)(testing|docs?|examples?|benchmarks?|fixtures?)(\/|$)/i
const NON_SOURCE_PENALTY = 0.8
const MENTION_WEIGHT = 1.5 // a path from the query (often a traceback frame), deepest frame first
const FOLDER_BOOST = 0.6 // a rare folder or file name that the query names as a word
const FOLDER_MAX_SHARE = 0.2 // folder names in more than this share of files say nothing
const GENERIC_FOLDERS = new Set(['src', 'lib', 'app', 'pkg', 'internal', 'core', 'main', 'common', 'utils', 'util'])
// A match is weak when fewer than this share of the request's words occur anywhere in the code, or
// when the best file shares no specific word with the request (see matchStrength).
const WEAK_COVERAGE = 0.34
// A word is specific when it occurs in at most this share of files (and at least in SPECIFIC_MIN_FILES)
const SPECIFIC_SHARE = 0.1
const SPECIFIC_MIN_FILES = 2
const PATH_IN_TEXT = /[\w.-]*(?:[\/\\][\w.-]+)*\.[A-Za-z][\w]{0,5}\b/g

function ftsQuery(terms) {
  return terms.map((t) => `"${t}"`).join(' OR ')
}

/** Symbol and file candidates for a query, each list ordered best first. */
function candidates(db, query) {
  const asked = queryTerms(query)
  const { terms, aliasOf } = expandTerms(asked, loadAliases(db))
  const ids = codeIdentifiers(query)
  const lexical = terms.length
    ? db
        .prepare(`SELECT rowid AS id FROM symbol_fts WHERE symbol_fts MATCH ? ORDER BY bm25(symbol_fts, 10, 4, 3, 3, 1) LIMIT ${CANDIDATES}`)
        .all(ftsQuery(terms))
        .map((r) => r.id)
    : []
  const sections = terms.length
    ? db
        .prepare(`SELECT rowid AS id FROM section_fts WHERE section_fts MATCH ? ORDER BY bm25(section_fts, 10, 4, 3, 3, 1) LIMIT ${CANDIDATES}`)
        .all(ftsQuery(terms))
        .map((r) => r.id)
    : []
  const exact = ids.length
    ? db
        .prepare(`SELECT id FROM symbols WHERE name IN (${ids.map(() => '?').join(',')}) COLLATE NOCASE AND kind != 'section' LIMIT ${CANDIDATES}`)
        .all(...ids)
        .map((r) => r.id)
    : []
  const files = terms.length
    ? db
        .prepare(`SELECT rowid AS id FROM file_fts WHERE file_fts MATCH ? ORDER BY bm25(file_fts, 6, 2, 1) LIMIT ${FILE_CANDIDATES}`)
        .all(ftsQuery(terms))
        .map((r) => r.id)
    : []
  const history = terms.length && WEIGHT.history
    ? db
        .prepare(`SELECT f.id AS id FROM history_fts h JOIN files f ON f.path = h.path WHERE history_fts MATCH ? ORDER BY bm25(history_fts) LIMIT ${HISTORY_CANDIDATES}`)
        .all(ftsQuery(terms))
        .map((r) => r.id)
    : []
  return { terms, asked, aliasOf, ids, lexical, sections, exact, files, history }
}

/** Repository paths the query names, deepest traceback frame (last mention) first. */
function mentionedFiles(files, query) {
  const mentions = []
  for (const m of query.matchAll(PATH_IN_TEXT)) {
    const p = m[0].replace(/\\/g, '/').replace(/^\.?\//, '')
    if (!p.includes('.') || p.length < 4) continue
    mentions.push(p)
  }
  if (!mentions.length) return []
  const out = []
  for (const mention of mentions.reverse()) {
    const hits = files.filter((f) => mention === f.path || mention.endsWith(`/${f.path}`) || (mention.includes('/') && f.path.endsWith(`/${mention}`)))
    const byName = hits.length ? hits : files.filter((f) => !mention.includes('/') && f.path.split('/').pop() === mention)
    if (byName.length > 0 && byName.length <= 3) for (const f of byName) if (!out.includes(f.id)) out.push(f.id)
  }
  return out
}

/** A word and its plural ("task", "tasks"), so a file named after a collection matches the word. */
function withPlural(word) {
  return word.length < 3 || word.endsWith('s') ? [word] : [word, `${word}s`]
}

/** Multipliers for files under a folder (or with a file name) the query names, when that name is rare. */
function folderBoosts(files, terms) {
  const want = new Set(terms)
  // File names also match the plural ("task" finds tasks.rs). Folders match only as written, so "test"
  // in a request doesn't lift a whole tests/ folder.
  const wantFile = new Set(terms.flatMap(withPlural))
  const count = new Map()
  const parts = new Map()
  for (const f of files) {
    const segs = f.path.toLowerCase().split('/')
    const stem = segs[segs.length - 1].replace(/\.[^.]+$/, '')
    const named = [...segs.slice(0, -1).filter((x) => want.has(x)), ...(wantFile.has(stem) ? [stem] : [])]
    const names = new Set(named.filter((x) => !GENERIC_FOLDERS.has(x)))
    parts.set(f.id, names)
    for (const n of names) count.set(n, (count.get(n) ?? 0) + 1)
  }
  const boosts = new Map()
  for (const [id, names] of parts) {
    const rare = [...names].filter((n) => count.get(n) <= Math.max(1, FOLDER_MAX_SHARE * files.length))
    if (rare.length) boosts.set(id, 1 + FOLDER_BOOST * Math.min(2, rare.length))
  }
  return boosts
}

function rrf(list, weight, scores, why, label) {
  list.forEach((id, i) => {
    scores.set(id, (scores.get(id) ?? 0) + weight / (RRF_K + i + 1))
    if (!why.has(id)) why.set(id, new Set())
    why.get(id).add(label)
  })
}

/**
 * Searches the index. Returns ranked files, each with its best matching symbols.
 * `seedFiles` (paths the agent is working on) get a small boost.
 */
export function search(db, query, { limit = 10, symbolsPerFile = 4, seedFiles = [] } = {}) {
  const c = candidates(db, query)
  const symScore = new Map()
  const symWhy = new Map()
  rrf(c.lexical, WEIGHT.lexical, symScore, symWhy, 'text')
  rrf(c.exact, WEIGHT.exact, symScore, symWhy, 'name')
  rrf(c.sections, WEIGHT.lexical, symScore, symWhy, 'text')

  const fileRrf = new Map()
  c.files.forEach((id, i) => fileRrf.set(id, WEIGHT.file / (RRF_K + i + 1)))
  c.history.forEach((id, i) => fileRrf.set(id, (fileRrf.get(id) ?? 0) + WEIGHT.history / (RRF_K + i + 1)))
  const allFiles = db.prepare('SELECT id, path FROM files').all()
  const mentioned = mentionedFiles(allFiles, query)
  mentioned.forEach((id, i) => fileRrf.set(id, (fileRrf.get(id) ?? 0) + MENTION_WEIGHT / (RRF_K + i + 1)))
  const folders = folderBoosts(allFiles, c.terms)

  const symIds = [...symScore.keys()]
  const symbols = symIds.length
    ? db
        .prepare(`SELECT s.id, s.file_id, s.name, s.kind, s.start_line, s.end_line, s.signature, s.is_test FROM symbols s WHERE s.id IN (${symIds.map(() => '?').join(',')})`)
        .all(...symIds)
    : []

  const fileIds = [...new Set([...symbols.map((s) => s.file_id), ...fileRrf.keys()])]
  const fileRows = fileIds.length
    ? db.prepare(`SELECT id, path, lines, churn, rank FROM files WHERE id IN (${fileIds.map(() => '?').join(',')})`).all(...fileIds)
    : []
  const fileInfo = new Map(fileRows.map((f) => [f.id, f]))
  const seeds = new Set(seedFiles)

  const wantsTests = /\btests?\b|\bspec\b/i.test(taskText(query))
  const byFile = new Map()
  for (const s of symbols) {
    if (!byFile.has(s.file_id)) byFile.set(s.file_id, [])
    const penalty = s.is_test && !wantsTests ? TEST_SYMBOL_PENALTY : 1
    byFile.get(s.file_id).push({ ...s, score: symScore.get(s.id) * penalty, why: [...symWhy.get(s.id)] })
  }

  const ranked = fileIds.map((id) => {
    const f = fileInfo.get(id)
    const syms = (byFile.get(id) ?? []).sort((a, b) => b.score - a.score)
    // Document sections pick what to show of a document, not where it ranks: a document competes on
    // its file-level match, so docs never push code out of the results.
    const code = syms.filter((s) => s.kind !== 'section')
    const symPart = code.length ? code[0].score + 0.3 * code.slice(1, 4).reduce((a, s) => a + s.score, 0) : 0
    let score = symPart + (fileRrf.get(id) ?? 0)
    score *= 1 + RANK_PRIOR * f.rank
    score *= 1 + CHURN_PRIOR * Math.log1p(f.churn)
    if (seeds.has(f.path)) score *= SEED_BOOST
    if (!wantsTests && TEST_PATH.test(f.path)) score *= TEST_PENALTY
    if (!wantsTests && NON_SOURCE.test(f.path)) score *= NON_SOURCE_PENALTY
    score *= folders.get(id) ?? 1
    const why = new Set(syms.flatMap((s) => s.why))
    if (fileRrf.has(id)) why.add('file')
    if (mentioned.includes(id)) why.add('path')
    if (folders.has(id)) why.add('folder')
    return { path: f.path, lines: f.lines, churn: f.churn, rank: f.rank, score, why: [...why], symbols: syms.slice(0, symbolsPerFile) }
  })
  ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  return { query, terms: c.terms, asked: c.asked, aliasOf: c.aliasOf, identifiers: c.ids, files: ranked.slice(0, limit) }
}

/**
 * How much to trust a search result. `weak` when few of the request's words occur in the index at
 * all, or when the best file shares no specific word with it (only words found all over the code),
 * and no name or path from the request hit it. Then the list is a guess, and an agent should hear
 * that rather than get a tidy list that looks sure. Requests written in the code's own words can
 * still be ranked wrong without looking weak: this catches requests the index has no words for.
 */
export function matchStrength(db, result) {
  const terms = result.asked ?? result.terms
  const aliasOf = result.aliasOf ?? new Map()
  const none = { coverage: 0, topTerms: 0, topSpecific: 0, missing: terms }
  if (!result.files.length) return { ...none, weak: true, reason: 'nothing matched' }
  const top = result.files[0]
  const byName = top.why.includes('name') || top.why.includes('path')
  const fileCount = db.prepare('SELECT COUNT(*) AS n FROM files').get().n || 1
  const dfStmt = db.prepare('SELECT COUNT(*) AS n FROM file_fts WHERE file_fts MATCH ?')
  const df = (t) => {
    try {
      return dfStmt.get(`"${t}"`).n
    } catch {
      return 0
    }
  }
  const known = (t) => df(t) > 0
  const missing = terms.filter((t) => !known(t) && !(aliasOf.get(t) ?? []).some(known))
  const coverage = terms.length ? (terms.length - missing.length) / terms.length : 1
  const topId = db.prepare('SELECT id FROM files WHERE path = ?').get(top.path)?.id
  const inTopStmt = db.prepare('SELECT 1 FROM file_fts WHERE file_fts MATCH ? AND rowid = ?')
  const inTop = (t) => {
    try {
      return Boolean(inTopStmt.get(`"${t}"`, topId))
    } catch {
      return false
    }
  }
  const matched = result.terms.filter(inTop)
  const specific = Math.max(SPECIFIC_MIN_FILES, SPECIFIC_SHARE * fileCount)
  const topSpecific = matched.filter((t) => df(t) <= specific).length
  const base = { coverage, topTerms: matched.length, topSpecific, missing, byName }
  if (byName) return { ...base, weak: false, reason: 'a name or path in the request' }
  if (!terms.length) return { ...base, weak: false, reason: 'no words to check' }
  if (coverage < WEAK_COVERAGE) return { ...base, weak: true, reason: `only ${terms.length - missing.length} of ${terms.length} words occur in the code` }
  if (!topSpecific) return { ...base, weak: true, reason: 'the best file shares only common words with the request' }
  return { ...base, weak: false, reason: `the best file matches ${matched.length} of the request's words` }
}

/** Compact text for an agent: one line per file, indented lines per symbol. */
export function formatResults(result) {
  if (!result.files.length) return `No matches for "${result.query}".`
  const out = []
  for (const f of result.files) {
    out.push(`${f.path}  (${f.lines} lines${f.churn ? `, ${f.churn} commits` : ''})`)
    for (const s of f.symbols) out.push(`  L${s.start_line}-${s.end_line}  ${s.signature}`)
  }
  return out.join('\n')
}
