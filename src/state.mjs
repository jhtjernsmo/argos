// The live picture of one agent session: what it touched, recent steps, tokens and cost.

import { costOf, priceFor } from './pricing.mjs'

const LOG_SIZE = 40
const TOKEN_FIELDS = ['input', 'output', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead']

function emptyTotals() {
  return { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, cost: 0, unpricedModels: [] }
}

function emptyReading() {
  return { read: 0, readCalls: 0, search: 0, searchCalls: 0, argos: 0, argosCalls: 0, notRepeated: 0 }
}

export function createSession(file = null) {
  return {
    file, totals: emptyTotals(), usage: new Map(), files: new Map(), log: [], current: null, firstTs: null, lastTs: null, models: new Set(),
    tools: new Map(), results: new Set(), reading: emptyReading(), suggested: [], steps: 0,
  }
}

/** Which bucket a tool's result counts towards: code the agent read, searched, or got from Argos. */
function readingKind(tool) {
  if (!tool) return null
  if (/^mcp__.*argos/.test(tool.tool)) return 'argos'
  if (tool.action === 'read') return 'read'
  if (tool.action === 'search') return 'search'
  return null
}

function applyResult(state, ev) {
  if (state.results.has(ev.toolUseId)) return
  const kind = readingKind(state.tools.get(ev.toolUseId))
  if (!kind) return
  state.results.add(ev.toolUseId)
  const r = state.reading
  state.reading = { ...r, [kind]: r[kind] + ev.tokens, [`${kind}Calls`]: r[`${kind}Calls`] + 1, notRepeated: r.notRepeated + ev.notRepeated }
}

function applyUsage(state, ev) {
  // Claude Code writes one line per content block, each repeating the message usage: count a message once.
  const before = state.usage.get(ev.messageId)
  const totals = { ...state.totals }
  if (before) {
    for (const k of TOKEN_FIELDS) totals[k] -= before[k]
    totals.cost -= costOf(before)
  }
  for (const k of TOKEN_FIELDS) totals[k] += ev[k]
  totals.cost += costOf(ev)
  state.usage.set(ev.messageId, ev)
  if (ev.model) {
    state.models.add(ev.model)
    if (!priceFor(ev.model) && !totals.unpricedModels.includes(ev.model)) totals.unpricedModels = [...totals.unpricedModels, ev.model]
  }
  state.totals = totals
}

function applyTool(state, ev) {
  if (ev.id) state.tools.set(ev.id, { tool: ev.tool, action: ev.action })
  if (state.log.some((e) => e.id === ev.id)) return
  state.log = [...state.log, ev].slice(-LOG_SIZE)
  state.steps += 1
  if (ev.action === 'brief') state.suggested = [...new Set([...state.suggested, ...ev.files])]
  if (!ev.file) return
  const prev = state.files.get(ev.file) ?? { reads: 0, edits: 0, last: null }
  const touched = ev.action === 'edit' || ev.action === 'write'
  state.files.set(ev.file, {
    reads: prev.reads + (ev.action === 'read' ? 1 : 0),
    edits: prev.edits + (touched ? 1 : 0),
    last: ev.ts,
  })
  state.current = ev
}

/** Applies events to the session state in place and returns it. */
export function applyEvents(state, events) {
  for (const ev of events) {
    if (ev.kind === 'usage') applyUsage(state, ev)
    else if (ev.kind === 'tool') applyTool(state, ev)
    else if (ev.kind === 'result') applyResult(state, ev)
    if (ev.ts && (!state.lastTs || ev.ts > state.lastTs)) state.lastTs = ev.ts
    if (ev.ts && (!state.firstTs || ev.ts < state.firstTs)) state.firstTs = ev.ts
  }
  return state
}

/** A JSON-friendly copy for the browser. */
export function snapshot(state) {
  return {
    file: state.file,
    totals: state.totals,
    files: Object.fromEntries(state.files),
    log: state.log,
    current: state.current,
    firstTs: state.firstTs,
    lastTs: state.lastTs,
    models: [...state.models],
    reading: state.reading,
    suggested: state.suggested,
    steps: state.steps,
  }
}
