// `argos uninstall`: undoes `argos init` in a repository and deletes its index. Everything else in the
// files init touched is kept; a file is deleted only when nothing but the Argos part was left in it.
// With `all`, the whole cache folder goes too: every index, the savings log and the feedback log.

import { existsSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  AGENTS_FILE, CLAUDE_FILE, CODEX_CONFIG, CODEX_HOOKS_FILE, CURSOR_MCP, MARKER, MCP_FILE, SETTINGS_FILE, isArgosHook, readJson, writeJson,
} from './init.mjs'
import { indexPath } from './index/store.mjs'

const OWN_FOLDERS = new Set(['.claude', '.codex', '.cursor'])

/** Writes `text`, or deletes the file when nothing but whitespace is left, and then its agent folder if empty. */
function writeOrDelete(file, text) {
  if (text.trim()) {
    writeFileSync(file, text)
    return 'removed Argos'
  }
  rmSync(file)
  const folder = path.dirname(file)
  if (OWN_FOLDERS.has(path.basename(folder)) && !readdirSync(folder).length) rmdirSync(folder)
  return 'deleted (only Argos was in it)'
}

/** Removes the note block init added: from the marker to the next heading of another section. */
export function removeNote(file) {
  if (!existsSync(file)) return null
  const text = readFileSync(file, 'utf8')
  const start = text.indexOf(MARKER)
  if (start < 0) return null
  const rest = text.slice(start + MARKER.length)
  const headings = [...rest.matchAll(/^#{1,6} .*$/gm)]
  const next = headings.find((m, i) => i > 0 || !/^## Code search\s*$/.test(m[0]))
  const end = next ? start + MARKER.length + next.index : text.length
  const kept = `${text.slice(0, start).replace(/\n+$/, '\n')}${next ? `\n${text.slice(end)}` : ''}`
  return writeOrDelete(file, kept.replace(/^\n+/, ''))
}

function removeMcpServer(file) {
  const config = readJson(file)
  if (config === null) return 'left alone (not valid JSON); remove "argos" under mcpServers yourself'
  if (!config.mcpServers?.argos) return null
  const { argos, ...servers } = config.mcpServers
  const { mcpServers, ...rest } = config
  const next = Object.keys(servers).length ? { ...rest, mcpServers: servers } : rest
  if (!Object.keys(next).length) return writeOrDelete(file, '')
  writeJson(file, next)
  return 'removed Argos'
}

function removeHooks(file) {
  const settings = readJson(file)
  if (settings === null) return 'left alone (not valid JSON); remove the "argos … hook" entries yourself'
  if (!settings.hooks) return null
  const hooks = {}
  let removed = 0
  for (const [event, entries] of Object.entries(settings.hooks)) {
    const kept = []
    for (const entry of entries ?? []) {
      const own = (entry.hooks ?? []).filter((h) => !isArgosHook(h))
      removed += (entry.hooks ?? []).length - own.length
      if (own.length) kept.push({ ...entry, hooks: own })
    }
    if (kept.length) hooks[event] = kept
  }
  if (!removed) return null
  const { hooks: _, ...rest } = settings
  const next = Object.keys(hooks).length ? { ...rest, hooks } : rest
  if (!Object.keys(next).length) return writeOrDelete(file, '')
  writeJson(file, next)
  return 'removed Argos'
}

/** Removes the [mcp_servers.argos] table (up to the next table) from a Codex config. */
function removeCodexMcp(file) {
  if (!existsSync(file)) return null
  const lines = readFileSync(file, 'utf8').split('\n')
  const start = lines.findIndex((l) => l.trim() === '[mcp_servers.argos]')
  if (start < 0) return null
  let end = start + 1
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++
  const kept = [...lines.slice(0, start), ...lines.slice(end)].join('\n').replace(/\n{3,}/g, '\n\n')
  return writeOrDelete(file, kept)
}

function removeIndex(root) {
  const file = indexPath(root)
  const parts = [file, `${file}-wal`, `${file}-shm`].filter(existsSync)
  if (!parts.length) return null
  for (const p of parts) rmSync(p, { force: true })
  return 'deleted'
}

/**
 * Undoes init in `root` and deletes its index (unless `keepIndex`). With `all`, also deletes the whole
 * cache folder. Returns [{ file, result }] for everything that was changed.
 */
export function uninstallRepo(root, { keepIndex = false, all = false } = {}) {
  const at = (f) => path.join(root, f)
  const steps = [
    [CLAUDE_FILE, () => removeNote(at(CLAUDE_FILE))],
    [AGENTS_FILE, () => removeNote(at(AGENTS_FILE))],
    [MCP_FILE, () => removeMcpServer(at(MCP_FILE))],
    [SETTINGS_FILE, () => removeHooks(at(SETTINGS_FILE))],
    [CODEX_CONFIG, () => removeCodexMcp(at(CODEX_CONFIG))],
    [CODEX_HOOKS_FILE, () => removeHooks(at(CODEX_HOOKS_FILE))],
    [CURSOR_MCP, () => removeMcpServer(at(CURSOR_MCP))],
  ]
  if (!keepIndex) steps.push(['index', () => removeIndex(root)])
  const out = []
  for (const [file, run] of steps) {
    const result = run()
    if (result) out.push({ file, result })
  }
  if (all) {
    const cache = path.dirname(indexPath(root))
    if (existsSync(cache)) {
      rmSync(cache, { recursive: true, force: true })
      out.push({ file: cache, result: 'deleted (every index, the savings log and the feedback log)' })
    }
  }
  return out
}
