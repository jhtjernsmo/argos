// The 2D view: an old paper sea chart of the code, with depth lines, a compass rose,
// the agent's recent route dashed in red and the ship at the current file.

import { COLORS, anchorFor, bounds, coast, hash } from './geo.js'

const PAPER = '#efe6cf'
const LAND = '#e6d39c'
const INK = '#6b5a33'
const ROUTE = '#a3321f'
const SHALLOWS = [[1.55, 'rgba(120,160,180,.10)'], [1.3, 'rgba(120,160,180,.16)']]
const SOUNDINGS = 70
const ROUTE_STOPS = 10
const PANEL_SPACE = 300
const PAD = 60
const STEPS = 72

/** Small seeded random generator (mulberry32), so the chart looks the same on every redraw. */
function seeded(seed) {
  let a = Math.floor(seed * 2 ** 32)
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function createChart(container, { onHover, onPick }) {
  const canvas = document.createElement('canvas')
  container.append(canvas)
  const ctx = canvas.getContext('2d')
  let map = null
  let route = []
  let touched = {}
  let current = null
  let view = null // { s, tx, ty }

  function project(m, w, h) {
    const b = bounds(m.islands)
    const mapW = Math.max(200, w - PANEL_SPACE)
    const s = Math.min((mapW - 2 * PAD) / (b.maxX - b.minX), (h - 2 * PAD - 40) / (b.maxY - b.minY))
    const ox = PAD + (mapW - 2 * PAD - (b.maxX - b.minX) * s) / 2
    return { s, tx: (v) => ox + (v - b.minX) * s, ty: (v) => PAD + 40 + (v - b.minY) * s }
  }

  function shape(island, k) {
    const { s, tx, ty } = view
    ctx.beginPath()
    for (let i = 0; i <= STEPS; i++) {
      const t = (i / STEPS) * Math.PI * 2
      const r = coast(island, t, k) * s
      const x = tx(island.x) + Math.cos(t) * r
      const y = ty(island.y) + Math.sin(t) * r
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)
    }
    ctx.closePath()
  }

  function drawGrid(w, h) {
    ctx.fillStyle = PAPER
    ctx.fillRect(0, 0, w, h)
    ctx.strokeStyle = 'rgba(80,110,130,.12)'
    ctx.lineWidth = 1
    for (let x = 0; x < w; x += 80) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke() }
    for (let y = 0; y < h; y += 80) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke() }
  }

  function drawIslands() {
    for (const isl of map.islands) {
      for (const [k, col] of SHALLOWS) {
        shape(isl, k)
        ctx.fillStyle = col
        ctx.fill()
        ctx.setLineDash([2, 3])
        ctx.strokeStyle = 'rgba(70,110,140,.35)'
        ctx.stroke()
        ctx.setLineDash([])
      }
    }
    for (const isl of map.islands) {
      shape(isl, 1)
      ctx.fillStyle = LAND
      ctx.fill()
      ctx.strokeStyle = INK
      ctx.lineWidth = 1.3
      ctx.stroke()
      ctx.strokeStyle = 'rgba(107,90,51,.35)'
      ctx.lineWidth = 0.8
      shape(isl, 0.72); ctx.stroke()
      shape(isl, 0.45); ctx.stroke()
    }
  }

  function drawSoundings(w, h) {
    ctx.fillStyle = 'rgba(70,100,120,.45)'
    ctx.font = 'italic 9px Georgia, serif'
    const rand = seeded(hash(map.repo))
    for (let i = 0; i < SOUNDINGS; i++) {
      const x = rand() * (w - PANEL_SPACE)
      const y = rand() * h
      const depth = Math.round(10 + rand() * 80)
      if (isOnLand(x, y) || (x < 300 && y < 120)) continue // keep land and the title clear
      ctx.fillText(String(depth), x, y)
    }
  }

  function isOnLand(x, y) {
    const { s, tx, ty } = view
    return map.islands.some((i) => {
      const dx = x - tx(i.x)
      const dy = y - ty(i.y)
      return Math.hypot(dx, dy) < coast(i, Math.atan2(dy, dx), 1.6) * s
    })
  }

  function drawFiles() {
    const { s, tx, ty } = view
    for (const isl of map.islands) {
      for (const f of isl.files) {
        const t = touched[f.path]
        const size = Math.max(1.8, Math.sqrt(f.lines) * 0.07 * s)
        ctx.fillStyle = t?.edits ? COLORS.edit : t?.reads ? '#c98d16' : f.churn > 15 ? '#4b3a1d' : '#8a7445'
        ctx.fillRect(tx(f.x) - size / 2, ty(f.y) - size / 2, size, size)
      }
    }
  }

  function drawLabels() {
    const { s, tx, ty } = view
    ctx.fillStyle = '#3a3a33'
    ctx.font = 'italic 13px Georgia, serif'
    for (const isl of map.islands) {
      if (isl.r * s < 14) continue
      const w = ctx.measureText(isl.name).width
      ctx.fillText(isl.name, tx(isl.x) - w / 2, ty(isl.y) + coast(isl, Math.PI / 2) * s + 16)
    }
  }

  function drawRoute() {
    const { tx, ty } = view
    const pts = route.map((f) => anchorFor(f)).map((a) => [tx(a.x), ty(a.y)])
    if (pts.length > 1) {
      ctx.strokeStyle = ROUTE
      ctx.lineWidth = 1.6
      ctx.setLineDash([6, 4])
      ctx.beginPath()
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)))
      ctx.stroke()
      ctx.setLineDash([])
    }
    route.forEach((f, i) => {
      ctx.beginPath()
      ctx.arc(tx(f.x), ty(f.y), i === route.length - 1 ? 7 : 3, 0, Math.PI * 2)
      ctx.strokeStyle = ROUTE
      ctx.lineWidth = 1.4
      ctx.stroke()
    })
    if (pts.length) drawShip(...pts[pts.length - 1])
  }

  function drawShip(x, y) {
    ctx.save()
    ctx.translate(x, y - 4)
    ctx.fillStyle = '#2b2a26'
    ctx.beginPath()
    ctx.moveTo(-9, 0); ctx.lineTo(9, 0); ctx.lineTo(6, 5); ctx.lineTo(-6, 5); ctx.closePath(); ctx.fill()
    ctx.fillRect(-0.7, -14, 1.4, 14)
    ctx.beginPath()
    ctx.moveTo(1, -13); ctx.lineTo(8, -3); ctx.lineTo(1, -3); ctx.closePath()
    ctx.fillStyle = '#f7f1e1'; ctx.fill(); ctx.strokeStyle = '#2b2a26'; ctx.lineWidth = 1; ctx.stroke()
    ctx.restore()
  }

  function drawCompass(h) {
    const cx = 70
    const cy = h - 80
    ctx.strokeStyle = INK
    ctx.lineWidth = 1
    ctx.beginPath(); ctx.arc(cx, cy, 34, 0, 7); ctx.stroke()
    ctx.beginPath(); ctx.arc(cx, cy, 28, 0, 7); ctx.stroke()
    for (let i = 0; i < 4; i++) {
      const a = (i * Math.PI) / 2
      ctx.beginPath()
      ctx.moveTo(cx, cy)
      ctx.lineTo(cx + Math.cos(a - 0.18) * 9, cy + Math.sin(a - 0.18) * 9)
      ctx.lineTo(cx + Math.cos(a) * 40, cy + Math.sin(a) * 40)
      ctx.closePath()
      ctx.fillStyle = i % 2 ? LAND : INK
      ctx.fill()
      ctx.stroke()
    }
    ctx.fillStyle = '#3a3a33'
    ctx.font = 'italic 11px Georgia, serif'
    ctx.fillText('N', cx - 4, cy - 44)
  }

  function draw() {
    if (!map || container.hidden) return
    const w = container.clientWidth
    const h = container.clientHeight
    const dpr = Math.min(2, window.devicePixelRatio)
    canvas.width = w * dpr
    canvas.height = h * dpr
    canvas.style.width = `${w}px`
    canvas.style.height = `${h}px`
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    view = project(map, w, h)
    drawGrid(w, h)
    drawSoundings(w, h)
    drawIslands()
    drawFiles()
    drawLabels()
    drawRoute()
    drawCompass(h)
  }

  function fileAt(ev) {
    if (!view || !map) return null
    const r = canvas.getBoundingClientRect()
    const x = ev.clientX - r.left
    const y = ev.clientY - r.top
    let best = null
    let bestD = 8
    for (const isl of map.islands) for (const f of isl.files) {
      const d = Math.hypot(view.tx(f.x) - x, view.ty(f.y) - y)
      if (d < bestD) { bestD = d; best = { ...f, isle: isl } }
    }
    return best
  }
  canvas.addEventListener('pointermove', (ev) => onHover?.(fileAt(ev), ev))
  canvas.addEventListener('pointerleave', () => onHover?.(null))
  canvas.addEventListener('click', (ev) => { const f = fileAt(ev); if (f) onPick?.(f) })
  window.addEventListener('resize', draw)

  return {
    setMap(m) { map = m; draw() },
    setTouched(t) { touched = t; draw() },
    setRoute(files) { route = files.slice(-ROUTE_STOPS); current = files[files.length - 1] ?? null; draw() },
    setActive(on) { container.hidden = !on; draw() },
    get current() { return current },
  }
}
