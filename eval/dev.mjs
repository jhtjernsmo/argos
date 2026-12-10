#!/usr/bin/env node
// Fast Argos-only loop for ranking work: keeps worktrees and indexes between runs, skips the baselines.
//
//   node eval/dev.mjs [--split dev|holdout] [--per-repo 10] [--only psf/requests] [--reindex] [--show]
//
// dev = the instances in eval/results (first 10 per repo); holdout = the next 10 per repo. Tune on dev,
// check on holdout once at the end.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { buildContext } from '../src/index/context.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { search } from '../src/index/search.mjs'
import { BASE, BUDGETS, coverage, ensureClone, goldFromPatch, loadRows, mapPaths, rankMetrics, sample, shownSpans } from './run.mjs'

const { values } = parseArgs({
  options: {
    split: { type: 'string', default: 'dev' },
    'per-repo': { type: 'string', default: '10' },
    only: { type: 'string' },
    reindex: { type: 'boolean', default: false },
    show: { type: 'boolean', default: false },
  },
})
const perRepo = Number(values['per-repo'])
const rows = sample(await loadRows(), perRepo, values.only?.split(','), values.split === 'holdout' ? 10 : 0)
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const pct = (x) => `${Math.round(x * 100)}%`.padStart(4)

function persistentCheckout(clone, id, commit) {
  const wt = path.join(BASE, 'dev-worktrees', id)
  if (!existsSync(wt)) {
    mkdirSync(path.dirname(wt), { recursive: true })
    execFileSync('git', ['-C', clone, 'worktree', 'add', '--quiet', '--detach', wt, commit], { stdio: 'ignore' })
  }
  return wt
}

const results = []
for (const row of rows) {
  const gold = goldFromPatch(row.patch)
  const goldFiles = new Set(gold.keys())
  const wt = persistentCheckout(ensureClone(row.repo), row.instance_id, row.base_commit)
  const dbFile = path.join(BASE, 'dev-dbs', `${row.instance_id}.db`)
  mkdirSync(path.dirname(dbFile), { recursive: true })
  if (values.reindex) for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) rmSync(f, { force: true })
  const index = openRepoIndex(wt, { file: dbFile })
  await index.refresh({ force: true })
  const q = row.problem_statement
  const ranked = search(index.db, q, { limit: 20 }).files.map((f) => f.path)
  const r = { id: row.instance_id, rank: rankMetrics(ranked, goldFiles), budget: {} }
  for (const b of BUDGETS) {
    const ctx = buildContext(index.db, wt, q, { budget: b })
    const inSpans = new Set(ctx.spans.map((s) => s.path))
    const inMap = new Set(mapPaths(ctx.text))
    r.budget[b] = {
      coverage: coverage(shownSpans(ctx.spans), gold),
      inSpans: [...goldFiles].every((g) => inSpans.has(g)) ? 1 : 0,
      inContext: [...goldFiles].every((g) => inSpans.has(g) || inMap.has(g)) ? 1 : 0,
      tokens: ctx.tokens,
    }
  }
  if (values.show) {
    const c = r.budget[4000]
    console.log(`${row.instance_id.padEnd(28)} mrr ${r.rank.mrr.toFixed(2)} cov4k ${pct(c.coverage)} gold ${[...goldFiles].join(',')} | top ${ranked.slice(0, 3).join(', ')}`)
  }
  index.close()
  results.push(r)
}

const m = (k) => mean(results.map((r) => r.rank[k]))
console.log(`\n${values.split}: n=${results.length}  Acc@1 ${pct(m('acc1'))}  Acc@5 ${pct(m('acc5'))}  R@10 ${pct(m('recall10'))}  MRR ${m('mrr').toFixed(3)}`)
for (const b of BUDGETS) {
  const xs = results.map((r) => r.budget[b])
  console.log(`  ${String(b).padStart(4)} tok: coverage ${pct(mean(xs.map((x) => x.coverage)))}  gold files as code ${pct(mean(xs.map((x) => x.inSpans)))}  in context ${pct(mean(xs.map((x) => x.inContext)))}  tokens ${Math.round(mean(xs.map((x) => x.tokens)))}`)
}
