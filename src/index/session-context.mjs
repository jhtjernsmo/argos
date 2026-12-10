// What the agent already has in its context, read from the Claude Code session log as it grows:
// lines it read with Read, files it wrote, and code Argos itself returned. Context answers then
// skip code the agent has already seen, and the files it is working on steer the search.
//
// Only the main conversation counts (subagents have their own context), and everything is
// forgotten when the conversation is compacted or a file changes on disk after it was read.

import { statSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { claudeProjectsDir, latestSession, readFrom, relativeTo } from '../session.mjs'

const READ_DEFAULT_LINES = 2000 // what Claude Code's Read shows without a limit
const WHOLE_FILE = Number.MAX_SAFE_INTEGER
const SEED_FILES = 8
const TOUCH = { read: 1, edit: 3 }
const MTIME_SLACK_MS = 1000
const ARGOS_TOOL = /^mcp__.*argos.*__(context|symbol)$/
const MAX_PROMPT_CHARS = 4000
// text Claude Code puts in user turns that the user did not type
const NOT_TYPED = /^\s*<(command-|local-command|system-reminder|task-notification|bash-)/

/** Line ranges an Argos answer showed: each "### path:a-b" block minus its "… lines x-y not shown" gaps. */
export function parseShownRanges(text) {
  const out = []
  let current = null
  for (const line of text.split('\n')) {
    const head = line.match(/^### (\S+):(\d+)-(\d+)(?:\s|$)/)
    if (head) {
      current = { path: head[1], ranges: [[Number(head[2]), Number(head[3])]] }
      out.push(current)
      continue
    }
    if (line.startsWith('### ')) current = null
    const gap = current && line.match(/^\s*… lines (\d+)-(\d+) not shown$/)
    if (gap) current.ranges = subtract(current.ranges, [Number(gap[1]), Number(gap[2])])
  }
  return out
}

function subtract(ranges, [a, b]) {
  return ranges.flatMap(([x, y]) => {
    if (b < x || a > y) return [[x, y]]
    return [...(a > x ? [[x, a - 1]] : []), ...(b < y ? [[b + 1, y]] : [])]
  })
}

function merge(ranges) {
  const out = []
  for (const r of [...ranges].sort((p, q) => p[0] - q[0])) {
    const last = out[out.length - 1]
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1])
    else out.push([...r])
  }
  return out
}

/** True when every [a, b] range in `need` lies inside `have`. */
export function covered(have, need) {
  return need.every(([a, b]) => have.some(([x, y]) => x <= a && b <= y))
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : (c?.text ?? ''))).join('\n')
  return ''
}

/**
 * Follows the newest session log of `root`. Call update() before using knownRanges() or seedFiles();
 * it reads only what was appended since the last call.
 */
export function createSessionTracker(root, { projectsDir = claudeProjectsDir(), file: fixedFile = null } = {}) {
  let current = null
  let offset = 0
  let pending = ''
  let decoder = new StringDecoder('utf8')
  const tools = new Map() // tool_use id -> tool name
  const known = new Map() // path -> { ranges, at }
  const touched = new Map() // path -> { score, at }
  let prompt = null // the user's latest request

  const rel = (p) => (p ? relativeTo(root, String(p)) : null)
  const insideRoot = (cwd) => !cwd || path.resolve(cwd) === path.resolve(root) || relativeTo(root, cwd) !== null
  const touch = (p, weight, at) => touched.set(p, { score: (touched.get(p)?.score ?? 0) + weight, at })
  const addKnown = (p, ranges, at) => known.set(p, { ranges: merge([...(known.get(p)?.ranges ?? []), ...ranges]), at })

  function reset() {
    tools.clear()
    known.clear()
    touched.clear()
  }

  function onToolUse(block, at) {
    tools.set(block.id, block.name)
    const input = block.input ?? {}
    const p = rel(input.file_path)
    if (!p) return
    if (block.name === 'Read') {
      const start = Math.max(1, Number(input.offset) || 1)
      addKnown(p, [[start, start + (Number(input.limit) || READ_DEFAULT_LINES) - 1]], at)
      touch(p, TOUCH.read, at)
    } else if (block.name === 'Write') {
      known.set(p, { ranges: [[1, WHOLE_FILE]], at })
      touch(p, TOUCH.edit, at)
    } else if (block.name === 'Edit' || block.name === 'MultiEdit' || block.name === 'NotebookEdit') {
      known.delete(p) // line numbers moved; what the agent saw no longer lines up
      touch(p, TOUCH.edit, at)
    }
  }

  function onToolResult(block, at) {
    if (!ARGOS_TOOL.test(tools.get(block.tool_use_id) ?? '') || block.is_error) return
    for (const { path: p, ranges } of parseShownRanges(textOf(block.content))) addKnown(p, ranges, at)
  }

  function onPrompt(line) {
    const c = line.message?.content
    const text = typeof c === 'string' ? c : Array.isArray(c) && !c.some((b) => b?.type === 'tool_result') ? textOf(c) : ''
    if (text.trim() && !NOT_TYPED.test(text)) prompt = text.trim().slice(0, MAX_PROMPT_CHARS)
  }

  function onLine(line) {
    if (!line || line.isSidechain) return
    if (line.type === 'system' && line.subtype === 'compact_boundary') return reset()
    if (!insideRoot(line.cwd)) return
    if (line.type === 'user' && !line.isMeta) onPrompt(line)
    const at = Date.parse(line.timestamp) || Date.now()
    for (const block of Array.isArray(line.message?.content) ? line.message.content : []) {
      if (line.type === 'assistant' && block?.type === 'tool_use') onToolUse(block, at)
      if (line.type === 'user' && block?.type === 'tool_result') onToolResult(block, at)
    }
  }

  function onText(text) {
    const parts = (pending + text).split('\n')
    pending = parts.pop()
    for (const p of parts) {
      if (!p) continue
      try {
        onLine(JSON.parse(p))
      } catch {
        // a corrupt or foreign line; skip it
      }
    }
  }

  return {
    /** Reads what the session log gained since the last call. Never throws. */
    update() {
      try {
        const file = fixedFile ?? latestSession(root, projectsDir)
        if (!file) return
        if (file !== current || statSync(file).size < offset) {
          current = file
          offset = 0
          pending = ''
          decoder = new StringDecoder('utf8')
          prompt = null
          reset()
        }
        offset = readFrom(current, offset, (chunk) => onText(decoder.write(chunk)))
      } catch (err) {
        process.stderr.write(`argos: could not read session log: ${err.message}\n`)
      }
    },
    /** Lines of `p` the agent has seen and that have not changed on disk since. */
    knownRanges(p) {
      const k = known.get(p)
      if (!k) return []
      try {
        if (statSync(path.join(root, p)).mtimeMs > k.at + MTIME_SLACK_MS) {
          known.delete(p)
          return []
        }
      } catch {
        return []
      }
      return k.ranges
    },
    /** Files the agent works on, edits first, then the most recently touched. */
    seedFiles() {
      return [...touched]
        .sort((a, b) => b[1].score - a[1].score || b[1].at - a[1].at)
        .slice(0, SEED_FILES)
        .map(([p]) => p)
    },
    /** What the user last asked for in this conversation (kept across compaction), or null. */
    lastPrompt() {
      return prompt
    },
    get session() {
      return current
    },
  }
}
