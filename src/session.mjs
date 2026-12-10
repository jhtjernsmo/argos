// Follows Claude Code session logs (~/.claude/projects/<encoded cwd>/<session>.jsonl)
// and turns new lines into map events: which file the agent touched, and token usage.

import { closeSync, existsSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

const POLL_MS = 700
const CHUNK_BYTES = 16 * 1024 * 1024

const ACTIONS = {
  Read: 'read',
  NotebookRead: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Write: 'write',
  Grep: 'search',
  Glob: 'search',
  Bash: 'run',
  WebFetch: 'web',
  WebSearch: 'web',
  Task: 'agent',
  Agent: 'agent',
}

/** Claude Code names a project folder after its working directory with every non-alphanumeric character as '-'. */
export function encodeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

export function claudeProjectsDir(home = homedir()) {
  return path.join(home, '.claude', 'projects')
}

/** Path of `file` relative to `root`, or null when it lies outside it. */
export function relativeTo(root, file) {
  if (!file || typeof file !== 'string') return null
  const abs = path.isAbsolute(file) ? file : path.join(root, file)
  return inside(root, abs) ?? inside(realOrSelf(root), realOrSelf(abs))
}

// git gives the real path of a repository; an agent may name its files through a symlink
// (on macOS /var is a link to /private/var), so both sides are also compared as real paths.
function realOrSelf(p) {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}

function inside(root, abs) {
  const rel = path.relative(root, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return rel.split(path.sep).join('/')
}

function shorten(text, max = 80) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** A short, home-relative form of a path outside the repository, e.g. ~/…/other/src/x.ts. */
export function shortPath(file, home = homedir()) {
  const tilde = file.startsWith(home) ? `~${file.slice(home.length)}` : file
  const parts = tilde.split('/')
  return parts.length > 4 ? [parts[0], '…', ...parts.slice(-3)].join('/') : tilde
}

function toolEvent(block, line, root) {
  const input = block.input ?? {}
  const action = ACTIONS[block.name] ?? (block.name?.startsWith('mcp__') ? 'mcp' : 'other')
  const target = input.file_path ?? input.notebook_path ?? (action === 'search' ? input.path : null)
  const file = relativeTo(root, target)
  let detail = ''
  if (action === 'search') detail = shorten(input.pattern ?? input.query)
  else if (action === 'run') detail = shorten(input.description || input.command)
  else if (action === 'web') detail = shorten(input.url ?? input.query)
  else if (action === 'agent') detail = shorten(input.description)
  else if (!file && target) detail = shorten(shortPath(String(target)))
  return {
    kind: 'tool',
    id: block.id,
    ts: line.timestamp,
    tool: block.name,
    action,
    file,
    detail,
    subagent: Boolean(line.isSidechain),
  }
}

function usageEvent(line) {
  const u = line.message?.usage
  if (!u) return null
  const cc = u.cache_creation ?? {}
  const write1h = cc.ephemeral_1h_input_tokens ?? 0
  const write5m = cc.ephemeral_5m_input_tokens ?? Math.max(0, (u.cache_creation_input_tokens ?? 0) - write1h)
  return {
    kind: 'usage',
    messageId: line.message.id ?? line.requestId ?? line.uuid,
    ts: line.timestamp,
    model: line.message.model,
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cacheWrite5m: write5m,
    cacheWrite1h: write1h,
    cacheRead: u.cache_read_input_tokens ?? 0,
  }
}

function insideRoot(root, dir) {
  return path.resolve(dir) === path.resolve(root) || relativeTo(root, dir) !== null
}

/**
 * Map events from one parsed log line. Unless `anyCwd` is set, lines from sessions that ran
 * outside `root` give none (project folder names are ambiguous: "app-web" could be app/web).
 */
const CHARS_PER_TOKEN = 3.6
const NOT_REPEATED = /(\d+) tokens of code you already have were not repeated/

function resultText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? (c.text ?? '') : '')).join('\n')
  return ''
}

/** Size of each tool result, so the map can show how much code the agent pulled into its context. */
function resultEvents(line) {
  const events = []
  for (const block of Array.isArray(line.message.content) ? line.message.content : []) {
    if (block?.type !== 'tool_result') continue
    const text = resultText(block.content)
    events.push({
      kind: 'result',
      toolUseId: block.tool_use_id,
      ts: line.timestamp,
      tokens: Math.ceil(text.length / CHARS_PER_TOKEN),
      notRepeated: Number(text.match(NOT_REPEATED)?.[1] ?? 0),
      subagent: Boolean(line.isSidechain),
    })
  }
  return events
}

const BRIEF_HEAD = 'Argos index:'
const BRIEF_FILE = /^(\S.*) \(\d+ lines\)$/
const BRIEF_SPAN = /^ {2}\d+-\d+ {2}/

/** The brief the prompt hook gave: one step naming the files it suggested. */
function briefEvent(line) {
  const a = line.attachment
  if (a?.type !== 'hook_additional_context' || a.hookEvent !== 'UserPromptSubmit') return null
  const text = (a.content ?? []).find((c) => typeof c === 'string' && c.startsWith(BRIEF_HEAD))
  if (!text) return null
  const lines = text.split('\n')
  const files = lines.map((l) => BRIEF_FILE.exec(l)?.[1]).filter(Boolean)
  const spans = lines.filter((l) => BRIEF_SPAN.test(l)).length
  return { kind: 'tool', id: line.uuid, ts: line.timestamp, tool: 'argos', action: 'brief', file: null, files, detail: `${files.length} files, ${spans} functions`, subagent: false }
}

export function eventsFromLine(line, root, { anyCwd = false } = {}) {
  if (!line) return []
  if (!anyCwd && line.cwd && !insideRoot(root, line.cwd)) return []
  if (line.type === 'attachment') {
    const brief = briefEvent(line)
    return brief ? [brief] : []
  }
  if (!line.message) return []
  if (line.type === 'user') return resultEvents(line)
  if (line.type !== 'assistant') return []
  const events = []
  for (const block of line.message.content ?? []) {
    if (block?.type === 'tool_use') events.push(toolEvent(block, line, root))
  }
  const usage = usageEvent(line)
  if (usage) events.push(usage)
  return events
}

/** Project folders whose sessions may have run inside `root` (the root itself or a subfolder). */
export function candidateDirs(root, projectsDir = claudeProjectsDir()) {
  if (!existsSync(projectsDir)) return []
  const prefix = encodeProjectDir(root)
  return readdirSync(projectsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && (d.name === prefix || d.name.startsWith(`${prefix}-`)))
    .map((d) => path.join(projectsDir, d.name))
}

/** The most recently written session log for `root`, or null. */
export function latestSession(root, projectsDir = claudeProjectsDir()) {
  let best = null
  for (const dir of candidateDirs(root, projectsDir)) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue
      const file = path.join(dir, name)
      const mtime = statSync(file).mtimeMs
      if (!best || mtime > best.mtime) best = { file, mtime }
    }
  }
  return best?.file ?? null
}

/** Splits a chunk into complete JSON lines, returning the unfinished tail to keep for next time. */
export function splitLines(pending, chunk) {
  const text = pending + chunk
  const parts = text.split('\n')
  const rest = parts.pop()
  const lines = []
  for (const p of parts) {
    if (!p.includes('"assistant"') && !p.includes('"tool_result"') && !p.includes('"hook_additional_context"')) continue // tool calls, usage, tool results and the brief
    try {
      lines.push(JSON.parse(p))
    } catch {
      // a corrupt or foreign line; skip it
    }
  }
  return { lines, rest }
}

/** Reads `file` from `offset` to its end in chunks, calling onChunk(buffer) for each. Returns the new offset. */
export function readFrom(file, offset, onChunk) {
  const size = statSync(file).size
  if (size <= offset) return size
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(Math.min(CHUNK_BYTES, size - offset))
    let pos = offset
    while (pos < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos)
      if (n <= 0) break
      onChunk(buf.subarray(0, n))
      pos += n
    }
    return pos
  } finally {
    closeSync(fd)
  }
}

/**
 * Watches the newest session for `root`. Calls onSession(file) when it switches to a session,
 * then onEvents(events, { replay }) where replay is true for the history read right after a switch.
 */
export function watchSessions(root, { onSession, onEvents, projectsDir = claudeProjectsDir(), fixedFile = null }) {
  let current = null
  let offset = 0
  let pending = ''
  let replay = false
  let decoder = new StringDecoder('utf8') // keeps multi-byte characters split across chunks intact
  const tick = () => {
    try {
      const file = fixedFile ?? latestSession(root, projectsDir)
      if (!file) return
      if (file !== current) {
        current = file
        offset = 0
        pending = ''
        decoder = new StringDecoder('utf8')
        replay = true
        onSession(file)
      }
      if (statSync(current).size < offset) {
        offset = 0 // the log was truncated or replaced
        pending = ''
        decoder = new StringDecoder('utf8')
      }
      const events = []
      offset = readFrom(current, offset, (chunk) => {
        const split = splitLines(pending, decoder.write(chunk))
        pending = split.rest
        for (const l of split.lines) events.push(...eventsFromLine(l, root, { anyCwd: Boolean(fixedFile) }))
      })
      if (events.length || replay) onEvents(events, { replay })
      replay = false
    } catch (err) {
      process.stderr.write(`argos: could not read session log: ${err.message}\n`)
    }
  }
  tick()
  const timer = setInterval(tick, POLL_MS)
  return () => clearInterval(timer)
}
