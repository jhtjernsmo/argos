// Builds and incrementally updates the index for a repository.

import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import path from 'node:path'
import { headCommit, listRepoFiles, readChurn, readHistory, readText } from '../repo.mjs'
import { storeAliases } from './aliases.mjs'
import { languageFor } from './languages.mjs'
import { enclosingSymbol, parseSource } from './parse.mjs'
import { getMeta, setMeta, transaction } from './store.mjs'
import { splitIdentifier, wordsOf } from './words.mjs'

const BODY_CHARS = 4000
const FILE_BODY_CHARS = 6000
const SYMBOL_WORDS = 300
const FILE_WORDS = 2000
const BATCH = 200
const GENERIC_NAME_FILES = 25 // a name defined in more files than this says little about who depends on whom
const MIN_REF_NAME = 3
const DAMPING = 0.85
const RANK_ITERATIONS = 30

export const TEST_PATH = /(^|\/)(tests?|__tests__|spec|e2e)(\/|$)|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|\/)test_[^/]*\.py$/i
const TEST_NAME = /^(test_?|it_|should_)|_test$|Test$|^Test[A-Z]/
const TEST_ATTR = /#\[(cfg\()?test\)?\]|@Test\b|\[(Test|Fact|Theory)\]/

/** Test code: inside a test module, named like a test, or marked with a test attribute on the lines above. */
export function isTestSymbol(sym, parentIsTest, lines) {
  if (parentIsTest) return true
  if (sym.kind === 'module' && /^tests?$/.test(sym.name)) return true
  if (TEST_NAME.test(sym.name)) return true
  const above = lines.slice(Math.max(0, sym.start - 3), sym.start).join('\n')
  return TEST_ATTR.test(above)
}

const sha1 = (s) => createHash('sha1').update(s).digest('hex')
const pathWords = (p) => p.split('/').flatMap(splitIdentifier).join(' ')

function lineSlice(lines, start, end, max) {
  const text = lines.slice(start - 1, end).join('\n')
  return text.length > max ? text.slice(0, max) : text
}

function statements(db) {
  return {
    fileByPath: db.prepare('SELECT id, hash, mtime, size, churn FROM files WHERE path = ?'),
    insertFile: db.prepare('INSERT INTO files (path, hash, lang, lines, churn, mtime, size) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    updateStat: db.prepare('UPDATE files SET mtime = ?, size = ? WHERE id = ?'),
    deleteFile: db.prepare('DELETE FROM files WHERE id = ?'),
    deleteSymbolFts: db.prepare('DELETE FROM symbol_fts WHERE rowid IN (SELECT id FROM symbols WHERE file_id = ?)'),
    deleteSectionFts: db.prepare('DELETE FROM section_fts WHERE rowid IN (SELECT id FROM symbols WHERE file_id = ?)'),
    deleteFileFts: db.prepare('DELETE FROM file_fts WHERE rowid = ?'),
    insertSymbol: db.prepare('INSERT INTO symbols (file_id, parent_id, name, kind, start_line, end_line, signature, is_test) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    insertSymbolFts: db.prepare('INSERT INTO symbol_fts (rowid, name, words, path, signature, body) VALUES (?, ?, ?, ?, ?, ?)'),
    insertSectionFts: db.prepare('INSERT INTO section_fts (rowid, name, words, path, signature, body) VALUES (?, ?, ?, ?, ?, ?)'),
    insertFileFts: db.prepare('INSERT INTO file_fts (rowid, path, words, body) VALUES (?, ?, ?, ?)'),
    insertRef: db.prepare('INSERT INTO refs (file_id, symbol_id, name, line) VALUES (?, ?, ?, ?)'),
    insertImport: db.prepare('INSERT INTO imports (file_id, target) VALUES (?, ?)'),
  }
}

function removeFile(st, id) {
  st.deleteSymbolFts.run(id)
  st.deleteSectionFts.run(id)
  st.deleteFileFts.run(id)
  st.deleteFile.run(id) // symbols, refs and imports go with it (ON DELETE CASCADE)
}

function storeFile(st, entry) {
  const { path: rel, text, hash, lang, churn, parsed, mtime, size } = entry
  const lines = text.split('\n')
  const fileId = Number(st.insertFile.run(rel, hash, lang, lines.length, churn, mtime, size).lastInsertRowid)
  const pw = pathWords(rel)
  st.insertFileFts.run(fileId, pw, wordsOf(text, FILE_WORDS).join(' '), text.slice(0, FILE_BODY_CHARS))
  const ids = []
  const testFlags = []
  const testFile = TEST_PATH.test(rel)
  for (const s of parsed.symbols) {
    const parentId = s.parent >= 0 ? ids[s.parent] : null
    const test = testFile || isTestSymbol(s, s.parent >= 0 ? testFlags[s.parent] : false, lines)
    testFlags.push(test)
    const id = Number(st.insertSymbol.run(fileId, parentId, s.name, s.kind, s.start, s.end, s.signature, test ? 1 : 0).lastInsertRowid)
    ids.push(id)
    const body = lineSlice(lines, s.start, s.end, BODY_CHARS)
    const words = [...new Set([...splitIdentifier(s.name), ...wordsOf(body, SYMBOL_WORDS)])].join(' ')
    const fts = s.kind === 'section' ? st.insertSectionFts : st.insertSymbolFts
    fts.run(id, s.name, words, pw, s.signature, body)
  }
  for (const r of parsed.refs) {
    if (r.name.length < 2) continue
    const owner = enclosingSymbol(parsed.symbols, r.byte)
    st.insertRef.run(fileId, owner >= 0 ? ids[owner] : null, r.name, r.line)
  }
  for (const target of parsed.imports) st.insertImport.run(fileId, target)
}

/**
 * File importance: PageRank over "file A refers to a name defined in file B".
 * Names defined in many files (toString, new, get) are ignored, since they say little.
 */
export function computeRanks(db) {
  const files = db.prepare('SELECT id FROM files').all().map((r) => r.id)
  if (!files.length) return
  const index = new Map(files.map((id, i) => [id, i]))
  const definers = new Map()
  for (const { name, file_id } of db.prepare("SELECT DISTINCT name, file_id FROM symbols WHERE kind != 'section'").all()) {
    if (name.length < MIN_REF_NAME) continue
    if (!definers.has(name)) definers.set(name, [])
    definers.get(name).push(file_id)
  }
  const out = files.map(() => new Map())
  for (const { file_id, name, n } of db.prepare('SELECT file_id, name, COUNT(*) AS n FROM refs GROUP BY file_id, name').all()) {
    const targets = definers.get(name)
    if (!targets || targets.length > GENERIC_NAME_FILES) continue
    const from = index.get(file_id)
    const w = Math.sqrt(n) / targets.length
    for (const t of targets) {
      if (t === file_id) continue
      const to = index.get(t)
      out[from].set(to, (out[from].get(to) ?? 0) + w)
    }
  }
  const n = files.length
  let rank = new Float64Array(n).fill(1 / n)
  const totals = out.map((m) => [...m.values()].reduce((a, b) => a + b, 0))
  for (let it = 0; it < RANK_ITERATIONS; it++) {
    const next = new Float64Array(n).fill((1 - DAMPING) / n)
    let dangling = 0
    for (let i = 0; i < n; i++) {
      if (!totals[i]) {
        dangling += rank[i]
        continue
      }
      for (const [j, w] of out[i]) next[j] += (DAMPING * rank[i] * w) / totals[i]
    }
    for (let i = 0; i < n; i++) next[i] += (DAMPING * dangling) / n
    rank = next
  }
  const max = Math.max(...rank)
  const update = db.prepare('UPDATE files SET rank = ? WHERE id = ?')
  transaction(db, () => files.forEach((id, i) => update.run(rank[i] / max, id)))
}

/**
 * Brings the index for `root` up to date. Only files whose content changed are parsed again.
 * Returns counts for reporting.
 */
/** Replaces the commit-message text per file (history_fts) with the log as of HEAD. */
function storeHistory(db, root, present) {
  const history = readHistory(root)
  const insert = db.prepare('INSERT INTO history_fts (path, words) VALUES (?, ?)')
  transaction(db, () => {
    db.exec('DELETE FROM history_fts')
    for (const [rel, subjects] of history) if (present.has(rel)) insert.run(rel, wordsOf(subjects.join(' ')).join(' '))
  })
}

export async function updateIndex(root, db, { onProgress } = {}) {
  const started = Date.now()
  const st = statements(db)
  // Churn only changes with new commits; reading the log on every refresh would be the slowest step.
  const head = headCommit(root)
  const headMoved = head !== getMeta(db, 'head')
  const churn = headMoved ? readChurn(root) : new Map()
  const paths = listRepoFiles(root)
  const present = new Set()
  const stats = { files: 0, parsed: 0, unchanged: 0, skipped: 0, removed: 0 }
  let batch = []

  const flush = () => {
    transaction(db, () => {
      for (const e of batch) {
        if (e.oldId) removeFile(st, e.oldId)
        storeFile(st, e)
      }
    })
    batch = []
  }

  for (const [i, rel] of paths.entries()) {
    let stat = null
    try {
      stat = statSync(path.join(root, rel))
    } catch {
      // vanished between listing and reading
    }
    const old = st.fileByPath.get(rel)
    if (stat && old && old.mtime === stat.mtimeMs && old.size === stat.size) {
      present.add(rel)
      stats.files++
      stats.unchanged++
      continue
    }
    const text = readText(root, rel)
    if (text === null || !text.trim()) {
      stats.skipped++
      continue
    }
    present.add(rel)
    stats.files++
    const hash = sha1(text)
    if (old && old.hash === hash) {
      st.updateStat.run(stat?.mtimeMs ?? 0, stat?.size ?? 0, old.id)
      stats.unchanged++
      continue
    }
    const lang = languageFor(rel)
    const parsed = lang ? await parseSource(lang, text) : { symbols: [], refs: [], imports: [] }
    batch.push({ path: rel, text, hash, lang, churn: headMoved ? (churn.get(rel) ?? 0) : (old?.churn ?? 0), parsed, oldId: old?.id, mtime: stat?.mtimeMs ?? 0, size: stat?.size ?? 0 })
    stats.parsed++
    if (batch.length >= BATCH) flush()
    if (onProgress && i % 500 === 0) onProgress(i, paths.length)
  }
  if (batch.length) flush()

  const stale = db.prepare('SELECT id, path FROM files').all().filter((f) => !present.has(f.path))
  transaction(db, () => stale.forEach((f) => removeFile(st, f.id)))
  stats.removed = stale.length

  if (headMoved) {
    const update = db.prepare('UPDATE files SET churn = ? WHERE path = ?')
    transaction(db, () => paths.forEach((rel) => update.run(churn.get(rel) ?? 0, rel)))
    storeHistory(db, root, present)
    setMeta(db, 'head', head)
  }
  if (stats.parsed || stats.removed) computeRanks(db)
  storeAliases(db, root)
  setMeta(db, 'indexed_at', new Date().toISOString())
  stats.symbols = db.prepare('SELECT COUNT(*) AS n FROM symbols').get().n
  stats.ms = Date.now() - started
  return stats
}
