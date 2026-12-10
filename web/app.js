// Wires the map views to the live event stream and fills the side panel.

import { createChart } from './chart.js'
import { indexMap, languageOf } from './geo.js'
import { createSea } from './sea3d.js'

const IDLE_AFTER_MS = 90_000
const LOG_ROWS = 10
const LEGEND_LANGS = 6
const VIEW_KEY = 'argos.view'
const REFRESH_MS = 15_000

const $ = (id) => document.getElementById(id)
const VERBS = { read: 'Reading', edit: 'Editing', write: 'Writing', search: 'Searching', run: 'Running', web: 'Browsing', agent: 'Delegating', mcp: 'Using tool', other: 'Using tool' }
const PAST = { read: 'read', edit: 'edited', write: 'wrote', search: 'searched', run: 'ran', web: 'web', agent: 'subagent', mcp: 'tool', other: 'tool' }

let byPath = new Map()
let state = null
let view = localStorage.getItem(VIEW_KEY) === 'chart' ? 'chart' : 'sea'

const tip = $('tip')
function showTip(file, ev) {
  if (!file) {
    tip.hidden = true
    return
  }
  const t = state?.files?.[file.path]
  const b = document.createElement('b')
  b.textContent = file.path
  const s = document.createElement('span')
  const visits = t ? ` · read ${t.reads}×, edited ${t.edits}×` : ''
  s.textContent = `${file.lines} lines · ${file.churn} commits${visits}`
  tip.replaceChildren(b, s)
  tip.style.left = `${ev.clientX + 14}px`
  tip.style.top = `${ev.clientY + 14}px`
  tip.hidden = false
}

const sea = createSea($('sea'), {
  onHover: showTip,
  onPick: (f) => {
    sea.focus(f)
    $('follow').hidden = false
  },
  onUserMove: () => {
    sea.setFollow(false)
    $('follow').hidden = false
  },
})
const chart = createChart($('chart'), { onHover: showTip, onPick: () => {} })

$('follow').addEventListener('click', () => {
  sea.setFollow(true)
  $('follow').hidden = true
})

function setView(next) {
  view = next
  localStorage.setItem(VIEW_KEY, view)
  document.body.classList.toggle('chart-on', view === 'chart')
  for (const b of document.querySelectorAll('.switch button')) b.setAttribute('aria-selected', String(b.dataset.view === view))
  sea.setActive(view === 'sea')
  chart.setActive(view === 'chart')
  if (view === 'chart') $('follow').hidden = true
}
for (const b of document.querySelectorAll('.switch button')) b.addEventListener('click', () => setView(b.dataset.view))

const fmtInt = new Intl.NumberFormat('en-US')
function fmtTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`
  return fmtInt.format(n)
}
function fmtTime(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function describe(ev) {
  const what = ev.file ?? ev.detail ?? ''
  const verb = PAST[ev.action] ?? 'tool'
  if (ev.action === 'search') return `${verb} “${ev.detail}”${ev.file ? ` in ${ev.file}` : ''}`
  if (ev.action === 'mcp' || ev.action === 'other') return `${ev.tool.replace(/^mcp__/, '').replace(/__/g, ' ')} ${what}`.trim()
  return `${verb} ${what}`.trim()
}

/** Files in the map the agent visited, in order, without repeats in a row. */
function routeFrom(log) {
  const route = []
  for (const ev of log) {
    const f = ev.file && byPath.get(ev.file)
    if (f && route[route.length - 1] !== f) route.push(f)
  }
  return route
}

function renderStatus(s) {
  const status = $('status')
  if (!s?.file) {
    status.textContent = 'waiting'
    status.className = 'status'
    return
  }
  const age = s.lastTs ? Date.now() - new Date(s.lastTs).getTime() : Infinity
  const live = age < IDLE_AFTER_MS
  status.textContent = live ? 'live' : s.lastTs ? `idle since ${fmtTime(s.lastTs)}` : 'idle'
  status.className = live ? 'status live' : 'status'
}

function renderLog(s) {
  $('log').replaceChildren(
    ...(s?.log ?? []).slice(-LOG_ROWS).map((ev) => {
      const li = document.createElement('li')
      if (ev.action === 'edit' || ev.action === 'write') li.className = 'edit'
      if (ev.subagent) li.classList.add('sub')
      const time = document.createElement('time')
      time.textContent = fmtTime(ev.ts)
      const text = document.createElement('span')
      text.textContent = describe(ev)
      text.title = text.textContent
      li.append(time, text)
      return li
    }),
  )
}

function renderStats(s) {
  const t = s?.totals
  const tokens = t ? t.input + t.output + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead : 0
  $('tokens').textContent = fmtTokens(tokens)
  $('tokens').title = t
    ? `input ${fmtInt.format(t.input)} · output ${fmtInt.format(t.output)} · cache write ${fmtInt.format(t.cacheWrite5m + t.cacheWrite1h)} · cache read ${fmtInt.format(t.cacheRead)}`
    : ''
  $('cost').textContent = `$${(t?.cost ?? 0).toFixed(2)}`
  $('cost').title = t?.unpricedModels?.length
    ? `No price known for ${t.unpricedModels.join(', ')}`
    : 'Estimated from Anthropic list prices. Subscription plans are not billed per token.'
  const files = Object.values(s?.files ?? {})
  const edited = files.filter((f) => f.edits).length
  $('touched').textContent = edited ? `${files.length} · ${edited} edited` : String(files.length)
  renderReading(s?.reading)
  renderSavings(s?.savings)
}

/** Tokens the hooks kept out of this session: outlines instead of whole files, squeezed test output. */
function renderSavings(v) {
  $('saved').textContent = v?.total ? fmtTokens(v.total) : '0'
  $('saved').title = v
    ? [`Outlines instead of whole files: ${fmtInt.format(v.outline)} tokens`, `Squeezed test and build output: ${fmtInt.format(v.squeeze)} tokens`, 'Each is also not resent on later turns.'].join('\n')
    : ''
}

/** Tokens of code the agent pulled in: whole files, search output and Argos answers. */
function renderReading(r) {
  const total = r ? r.read + r.search + r.argos : 0
  $('reading').textContent = r?.argosCalls ? `${fmtTokens(total)} · Argos ${fmtTokens(r.argos)}` : fmtTokens(total)
  $('reading').title = r
    ? [
        `Read: ${fmtInt.format(r.read)} tokens in ${r.readCalls} calls`,
        `Grep/Glob: ${fmtInt.format(r.search)} tokens in ${r.searchCalls} calls`,
        `Argos: ${fmtInt.format(r.argos)} tokens in ${r.argosCalls} calls`,
        ...(r.notRepeated ? [`Argos did not repeat ${fmtInt.format(r.notRepeated)} tokens the agent already had`] : []),
      ].join('\n')
    : ''
}

function renderPanel() {
  renderStatus(state)
  const cur = state?.log?.[state.log.length - 1]
  $('now-verb').textContent = cur
    ? (VERBS[cur.action] ?? 'Working')
    : state?.file
      ? 'Session found, no tool calls yet'
      : 'Waiting for a Claude Code session in this repository'
  $('now-file').textContent = cur ? (cur.file ?? cur.detail ?? cur.tool) : ''
  renderLog(state)
  renderStats(state)
}

function renderLegend() {
  const counts = new Map()
  for (const f of byPath.values()) {
    const l = languageOf(f.path)
    const c = counts.get(l.name) ?? { ...l, n: 0 }
    counts.set(l.name, { ...c, n: c.n + 1 })
  }
  const top = [...counts.values()].sort((a, b) => b.n - a.n).slice(0, LEGEND_LANGS)
  const note = document.createElement('p')
  note.textContent = 'Height: how often a file changed. Yellow: read by the agent. Pink: edited.'
  $('legend').replaceChildren(
    note,
    ...top.map((l) => {
      const span = document.createElement('span')
      const i = document.createElement('i')
      i.style.background = l.color
      span.append(i, l.name)
      return span
    }),
  )
}

function applyState(next, { animate }) {
  state = next
  const touched = state.files ?? {}
  sea.setTouched(touched)
  chart.setTouched(touched)
  const route = routeFrom(state.log ?? [])
  chart.setRoute(route)
  const last = route[route.length - 1]
  if (last && last !== sea.current) sea.sailTo(last, { instant: !animate })
  renderPanel()
}

async function loadMap() {
  const res = await fetch('/api/map')
  if (!res.ok) throw new Error(`map request failed: ${res.status}`)
  const map = await res.json()
  byPath = indexMap(map)
  $('repo').textContent = map.repo
  $('sub').textContent = `${map.fileCount} files · ${map.islands.length} islands`
  document.title = `${map.repo} · Argos`
  sea.setMap(map)
  chart.setMap(map)
  renderLegend()
  $('empty').hidden = map.fileCount > 0
  $('empty').textContent = 'No text files found in this repository.'
}

function connect() {
  const es = new EventSource('/api/events')
  es.addEventListener('state', (e) => applyState(JSON.parse(e.data), { animate: false }))
  es.addEventListener('events', (e) => applyState(JSON.parse(e.data).state, { animate: true }))
  es.addEventListener('map', async () => {
    await loadMap()
    if (state) applyState(state, { animate: false })
  })
  es.addEventListener('error', () => {
    $('status').textContent = 'reconnecting…'
    $('status').className = 'status'
  })
}

setInterval(renderPanel, REFRESH_MS) // keeps "live" and "idle" honest between events

try {
  await loadMap()
  setView(view)
  connect()
} catch (err) {
  $('empty').hidden = false
  $('empty').textContent = `Could not load the map: ${err.message}`
}
