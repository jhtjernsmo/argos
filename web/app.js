// Live view: lays the repository out as folder areas and file boxes, lights up what the agent
// reads and edits, and lists the session's steps with tokens, cost and what Argos saved.

import { squarify } from './treemap.js'

const IDLE_AFTER_MS = 90_000
const REFRESH_MS = 15_000
const LOG_ROWS = 60
const AREA_PAD = 4
const AREA_TITLE = 20
const MIN_AREA_FOR_FILES = { w: 20, h: 30 }
const MIN_BOX_FOR_LABEL = { w: 70, h: 22 }
const RESIZE_DELAY_MS = 120

const $ = (id) => document.getElementById(id)
const KIND = { brief: 'brief', read: 'read', edit: 'edit', write: 'write', search: 'grep', run: 'run', web: 'web', agent: 'agent', mcp: 'tool', other: 'tool' }

let map = null
let state = null
const boxes = new Map() // path -> element

const fmtInt = new Intl.NumberFormat('en-US')
function fmtTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return fmtInt.format(n)
}
function fmtTime(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function el(tag, className, text) {
  const e = document.createElement(tag)
  if (className) e.className = className
  if (text !== undefined) e.textContent = text
  return e
}

const tip = $('tip')
function showTip(file, ev) {
  const seen = state?.files?.[file.path]
  const visits = seen ? ` · read ${seen.reads}×, edited ${seen.edits}×` : ''
  tip.replaceChildren(el('b', '', file.path), el('span', '', `${fmtInt.format(file.lines)} lines · ${file.churn} commits${visits}`))
  tip.style.left = `${Math.min(ev.clientX + 14, innerWidth - 300)}px`
  tip.style.top = `${ev.clientY + 14}px`
  tip.hidden = false
}

function placeArea(root, area) {
  const node = el('div', 'area')
  Object.assign(node.style, { left: `${area.x}px`, top: `${area.y}px`, width: `${area.w}px`, height: `${area.h}px` })
  node.append(el('span', '', area.name))
  root.append(node)
  if (area.w < MIN_AREA_FOR_FILES.w || area.h < MIN_AREA_FOR_FILES.h) return
  const inner = { x: AREA_PAD, y: AREA_TITLE, w: area.w - AREA_PAD * 2, h: area.h - AREA_TITLE - AREA_PAD }
  for (const f of squarify(area.files.map((x) => ({ ...x, value: x.lines })), inner)) {
    const box = el('div', 'f')
    Object.assign(box.style, { left: `${f.x}px`, top: `${f.y}px`, width: `${Math.max(0, f.w - 2)}px`, height: `${Math.max(0, f.h - 2)}px` })
    if (f.w > MIN_BOX_FOR_LABEL.w && f.h > MIN_BOX_FOR_LABEL.h) box.append(el('label', '', f.path.split('/').pop()))
    box.addEventListener('mousemove', (ev) => showTip(f, ev))
    box.addEventListener('mouseleave', () => {
      tip.hidden = true
    })
    node.append(box)
    boxes.set(f.path, box)
  }
}

function drawMap() {
  const root = $('map')
  root.replaceChildren()
  boxes.clear()
  if (!map) return
  const rect = { x: 0, y: 0, w: root.clientWidth, h: root.clientHeight }
  for (const area of squarify(map.groups.map((g) => ({ ...g, value: g.lines })), rect)) placeArea(root, area)
  paintFiles()
}

function paintFiles() {
  const touched = state?.files ?? {}
  const now = state?.current?.file
  const suggested = new Set(state?.suggested ?? [])
  for (const [p, box] of boxes) {
    const t = touched[p]
    box.classList.toggle('hint', suggested.has(p))
    box.classList.toggle('edit', Boolean(t?.edits))
    box.classList.toggle('read', Boolean(t?.reads) && !t?.edits)
    box.classList.toggle('now', p === now)
  }
}

function renderStatus() {
  const node = $('status')
  const text = $('status-text')
  if (!state?.file) {
    node.className = 'live'
    text.textContent = 'Waiting for a Claude Code session in this repository'
    return
  }
  const live = state.lastTs && Date.now() - Date.parse(state.lastTs) < IDLE_AFTER_MS
  node.className = live ? 'live on' : 'live'
  const since = state.firstTs ? ` · started ${fmtTime(state.firstTs)}` : ''
  text.textContent = live ? `Following Claude Code session${since}` : `Session idle since ${fmtTime(state.lastTs)}${since}`
}

function describe(ev) {
  if (ev.action === 'mcp' || ev.action === 'other') return `${ev.tool.replace(/^mcp__(plugin_)?/, '').replace(/__/g, ' ')} ${ev.detail ?? ''}`.trim()
  if (ev.action === 'search') return `${ev.detail ?? ''}${ev.file ? ` in ${ev.file}` : ''}`
  return ev.file ?? ev.detail ?? ''
}

function renderLog() {
  const rows = (state?.log ?? []).slice(-LOG_ROWS).reverse()
  if (!rows.length) {
    $('log').replaceChildren(el('li', 'empty-row', 'Steps show up here as the agent works.'))
    return
  }
  $('log').replaceChildren(
    ...rows.map((ev) => {
      const argos = /argos/.test(ev.tool ?? '') && ev.action !== 'brief'
      const li = el('li', ev.subagent ? 'sub' : '')
      const d = el('span', 'd', describe(ev))
      d.title = d.textContent
      li.append(el('time', '', fmtTime(ev.ts)), el('span', `k ${argos ? 'argos' : ev.action}`, argos ? 'argos' : (KIND[ev.action] ?? 'tool')), d)
      return li
    }),
  )
}

function renderNumbers() {
  const t = state?.totals
  const tokens = t ? t.input + t.output + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead : 0
  $('steps').textContent = fmtInt.format(state?.steps ?? 0)
  $('tokens').textContent = fmtTokens(tokens)
  $('tokens').title = t
    ? `input ${fmtInt.format(t.input)} · output ${fmtInt.format(t.output)} · cache write ${fmtInt.format(t.cacheWrite5m + t.cacheWrite1h)} · cache read ${fmtInt.format(t.cacheRead)}`
    : ''
  $('cost').textContent = `$${(t?.cost ?? 0).toFixed(3)}`
  $('cost').title = t?.unpricedModels?.length ? `No price known for ${t.unpricedModels.join(', ')}` : 'Estimated from list prices. Subscription plans are not billed per token.'
  const v = state?.savings ?? { total: 0, outline: 0, squeeze: 0 }
  const argos = state?.reading?.argos ?? 0
  $('saved').textContent = fmtTokens(v.total)
  $('saved').title = 'Tokens the hooks kept out of the conversation. Each is also not resent on later turns.'
  const top = Math.max(v.outline, v.squeeze, argos, 1)
  for (const [key, value] of [['outline', v.outline], ['squeeze', v.squeeze], ['argos', argos]]) {
    $(`v-${key}`).textContent = fmtTokens(value)
    $(`bar-${key}`).style.width = `${(value / top) * 100}%`
  }
}

function render() {
  renderStatus()
  renderLog()
  renderNumbers()
  paintFiles()
}

async function loadMap() {
  const res = await fetch('/api/map')
  if (!res.ok) throw new Error(`request failed: ${res.status}`)
  map = await res.json()
  $('repo').textContent = map.repo
  $('size').textContent = `${fmtInt.format(map.fileCount)} files · ${fmtTokens(map.lines)} lines`
  document.title = `${map.repo} · Argos`
  $('empty').hidden = map.fileCount > 0
  $('empty').textContent = 'No text files found in this repository.'
  drawMap()
}

function connect() {
  const es = new EventSource('/api/events')
  const apply = (next) => {
    state = next
    render()
  }
  es.addEventListener('state', (e) => apply(JSON.parse(e.data)))
  es.addEventListener('events', (e) => apply(JSON.parse(e.data).state))
  es.addEventListener('map', () => {
    loadMap().catch((err) => {
      $('status-text').textContent = `Could not reload the repository: ${err.message}`
    })
  })
  es.addEventListener('error', () => {
    $('status-text').textContent = 'Reconnecting…'
  })
}

let resizeTimer = null
addEventListener('resize', () => {
  clearTimeout(resizeTimer)
  resizeTimer = setTimeout(drawMap, RESIZE_DELAY_MS)
})
setInterval(renderStatus, REFRESH_MS)

try {
  await loadMap()
  render()
  connect()
} catch (err) {
  $('empty').hidden = false
  $('empty').textContent = `Could not load the repository: ${err.message}`
}
