// `argos init`: set a repository up so coding agents actually use the index. Agents tend to stick
// to Grep and Read unless the project tells them otherwise, so this adds a short note to the
// agent instruction files, registers the MCP server for the project and installs the Claude Code
// hooks that bring Argos into the agent's own prompts and Grep results.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const MARKER = '<!-- argos -->'
export const AGENT_NOTE = `This repository has the Argos code index. Its hooks add the likely code to each request and to your searches; when you need more, call the MCP tools (mcp__argos__*): \`context\` for code relevant to a question, \`impact\` before changing a function, \`changes\` before you finish.`
// AGENTS.md is read by Codex, Cursor and others, which name MCP tools their own way
export const AGENTS_NOTE = `This repository has the Argos code index. Its hooks (where your agent supports them) add the likely code to each request and to your searches; when you need more, call the argos MCP tools: \`context\` for code relevant to a question, \`impact\` before changing a function, \`changes\` before you finish.`
const noteBlock = (note) => `${MARKER}\n## Code search\n\n${note}\n`
export const CLAUDE_FILE = 'CLAUDE.md' // Claude Code reads this one
export const AGENTS_FILE = 'AGENTS.md'
export const MCP_FILE = '.mcp.json'
export const SETTINGS_FILE = path.join('.claude', 'settings.json')
const HOOKS = { UserPromptSubmit: undefined, PreToolUse: 'Read|Bash', PostToolUse: 'Grep|Bash', Stop: undefined } // event -> tool matcher
// Codex: same hook format as Claude Code, in .codex/hooks.json; no Read or Grep tools, everything goes through the shell
export const CODEX_HOOKS_FILE = path.join('.codex', 'hooks.json')
const CODEX_SHELL = 'Bash|shell|local_shell|exec_command'
const CODEX_HOOKS = { UserPromptSubmit: undefined, PreToolUse: CODEX_SHELL, PostToolUse: CODEX_SHELL, Stop: undefined }
export const CODEX_CONFIG = path.join('.codex', 'config.toml')
export const CURSOR_MCP = path.join('.cursor', 'mcp.json')
export const AGENTS = ['claude', 'codex', 'cursor']

// How agents start Argos: through npx once it is published, or straight from a checkout.
// V8 on Node 24 runs out of memory optimizing the large Swift grammar in the background. The flag
// only works on the command line, so every launcher passes it.
export const NODE_FLAGS = ['--liftoff-only']
export const NPX_LAUNCHER = { command: 'npx', args: ['-y', 'argos-map'] }

/** The launcher for the running copy: npx when it runs from npm (a package or npx cache), else node and this file. */
export function launcherFor(binPath) {
  return /[\\/](node_modules|_npx)[\\/]/.test(binPath) ? NPX_LAUNCHER : { command: 'node', args: [...NODE_FLAGS, path.resolve(binPath)] }
}

const shellWord = (w) => (/^[\w./:@-]+$/.test(w) ? w : JSON.stringify(w))
const hookCommand = (l) => [l.command, ...l.args, 'hook'].map(shellWord).join(' ')
export const mcpServer = (l) => ({ command: l.command, args: [...l.args, 'mcp'] })
const codexMcp = (l) => `[mcp_servers.argos]\ncommand = ${JSON.stringify(l.command)}\nargs = ${JSON.stringify([...l.args, 'mcp'])}\n`

function addNote(file, note = AGENT_NOTE) {
  if (!existsSync(file)) {
    writeFileSync(file, noteBlock(note))
    return 'created'
  }
  const text = readFileSync(file, 'utf8')
  if (text.includes(MARKER)) return 'already set up'
  writeFileSync(file, `${text.replace(/\n*$/, '\n\n')}${noteBlock(note)}`)
  return 'note added'
}

/** Reads a JSON file for merging: {} when missing, null when it is not valid JSON. */
export function readJson(file) {
  if (!existsSync(file)) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

function addMcpServer(file, launcher) {
  const server = mcpServer(launcher)
  const config = readJson(file)
  mkdirSync(path.dirname(file), { recursive: true })
  if (!config) return `left alone (not valid JSON); add "argos": ${JSON.stringify(server)} under mcpServers yourself`
  if (config.mcpServers?.argos) return 'already set up'
  const existed = existsSync(file)
  writeJson(file, { ...config, mcpServers: { ...(config.mcpServers ?? {}), argos: server } })
  return existed ? 'server added' : 'created'
}

export const isArgosHook = (h) => /argos(-map|\.mjs)?"? hook/.test(String(h?.command ?? ''))
const hasArgosHook = (entries) => (entries ?? []).some((e) => (e.hooks ?? []).some(isArgosHook))

function addHooks(file, wanted, launcher) {
  const command = hookCommand(launcher)
  const settings = readJson(file)
  if (!settings) return `left alone (not valid JSON); add a "${command}" hook for UserPromptSubmit and PostToolUse (Grep|Bash) yourself`
  const hooks = { ...(settings.hooks ?? {}) }
  let added = 0
  for (const [event, matcher] of Object.entries(wanted)) {
    if (hasArgosHook(hooks[event])) continue
    const entry = { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command }] }
    hooks[event] = [...(hooks[event] ?? []), entry]
    added++
  }
  if (!added) return 'already set up'
  const existed = existsSync(file)
  writeJson(file, { ...settings, hooks })
  return existed ? 'hooks added' : 'created'
}

function addCodexMcp(file, launcher) {
  const block = codexMcp(launcher)
  const existed = existsSync(file)
  if (existed && readFileSync(file, 'utf8').includes('[mcp_servers.argos]')) return 'already set up'
  mkdirSync(path.dirname(file), { recursive: true })
  appendFileSync(file, existed ? `\n${block}` : block)
  return existed ? 'server added' : 'created'
}

/** The agents to set up when none are named: Claude Code, plus Codex and Cursor when they are in use here or for this user. */
export function detectAgents(root, home = homedir()) {
  const used = (dir) => existsSync(path.join(root, dir)) || existsSync(path.join(home, dir))
  return AGENTS.filter((a) => a === 'claude' || used(`.${a}`))
}

/** Sets up `root` for `agents`; returns [{ file, result }] for each file looked at. */
export function initRepo(root, { agents = ['claude'], launcher = NPX_LAUNCHER } = {}) {
  const at = (f) => path.join(root, f)
  const want = new Set(agents)
  const out = []
  if (want.has('claude')) {
    out.push({ file: CLAUDE_FILE, result: addNote(at(CLAUDE_FILE)) })
    out.push({ file: MCP_FILE, result: addMcpServer(at(MCP_FILE), launcher) })
    out.push({ file: SETTINGS_FILE, result: addHooks(at(SETTINGS_FILE), HOOKS, launcher) })
  }
  if (want.has('codex') || want.has('cursor') || existsSync(at(AGENTS_FILE))) out.push({ file: AGENTS_FILE, result: addNote(at(AGENTS_FILE), AGENTS_NOTE) })
  if (want.has('codex')) {
    out.push({ file: CODEX_CONFIG, result: addCodexMcp(at(CODEX_CONFIG), launcher) })
    out.push({ file: CODEX_HOOKS_FILE, result: addHooks(at(CODEX_HOOKS_FILE), CODEX_HOOKS, launcher) })
  }
  if (want.has('cursor')) out.push({ file: CURSOR_MCP, result: addMcpServer(at(CURSOR_MCP), launcher) })
  return out
}
