// Starts the map, the request buttons and the squeezed test log. Everything here adds to text that is already on the page.
import data from './repo-data.js'
import { start } from './repo-map.js?v=2'

const still = matchMedia('(prefers-reduced-motion: reduce)')

const trip = document.querySelector('.trip')
let map = null
try { map = start(trip.querySelector('.stage')) } catch (error) { console.warn('Argos map not shown:', error.message) }
if (map) {
  trip.classList.add('on')
  const buttons = [...trip.querySelectorAll('[data-request]')], status = trip.querySelector('[data-status]')
  const ask = (n) => {
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', i === n))
    status.textContent = status.dataset.status.replace('{n}', data.briefs[n].length).replace('{total}', map.total)
    map.ask(n)
  }
  buttons.forEach((b, i) => b.addEventListener('click', () => ask(i)))
  ask(0)
}

// The log: every line of a real test run; squeezing folds away what Argos leaves out.
const squeeze = document.querySelector('.squeeze'), view = squeeze.querySelector('.log'), range = squeeze.querySelector('input'), count = squeeze.querySelector('output')
const kept = new Set(), gaps = new Map()
let next = 0
for (const line of data.kept) {
  const gap = line.match(/^… (\d+) lines$/)
  if (gap) { gaps.set(next, line); next += Number(gap[1]) } else kept.add(next++)
}
const rows = data.log.map((text, i) => {
  const el = document.createElement('div')
  el.textContent = gaps.get(i) ?? text
  if (gaps.has(i)) { el.textContent = text; el.dataset.gap = gaps.get(i) }
  el.className = /FAILED|panicked|assertion failed|^error/.test(text) ? 'bad' : kept.has(i) ? 'kept' : ''
  view.append(el)
  return { el, text, gap: gaps.get(i), on: kept.has(i) || gaps.has(i) }
})
const shown = rows.filter((r) => r.on).length + 1 // and the note Argos puts first
const FULL = 22
function fold(p) {
  const small = (view.clientHeight - 32) / rows.length
  let y = 0
  for (const r of rows) {
    const h = r.on ? small + (FULL - small) * p : small * (1 - p)
    if (r.gap) { const want = p > 0.5 ? r.gap : r.text; if (r.el.textContent !== want) { r.el.textContent = want; r.el.classList.toggle('gap', p > 0.5) } }
    r.el.style.transform = `translateY(${y}px) scale(${0.8 + 0.2 * p}, ${h / FULL})`
    r.el.style.opacity = r.on ? 1 : 1 - p * 0.9
    r.el.style.visibility = h < 0.05 ? 'hidden' : ''
    y += h
  }
  count.textContent = count.dataset.text.replace('{n}', Math.round(data.log.length + (shown - data.log.length) * p)).replace('{total}', data.log.length)
}
squeeze.classList.add('on')
const set = (p) => { range.value = p * 100; fold(p) }
let playing = 0
range.addEventListener('input', () => { cancelAnimationFrame(playing); fold(range.value / 100) })
new ResizeObserver(() => fold(range.value / 100)).observe(view)
if (still.matches) set(1)
else {
  set(0)
  const seen = new IntersectionObserver(([e]) => {
    if (!e.isIntersecting) return
    seen.disconnect()
    const t0 = performance.now() + 500
    const step = (now) => { const t = Math.min(1, Math.max(0, (now - t0) / 1900)); set(t < 0.5 ? 8 * t ** 4 : 1 - (-2 * t + 2) ** 4 / 2); if (t < 1) playing = requestAnimationFrame(step) }
    playing = requestAnimationFrame(step)
  }, { threshold: 0.6 })
  seen.observe(view)
}
