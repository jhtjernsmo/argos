#!/usr/bin/env -S node --liftoff-only
// argos: the local context engine for AI coding agents, and a live view of what the agent reads and edits.

import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { buildContext, DEFAULT_BUDGET, lookupSymbol } from '../src/index/context.mjs'
import { changes } from '../src/index/changes.mjs'
import { callPath, impact, overview } from '../src/index/graph.mjs'
import { serveStdio } from '../src/index/mcp.mjs'
import { createSessionTracker } from '../src/index/session-context.mjs'
import { diagnose, formatDiagnosis } from '../src/doctor.mjs'
import { runHook } from '../src/hooks.mjs'
import { AGENTS, detectAgents, initRepo, launcherFor } from '../src/init.mjs'
import { uninstallRepo } from '../src/uninstall.mjs'
import { recordSaving, savingsReport, savingsSince, tokensOf } from '../src/savings.mjs'
import { clearFeedback, feedbackFile, feedbackReport, markRelevant, setFeedback } from '../src/feedback.mjs'
import { saveFull, squeeze } from '../src/squeeze.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { layoutMap } from '../src/layout.mjs'
import { findRepoRoot, scanRepo } from '../src/repo.mjs'
import { startServer } from '../src/server.mjs'
import { watchSessions } from '../src/session.mjs'
import { applyEvents, createSession, snapshot } from '../src/state.mjs'

// Node 24 runs out of memory optimizing the large Swift grammar unless wasm stays on the
// baseline compiler. The shebang passes the flag; where it is ignored (Windows, or `node
// bin/argos.mjs` typed by hand) Argos starts itself again with it.
const WASM_FLAG = '--liftoff-only'
if (!process.execArgv.includes(WASM_FLAG) && !process.env.ARGOS_RESPAWNED) {
  const child = spawnSync(process.execPath, [...process.execArgv, WASM_FLAG, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, ARGOS_RESPAWNED: '1' },
  })
  process.exit(child.status ?? 1)
}

const DEFAULT_PORT = 4747
const PORT_TRIES = 20
const RESCAN_DELAY_MS = 2500

function uninstallCommand(dir, values) {
  const root = repoRootOrExit(dir)
  const done = uninstallRepo(root, { keepIndex: values['keep-index'], all: values.all })
  if (!done.length) console.log(`Nothing of Argos found in ${root}.`)
  for (const { file, result } of done) console.log(`${file.padEnd(22)} ${result}`)
  console.log('')
  console.log('Claude Code, Codex and Cursor stop using Argos the next time they start here.')
  if (!values.all) console.log('Indexes of other repositories and the local logs stay in the cache folder; "argos uninstall --all" deletes them too.')
  console.log('To remove the program itself: "npm uninstall -g argos-map" if you installed it globally, or delete the checkout. With npx, a copy sits in npm\'s cache (~/.npm/_npx) and can be deleted there.')
}

function feedbackCommand([action, ...rest]) {
  if (action === 'on') {
    setFeedback(true)
    return console.log(`Feedback log on. Each brief is logged to ${feedbackFile()}:\nfile paths, symbol names, task ids and times, never your prompt or code. Nothing leaves this machine.\nTurn it off with: argos feedback off (keeps the log). Delete it with: argos feedback clear`)
  }
  if (action === 'off') {
    setFeedback(false)
    return console.log(`Feedback log off. What was logged is kept in ${feedbackFile()}; delete it with: argos feedback clear`)
  }
  if (action === 'clear') return console.log(`Deleted the feedback log (${clearFeedback()} entries).`)
  if (action === 'relevant' || action === 'irrelevant') {
    const [task, ...files] = rest
    if (!task || !files.length) {
      process.stderr.write(`argos: usage: argos feedback ${action} <task> <file>...\n`)
      process.exit(1)
    }
    if (!markRelevant(task, files, action === 'relevant')) {
      process.stderr.write(`argos: no task ${task} in the feedback log\n`)
      process.exit(1)
    }
    return console.log(`Marked ${files.length} file${files.length === 1 ? '' : 's'} ${action} for task ${task}.`)
  }
  return console.log(feedbackReport({ days: Number(action) || 30 }).text)
}

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

const HELP = `argos [folder] [options]          live view of the agent's session
argos init [folder] [--agents a,b]  set the repository up for claude, codex and cursor (default: those found)
argos uninstall [folder] [--all]   undo init and delete the index (--all: every index and the local logs too)
argos index [folder]               build or update the code index
argos context "<task>" [--budget n] print the code relevant to a task
argos symbol <name>                definition, uses and what it uses
argos impact <name|file>           what depends on it, and the tests that reach it
argos changes [base]               what your change touches, can break, and tests to run
argos overview                     central files, most used symbols, modules
argos path <from> <to>             the chain of calls between two symbols
argos mcp [folder]                 MCP server for coding agents (stdio)
argos hook                         Claude Code hook (JSON on stdin); set up by argos init
argos squeeze                      shorten test or build output on stdin to failures and summary
argos doctor [folder]              check the setup and say what to fix
argos savings [days]               what the hooks saved you (default: the last 7 days)
argos feedback [on|off|clear]      opt-in local log: what the brief suggested, what the agent opened and edited
argos feedback relevant <task> <file>...   mark files of a task relevant (or: irrelevant)

The live view follows the Claude Code session running in the repository: every
file the agent reads or edits lights up, next to the tokens, cost and what Argos saved.

To give Claude Code the index as tools:
  claude mcp add argos -- npx -y argos-map mcp

Options
  --port <n>        port to listen on (default ${DEFAULT_PORT}, next free one if taken)
  --session <file>  follow this session log instead of the newest one
  --no-open         do not open the browser
  --budget <n>      token budget for context (default ${DEFAULT_BUDGET})
  -h, --help        show this help
`

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
  } catch {
    // no browser available; the URL is printed anyway
  }
}

async function listen(hub, firstPort) {
  for (let port = firstPort; port < firstPort + PORT_TRIES; port++) {
    try {
      await startServer(hub, { port })
      return port
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err
    }
  }
  throw new Error(`no free port between ${firstPort} and ${firstPort + PORT_TRIES - 1}`)
}

function createHub(root) {
  // what the hooks saved in this repository since the session's first event (or since the map started)
  const mapStarted = Date.now()
  const withSavings = (snap) => ({ ...snap, savings: savingsSince(root, snap.firstTs ? Date.parse(snap.firstTs) : mapStarted) })
  const listeners = new Set()
  const emit = (type, data) => listeners.forEach((fn) => fn(type, data))
  let map = layoutMap(scanRepo(root))
  let session = createSession()
  let rescanTimer = null

  const signature = (m) => m.groups.flatMap((g) => g.files.map((f) => f.path)).sort().join('\n')
  const rescan = () => {
    rescanTimer = null
    const next = layoutMap(scanRepo(root))
    if (signature(next) === signature(map)) return
    map = next
    emit('map', map)
  }

  return {
    map: () => map,
    snapshot: () => withSavings(snapshot(session)),
    subscribe: (fn) => listeners.add(fn),
    startSession(file) {
      session = createSession(file)
    },
    addEvents(events, { replay = false } = {}) {
      applyEvents(session, events)
      if (replay) return emit('state', withSavings(snapshot(session))) // history: one message, no animation
      emit('events', { events, state: withSavings(snapshot(session)) })
      if (events.some((e) => e.action === 'write' || e.action === 'run') && !rescanTimer) rescanTimer = setTimeout(rescan, RESCAN_DELAY_MS)
    },
  }
}

const COMMANDS = new Set(['init', 'index', 'context', 'symbol', 'impact', 'changes', 'overview', 'path', 'mcp'])
const log = (m) => process.stderr.write(`argos: ${m}\n`)

function repoRootOrExit(dir) {
  const root = findRepoRoot(path.resolve(dir))
  if (!root) {
    log(`${path.resolve(dir)} is not inside a git repository`)
    process.exit(1)
  }
  return root
}

async function runCommand(cmd, args, values) {
  const root = repoRootOrExit(cmd === 'index' || cmd === 'mcp' || cmd === 'init' ? (args[0] ?? '.') : '.')
  if (cmd === 'init') {
    const agents = values.agents ? values.agents.split(',').map((a) => a.trim().toLowerCase()) : detectAgents(root)
    const unknown = agents.filter((a) => !AGENTS.includes(a))
    if (unknown.length) return console.error(`argos: unknown agent ${unknown.join(', ')} (known: ${AGENTS.join(', ')})`)
    console.log(`Setting up for ${agents.join(', ')}${values.agents ? '' : ' (found on this machine; choose with --agents)'}\n`)
    const launcher = launcherFor(fileURLToPath(import.meta.url))
    for (const { file, result } of initRepo(root, { agents, launcher })) console.log(`${file.padEnd(22)} ${result}`)
    console.log('')
    if (agents.includes('claude')) console.log('Claude Code picks up the server and hooks the next time it starts here (it asks once).')
    if (agents.includes('codex')) console.log('Codex loads .codex/ for trusted projects; review the hooks once with /hooks.')
    if (agents.includes('cursor')) console.log('Cursor loads .cursor/mcp.json; enable the argos server in its MCP settings.')
    console.log(`Any other agent: run "${[launcher.command, ...launcher.args, 'mcp'].join(' ')}" in the repository as an MCP server (stdio).`)
    return
  }
  const index = openRepoIndex(root, { log })
  if (cmd === 'mcp') {
    log(`MCP server for ${root} (index ${index.file})`)
    await index.refresh({ force: true })
    const session = createSessionTracker(root)
    const onCall = (c) => log(`${c.tool} "${c.query}"${c.saved ? `, ${c.saved} tokens not repeated` : ''}`)
    return serveStdio({ index, version: VERSION, session, onCall })
  }
  const stats = await index.refresh({ force: true })
  if (cmd === 'index') {
    return process.stdout.write(`${stats.files} files, ${stats.symbols} symbols (${stats.parsed} parsed, ${stats.removed} removed) in ${stats.ms} ms\n${index.file}\n`)
  }
  if (cmd === 'overview') return process.stdout.write(`${overview(index.db).text}\n`)
  if (cmd === 'changes') return process.stdout.write(`${changes(index.db, root, { base: args[0] ?? 'HEAD' }).text}\n`)
  if (cmd === 'path') {
    if (args.length !== 2) {
      log('usage: argos path <from> <to>')
      process.exit(1)
    }
    return process.stdout.write(`${callPath(index.db, args[0], args[1]).text}\n`)
  }
  const what = args.join(' ').trim()
  if (!what) {
    log(`usage: argos ${cmd} ${cmd === 'context' ? '"<task>"' : '<name>'}`)
    process.exit(1)
  }
  if (cmd === 'context') {
    const budget = values.budget ? Number(values.budget) : DEFAULT_BUDGET
    const r = buildContext(index.db, root, what, { budget })
    process.stdout.write(`${r.text}\n`)
    return log(`${r.tokens} tokens, ${r.spans.length} spans, ${r.mapFiles} more files`)
  }
  if (cmd === 'impact') return process.stdout.write(`${impact(index.db, what).text}\n`)
  process.stdout.write(`${lookupSymbol(index.db, root, what).text}\n`)
}

/** Runs as a Claude Code hook: prints extra context or nothing, and never fails the agent's turn. */
async function hookCommand() {
  try {
    let input = ''
    for await (const chunk of process.stdin) input += chunk
    const out = await runHook(JSON.parse(input))
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`)
  } catch (err) {
    process.stderr.write(`argos hook: ${err.message}\n`)
  }
}

/** Reads a command's output on stdin and prints it squeezed; the full output is saved to a file. */
async function squeezeStdin() {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  if (squeeze(input) === input) return process.stdout.write(input)
  const out = squeeze(input, { savedTo: saveFull(input) })
  recordSaving('squeeze', findRepoRoot(process.cwd()), Math.max(0, tokensOf(input) - tokensOf(out)))
  process.stdout.write(out)
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      session: { type: 'string' },
      budget: { type: 'string' },
      agents: { type: 'string' },
      'keep-index': { type: 'boolean' },
      all: { type: 'boolean' },
      'no-open': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })
  if (values.help) return process.stdout.write(HELP)
  if (values.version) return process.stdout.write(`${VERSION}\n`)
  if (positionals[0] === 'hook') return hookCommand()
  if (positionals[0] === 'squeeze') return squeezeStdin()
  if (positionals[0] === 'doctor') {
    const results = await diagnose(repoRootOrExit(positionals[1] ?? '.'), { agents: values.agents ? values.agents.split(',').map((a) => a.trim().toLowerCase()) : null })
    console.log(formatDiagnosis(results))
    process.exitCode = results.some((r) => r.status === 'fail') ? 1 : 0
    return
  }
  if (positionals[0] === 'savings') return console.log(savingsReport({ days: Number(positionals[1]) || 7 }).text)
  if (positionals[0] === 'feedback') return feedbackCommand(positionals.slice(1))
  if (positionals[0] === 'uninstall') return uninstallCommand(positionals[1] ?? '.', values)
  if (COMMANDS.has(positionals[0])) return runCommand(positionals[0], positionals.slice(1), values)

  const root = repoRootOrExit(positionals[0] ?? '.')
  const port = values.port ? Number(values.port) : DEFAULT_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    process.stderr.write(`argos: --port must be a number between 1 and 65535\n`)
    process.exit(1)
  }

  const hub = createHub(root)
  const m = hub.map()
  process.stdout.write(`argos: ${m.repo}, ${m.fileCount} files in ${m.groups.length} folders\n`)

  watchSessions(root, {
    fixedFile: values.session ? path.resolve(values.session) : null,
    onSession(file) {
      hub.startSession(file)
      process.stdout.write(`  following session ${path.basename(file, '.jsonl')}\n`)
    },
    onEvents: (events, opts) => hub.addEvents(events, opts),
  })

  const actual = await listen(hub, port)
  const url = `http://127.0.0.1:${actual}/`
  process.stdout.write(`  map at ${url}\n  waiting for Claude Code in ${root} (Ctrl+C to stop)\n`)
  if (!values['no-open']) openBrowser(url)
}

main().catch((err) => {
  process.stderr.write(`argos: ${err.message}\n`)
  process.exit(1)
})
