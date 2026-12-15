#!/usr/bin/env node
// Offline check of the prompt hook: for commit tasks from local repositories, does the brief Argos
// adds to the request name the files the commit changed? No model, no tokens, so it can run on
// hundreds of tasks and guide ranking work between the (expensive, noisy) agent evals.
//
//   node eval/brief.mjs --repos ../my-app,../my-cli [--per-repo 60] [--show]
//   node eval/brief.mjs --tasks eval/tasks/fjord-trial.json --repos ../fjord   (a fixed task set)

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { isSmallTalk } from '../src/hooks.mjs'
import { matchStrength, search } from '../src/index/search.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { commitTasks, localClone } from './commits.mjs'
import { BASE } from './run.mjs'

const BRIEF_FILES = 5 // what the hook shows
const HUB_FILES = 10 // the most central files of a repository, by graph rank
const WRAPPERS = {
  edit: (task) => `Make the change described below in this repository: edit the code, then run the tests that
cover it and fix what breaks. Keep the change focused. When you are done, reply with one line saying what you changed.

Task:
${task}`,
  casual: (task) => `${task}\n\nMake sure all tests still pass and keep it small. Run the tests when you're done.`,
}

const { values } = parseArgs({
  options: {
    repos: { type: 'string' },
    'per-repo': { type: 'string', default: '60' },
    show: { type: 'boolean', default: false },
    recent: { type: 'string', default: '0' }, // experiment: files of the last N commits as seeds
    wrap: { type: 'string' }, // edit: the agent eval's edit prompt around the task; casual: a short everyday one
    dump: { type: 'string' },
    tasks: { type: 'string' }, // JSON file of fixed tasks: [{ id, base_commit, prompt, gold }], all from the one repo in --repos
  },
})
if (!values.repos) throw new Error('--repos is required')
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const pct = (x) => `${Math.round(x * 100)}%`.padStart(4)

const rows = []
/** A fixed task set (e.g. a field trial), so later runs score the same prompts on the same snapshot. */
function fileTasks(repoPath, file) {
  const clone = localClone(repoPath)
  const name = path.basename(path.resolve(repoPath))
  return JSON.parse(readFileSync(file, 'utf8')).map((t) => ({
    instance_id: `${name}@${t.id}`,
    repo: name,
    clone,
    base_commit: t.base_commit,
    problem_statement: t.prompt,
    goldFiles: t.gold,
  }))
}

for (const repo of values.repos.split(',')) {
  const tasks = values.tasks ? fileTasks(repo, values.tasks) : commitTasks(repo, Number(values['per-repo']))
  if (!tasks.length) continue
  const wt = path.join(BASE, 'brief-worktrees', tasks[0].repo)
  if (!existsSync(wt)) {
    mkdirSync(path.dirname(wt), { recursive: true })
    execFileSync('git', ['-C', tasks[0].clone, 'worktree', 'add', '--quiet', '--detach', wt, tasks[0].base_commit], { stdio: 'ignore' })
  }
  const index = openRepoIndex(wt, { file: path.join(BASE, 'brief-dbs', `${tasks[0].repo}.db`) })
  const perRepo = []
  for (const t of tasks) {
    execFileSync('git', ['-C', wt, 'checkout', '--quiet', '--detach', '--force', t.base_commit], { stdio: 'ignore' })
    await index.refresh({ force: true })
    const n = Number(values.recent)
    const seedFiles = n ? [...new Set(execFileSync('git', ['-C', wt, 'log', `-${n}`, '--name-only', '--format='], { encoding: 'utf8' }).split('\n').filter(Boolean))] : []
    const query = values.wrap ? WRAPPERS[values.wrap](t.problem_statement) : t.problem_statement
    const result = search(index.db, query, { limit: BRIEF_FILES, seedFiles })
    const files = result.files.map((f) => f.path)
    const strength = matchStrength(index.db, result)
    const weak = strength.weak
    const gold = new Set(t.goldFiles)
    const firstHit = files.findIndex((f) => gold.has(f))
    // Central files the brief spent a slot on although the change didn't touch them.
    const hubs = new Set(index.db.prepare(`SELECT path FROM files ORDER BY rank DESC LIMIT ${HUB_FILES}`).all().map((f) => f.path))
    const r = {
      rr: firstHit < 0 ? 0 : 1 / (firstHit + 1),
      hubs: files.filter((f) => hubs.has(f) && !gold.has(f)).length,
      id: t.instance_id,
      top1: gold.has(files[0]) ? 1 : 0,
      any: files.some((f) => gold.has(f)) ? 1 : 0,
      share: files.filter((f) => gold.has(f)).length / Math.min(gold.size, BRIEF_FILES),
      // A brief with no changed file that still looks sure: the silent miss to avoid.
      confidentMiss: !files.some((f) => gold.has(f)) && !weak ? 1 : 0,
      weak: weak ? 1 : 0,
      // Flagged weak although it named a changed file: the cost of the warning.
      weakHit: files.some((f) => gold.has(f)) && weak ? 1 : 0,
      coverage: strength.coverage,
      topTerms: strength.topTerms ?? null,
      terms: result.terms.length,
      byName: result.files[0]?.why.some((w) => w === 'name' || w === 'path') ?? false,
      // No brief at all: a short message with no specific match (the hook stays quiet).
      skipped: isSmallTalk(query, strength) ? 1 : 0,
    }
    perRepo.push(r)
    if (values.show && !r.any) console.log(`miss ${t.instance_id}: ${t.problem_statement.split('\n')[0].slice(0, 80)}\n  gold ${[...gold].join(', ')}\n  got  ${files.join(', ')}`)
  }
  index.close()
  rows.push({ repo: tasks[0].repo, results: perRepo })
}

// --dump file.json writes every task's result, so two configurations can be compared task by task.
if (values.dump) writeFileSync(values.dump, JSON.stringify(rows.flatMap((r) => r.results), null, 1))
console.log('repo            tasks  first  in brief  gold share   MRR  hub slots  weak  confident miss  weak hit  skipped')
const all = rows.flatMap((r) => r.results)
for (const { repo, results } of [...rows, { repo: 'all', results: all }]) {
  console.log(`${repo.padEnd(16)}${String(results.length).padStart(5)}  ${pct(mean(results.map((r) => r.top1)))}   ${pct(mean(results.map((r) => r.any)))}      ${pct(mean(results.map((r) => r.share)))}    ${mean(results.map((r) => r.rr)).toFixed(2)}  ${mean(results.map((r) => r.hubs)).toFixed(2)}      ${pct(mean(results.map((r) => r.weak)))}  ${pct(mean(results.map((r) => r.confidentMiss)))}            ${pct(mean(results.map((r) => r.weakHit)))}     ${pct(mean(results.map((r) => r.skipped)))}`)
}
