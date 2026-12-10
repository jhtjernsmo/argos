#!/usr/bin/env node
// Stage-1 retrieval eval: does Argos find the code an issue needs, better and cheaper than grep-style
// baselines? No LLM calls. See eval/README.md for the method and caveats.
//
//   node eval/run.mjs [--per-repo 10] [--split dev|holdout] [--only psf/requests,pallets/flask] [--out eval/results]
//
// Data (dataset rows, clones, per-instance indexes) is cached in $ARGOS_EVAL_DIR or ~/.cache/argos-eval.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { buildContext, estimateTokens } from '../src/index/context.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { search } from '../src/index/search.mjs'
import { codeIdentifiers, queryTerms, wordsOf } from '../src/index/words.mjs'
import { listRepoFiles, readText } from '../src/repo.mjs'

const DATASET = 'princeton-nlp/SWE-bench_Verified'
const ROWS_URL = (offset) =>
  `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(DATASET)}&config=default&split=test&offset=${offset}&length=100`
const TOTAL_ROWS = 500
const REPOS = ['psf/requests', 'pallets/flask', 'pytest-dev/pytest', 'pylint-dev/pylint', 'sphinx-doc/sphinx', 'astropy/astropy', 'pydata/xarray']
export const BUDGETS = [2000, 4000, 8000]
const TOP_K = 10
const GREP_TERMS = 15 // most specific issue terms sent to rg
const READ_LINES = 2000 // an agent's Read shows at most this many lines of a file

export const BASE = process.env.ARGOS_EVAL_DIR || path.join(homedir(), '.cache', 'argos-eval')
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'], ...opts })
const log = (m) => process.stderr.write(`${m}\n`)
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

// ---------- dataset ----------

export async function loadRows() {
  const dir = path.join(BASE, 'data')
  mkdirSync(dir, { recursive: true })
  const rows = []
  for (let offset = 0; offset < TOTAL_ROWS; offset += 100) {
    const file = path.join(dir, `rows-${offset}.json`)
    if (!existsSync(file)) {
      const res = await fetch(ROWS_URL(offset))
      if (!res.ok) throw new Error(`dataset fetch failed: ${res.status}`)
      writeFileSync(file, await res.text())
    }
    for (const r of JSON.parse(readFileSync(file, 'utf8')).rows) {
      const { instance_id, repo, base_commit, problem_statement, patch } = r.row
      rows.push({ instance_id, repo, base_commit, problem_statement, patch })
    }
  }
  return rows
}

/**
 * Gold lines per file from a unified diff: the pre-image lines a hunk removes, and for pure insertions
 * the lines on both sides of the insertion point (that is where an agent must look).
 */
export function goldFromPatch(patch) {
  const gold = new Map()
  let file = null
  let old = 0
  let lastKind = ' '
  for (const line of patch.split('\n')) {
    if (line.startsWith('--- ')) {
      file = line === '--- /dev/null' ? null : line.slice(4).replace(/^a\//, '')
      continue
    }
    if (line.startsWith('+++ ')) continue
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/)
    if (h) {
      old = Number(h[1])
      lastKind = ' '
      continue
    }
    if (!file || old === 0) continue
    if (!gold.has(file)) gold.set(file, new Set())
    const set = gold.get(file)
    if (line.startsWith('-')) {
      set.add(old)
      old++
    } else if (line.startsWith('+')) {
      if (lastKind !== '+') {
        set.add(Math.max(1, old - 1))
        set.add(old)
      }
    } else if (line.startsWith(' ') || line === '') {
      old++
    }
    lastKind = line[0] ?? ' '
  }
  for (const [f, s] of gold) if (!s.size) gold.delete(f)
  return gold
}

export function sample(rows, perRepo, only, skip = 0) {
  const repos = only ?? REPOS
  return repos.flatMap((repo) =>
    rows
      .filter((r) => r.repo === repo)
      .sort((a, b) => a.instance_id.localeCompare(b.instance_id))
      .slice(skip, skip + perRepo),
  )
}

// ---------- repositories ----------

export function ensureClone(repo) {
  const dir = path.join(BASE, 'repos', repo.replace('/', '__'))
  if (!existsSync(dir)) {
    log(`cloning ${repo} (blobless)`)
    mkdirSync(path.dirname(dir), { recursive: true })
    sh('git', ['clone', '--quiet', '--filter=blob:none', '--no-checkout', `https://github.com/${repo}.git`, dir])
  }
  return dir
}

function checkout(clone, id, commit) {
  const wt = path.join(BASE, 'worktrees', id)
  if (existsSync(wt)) removeWorktree(clone, wt)
  mkdirSync(path.dirname(wt), { recursive: true })
  sh('git', ['-C', clone, 'worktree', 'add', '--quiet', '--detach', wt, commit])
  return wt
}

export function removeWorktree(clone, wt) {
  try {
    sh('git', ['-C', clone, 'worktree', 'remove', '--force', wt])
  } catch {
    rmSync(wt, { recursive: true, force: true })
    sh('git', ['-C', clone, 'worktree', 'prune'])
  }
}

// ---------- baselines ----------

/** Whole-file BM25 over identifier words and path words; independent of Argos' symbol ranking. */
function bm25Baseline(files, texts, query) {
  const db = new DatabaseSync(':memory:')
  db.exec("CREATE VIRTUAL TABLE f USING fts5(path, body, tokenize = 'unicode61')")
  const ins = db.prepare('INSERT INTO f (rowid, path, body) VALUES (?, ?, ?)')
  db.exec('BEGIN')
  files.forEach((p, i) => ins.run(i, wordsOf(p).join(' '), wordsOf(texts.get(p) ?? '', 20000).join(' ')))
  db.exec('COMMIT')
  const terms = queryTerms(query)
  if (!terms.length) return []
  const ranked = db
    .prepare(`SELECT rowid FROM f WHERE f MATCH ? ORDER BY bm25(f, 2, 1) LIMIT 200`)
    .all(terms.map((t) => `"${t}"`).join(' OR '))
    .map((r) => files[r.rowid])
  db.close()
  return ranked
}

/** What an agent does with Grep: search the issue's most specific terms, rank files by idf-weighted hits. */
function grepBaseline(root, fileCount, query) {
  const ids = codeIdentifiers(query)
  const words = queryTerms(query).filter((w) => w.length >= 4)
  const terms = [...ids.map((t) => ({ t, exact: true })), ...words.map((t) => ({ t, exact: false }))]
  const seen = new Set()
  const counts = []
  for (const { t, exact } of terms) {
    const key = exact ? t : t.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    let out = ''
    try {
      out = sh('rg', ['-c', '--no-messages', '-F', '-w', ...(exact ? [] : ['-i']), '--', t], { cwd: root })
    } catch (err) {
      out = err.stdout ?? '' // rg exits 1 when nothing matches
    }
    const hits = new Map()
    for (const line of out.split('\n')) {
      const m = line.match(/^(.*):(\d+)$/)
      if (m) hits.set(m[1].replace(/^\.\//, ''), Number(m[2]))
    }
    if (hits.size) counts.push({ t, hits, idf: Math.log(1 + fileCount / hits.size) })
  }
  const best = counts.sort((a, b) => b.idf - a.idf).slice(0, GREP_TERMS)
  const score = new Map()
  for (const { hits, idf } of best) for (const [f, n] of hits) score.set(f, (score.get(f) ?? 0) + idf * Math.log1p(n))
  return [...score.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f)
}

/** Reads whole files in rank order (an agent's Read, up to READ_LINES lines each) until the budget is spent. */
function readSpans(ranked, texts, budget) {
  const spans = []
  let used = 0
  for (const p of ranked) {
    const text = texts.get(p)
    if (text == null) continue
    const lines = text.split('\n').slice(0, READ_LINES)
    let end = lines.length
    let cost = estimateTokens(lines.join('\n'))
    if (used + cost > budget) {
      // partial read of the last file: as many lines from the top as still fit
      let chars = 0
      const room = (budget - used) * 3.6
      end = 0
      while (end < lines.length && chars + lines[end].length + 1 <= room) chars += lines[end++].length + 1
      cost = budget - used
    }
    if (end > 0) spans.push({ path: p, start: 1, end })
    used += cost
    if (used >= budget) break
  }
  return { spans, tokens: Math.min(used, budget) }
}

// ---------- metrics ----------

export function rankMetrics(ranked, goldFiles) {
  const first = ranked.findIndex((p) => goldFiles.has(p))
  const top = (k) => ranked.slice(0, k)
  return {
    acc1: first === 0 ? 1 : 0,
    acc5: first >= 0 && first < 5 ? 1 : 0,
    recall10: [...goldFiles].every((g) => top(TOP_K).includes(g)) ? 1 : 0,
    mrr: first >= 0 ? 1 / (first + 1) : 0,
  }
}

export function coverage(spans, gold) {
  let total = 0
  let hit = 0
  for (const [file, lines] of gold) {
    const fileSpans = spans.filter((s) => s.path === file)
    for (const l of lines) {
      total++
      if (fileSpans.some((s) => l >= s.start && l <= s.end)) hit++
    }
  }
  return total ? hit / total : 0
}

// Lines the agent actually sees: `shown` ranges when the context reports them, else the head of a cut span.
export const shownSpans = (spans) =>
  spans.flatMap((s) => (s.shown ? s.shown.map(([start, end]) => ({ path: s.path, start, end })) : [{ path: s.path, start: s.start, end: s.cut ? s.start + 11 : s.end }]))
export const mapPaths = (text) => {
  const i = text.indexOf('### Also relevant\n')
  if (i < 0) return []
  return text
    .slice(i)
    .split('\n')
    .map((l) => l.match(/^(\S.*?)  \(\d+ lines\)$/)?.[1])
    .filter(Boolean)
}

// ---------- run ----------

async function evalInstance(row) {
  const gold = goldFromPatch(row.patch)
  const goldFiles = new Set(gold.keys())
  const clone = ensureClone(row.repo)
  const wt = checkout(clone, row.instance_id, row.base_commit)
  const dbFile = path.join(BASE, 'dbs', `${row.instance_id}.db`)
  mkdirSync(path.dirname(dbFile), { recursive: true })
  rmSync(dbFile, { force: true })
  rmSync(`${dbFile}-wal`, { force: true })
  rmSync(`${dbFile}-shm`, { force: true })
  try {
    const index = openRepoIndex(wt, { file: dbFile })
    const t0 = performance.now()
    const stats = await index.refresh({ force: true })
    const indexMs = performance.now() - t0
    const q = row.problem_statement

    const t1 = performance.now()
    const argosRanked = search(index.db, q, { limit: TOP_K * 2 }).files.map((f) => f.path)
    const searchMs = performance.now() - t1

    const files = listRepoFiles(wt)
    const texts = new Map()
    for (const p of files) {
      const t = readText(wt, p)
      if (t !== null) texts.set(p, t)
    }
    const textFiles = [...texts.keys()]
    const t2 = performance.now()
    const bm25Ranked = bm25Baseline(textFiles, texts, q)
    const bm25Ms = performance.now() - t2
    const t3 = performance.now()
    const grepRanked = grepBaseline(wt, textFiles.length, q)
    const grepMs = performance.now() - t3

    const result = {
      id: row.instance_id,
      repo: row.repo,
      files: stats.files,
      symbols: stats.symbols,
      goldFiles: [...goldFiles],
      goldLines: [...gold.values()].reduce((n, s) => n + s.size, 0),
      indexMs,
      ms: { argos: searchMs, bm25: bm25Ms, grep: grepMs },
      rank: { argos: rankMetrics(argosRanked, goldFiles), bm25: rankMetrics(bm25Ranked, goldFiles), grep: rankMetrics(grepRanked, goldFiles) },
      top: { argos: argosRanked.slice(0, 5), bm25: bm25Ranked.slice(0, 5), grep: grepRanked.slice(0, 5) },
      budget: {},
    }
    for (const b of BUDGETS) {
      const t4 = performance.now()
      const ctx = buildContext(index.db, wt, q, { budget: b })
      const ctxMs = performance.now() - t4
      const inSpans = new Set(ctx.spans.map((s) => s.path))
      const inMap = new Set(mapPaths(ctx.text))
      const grepRead = readSpans(grepRanked, texts, b)
      const bm25Read = readSpans(bm25Ranked, texts, b)
      result.budget[b] = {
        argos: {
          coverage: coverage(shownSpans(ctx.spans), gold),
          fileInSpans: [...goldFiles].every((g) => inSpans.has(g)) ? 1 : 0,
          fileInContext: [...goldFiles].every((g) => inSpans.has(g) || inMap.has(g)) ? 1 : 0,
          tokens: ctx.tokens,
          ms: ctxMs,
        },
        grep: { coverage: coverage(grepRead.spans, gold), fileInContext: [...goldFiles].every((g) => grepRead.spans.some((s) => s.path === g)) ? 1 : 0, tokens: grepRead.tokens },
        bm25: { coverage: coverage(bm25Read.spans, gold), fileInContext: [...goldFiles].every((g) => bm25Read.spans.some((s) => s.path === g)) ? 1 : 0, tokens: bm25Read.tokens },
      }
    }
    index.close()
    return result
  } finally {
    removeWorktree(clone, wt)
    rmSync(dbFile, { force: true })
    rmSync(`${dbFile}-wal`, { force: true })
    rmSync(`${dbFile}-shm`, { force: true })
  }
}

function summarize(results) {
  const systems = ['argos', 'bm25', 'grep']
  const group = (rs) => {
    const out = { n: rs.length, rank: {}, budget: {}, indexMs: mean(rs.map((r) => r.indexMs)), files: mean(rs.map((r) => r.files)) }
    for (const s of systems) {
      out.rank[s] = Object.fromEntries(['acc1', 'acc5', 'recall10', 'mrr'].map((m) => [m, mean(rs.map((r) => r.rank[s][m]))]))
      out.rank[s].ms = mean(rs.map((r) => r.ms[s]))
    }
    for (const b of BUDGETS) {
      out.budget[b] = {}
      for (const s of systems) {
        const xs = rs.map((r) => r.budget[b][s])
        out.budget[b][s] = {
          coverage: mean(xs.map((x) => x.coverage)),
          fileInContext: mean(xs.map((x) => x.fileInContext)),
          tokens: mean(xs.map((x) => x.tokens)),
          ...(s === 'argos' ? { fileInSpans: mean(xs.map((x) => x.fileInSpans)), ms: mean(xs.map((x) => x.ms)) } : {}),
        }
      }
    }
    return out
  }
  const byRepo = {}
  for (const repo of [...new Set(results.map((r) => r.repo))]) byRepo[repo] = group(results.filter((r) => r.repo === repo))
  return { overall: group(results), byRepo }
}

const pct = (x) => `${(x * 100).toFixed(0)}%`
const f2 = (x) => x.toFixed(2)

function markdown(summary, results, meta) {
  const o = summary.overall
  const L = []
  L.push(`# Argos retrieval eval, ${meta.date}`, '')
  L.push(`SWE-bench Verified, ${o.n} instances from ${Object.keys(summary.byRepo).length} repositories. Query = issue text only. Argos ${meta.commit}.`, '')
  L.push('## File ranking', '', '| System | Acc@1 | Acc@5 | Recall@10 (all gold files) | MRR | Query ms |', '|---|---|---|---|---|---|')
  for (const s of ['argos', 'bm25', 'grep']) {
    const r = o.rank[s]
    L.push(`| ${s} | ${pct(r.acc1)} | ${pct(r.acc5)} | ${pct(r.recall10)} | ${f2(r.mrr)} | ${r.ms.toFixed(0)} |`)
  }
  L.push('', '## Context within a token budget', '', 'Coverage = share of gold lines (lines the fix changes) that are in the returned text. Argos returns symbol spans; the baselines read whole files in their rank order, like an agent doing Grep then Read.', '')
  L.push('| Budget | System | Gold-line coverage | All gold files in context | Tokens used |', '|---|---|---|---|---|')
  for (const b of BUDGETS) {
    for (const s of ['argos', 'bm25', 'grep']) {
      const x = o.budget[b][s]
      const files = s === 'argos' ? `${pct(x.fileInContext)} (as code: ${pct(x.fileInSpans)})` : pct(x.fileInContext)
      L.push(`| ${b / 1000}k | ${s} | ${pct(x.coverage)} | ${files} | ${x.tokens.toFixed(0)} |`)
    }
  }
  L.push('', '## Per repository (Acc@5 / MRR / coverage@4k)', '', '| Repo | n | files | index s | argos | bm25 | grep |', '|---|---|---|---|---|---|---|')
  for (const [repo, g] of Object.entries(summary.byRepo)) {
    const cell = (s) => `${pct(g.rank[s].acc5)} / ${f2(g.rank[s].mrr)} / ${pct(g.budget[4000][s].coverage)}`
    L.push(`| ${repo} | ${g.n} | ${g.files.toFixed(0)} | ${(g.indexMs / 1000).toFixed(1)} | ${cell('argos')} | ${cell('bm25')} | ${cell('grep')} |`)
  }
  const misses = results.filter((r) => r.rank.argos.acc5 === 0).slice(0, 8)
  if (misses.length) {
    L.push('', '## Argos misses (gold file not in top 5)', '')
    for (const r of misses) {
      L.push(`- **${r.id}**: gold ${r.goldFiles.join(', ')}; argos top 3: ${r.top.argos.slice(0, 3).join(', ') || '(none)'}; grep top 1: ${r.top.grep[0] ?? '(none)'}`)
    }
  }
  return `${L.join('\n')}\n`
}

async function main() {
  const { values } = parseArgs({ options: { 'per-repo': { type: 'string' }, only: { type: 'string' }, out: { type: 'string' }, split: { type: 'string' } } })
  const perRepo = Number(values['per-repo'] ?? 10)
  const only = values.only?.split(',')
  const out = path.resolve(values.out ?? path.join(import.meta.dirname, 'results'))
  const split = values.split ?? 'dev'
  const rows = sample(await loadRows(), perRepo, only, split === 'holdout' ? 10 : 0)
  log(`${rows.length} instances`)
  const results = []
  for (const [i, row] of rows.entries()) {
    try {
      const r = await evalInstance(row)
      results.push(r)
      log(`[${i + 1}/${rows.length}] ${row.instance_id}: argos mrr ${f2(r.rank.argos.mrr)}, bm25 ${f2(r.rank.bm25.mrr)}, grep ${f2(r.rank.grep.mrr)}; index ${(r.indexMs / 1000).toFixed(1)} s`)
    } catch (err) {
      log(`[${i + 1}/${rows.length}] ${row.instance_id}: FAILED ${err.message}`)
    }
  }
  const commit = sh('git', ['-C', path.join(import.meta.dirname, '..'), 'rev-parse', '--short', 'HEAD']).trim()
  const date = `${new Date().toISOString().slice(0, 10)}${split === 'dev' ? '' : `-${split}`}`
  const summary = summarize(results)
  mkdirSync(out, { recursive: true })
  const meta = { date, commit, dataset: DATASET, perRepo, budgets: BUDGETS }
  writeFileSync(path.join(out, `${date}.json`), `${JSON.stringify({ meta, summary, results }, null, 1)}\n`)
  writeFileSync(path.join(out, `${date}.md`), markdown(summary, results, meta))
  process.stdout.write(markdown(summary, results, meta))
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) {
  main().catch((err) => {
    log(`eval: ${err.stack}`)
    process.exit(1)
  })
}
