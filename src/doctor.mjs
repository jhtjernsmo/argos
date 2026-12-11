// `argos doctor`: checks that a repository is set up the way `argos init` leaves it, and says what to
// run when it is not. Never changes the repository or its config files and never touches the network;
// the only write is the timed hook run bringing the index in the cache folder up to date.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { runHook } from './hooks.mjs'
import { DatabaseSync } from 'node:sqlite'
import { getMeta, indexPath, SCHEMA_VERSION } from './index/store.mjs'
import { detectAgents } from './init.mjs'
import { headCommit } from './repo.mjs'

const MIN_NODE = [22, 16]
const SLOW_HOOK_MS = 1500 // a hook runs on every request; past this the agent feels slower
const HOOK_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']

const pass = (label, detail = '') => ({ status: 'ok', label, detail })
const warn = (label, detail, fix) => ({ status: 'warn', label, detail, fix })
const fail = (label, detail, fix) => ({ status: 'fail', label, detail, fix })

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const mentionsArgosHook = (entries) => (entries ?? []).some((e) => (e.hooks ?? []).some((h) => /argos(-map|\.mjs)?["']? hook/.test(String(h.command ?? ''))))

/** Events in `files` (settings or hooks JSON) that run the Argos hook. */
function hookedEvents(files) {
  const found = new Set()
  for (const file of files) {
    const hooks = readJson(file)?.hooks ?? {}
    for (const event of HOOK_EVENTS) if (mentionsArgosHook(hooks[event])) found.add(event)
  }
  return HOOK_EVENTS.filter((e) => found.has(e))
}

export function checkNode(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number)
  // Node 23 is newer than 22.16 but its built-in SQLite has no full-text search (FTS5).
  const ok = major !== 23 && (major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]))
  return ok ? pass(`Node ${version}`) : fail(`Node ${version}`, `Argos needs Node ${MIN_NODE.join('.')} or later (for full-text search in its built-in SQLite)`, 'install a current Node from nodejs.org or your package manager')
}

function checkIndex(root) {
  const file = indexPath(root)
  if (!existsSync(file)) return fail('Index', 'not built yet, so the hooks stay silent', 'npx argos-map index')
  // read-only: opening it the normal way would rebuild an index from an older version
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const schema = Number(getMeta(db, 'schema'))
    if (schema !== SCHEMA_VERSION) return warn('Index', `built by another Argos version (schema ${schema}, now ${SCHEMA_VERSION})`, 'npx argos-map index')
    const files = db.prepare('SELECT COUNT(*) AS n FROM files').get().n
    const symbols = db.prepare('SELECT COUNT(*) AS n FROM symbols').get().n
    const at = getMeta(db, 'indexed_at')
    const detail = `${files} files, ${symbols} symbols${at ? `, updated ${at.slice(0, 16).replace('T', ' ')}` : ''}`
    if (!files) return fail('Index', 'empty', 'npx argos-map index')
    // the hooks refresh changed files themselves; a moved HEAD only means older churn and history
    return pass('Index', getMeta(db, 'head') === headCommit(root) ? detail : `${detail} (refreshes on the next request)`)
  } finally {
    db.close()
  }
}

function checkHooks(label, files, fix) {
  const events = hookedEvents(files.filter((f) => existsSync(f)))
  if (events.length === HOOK_EVENTS.length) return pass(`${label} hooks`, events.join(', '))
  if (!events.length) return fail(`${label} hooks`, 'not installed', fix)
  return warn(`${label} hooks`, `only ${events.join(', ')}; missing ${HOOK_EVENTS.filter((e) => !events.includes(e)).join(', ')}`, fix)
}

function checkMcpJson(label, file, fix) {
  if (!existsSync(file)) return fail(`${label} MCP server`, `${file} is missing`, fix)
  const config = readJson(file)
  if (!config) return fail(`${label} MCP server`, `${file} is not valid JSON`, 'fix the JSON, then run npx argos-map init again')
  return config.mcpServers?.argos ? pass(`${label} MCP server`) : fail(`${label} MCP server`, 'argos is not listed', fix)
}

function checkNote(label, file) {
  const name = path.basename(file)
  if (!existsSync(file)) return warn(`${label} note`, `${name} is missing`, 'npx argos-map init')
  return readFileSync(file, 'utf8').includes('<!-- argos -->') ? pass(`${label} note`, name) : warn(`${label} note`, `no Argos note in ${name}`, 'npx argos-map init')
}

function claudeChecks(root, home) {
  const fix = 'npx argos-map init --agents claude'
  const settings = [path.join(root, '.claude', 'settings.json'), path.join(root, '.claude', 'settings.local.json'), path.join(home, '.claude', 'settings.json')]
  return [checkHooks('Claude Code', settings, fix), checkMcpJson('Claude Code', path.join(root, '.mcp.json'), fix), checkNote('Claude Code', path.join(root, 'CLAUDE.md'))]
}

function codexChecks(root, home) {
  const fix = 'npx argos-map init --agents codex'
  const tomls = [path.join(root, '.codex', 'config.toml'), path.join(home, '.codex', 'config.toml')].filter((f) => existsSync(f))
  const server = tomls.some((f) => readFileSync(f, 'utf8').includes('[mcp_servers.argos]'))
  return [
    checkHooks('Codex', [path.join(root, '.codex', 'hooks.json'), path.join(home, '.codex', 'hooks.json')], fix),
    server ? pass('Codex MCP server') : fail('Codex MCP server', 'no [mcp_servers.argos] in .codex/config.toml', fix),
    checkNote('Codex', path.join(root, 'AGENTS.md')),
  ]
}

function cursorChecks(root, home) {
  const fix = 'npx argos-map init --agents cursor'
  const local = path.join(root, '.cursor', 'mcp.json')
  const global = path.join(home, '.cursor', 'mcp.json')
  const file = existsSync(local) || !existsSync(global) ? local : global
  return [checkMcpJson('Cursor', file, fix), checkNote('Cursor', path.join(root, 'AGENTS.md'))]
}

/** Runs the prompt hook in process on a sample request and times it. */
async function checkHookSpeed(root, index) {
  if (index.status !== 'ok') return null // the hook would build or rebuild the index and time that instead
  const started = Date.now()
  let out = null
  try {
    out = await runHook({ hook_event_name: 'UserPromptSubmit', cwd: root, session_id: 'argos-doctor', prompt: 'where is the main entry point of this program configured' })
  } catch (e) {
    return fail('Hook run', e.message, 'run npx argos-map index again; report the error if it stays')
  }
  const ms = Date.now() - started
  const detail = `${ms} ms${out ? '' : ', no brief for the sample request'}`
  return ms > SLOW_HOOK_MS ? warn('Hook run', detail, 'let the first index finish, then try again') : pass('Hook run', `${detail} (npx adds about 0.1 s)`)
}

/** All checks for `root`, for the agents named or found. */
export async function diagnose(root, { agents = null, home = homedir() } = {}) {
  const which = agents ?? detectAgents(root, home)
  const index = checkIndex(root)
  const results = [checkNode(), pass('Git repository', root), index]
  if (which.includes('claude')) results.push(...claudeChecks(root, home))
  if (which.includes('codex')) results.push(...codexChecks(root, home))
  if (which.includes('cursor')) results.push(...cursorChecks(root, home))
  const speed = await checkHookSpeed(root, index)
  if (speed) results.push(speed)
  if (process.env.ARGOS_SQUEEZE === '0') results.push(warn('Squeeze', 'turned off by ARGOS_SQUEEZE=0', 'unset ARGOS_SQUEEZE to shorten test output again'))
  return results
}

const MARK = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' }

/** Plain text for the terminal: one line per check, the fix under anything that needs one. */
export function formatDiagnosis(results) {
  const lines = results.flatMap((r) => [`${MARK[r.status]}  ${r.label}${r.detail ? `: ${r.detail}` : ''}`, ...(r.fix ? [`      fix: ${r.fix}`] : [])])
  const problems = results.filter((r) => r.status !== 'ok').length
  lines.push('', problems ? `${problems} thing${problems === 1 ? '' : 's'} to fix.` : 'Everything is set up.')
  return lines.join('\n')
}
