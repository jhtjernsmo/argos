// Claude Code hooks: Argos helps even when the agent never calls its tools.
//
// UserPromptSubmit: the request is matched against the index and a short list of the most likely
// functions (path, line range, signature) is added to the conversation, so the agent can open the
// right lines first instead of searching for them.
// PostToolUse on Grep, and on Bash commands that run grep or rg: when the pattern names symbols,
// their definitions and use counts are added to the result.
// PreToolUse on Read: the first full read of a long file is turned into its outline (symbols and
// line ranges, a few percent of the file), so the agent reads only the part it needs. Reading the
// same file in full again goes through. The same goes for `cat` of long files through the shell,
// which is how agents often read while they edit.
// PreToolUse on Bash: a plain test or build run (npm test, pytest, cargo build, …, also after a
// `cd dir &&`) is piped through `argos squeeze`, which keeps failures, errors and the summary and
// saves the full output to a file.
//
// Hooks must never get in the way: anything unexpected (no index yet, a bad payload) yields no output.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { buildContext } from './index/context.mjs'
import { logBrief, logStop } from './feedback.mjs'
import { matchStrength, search } from './index/search.mjs'
import { indexPath } from './index/store.mjs'
import { openRepoIndex } from './index/repo-index.mjs'
import { codeIdentifiers, queryTerms } from './index/words.mjs'
import { findRepoRoot } from './repo.mjs'
import { relativeTo } from './session.mjs'
import { recordSaving, tokensOf } from './savings.mjs'
import { squeezeCommand } from './squeeze.mjs'
import { taskPack } from './pack.mjs'

const BRIEF_FILES = 5
const BRIEF_SYMBOLS = 3
const WEAK_BRIEF_FILES = 3
const MIN_PROMPT_TERMS = 3 // "thanks", "yes do it" and the like get nothing
const MAX_PROMPT_CHARS = 4000
const GREP_NAMES = 3
const MIN_NAME = 3
const OUTLINE_MIN_LINES = Number(process.env.ARGOS_OUTLINE_MIN_LINES) || 400
const OUTLINE_MAX_ENTRIES = 80

const SHORT_PROMPT_TERMS = 4 // "i cant see the map": a message this short needs a specific match to get a brief

const isVague = (text) => text.trimStart().startsWith('/') || queryTerms(text).length < MIN_PROMPT_TERMS

/**
 * A short message with no code-like word whose best match shares only common words with it ("i cant
 * see the map"): a brief would be noise, so none is given.
 */
export function isSmallTalk(text, strength) {
  return queryTerms(text).length <= SHORT_PROMPT_TERMS && !codeIdentifiers(text).length && !strength.byName && !strength.topSpecific
}

/**
 * The likely code for a request; null when the request is too vague. With a token `budget` it is
 * the code itself (as the context tool gives it), otherwise path and line pointers only.
 */
export function promptBrief(db, prompt, { root = null, budget = 0 } = {}) {
  const text = String(prompt ?? '').slice(0, MAX_PROMPT_CHARS)
  if (isVague(text)) return null
  if (process.env.ARGOS_BRIEF === 'pack' && root) return taskPack(db, root, text)
  const result = search(db, text, { limit: BRIEF_FILES, symbolsPerFile: BRIEF_SYMBOLS })
  const strength = matchStrength(db, result)
  if (isSmallTalk(text, strength)) return null
  if (budget > 0 && root) {
    const ctx = buildContext(db, root, text, { budget })
    if (!ctx.spans.length) return null
    return ctx.weak ? `Argos index: ${ctx.text}` : `Argos index: the code most likely relevant to this request (a ranking, not a verdict):\n${ctx.text}`
  }
  const { files } = result
  if (!files.length) return null
  if (strength.weak) return weakBrief(files, strength)
  const out = ['Argos index: the code most likely relevant to this request (a ranking, not a verdict):']
  for (const f of files) {
    out.push(`${f.path} (${f.lines} lines)`)
    for (const s of f.symbols.filter((x) => !x.is_test)) {
      out.push(`  ${s.start_line}-${s.end_line}  ${(s.signature || `${s.kind} ${s.name}`).slice(0, 120)}`)
    }
  }
  out.push('Read those line ranges directly, or call mcp__argos__context for the code itself.')
  return out.join('\n')
}

/** A brief that says it is guessing: a few files, no line ranges, and which words were not found. */
function weakBrief(files, strength) {
  const missing = strength.missing.length ? ` Not in the code: ${strength.missing.slice(0, 8).join(', ')}.` : ''
  return [
    `Argos index: weak match (${strength.reason}).${missing} These files are guesses; search for the code yourself:`,
    ...files.slice(0, WEAK_BRIEF_FILES).map((f) => `${f.path} (${f.lines} lines)`),
  ].join('\n')
}

/** Definitions of the symbols a Grep pattern names; null when it names none. */
export function grepNote(db, pattern) {
  const names = [...new Set(String(pattern ?? '').match(/[A-Za-z_]\w*/g) ?? [])].filter((n) => n.length >= MIN_NAME)
  const defs = db.prepare(
    `SELECT s.name, s.kind, s.start_line, s.end_line, f.path FROM symbols s JOIN files f ON f.id = s.file_id
     WHERE s.name = ? AND s.is_test = 0 AND s.kind != 'section' ORDER BY f.rank DESC LIMIT 3`,
  )
  const uses = db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT file_id) AS files FROM refs WHERE name = ?')
  const out = []
  for (const name of names) {
    const found = defs.all(name)
    if (!found.length) continue
    const u = uses.get(name)
    const where = found.map((d) => `${d.path}:${d.start_line}-${d.end_line} (${d.kind})`).join(', ')
    out.push(`${name}: defined at ${where}; used ${u.n} times in ${u.files} files`)
    if (out.length >= GREP_NAMES) break
  }
  return out.length ? `Argos index:\n${out.join('\n')}` : null
}

const SEARCH_COMMAND = /(?:^|\s)(?:rg|grep|egrep|ag|ack|git\s+grep)\s+(.*)$/

/** A command line split at |, &&, ; and newlines that are not inside quotes. */
function shellSegments(command) {
  const out = []
  let quote = null
  let current = ''
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote) {
      if (c === quote) quote = null
    } else if (c === "'" || c === '"') {
      quote = c
    } else if (c === '|' || c === ';' || c === '\n' || (c === '&' && command[i + 1] === '&')) {
      out.push(current)
      current = ''
      if (c === '&') i++
      continue
    }
    current += c
  }
  return [...out, current]
}

/** The search pattern of a shell command that runs grep or rg, or null. */
export function bashPattern(command) {
  const parts = []
  for (const segment of shellSegments(String(command ?? ''))) {
    const m = segment.match(SEARCH_COMMAND)
    if (!m) continue
    const quoted = [...m[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((q) => q[1] ?? q[2])
    const bare = m[1].split(/\s+/).find((w) => w && !w.startsWith('-'))
    parts.push(...(quoted.length ? quoted : bare ? [bare] : []))
  }
  return parts.length ? parts.join('|') : null
}

/** The outline of an indexed file: its symbols with line ranges, nested ones indented. */
export function fileOutline(db, rel) {
  const file = db.prepare('SELECT id, lines FROM files WHERE path = ?').get(rel)
  if (!file) return null
  const symbols = db
    .prepare('SELECT name, kind, start_line, end_line, signature FROM symbols WHERE file_id = ? ORDER BY start_line, end_line DESC')
    .all(file.id)
  if (!symbols.length) return null
  const open = []
  const out = []
  for (const s of symbols.slice(0, OUTLINE_MAX_ENTRIES)) {
    while (open.length && open[open.length - 1] < s.start_line) open.pop()
    out.push(`${'  '.repeat(open.length)}${s.start_line}-${s.end_line}  ${(s.signature || `${s.kind} ${s.name}`).replace(/\s+/g, ' ').slice(0, 110)}`)
    open.push(s.end_line)
  }
  if (symbols.length > OUTLINE_MAX_ENTRIES) out.push(`… ${symbols.length - OUTLINE_MAX_ENTRIES} more symbols`)
  return { lines: file.lines, text: out.join('\n') }
}

// Files whose full read was turned into an outline, per session, so a second full read goes through.
const stateFile = (sessionId) => path.join(path.dirname(indexPath('/state')), 'hook-state', `${String(sessionId).replace(/[^\w-]/g, '')}.json`)
function readState(sessionId) {
  const file = stateFile(sessionId)
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
}
function writeState(sessionId, state) {
  const file = stateFile(sessionId)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(state))
}

/** For a full Read of a long indexed file, the denial that hands the agent its outline instead. */
/**
 * The outline note for the first full read of a long indexed file in this session, or null to let the
 * read through. Records the saving, and takes it back when the agent reads the whole file anyway.
 */
async function outlineFor(file, sessionId, howToRead) {
  const root = findRepoRoot(path.dirname(file))
  const rel = root && relativeTo(root, file)
  if (!rel || !existsSync(indexPath(root)) || !existsSync(file)) return null
  const index = openRepoIndex(root)
  let outline
  try {
    await index.refresh({ force: true })
    outline = fileOutline(index.db, rel)
  } finally {
    index.close()
  }
  if (!outline || outline.lines < OUTLINE_MIN_LINES) return null
  const state = readState(sessionId)
  if (file in state) {
    // the agent wants the whole file after all: the saving is undone
    if (state[file] > 0) recordSaving('outline-undone', root, state[file])
    writeState(sessionId, { ...state, [file]: 0 })
    return null
  }
  const fileTokens = tokensOf(readFileSync(file, 'utf8'))
  const size = Math.round(fileTokens / 1000)
  const reason = [
    `Argos: ${rel} has ${outline.lines} lines (about ${size}k tokens). Its outline, so you can read only the part you need:`,
    outline.text,
    howToRead,
  ].join('\n')
  const saved = Math.max(0, fileTokens - tokensOf(reason))
  writeState(sessionId, { ...state, [file]: saved })
  recordSaving('outline', root, saved)
  return reason
}

const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })

async function readOutline(payload) {
  const input = payload.tool_input ?? {}
  if (input.offset || input.limit || typeof input.file_path !== 'string' || !payload.session_id) return null
  const reason = await outlineFor(input.file_path, payload.session_id, 'Read again with offset and limit for those lines. Reading the whole file again works too.')
  return reason ? deny(reason) : null
}

const CD = /^\s*cd\s+([^\s'"`$;&|<>]+)\s*$/
const CAT = /^\s*cat\s+((?:[^\s'"`$;&|<>-][^\s'"`$;&|<>]*\s*)+)$/

/**
 * Files a shell command prints whole with cat, resolved against the working directory, or null when
 * the command does anything else. `cd dir && cat a b` counts; `cat a | head` does not (it is limited).
 */
export function catFiles(command, cwd) {
  let dir = cwd
  const files = []
  for (const segment of shellSegments(String(command ?? ''))) {
    if (!segment.trim()) continue
    const cd = segment.match(CD)
    if (cd && !files.length) {
      dir = path.resolve(dir, cd[1])
      continue
    }
    const cat = segment.match(CAT)
    if (!cat) return null
    files.push(...cat[1].trim().split(/\s+/).map((f) => path.resolve(dir, f)))
  }
  return files.length ? files : null
}

/** The outline note for `cat` of long files, the way readOutline handles the Read tool. */
async function catOutline(payload) {
  const files = payload.session_id && catFiles(shellCommand(payload), payload.cwd || process.cwd())
  if (!files) return null
  const notes = []
  for (const file of files) {
    const note = await outlineFor(file, payload.session_id, `Print those lines with sed -n 'START,ENDp' ${path.basename(file)} (or read them with offset and limit).`)
    if (note) notes.push(note)
  }
  if (!notes.length) return null
  return deny([...notes, 'Running the same cat again prints the files in full.'].join('\n\n'))
}

// Shell tools by agent: Claude Code and Codex hooks name theirs Bash; older Codex builds and other
// agents use these names, some with the command as an argv array.
const SHELL_TOOLS = new Set(['Bash', 'shell', 'local_shell', 'exec_command', 'run_terminal_cmd'])

/** The shell command line of a tool call, or null when the call is not a shell command. */
export function shellCommand(payload) {
  if (!SHELL_TOOLS.has(payload?.tool_name)) return null
  const command = payload.tool_input?.command
  if (typeof command === 'string') return command
  return Array.isArray(command) && typeof command.at(-1) === 'string' ? command.at(-1) : null
}

/** Handles one hook payload; returns the JSON to print, or null to print nothing. */
export async function runHook(payload, { self = `"${process.execPath}" "${process.argv[1]}"` } = {}) {
  if (payload?.hook_event_name === 'PreToolUse' && payload.tool_name === 'Read') return readOutline(payload)
  // only a string command can be rewritten in place
  if (payload?.hook_event_name === 'PreToolUse' && typeof payload.tool_input?.command === 'string' && shellCommand(payload)) {
    const outline = await catOutline(payload)
    if (outline) return outline
    if (process.env.ARGOS_SQUEEZE === '0') return null
    const command = squeezeCommand(payload.tool_input.command, `${self} squeeze`)
    return command ? { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...payload.tool_input, command } } } : null
  }
  const root = findRepoRoot(payload?.cwd || process.cwd())
  if (!root || !existsSync(indexPath(root))) return null // never build an index inside a hook
  if (payload?.hook_event_name === 'Stop') {
    logStop({ root, payload }) // the work tree as the agent left it, for the feedback log
    return null
  }
  const index = openRepoIndex(root)
  try {
    await index.refresh({ force: true })
    const event = payload.hook_event_name
    let context = null
    if (event === 'UserPromptSubmit') {
      context = promptBrief(index.db, payload.prompt, { root, budget: Number(process.env.ARGOS_HOOK_BUDGET) || 0 })
      logBrief(index.db, { root, payload, brief: context })
    }
    else if (event === 'PostToolUse' && payload.tool_name === 'Grep') context = grepNote(index.db, payload.tool_input?.pattern)
    else if (event === 'PostToolUse' && shellCommand(payload)) {
      const pattern = bashPattern(shellCommand(payload))
      if (pattern) context = grepNote(index.db, pattern)
    }
    return context ? { hookSpecificOutput: { hookEventName: event, additionalContext: context } } : null
  } finally {
    index.close()
  }
}
