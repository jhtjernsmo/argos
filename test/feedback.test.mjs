// The opt-in feedback log: briefs, what the agent opened and edited after them, and manual marks.

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  briefSuggestions, clearFeedback, feedbackEnabled, feedbackFile, feedbackReport, logBrief, logStop, markRelevant, settleOutcomes, setFeedback, taskType,
} from '../src/feedback.mjs'

const BRIEF = `Argos index: the code most likely relevant to this request (a ranking, not a verdict):
src/cart.ts (120 lines)
  10-30  export function total(cart: Cart): number
  40-55  export function addItem(cart: Cart, item: Item)
src/money.ts (20 lines)
  1-5  export function formatKr(ore: number): string
Read those line ranges directly, or call mcp__argos__context for the code itself.`

const SYMBOLS = { 'src/cart.ts:10': 'total', 'src/cart.ts:40': 'addItem', 'src/money.ts:1': 'formatKr' }
const db = { prepare: () => ({ get: (file, line) => (SYMBOLS[`${file}:${line}`] ? { name: SYMBOLS[`${file}:${line}`] } : undefined) }) }

let dir
let root
let transcript
const saved = process.env.ARGOS_CACHE_DIR

function toolLine(ts, name, file) {
  return JSON.stringify({ type: 'assistant', cwd: root, timestamp: new Date(ts).toISOString(), message: { content: [{ type: 'tool_use', id: `t${ts}`, name, input: { file_path: path.join(root, file) } }] } })
}

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'argos-fb-'))
  root = path.join(dir, 'shop')
  transcript = path.join(dir, 'session.jsonl')
  process.env.ARGOS_CACHE_DIR = path.join(dir, 'cache')
})

after(() => {
  if (saved === undefined) delete process.env.ARGOS_CACHE_DIR
  else process.env.ARGOS_CACHE_DIR = saved
  rmSync(dir, { recursive: true, force: true })
})

describe('feedback log', () => {
  it('reads the suggested files and span lines from both brief formats', () => {
    assert.deepEqual([...briefSuggestions(BRIEF)], [['src/cart.ts', [10, 40]], ['src/money.ts', [1]]])
    assert.deepEqual([...briefSuggestions('### src/a.ts:3-9\ncode\n### src/a.ts:20-25\n')], [['src/a.ts', [3, 20]]])
  })

  it('labels the kind of task without keeping the text', () => {
    assert.equal(taskType('Fix the crash when the cart is empty'), 'fix')
    assert.equal(taskType('Add a discount field to orders'), 'feature')
    assert.equal(taskType('Let users edit the branch name before starting'), 'feature')
    assert.equal(taskType('Where is the VAT computed?'), 'question')
    assert.equal(taskType('Hello there'), 'other')
    assert.equal(taskType('Add dark mode. Then run the tests and fix what breaks.'), 'feature')
  })

  it('logs nothing while off, which is the default', () => {
    assert.equal(feedbackEnabled(), false)
    assert.equal(logBrief(db, { root, payload: { session_id: 's1', prompt: 'fix the cart total' }, brief: BRIEF }), null)
  })

  it('links suggestions, opened and edited files to one task id, and never stores the prompt', async () => {
    setFeedback(true)
    const payload = { session_id: 's1', transcript_path: transcript, prompt: 'fix the cart total secret-words' }
    const first = logBrief(db, { root, payload, brief: BRIEF })
    const t0 = Date.now()
    writeFileSync(transcript, [toolLine(t0 + 5, 'Read', 'src/cart.ts'), toolLine(t0 + 6, 'Edit', 'src/cart.ts'), toolLine(t0 + 7, 'Edit', 'src/tax.ts')].join('\n') + '\n')
    await sleep(30)
    const second = logBrief(db, { root, payload: { ...payload, prompt: 'add a test for addItem' }, brief: BRIEF })
    assert.match(first, /^[0-9a-f]{8}$/)
    assert.notEqual(first, second)

    const log = readFileSync(feedbackFile(), 'utf8')
    assert.ok(!log.includes('secret-words'), 'the prompt is not stored')
    const entries = log.trim().split('\n').map((l) => JSON.parse(l))
    const task = entries.find((e) => e.task === first && e.event === 'task')
    assert.deepEqual(task.suggested, [{ path: 'src/cart.ts', symbols: ['total', 'addItem'] }, { path: 'src/money.ts', symbols: ['formatKr'] }])
    assert.equal(task.type, 'fix')
    const outcome = entries.find((e) => e.task === first && e.event === 'outcome')
    assert.deepEqual(outcome.opened, ['src/cart.ts'])
    assert.deepEqual(outcome.edited, ['src/cart.ts', 'src/tax.ts'])
  })

  it('reports hits and misses, and keeps manual relevance apart from edits', () => {
    const [first] = readFileSync(feedbackFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.event === 'task').map((e) => e.task)
    assert.equal(markRelevant(first, ['src/money.ts'], true), true)
    assert.equal(markRelevant('nope', ['x'], true), false)
    const r = feedbackReport({ now: Date.now() + 31 * 60_000 }) // the second task settles once its session is quiet
    assert.equal(r.tasks, 2)
    assert.equal(r.totals.suggested, 4)
    assert.equal(r.totals.edited, 1)
    assert.equal(r.totals.editedAll, 2)
    assert.equal(r.totals.relevant, 1)
    assert.deepEqual(r.misses, { 'src/tax.ts': 1 })
    assert.match(r.text, /edited files the brief named\s+1 {2}of 2 edited \(50%\)/)
  })

  it('counts files changed through the shell or committed during a task as edited', async () => {
    const { execFileSync } = await import('node:child_process')
    const { mkdirSync } = await import('node:fs')
    const repo = path.join(dir, 'gitrepo')
    mkdirSync(path.join(repo, 'src'), { recursive: true })
    const g = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
    writeFileSync(path.join(repo, 'src/a.ts'), 'a\n')
    writeFileSync(path.join(repo, 'src/b.ts'), 'b\n')
    g('init', '-q')
    g('add', '.')
    g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
    const shellLog = path.join(dir, 'shell.jsonl')
    writeFileSync(shellLog, '')
    setFeedback(true)
    const payload = { session_id: 's2', transcript_path: shellLog, prompt: 'rename the cart total' }
    const first = logBrief(db, { root: repo, payload, brief: BRIEF })
    writeFileSync(path.join(repo, 'src/a.ts'), 'a changed by sed\n') // never shows up as an Edit
    writeFileSync(path.join(repo, 'src/b.ts'), 'b2\n')
    g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'wip', 'src/b.ts') // b is committed, a stays uncommitted
    await sleep(20)
    logBrief(db, { root: repo, payload, brief: BRIEF })
    const outcome = readFileSync(feedbackFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.event === 'outcome' && e.task === first)
    assert.deepEqual(outcome.edited.sort(), ['src/a.ts', 'src/b.ts'])
    const task = readFileSync(feedbackFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.task === first)
    assert.ok(!JSON.stringify(task).includes('changed by sed'), 'no file contents are stored')
  })

  it('settles a one-request session at its stop, from the tree the agent left, not the tree later on', async () => {
    const { execFileSync } = await import('node:child_process')
    const { mkdirSync } = await import('node:fs')
    const repo = path.join(dir, 'stoprepo')
    mkdirSync(path.join(repo, 'src'), { recursive: true })
    const g = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
    for (const f of ['a', 'b', 'c']) writeFileSync(path.join(repo, `src/${f}.ts`), `${f}\n`)
    g('init', '-q')
    g('add', '.')
    g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
    const log = path.join(dir, 'stop.jsonl')
    writeFileSync(log, '')
    setFeedback(true)
    const payload = { session_id: 's3', transcript_path: log, prompt: 'fix the cart total' }
    const task = logBrief(db, { root: repo, payload, brief: BRIEF })
    writeFileSync(path.join(repo, 'src/a.ts'), 'a fixed through the shell\n')
    await sleep(5)
    assert.equal(logStop({ root: repo, payload: { ...payload, hook_event_name: 'Stop' } }), true)
    // later, other work on another branch: it must not leak into this task's outcome
    g('checkout', '-q', '-b', 'other')
    g('checkout', '-q', '--', 'src/a.ts')
    writeFileSync(path.join(repo, 'src/c.ts'), 'c changed by someone else\n')
    settleOutcomes({ now: Date.now() + 60 * 60_000 })
    const outcome = readFileSync(feedbackFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.event === 'outcome' && e.task === task)
    assert.deepEqual(outcome.edited, ['src/a.ts'])
    assert.equal(outcome.partial, undefined)
  })

  it('redoes the outcome when the agent goes on after a stop, and the report counts the task once', async () => {
    const { execFileSync } = await import('node:child_process')
    const { mkdirSync } = await import('node:fs')
    const repo = path.join(dir, 'tworepo')
    mkdirSync(path.join(repo, 'src'), { recursive: true })
    const g = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' })
    for (const f of ['a', 'b']) writeFileSync(path.join(repo, `src/${f}.ts`), `${f}\n`)
    g('init', '-q')
    g('add', '.')
    g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
    const log = path.join(dir, 'two.jsonl')
    writeFileSync(log, '')
    setFeedback(true)
    const payload = { session_id: 's5', transcript_path: log, prompt: 'fix the cart total' }
    const task = logBrief(db, { root: repo, payload, brief: BRIEF })
    writeFileSync(path.join(repo, 'src/a.ts'), 'a fixed\n')
    await sleep(5)
    logStop({ root: repo, payload })
    writeFileSync(path.join(repo, 'src/b.ts'), 'b reformatted after a blocking Stop hook\n')
    await sleep(5)
    logStop({ root: repo, payload: { ...payload, stop_hook_active: true } })
    const entries = readFileSync(feedbackFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const outcomes = entries.filter((e) => e.event === 'outcome' && e.task === task)
    assert.equal(outcomes.length, 2)
    assert.deepEqual(outcomes.at(-1).edited.sort(), ['src/a.ts', 'src/b.ts'])
    settleOutcomes({ now: Date.now() + 60 * 60_000 }) // nothing newer: no third outcome
    assert.equal(readFileSync(feedbackFile(), 'utf8').split('\n').filter((l) => l.includes('"outcome"') && l.includes(task)).length, 2)
  })

  it('marks a task without a stop as partial instead of reading a tree that may belong to other work', () => {
    setFeedback(true)
    const log = path.join(dir, 'nostop.jsonl')
    writeFileSync(log, '')
    const task = logBrief(db, { root, payload: { session_id: 's4', transcript_path: log, prompt: 'fix the cart total' }, brief: BRIEF })
    settleOutcomes({ now: Date.now() + 31 * 60_000 })
    const outcome = readFileSync(feedbackFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.event === 'outcome' && e.task === task)
    assert.equal(outcome.partial, true)
  })

  it('logs no stop for a session that never got a brief', () => {
    setFeedback(true)
    assert.equal(logStop({ root, payload: { session_id: 'never-briefed', hook_event_name: 'Stop' } }), false)
  })

  it('off keeps the log, clear deletes it', () => {
    setFeedback(false)
    assert.equal(feedbackEnabled(), false)
    assert.ok(readFileSync(feedbackFile(), 'utf8').length > 0)
    assert.ok(clearFeedback() > 0)
    assert.equal(feedbackReport().tasks, 0)
  })
})
