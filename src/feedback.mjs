// An opt-in local log of how the brief does in real use: what Argos suggested for a request, which
// files the agent then opened and edited, and (when someone marks them) which were relevant. Off by
// default. It holds paths, symbol names, task ids and times: never the prompt, code or file
// contents, and nothing leaves the machine.
//
//   task       the prompt hook gave a brief: task id, session, task type, suggested files, and the
//              work tree state (HEAD and a content hash per uncommitted file)
//   outcome    what the agent opened and edited before the next request: opened from the session
//              log, edited from the session log plus the work tree states before and after, so
//              changes made through the shell count too
//   relevant   files someone marked relevant or not relevant for a task, by hand
//
// "off" stops new entries and keeps the log; "clear" deletes it.

import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { indexPath } from './index/store.mjs'
import { taskText } from './index/words.mjs'
import { git } from './repo.mjs'
import { eventsFromLine } from './session.mjs'

const DAY_MS = 86_400_000
const SETTLE_MS = 30 * 60_000 // the last task of a session is final once its log has been quiet this long
const MAX_SYMBOLS = 5
const SHOW_MISSES = 8
const SHOW_TASKS = 8
const OPENED = new Set(['read'])
const EDITED = new Set(['edit', 'write'])
const MAX_DIRTY = 500 // a work tree with more uncommitted files than this is not snapshotted
const MAX_HASHED_BYTES = 2_000_000 // bigger files (build output, media) are compared by size and mtime

const folder = () => path.dirname(indexPath('/ledger'))
export const feedbackFile = () => path.join(folder(), 'feedback.jsonl')
const settingsFile = () => path.join(folder(), 'feedback.json')

/** Whether new tasks are logged. ARGOS_FEEDBACK=0 turns it off whatever the setting says. */
export function feedbackEnabled() {
  if (process.env.ARGOS_FEEDBACK === '0') return false
  try {
    return JSON.parse(readFileSync(settingsFile(), 'utf8')).enabled === true
  } catch {
    return false
  }
}

/** Turns logging on or off. Turning it off keeps what was logged. */
export function setFeedback(enabled) {
  mkdirSync(folder(), { recursive: true })
  writeFileSync(settingsFile(), `${JSON.stringify({ enabled, changed: new Date().toISOString() })}\n`)
}

/** Deletes the log. Returns how many entries it held. */
export function clearFeedback() {
  const n = readEntries().length
  rmSync(feedbackFile(), { force: true })
  return n
}

const TYPES = [
  ['fix', /\b(fix|bug|broken|crash|error|fails?|failing|wrong|regression)\b/i],
  ['test', /\b(tests?|spec|coverage)\b/i],
  ['refactor', /\b(refactor|clean ?up|rename|simplify|extract|move)\b/i],
  ['docs', /\b(docs?|documentation|readme|comment)\b/i],
  ['feature', /\b(add|implement|create|build|support|new|allow|let|make|change|update|edit|improve)\b/i],
  ['question', /^\s*(how|why|what|where|which|when|does|is|can|explain)\b|\?\s*$/i],
]

/** A coarse label for the request, so results can be compared by kind of task. The text itself is not kept. */
export function taskType(prompt) {
  const text = taskText(String(prompt ?? '')) // "fix what breaks" in an instruction is not a fix task
  return TYPES.find(([, re]) => re.test(text))?.[0] ?? 'other'
}

const BRIEF_FILE = /^(\S.*) \(\d+ lines\)$/
const BRIEF_SPAN = /^ {2}(\d+)-\d+ {2}/
const CONTEXT_SPAN = /^### (\S+):(\d+)-\d+$/

/** The files a brief suggested, each with the start lines of the spans it named. */
export function briefSuggestions(text) {
  const files = new Map()
  let current = null
  for (const line of String(text ?? '').split('\n')) {
    const span = CONTEXT_SPAN.exec(line)
    if (span) {
      if (!files.has(span[1])) files.set(span[1], [])
      files.get(span[1]).push(Number(span[2]))
      continue
    }
    const file = BRIEF_FILE.exec(line)
    if (file) {
      current = file[1]
      if (!files.has(current)) files.set(current, [])
      continue
    }
    const at = BRIEF_SPAN.exec(line)
    if (at && current) files.get(current).push(Number(at[1]))
  }
  return files
}

function append(entry) {
  mkdirSync(folder(), { recursive: true })
  appendFileSync(feedbackFile(), `${JSON.stringify(entry)}\n`)
}

function readEntries() {
  if (!existsSync(feedbackFile())) return []
  const out = []
  for (const line of readFileSync(feedbackFile(), 'utf8').split('\n')) {
    if (!line) continue
    try {
      out.push(JSON.parse(line))
    } catch {
      // a torn line from a crash; skip it
    }
  }
  return out
}

/**
 * What the work tree looks like now: HEAD, and a short content hash per uncommitted file. Comparing two
 * of these finds files changed in between, also through the shell (sed, a script), which the session
 * log does not show as edits. Only hashes are kept, never contents. Null when git cannot tell.
 */
export function workTreeState(root) {
  try {
    const head = git(root, ['rev-parse', 'HEAD']).trim()
    const entries = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0').filter(Boolean)
    if (entries.length > MAX_DIRTY) return null
    const files = {}
    for (let i = 0; i < entries.length; i++) {
      const status = entries[i].slice(0, 2)
      const rel = entries[i].slice(3)
      if (status[0] === 'R' || status[0] === 'C') i++ // the next entry is the old name
      try {
        const file = path.join(root, rel)
        const { size, mtimeMs } = statSync(file)
        files[rel] = size > MAX_HASHED_BYTES ? `${size}:${Math.round(mtimeMs)}` : createHash('sha1').update(readFileSync(file)).digest('hex').slice(0, 12)
      } catch {
        files[rel] = 'deleted'
      }
    }
    return { head, files }
  } catch {
    return null
  }
}

/** Files that differ between two work tree states, including files in commits made in between. */
export function changedBetween(root, before, after) {
  if (!before || !after) return []
  const out = new Set()
  for (const p of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
    if (before.files[p] !== after.files[p]) out.add(p)
  }
  if (before.head !== after.head) {
    try {
      for (const p of git(root, ['diff', '--name-only', before.head, after.head]).split('\n')) if (p) out.add(p)
    } catch {
      // history rewritten in between; the uncommitted part still counts
    }
  }
  return [...out]
}

/** Tool events of a Claude Code session log, or null when the log is gone. */
function sessionEvents(transcript, root) {
  if (!transcript || !existsSync(transcript)) return null
  const events = []
  for (const line of readFileSync(transcript, 'utf8').split('\n')) {
    if (!line) continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    for (const e of eventsFromLine(parsed, root)) if (e.kind === 'tool' && e.file) events.push(e)
  }
  return events
}

/** Whether a task is over: a later task in its session exists, or its session log has been quiet a while. */
function isOver(task, next, now) {
  if (next) return true
  try {
    return now - statSync(task.transcript).mtimeMs > SETTLE_MS
  } catch {
    return false // log gone: nothing to settle from
  }
}

/**
 * Writes the outcome of every logged task that has none yet and is over. Opened and edited files come
 * from the session log between the task and the next request. Tasks whose log is gone are skipped.
 */
export function settleOutcomes({ now = Date.now(), session = null } = {}) {
  const entries = readEntries()
  // The latest outcome of a task wins, so a later stop (a Stop hook made the agent go on) can redo it.
  const done = new Map(entries.filter((e) => e.event === 'outcome').map((e) => [e.task, e]))
  const tasks = entries.filter((e) => e.event === 'task')
  const stops = entries.filter((e) => e.event === 'stop')
  const cache = new Map()
  let settled = 0
  for (const t of tasks) {
    if (session && t.session !== session) continue
    const next = tasks.find((x) => x.session === t.session && Date.parse(x.ts) > Date.parse(t.ts))
    // The agent's last stop before the next request: the work tree as it left it. A request can end in
    // more than one stop when a Stop hook makes the agent go on, so the last one counts.
    const stop = stops.filter((s) => s.session === t.session && s.ts >= t.ts && (!next || s.ts < next.ts)).at(-1)
    if (!stop && !isOver(t, next, now)) continue
    const prior = done.get(t.task)
    if (prior && (!stop || (prior.stop && prior.stop >= stop.ts))) continue // nothing newer to settle from
    if (!cache.has(t.transcript)) cache.set(t.transcript, sessionEvents(t.transcript, t.root))
    const events = cache.get(t.transcript)
    if (!events) continue
    const from = Date.parse(t.ts)
    const until = next ? Date.parse(next.ts) : Infinity
    const inTask = events.filter((e) => Date.parse(e.ts) >= from && Date.parse(e.ts) < until)
    const files = (actions) => [...new Set(inTask.filter((e) => actions.has(e.action)).map((e) => e.file))]
    // Without a stop (interrupted, or installed before Stop was hooked) the tree at this moment may
    // belong to other work, so only the session log's own edits count and the outcome is partial.
    const after = stop?.state ?? next?.state ?? null
    const edited = [...new Set([...files(EDITED), ...changedBetween(t.root, t.state, after)])]
    // Changes between the stop and the next request came from outside the agent (a person, another session).
    const outside = Boolean(stop && next && changedBetween(t.root, stop.state, next.state).length)
    append({
      v: 1, event: 'outcome', task: t.task, ts: new Date(now).toISOString(), opened: files(OPENED), edited, ...(stop ? { stop: stop.ts } : {}),
      ...(after ? {} : { partial: true }), ...(outside ? { outside: true } : {}),
    })
    settled++
  }
  return settled
}

/**
 * Logs a brief the prompt hook just gave; `db` names the symbols at the suggested lines. Returns the
 * task id, or null. Never throws: the log must not get in the way of the hook.
 */
export function logBrief(db, { root, payload, brief }) {
  try {
    if (!brief || !feedbackEnabled()) return null
    const symbolAt = db.prepare('SELECT s.name FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path = ? AND s.start_line = ? LIMIT 1')
    const suggested = [...briefSuggestions(brief)].map(([file, starts]) => ({
      path: file,
      symbols: starts.slice(0, MAX_SYMBOLS).map((line) => symbolAt.get(file, line)?.name).filter(Boolean),
    }))
    if (!suggested.length) return null
    const task = randomUUID().slice(0, 8)
    append({
      v: 1, event: 'task', task, ts: new Date().toISOString(), repo: path.basename(root), root,
      session: payload.session_id ?? null, transcript: payload.transcript_path ?? null, type: taskType(payload.prompt), suggested,
      state: workTreeState(root),
    })
    settleOutcomes({ session: payload.session_id }) // this request ends the one before it
    return task
  } catch {
    return null
  }
}

/**
 * Logs the work tree when the agent stops replying, so a task's outcome doesn't depend on what the tree
 * looks like when it is settled (another branch by then, or other work). Never throws.
 */
export function logStop({ root, payload }) {
  try {
    if (!feedbackEnabled() || !payload?.session_id) return false
    const entries = readEntries()
    if (!entries.some((e) => e.event === 'task' && e.session === payload.session_id)) return false // no brief, nothing to settle
    append({ v: 1, event: 'stop', session: payload.session_id, ts: new Date().toISOString(), state: workTreeState(root) })
    settleOutcomes({ session: payload.session_id })
    return true
  } catch {
    return false
  }
}

/** Marks files of a task as relevant (or not). Returns false when there is no such task. */
export function markRelevant(task, files, relevant = true) {
  if (!readEntries().some((e) => e.event === 'task' && e.task === task)) return false
  append({ v: 1, event: 'relevant', task, ts: new Date().toISOString(), files, relevant })
  return true
}

const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '-')
const row = (label, value, note = '') => `  ${label.padEnd(32)} ${String(value).padStart(5)}${note ? `  ${note}` : ''}`

function tally(tasks, outcomes, marks) {
  const n = { suggested: 0, opened: 0, edited: 0, editedAll: 0, marked: 0, relevant: 0 }
  const byType = new Map()
  const misses = new Map()
  for (const t of tasks) {
    const o = outcomes.get(t.task)
    const suggested = new Set(t.suggested.map((s) => s.path))
    const edited = o.edited.filter((f) => suggested.has(f)).length
    n.suggested += suggested.size
    n.opened += o.opened.filter((f) => suggested.has(f)).length
    n.edited += edited
    n.editedAll += o.edited.length
    for (const f of o.edited) if (!suggested.has(f)) misses.set(f, (misses.get(f) ?? 0) + 1)
    for (const [, relevant] of marks.get(t.task) ?? []) {
      n.marked++
      if (relevant) n.relevant++
    }
    const b = byType.get(t.type) ?? { tasks: 0, edited: 0, caught: 0 }
    byType.set(t.type, { tasks: b.tasks + 1, edited: b.edited + o.edited.length, caught: b.caught + edited })
  }
  return { n, byType, misses }
}

/** What the log says about the brief over the last `days` days. */
export function feedbackReport({ days = 30, now = Date.now() } = {}) {
  settleOutcomes({ now })
  const entries = readEntries()
  const since = now - days * DAY_MS
  const outcomes = new Map(entries.filter((e) => e.event === 'outcome').map((e) => [e.task, e]))
  const marks = new Map()
  for (const e of entries.filter((x) => x.event === 'relevant')) {
    if (!marks.has(e.task)) marks.set(e.task, new Map())
    for (const f of e.files) marks.get(e.task).set(f, e.relevant)
  }
  const recent = entries.filter((e) => e.event === 'task' && Date.parse(e.ts) >= since)
  const tasks = recent.filter((t) => outcomes.has(t.task))
  const pending = recent.length - tasks.length
  const { n, byType, misses } = tally(tasks, outcomes, marks)
  const lines = [
    `Argos feedback log: ${feedbackEnabled() ? 'on' : 'off'}  (${feedbackFile()})`,
    `${tasks.length} task${tasks.length === 1 ? '' : 's'} with a brief in the last ${days} days${pending ? `, ${pending} not finished yet` : ''}`,
  ]
  if (tasks.length) {
    lines.push(
      '',
      row('files suggested', n.suggested),
      row('suggested and opened', n.opened, pct(n.opened, n.suggested)),
      row('suggested and edited', n.edited, pct(n.edited, n.suggested)),
      row('edited files the brief named', n.edited, `of ${n.editedAll} edited (${pct(n.edited, n.editedAll)})`),
    )
    if (n.marked) lines.push(row('marked relevant', n.relevant, `of ${n.marked} marked`))
    lines.push('', 'By task type (edited files the brief named):')
    for (const [type, b] of [...byType].sort((x, y) => y[1].tasks - x[1].tasks)) {
      lines.push(`  ${type.padEnd(10)} ${String(b.tasks).padStart(4)} tasks  ${pct(b.caught, b.edited).padStart(4)} of ${b.edited} edited files`)
    }
    if (misses.size) {
      lines.push('', 'Edited but not in the brief (where it missed):')
      for (const [f, c] of [...misses].sort((x, y) => y[1] - x[1]).slice(0, SHOW_MISSES)) lines.push(`  ${f}${c > 1 ? `  (${c} tasks)` : ''}`)
    }
    lines.push('', 'Latest tasks (mark files with: argos feedback relevant <task> <file>...):')
    for (const t of tasks.slice(-SHOW_TASKS).reverse()) {
      const o = outcomes.get(t.task)
      lines.push(`  ${t.task}  ${t.ts.slice(0, 16).replace('T', ' ')}  ${t.repo}  ${t.type}: ${t.suggested.length} suggested, ${o.opened.length} opened, ${o.edited.length} edited`)
    }
  } else if (!feedbackEnabled()) {
    lines.push('', 'Turn it on with: argos feedback on')
  }
  return { tasks: tasks.length, pending, totals: n, byType: Object.fromEntries(byType), misses: Object.fromEntries(misses), text: lines.join('\n') }
}
