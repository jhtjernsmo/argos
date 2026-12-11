#!/usr/bin/env node
// Stage-2 eval: a real agent (Claude Code, headless) localizes the code an issue needs, once with its
// own tools only and once with the Argos MCP server added. Compares tokens, turns and whether the
// answer names the files the reference patch changes.
//
//   node eval/agent.mjs [--split holdout] [--per-repo 2] [--only pydata/xarray] [--model sonnet] [--parallel 2]
//                       [--arms base,argos,argos-hint]
//
// Uses the `claude` CLI as it is logged in on this machine (a subscription counts against its usage
// limits; an API key is billed). User settings, hooks and plugins are left out (--setting-sources
// project) so both arms run the same plain Claude Code.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { AGENT_NOTE } from '../src/init.mjs'
import { commitTasks } from './commits.mjs'
import { BASE, ensureClone, goldFromPatch, loadRows, sample } from './run.mjs'

const ARGOS_BIN = fileURLToPath(new URL('../bin/argos.mjs', import.meta.url))
const RUN_TIMEOUT_MS = 15 * 60_000
const CHARS_PER_TOKEN = 3.6
const ANSWER_FILES = 5
// Bash stays: real sessions grep through Bash too
const BASE_TOOLS = ['Read', 'Grep', 'Glob', 'Bash']
const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit']
const OFFLINE_BLOCKED = ['WebFetch', 'WebSearch', 'Agent', 'Task']
const TEST_TIMEOUT_MS = 15 * 60_000
// arm "argos-hint": the note `argos init` adds to CLAUDE.md; arm "hook": the MCP server plus the hooks
const HINT = AGENT_NOTE
const HOOK_CODE_BUDGET = 1500
let usageLimitHit = false

const { values } = parseArgs({
  options: {
    split: { type: 'string', default: 'holdout' },
    'per-repo': { type: 'string', default: '2' },
    only: { type: 'string' },
    repos: { type: 'string' }, // local repositories: tasks from their own commits instead of SWE-bench
    model: { type: 'string', default: 'sonnet' },
    parallel: { type: 'string', default: '2' },
    arms: { type: 'string', default: 'base,argos-init' },
    resume: { type: 'string' }, // a results .json: reuse its finished tasks
    mode: { type: 'string', default: 'locate' }, // locate: name the files; edit: make the change
    'test-cmd': { type: 'string' },
    'setup-cmd': { type: 'string' }, // run in each fresh worktree before the agent starts (e.g. link node_modules) // edit mode: run after each task in the worktree; exit 0 = pass
    out: { type: 'string', default: fileURLToPath(new URL('./results', import.meta.url)) },
    'keep-worktrees': { type: 'boolean', default: false }, // keep each task's checkout (with its build output) after the run
  },
})
const log = (m) => process.stderr.write(`${m}\n`)
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

const INTRO = {
  issue: 'A user reported the issue below for this repository. Find the code that has to change to fix it.',
  commit: 'A developer wants the change described below made in this repository. Find the code that has to change to make it.',
}
const EDIT_PROMPT = (task) => `Make the change described below in this repository: edit the code, then run the tests that
cover it and fix what breaks. Keep the change focused. When you are done, reply with one line saying what you changed.

Task:
${task}`

const PROMPT = (task, kind) => `${INTRO[kind]}
Do not modify any files. Investigate only as much as you need to be confident.

End your reply with a block in exactly this form (one line per file, most important first, at most ${ANSWER_FILES} files):
ANSWER
path/relative/to/repo.py: function_or_class_names

Task:
${task}`

function checkout(clone, dir, commit) {
  if (!existsSync(dir)) {
    mkdirSync(path.dirname(dir), { recursive: true })
    execFileSync('git', ['-C', clone, 'worktree', 'add', '--quiet', '--detach', dir, commit], { stdio: 'ignore' })
  }
  return dir
}

/** Runs one headless Claude Code session; resolves with the parsed stream-json messages. */
function runClaude(cwd, prompt, { mcpConfig, mcpName = 'argos', hint, settings, transcript }) {
  const tools = values.mode === 'edit' ? [...BASE_TOOLS, ...EDIT_TOOLS] : BASE_TOOLS
  const allowed = mcpConfig ? [...tools, `mcp__${mcpName}`] : tools
  const args = [
    '-p', prompt,
    '--output-format', 'stream-json', '--verbose',
    '--model', values.model,
    '--setting-sources', 'project',
    '--strict-mcp-config',
    ...(mcpConfig ? ['--mcp-config', mcpConfig] : []),
    '--allowedTools', ...allowed,
    '--disallowedTools', ...(values.mode === 'edit' ? OFFLINE_BLOCKED : [...EDIT_TOOLS, ...OFFLINE_BLOCKED]),
    ...(hint ? ['--append-system-prompt', HINT] : []),
    ...(settings ? ['--settings', settings] : []),
  ]
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => child.kill('SIGTERM'), RUN_TIMEOUT_MS)
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      writeFileSync(transcript, out)
      const messages = out.split('\n').filter(Boolean).flatMap((l) => {
        try {
          return [JSON.parse(l)]
        } catch {
          return []
        }
      })
      if (!messages.some((m) => m.type === 'result')) return reject(new Error(`claude exited ${code}: ${err.slice(-500)}`))
      resolve(messages)
    })
  })
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? '').join('\n') : '')

/** Tokens, turns, tool calls and the code read per tool, from one run's messages. */
function measure(messages) {
  const result = messages.find((m) => m.type === 'result')
  const names = new Map()
  const toolTokens = {}
  const calls = {}
  let lastContext = 0
  for (const m of messages) {
    for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
      if (m.type === 'assistant' && b.type === 'tool_use') {
        names.set(b.id, b.name)
        calls[b.name] = (calls[b.name] ?? 0) + 1
      }
      if (m.type === 'user' && b.type === 'tool_result') {
        const name = names.get(b.tool_use_id) ?? '?'
        toolTokens[name] = (toolTokens[name] ?? 0) + Math.round(textOf(b.content).length / CHARS_PER_TOKEN)
      }
    }
    const u = m.type === 'assistant' ? m.message?.usage : null
    if (u) lastContext = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
  }
  const u = result.usage ?? {}
  return {
    answer: result.result ?? '',
    isError: Boolean(result.is_error),
    turns: result.num_turns,
    seconds: Math.round((result.duration_ms ?? 0) / 1000),
    costUsd: result.total_cost_usd ?? 0,
    inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
    outputTokens: u.output_tokens ?? 0,
    finalContext: lastContext,
    toolResultTokens: Object.values(toolTokens).reduce((a, b) => a + b, 0),
    toolTokens,
    calls,
  }
}

/** Files named in the ANSWER block, in order. */
export function answerFiles(text, root) {
  const at = text.lastIndexOf('ANSWER')
  if (at < 0) return []
  const files = []
  for (const line of text.slice(at + 6).split('\n')) {
    const m = line.replace(/[`*]/g, '').match(/^\s*[-\d.)\s]*([\w./-]+\.\w+)\s*(?::|$)/)
    if (!m) continue
    let p = m[1].replace(/^\.\//, '')
    if (p.startsWith(`${root}/`)) p = p.slice(root.length + 1)
    if (!files.includes(p)) files.push(p)
  }
  return files.slice(0, ANSWER_FILES)
}

/** Edit mode: which files the agent changed (setup files excluded) and whether the tests pass. */
function editGrade(wt, goldFiles) {
  const changed = execFileSync('git', ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8' })
    .split('\n')
    .map((l) => l.slice(3).trim())
    .filter((p) => p && !/^(CLAUDE\.md|AGENTS\.md|\.mcp\.json|\.claude\/)/.test(p))
  let testsPass = null
  if (values['test-cmd']) {
    try {
      execFileSync('bash', ['-c', values['test-cmd']], { cwd: wt, stdio: 'ignore', timeout: TEST_TIMEOUT_MS })
      testsPass = 1
    } catch {
      testsPass = 0
    }
  }
  return { changed, touchedGold: changed.some((p) => goldFiles.has(p)) ? 1 : 0, testsPass }
}

function grade(files, goldFiles) {
  return {
    top1: files.length && goldFiles.has(files[0]) ? 1 : 0,
    anyGold: files.some((f) => goldFiles.has(f)) ? 1 : 0,
    allGold: [...goldFiles].every((g) => files.includes(g)) ? 1 : 0,
  }
}

async function runArm(row, arm, clone, goldFiles, runDir) {
  // a worktree per arm: Argos follows the newest session log of its repository
  const wt = checkout(clone, path.join(BASE, 'agent-worktrees', `${row.instance_id}--${arm}`), row.base_commit)
  // start from the clean commit every time; ignored files (build caches) stay
  execFileSync('git', ['-C', wt, 'checkout', '--quiet', '--force', '--detach', row.base_commit], { stdio: 'ignore' })
  execFileSync('git', ['-C', wt, 'clean', '-fdq'], { stdio: 'ignore' })
  if (values['setup-cmd']) execFileSync('bash', ['-c', values['setup-cmd']], { cwd: wt, stdio: 'ignore' })
  let mcpConfig = null
  let settings = null
  if (arm.startsWith('hook')) {
    // the hooks `argos init` installs, pointing at this checkout; "hook-code" gives code, not pointers
    const env = arm === 'hook-code' ? `ARGOS_HOOK_BUDGET=${HOOK_CODE_BUDGET} ` : ''
    const hook = [{ type: 'command', command: `${env}"${process.execPath}" "${ARGOS_BIN}" hook` }]
    settings = path.join(runDir, `${row.instance_id}--${arm}.settings.json`)
    writeFileSync(settings, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: hook }], PreToolUse: [{ matcher: 'Read|Bash', hooks: hook }], PostToolUse: [{ matcher: 'Grep|Bash', hooks: hook }] } }))
  }
  let mcpName = 'argos'
  if (arm.startsWith('argos') || arm.startsWith('hook')) {
    execFileSync(process.execPath, [ARGOS_BIN, 'index', wt], { stdio: 'ignore' })
    mcpConfig = path.join(runDir, `${row.instance_id}--${arm}.mcp.json`)
    writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { argos: { command: process.execPath, args: [ARGOS_BIN, 'mcp', wt] } } }))
  }
  if (arm === 'argos-init' || arm === 'argos-pack') {
    // exactly what `argos init` sets up (run from this checkout, so it points at it);
    // "argos-pack" turns on the task pack brief (code and the tests that reach it)
    execFileSync(process.execPath, [ARGOS_BIN, 'init', wt], { stdio: 'ignore' })
    if (arm === 'argos-pack') {
      const file = path.join(wt, '.claude', 'settings.json')
      const settings = JSON.parse(readFileSync(file, 'utf8'))
      for (const entries of Object.values(settings.hooks)) for (const e of entries) for (const h of e.hooks) h.command = `ARGOS_BRIEF=pack ${h.command}`
      writeFileSync(file, JSON.stringify(settings, null, 2))
    }
  }
  const transcript = path.join(runDir, `${row.instance_id}--${arm}.jsonl`)
  try {
    const prompt = values.mode === 'edit' ? EDIT_PROMPT(row.problem_statement) : PROMPT(row.problem_statement, row.goldFiles ? 'commit' : 'issue')
    const { answer, ...m } = measure(await runClaude(wt, prompt, { mcpConfig, mcpName, hint: arm === 'argos-hint', settings, transcript }))
    if (m.isError) {
      if (/limit/i.test(answer)) usageLimitHit = true
      throw new Error(answer.slice(0, 200))
    }
    const files = answerFiles(answer, wt)
    const r = { ...m, files, ...grade(files, goldFiles), ...(values.mode === 'edit' ? editGrade(wt, goldFiles) : {}) }
    log(`  ${row.instance_id} ${arm}: ${m.turns} turns, ${Math.round(m.inputTokens / 1000)}k in, read ${Math.round(m.toolResultTokens / 1000)}k, gold ${r.anyGold ? 'yes' : 'no'}`)
    return r
  } catch (err) {
    log(`  ${row.instance_id} ${arm}: FAILED ${err.message}`)
    return { error: err.message }
  } finally {
    // a checkout with installed packages and build output takes gigabytes; hundreds of them filled a disk
    if (!values['keep-worktrees']) removeCheckout(clone, wt)
  }
}

function removeCheckout(clone, dir) {
  try {
    execFileSync('git', ['-C', clone, 'worktree', 'remove', '--force', dir], { stdio: 'ignore' })
  } catch {
    rmSync(dir, { recursive: true, force: true })
    execFileSync('git', ['-C', clone, 'worktree', 'prune'], { stdio: 'ignore' })
  }
}

async function runInstance(row, arms, runDir) {
  const goldFiles = new Set(row.goldFiles ?? goldFromPatch(row.patch).keys())
  const clone = row.clone ?? ensureClone(row.repo)
  const results = await Promise.all(arms.map((arm) => runArm(row, arm, clone, goldFiles, runDir)))
  return { id: row.instance_id, repo: row.repo, gold: [...goldFiles], arms: Object.fromEntries(arms.map((a, i) => [a, results[i]])) }
}

function report(results, arms) {
  const ok = results.filter((r) => arms.every((a) => r.arms[a] && !r.arms[a].error))
  const k = (n) => `${(n / 1000).toFixed(1)}k`
  const pct = (x) => `${Math.round(x * 100)}%`
  const avg = (a, key) => mean(ok.map((r) => r.arms[a][key]))
  const rows = [
    ...(values.mode === 'edit'
      ? [
          ['Changed a gold file', (a) => pct(avg(a, 'touchedGold'))],
          ['Tests pass afterwards', (a) => pct(avg(a, 'testsPass'))],
        ]
      : []),
    ['Found a gold file', (a) => pct(avg(a, 'anyGold'))],
    ['Gold file named first', (a) => pct(avg(a, 'top1'))],
    ['Named every gold file', (a) => pct(avg(a, 'allGold'))],
    ['Tokens processed (input, all turns)', (a) => k(avg(a, 'inputTokens'))],
    ['Context at the end', (a) => k(avg(a, 'finalContext'))],
    ['Tool output read', (a) => k(avg(a, 'toolResultTokens'))],
    ['Output tokens', (a) => k(avg(a, 'outputTokens'))],
    ['Turns', (a) => avg(a, 'turns').toFixed(1)],
    ['Seconds', (a) => Math.round(avg(a, 'seconds'))],
    ['API-equivalent cost per issue', (a) => `$${avg(a, 'costUsd').toFixed(3)}`],
  ]
  const lines = [
    `# Agent eval: ${ok.length} tasks, ${values.repos ? `commits of ${values.repos}` : `SWE-bench ${values.split} split`}, model ${values.model}`,
    '',
    `| Metric (mean per issue) | ${arms.join(' | ')} |`,
    `|---|${arms.map(() => '---').join('|')}|`,
    ...rows.map(([name, f]) => `| ${name} | ${arms.map(f).join(' | ')} |`),
  ]
  for (const a of arms.filter((x) => x !== 'base' && arms.includes('base') && ok.length)) {
    const save = (key) => 1 - avg(a, key) / avg('base', key)
    lines.push('', `${a} vs base: ${pct(save('inputTokens'))} fewer tokens processed, ${pct(save('finalContext'))} smaller final context, ${pct(save('toolResultTokens'))} less tool output.`)
  }
  lines.push('', `| Issue | ${arms.map((a) => `${a}: gold / tokens / turns`).join(' | ')} |`, `|---|${arms.map(() => '---').join('|')}|`)
  for (const r of results) {
    const cell = (a) => (r.arms[a]?.error ? 'failed' : `${r.arms[a].anyGold ? 'yes' : 'no'} / ${k(r.arms[a].inputTokens)} / ${r.arms[a].turns}`)
    lines.push(`| ${r.id} | ${arms.map(cell).join(' | ')} |`)
  }
  return lines.join('\n')
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arms = values.arms.split(',')
  const perRepo = Number(values['per-repo'])
  const rows = values.repos
    ? values.repos.split(',').flatMap((r) => commitTasks(r, perRepo))
    : sample(await loadRows(), perRepo, values.only?.split(','), values.split === 'holdout' ? 10 : 0)
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')
  const runDir = path.join(BASE, 'agent-runs', stamp)
  mkdirSync(runDir, { recursive: true })
  log(`${rows.length} issues, arms ${arms.join('+')}, transcripts in ${runDir}`)
  const done = (r) => r && arms.every((a) => r.arms[a] && !r.arms[a].error)
  const previous = values.resume ? JSON.parse(readFileSync(values.resume, 'utf8')).results.filter(done) : []
  const results = [...previous]
  const queue = rows.filter((row) => !previous.some((r) => r.id === row.instance_id))
  log(`${previous.length} tasks reused from ${values.resume ?? '-'}, ${queue.length} to run`)
  const workers = Array.from({ length: Number(values.parallel) }, async () => {
    while (queue.length && !usageLimitHit) results.push(await runInstance(queue.shift(), arms, runDir))
  })
  await Promise.all(workers)
  if (usageLimitHit) log(`usage limit reached: stopped with ${queue.length} tasks left; rerun with --resume <the .json> later`)
  results.sort((a, b) => a.id.localeCompare(b.id))
  const md = report(results, arms)
  mkdirSync(values.out, { recursive: true })
  const name = `${new Date().toISOString().slice(0, 10)}-agent${values.repos ? '-local' : ''}`
  writeFileSync(path.join(values.out, `${name}.json`), JSON.stringify({ model: values.model, split: values.split, repos: values.repos, results }, null, 2))
  writeFileSync(path.join(values.out, `${name}.md`), `${md}\n`)
  console.log(md)
}
