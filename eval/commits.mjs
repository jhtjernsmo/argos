// Agent-eval tasks from a local repository's own history, for code no model has seen in training:
// the task is a commit's message, the repository state is its parent, and the gold files are the
// source files the commit changed that existed before it. The repository is cloned into the eval cache first, so its own
// .git is never touched.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { DOCS, languageFor } from '../src/index/languages.mjs'
import { BASE } from './run.mjs'

const KINDS = /^(feat|fix|perf|refactor)(\(.+\))?!?:/i
const MAX_GOLD_FILES = 5
const MIN_SUBJECT = 25
const SKIP_EARLY = 15 // the first commits of a project are scaffolding, not tasks
const TEST_PATH = /(^|\/)(tests?|__tests__|spec)(\/|$)|[._-](test|spec)\.\w+$|^test_/

const git = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 })

export function localClone(repoPath) {
  const name = path.basename(path.resolve(repoPath))
  const dir = path.join(BASE, 'local-repos', name)
  if (!existsSync(dir)) {
    mkdirSync(path.dirname(dir), { recursive: true })
    execFileSync('git', ['clone', '--quiet', '--no-checkout', path.resolve(repoPath), dir])
  } else {
    execFileSync('git', ['-C', dir, 'fetch', '--quiet', 'origin'])
  }
  return dir
}

const isSource = (p) => languageFor(p) && languageFor(p) !== DOCS && !TEST_PATH.test(p)

/** Up to `n` tasks spread evenly over the history of `repoPath`. */
export function commitTasks(repoPath, n) {
  const clone = localClone(repoPath)
  const name = path.basename(path.resolve(repoPath))
  const log = git(clone, ['log', 'origin/HEAD', '--no-merges', '--reverse', '--format=%H%x00%P%x00%B%x01'])
  const candidates = []
  for (const entry of log.split('\x01').slice(SKIP_EARLY)) {
    const [hash, parents, message] = entry.trim().split('\x00')
    if (!hash || !parents || parents.includes(' ') || !message) continue
    const subject = message.split('\n')[0]
    if (!KINDS.test(subject) || subject.length < MIN_SUBJECT) continue
    const changed = git(clone, ['diff', '--name-only', parents, hash]).split('\n').filter(Boolean)
    // only files that exist before the commit: a file the commit creates cannot be found
    const before = new Set(git(clone, ['ls-tree', '-r', '--name-only', parents]).split('\n'))
    const gold = changed.filter((p) => isSource(p) && before.has(p))
    if (!gold.length || gold.length > MAX_GOLD_FILES) continue
    // a message that names a changed file gives the answer away
    if (gold.some((p) => message.includes(path.basename(p)))) continue
    candidates.push({ hash, parent: parents, message: message.trim(), gold })
  }
  const step = candidates.length / Math.max(1, n)
  const picked = step <= 1 ? candidates : Array.from({ length: n }, (_, i) => candidates[Math.floor(i * step)])
  return picked.map((c) => ({
    instance_id: `${name}@${c.hash.slice(0, 8)}`,
    repo: name,
    clone,
    base_commit: c.parent,
    problem_statement: c.message,
    goldFiles: c.gold,
  }))
}
