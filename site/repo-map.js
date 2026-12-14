// The map at the top of the page: every file in a real repository as a box, drawn with plain WebGL2.
// The page reads fine without it: no WebGL or no script leaves the text and the sessions in place.
import data from './repo-data.js'

const SEA = [0.525, 0.839, 0.706], SAND = [0.89, 0.761, 0.478], BASE = [0.2, 0.275, 0.255], DIM = [0.125, 0.17, 0.16]
const BG = [0.051, 0.078, 0.075]
const MAX_LIGHTS = 8
const FOV = 0.6
const TEXT = document.documentElement.lang.startsWith('en')
  ? { def: (n) => `defined, used ${n} times`, once: 'used once', lines: (n) => `${n} lines` }
  : { def: (n) => `definert, brukt ${n} ganger`, once: 'brukt én gang', lines: (n) => `${n} linjer` }
const STRIDE = 10 // x y z, w h d, r g b, glow
const { files, groups, briefs, outline } = data
const indexOf = (end) => files.findIndex((f) => f[0].endsWith(end))
const GITHUB = indexOf('fjord-vcs/src/github.rs'), API = indexOf('ui/src/api.ts'), COMMANDS = indexOf('src/git_commands.rs')
const still = matchMedia('(prefers-reduced-motion: reduce)')
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v))
const mix = (a, b, t) => a + (b - a) * t
const smooth = (t) => t * t * (3 - 2 * t)

const VERT = `#version 300 es
layout(location=0) in vec3 p; layout(location=1) in vec3 n;
layout(location=2) in vec3 at; layout(location=3) in vec3 size; layout(location=4) in vec3 tint; layout(location=5) in float glow;
uniform mat4 vp; out vec3 w; out vec3 nn; out vec3 col; out float g; out vec3 q; out vec3 s;
void main(){ w = at + p*size; nn = n; col = tint; g = glow; q = p; s = size; gl_Position = vp*vec4(w,1.); }`
const FRAG = `#version 300 es
precision highp float;
in vec3 w; in vec3 nn; in vec3 col; in float g; in vec3 q; in vec3 s; out vec4 o;
uniform vec3 eye; uniform vec3 bg; uniform float scan; uniform vec2 fog;
uniform vec4 lp[${MAX_LIGHTS}]; uniform vec3 lc[${MAX_LIGHTS}];
float edge(float d){ float f = fwidth(d); return 1.-smoothstep(f*.6, f*1.6, d); }
void main(){
  vec3 v = normalize(eye-w), key = normalize(vec3(-.45,.85,.35));
  float up = nn.y*.5+.5, d = max(dot(nn,key),0.);
  vec3 c = col*(.2+.34*up+.62*d);
  if(nn.y < .5) c *= mix(.5,1.,smoothstep(0.,.55,q.y*s.y+.02));
  for(int i=0;i<${MAX_LIGHTS};i++){ vec3 l = lp[i].xyz-w; float r2 = dot(l,l); float k = lp[i].w/(1.+r2*1.15);
    c += lc[i]*k*(.1+.9*max(dot(nn,normalize(l)),0.))*(.25+col*1.6); }
  vec3 a = (vec3(.5)-abs(q-vec3(0.,.5,0.)))*s;
  float e = abs(nn.y)>.5 ? max(edge(a.x),edge(a.z)) : max(edge(a.y), abs(nn.x)>.5 ? edge(a.z) : edge(a.x));
  c += (col*.55+vec3(.02))*e*(.5+.5*up);
  c = mix(c, col*(.62+.42*up)+e*.25, g);
  float beam = exp(-abs(w.x-scan)*5.5);
  c += vec3(.525,.839,.706)*beam*(nn.y>.5?.75:.35);
  c = mix(bg, c, clamp(1.-(distance(eye,w)-fog.x)/fog.y,0.,1.));
  c += (fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453)-.5)/255.;
  o = vec4(c,1.); }`

function cube() {
  const v = [], face = (n, a, b, c, d) => [a, b, c, a, c, d].forEach((p) => v.push(...p, ...n))
  const [l, r] = [-0.5, 0.5]
  face([0, 1, 0], [l, 1, r], [r, 1, r], [r, 1, l], [l, 1, l])
  face([0, 0, 1], [l, 0, r], [r, 0, r], [r, 1, r], [l, 1, r])
  face([0, 0, -1], [r, 0, l], [l, 0, l], [l, 1, l], [r, 1, l])
  face([1, 0, 0], [r, 0, r], [r, 0, l], [r, 1, l], [r, 1, r])
  face([-1, 0, 0], [l, 0, l], [l, 0, r], [l, 1, r], [l, 1, l])
  return new Float32Array(v)
}

/** Projection times view for an eye looking at a target; shift moves the picture in clip space. */
function camera({ target, yaw, pitch, dist, shift }, aspect, fov) {
  const eye = [target[0] + dist * Math.cos(pitch) * Math.sin(yaw), target[1] + dist * Math.sin(pitch), target[2] + dist * Math.cos(pitch) * Math.cos(yaw)]
  const norm = (a) => { const l = Math.hypot(...a); return a.map((x) => x / l) }
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const z = norm(eye.map((e, i) => e - target[i])), x = norm(cross([0, 1, 0], z)), y = cross(z, x)
  const f = 1 / Math.tan(fov / 2), near = 0.5, far = 140
  const row = (a, k) => [a[0] * k, a[1] * k, a[2] * k, -dot(a, eye) * k]
  const rx = row(x, f / aspect), ry = row(y, f), rz = row(z, 1)
  const A = (far + near) / (near - far), B = (2 * far * near) / (near - far)
  const m = new Float32Array(16)
  for (let i = 0; i < 4; i++) {
    const w = -rz[i]
    m[i * 4] = rx[i] + shift[0] * w
    m[i * 4 + 1] = ry[i] + shift[1] * w
    m[i * 4 + 2] = rz[i] * A + (i === 3 ? B : 0)
    m[i * 4 + 3] = w
  }
  return { m, eye }
}

const project = (m, [x, y, z], w, h) => {
  const k = m[3] * x + m[7] * y + m[11] * z + m[15]
  return [((m[0] * x + m[4] * y + m[8] * z + m[12]) / k * 0.5 + 0.5) * w, (0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / k * 0.5) * h]
}

function setup(gl) {
  const program = gl.createProgram()
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const s = gl.createShader(type)
    gl.shaderSource(s, src); gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s))
    gl.attachShader(program, s)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program))
  gl.useProgram(program)
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, cube(), gl.STATIC_DRAW)
  for (const i of [0, 1]) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 24, i * 12) }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  for (const [i, n, off] of [[2, 3, 0], [3, 3, 12], [4, 3, 24], [5, 1, 36]]) {
    gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, n, gl.FLOAT, false, STRIDE * 4, off); gl.vertexAttribDivisor(i, 1)
  }
  gl.enable(gl.DEPTH_TEST); gl.enable(gl.CULL_FACE)
  return Object.fromEntries(['vp', 'eye', 'bg', 'scan', 'fog', 'lp', 'lc'].map((n) => [n, gl.getUniformLocation(program, n)]))
}

// geometry that never changes
const height = (lines) => 0.16 + Math.sqrt(lines) * 0.026
const boxes = files.map(([path, lines, x, z, w, d]) => ({ path, lines, x: x + w / 2, z: z + d / 2, w: Math.max(0.05, w - 0.07), d: Math.max(0.05, d - 0.07), h: height(lines) }))
const gh = boxes[GITHUB]
const isFix = (s) => s[2].includes('device_poll_from')
const isEnum = (s) => s[2].includes('enum DevicePoll')
// the parts of github.rs, bottom of the file at the bottom of the stack
const parts = outline.map((s) => ({ from: s[0], to: s[1], name: s[2], h: 0.035 + (s[1] - s[0] + 1) * 0.0048, fix: isFix(s), def: isEnum(s) })).reverse()
const GAP = 0.058

const STOPS = ['hero', 'brief', 'where', 'outline']
const wide = () => innerWidth >= 900
/** The first view: far enough back, and moved so, that the suggested files land inside `room` (clip space x0 x1 y0 y1). */
function fit(request, room, aspect, from) {
  const lit = briefs[request].map(([i]) => boxes[i]), mid = (k) => (Math.min(...lit.map((b) => b[k])) + Math.max(...lit.map((b) => b[k]))) / 2
  const base = { target: [mid('x'), 0, mid('z')], yaw: -0.5, pitch: wide() ? 0.66 : 0.8, shift: [0, 0] }
  for (let dist = from; ; dist += 2) {
    const { m } = camera({ ...base, dist }, aspect, FOV)
    const at = lit.map((b) => project(m, [b.x, b.h + 1.25, b.z], 2, 2).map((v, i) => (i ? 1 - v : v - 1)))
    const span = (i) => [Math.min(...at.map((p) => p[i])), Math.max(...at.map((p) => p[i]))]
    const [x0, x1] = span(0), [y0, y1] = span(1)
    if ((x1 - x0 <= room[1] - room[0] && y1 - y0 <= room[3] - room[2]) || dist > 120) return { ...base, dist, shift: [(room[0] + room[1] - x0 - x1) / 2, (room[2] + room[3] - y0 - y1) / 2] }
  }
}
function pose(name) {
  const w = wide(), center = [-0.4, 0, 0.2]
  const g = [gh.x, 0, gh.z]
  if (w) return {
    brief: { target: [g[0] * 0.6, 0, g[2] * 0.5], yaw: -0.25, pitch: 0.85, dist: 30, shift: [0.38, 0] },
    where: { target: [g[0] * 0.5, 0.8, g[2] * 0.3], yaw: -0.75, pitch: 0.52, dist: 31, shift: [0.4, -0.05] },
    outline: { target: [g[0], 3.75, g[2]], yaw: -0.7, pitch: 0.2, dist: 17.5, shift: [0.34, 0] },
  }[name]
  return {
    brief: { target: [2.6, 0, 0], yaw: -0.3, pitch: 0.95, dist: 66, shift: [0, 0.5] },
    where: { target: [g[0] * 0.62, 0.8, 0], yaw: -0.6, pitch: 0.7, dist: 58, shift: [0, 0.48] },
    outline: { target: [g[0], 3.75, g[2]], yaw: -0.7, pitch: 0.22, dist: 31, shift: [-0.16, 0.45] },
  }[name]
}
const blend = (a, b, t) => ({ target: a.target.map((v, i) => mix(v, b.target[i], t)), yaw: mix(a.yaw, b.yaw, t), pitch: mix(a.pitch, b.pitch, t), dist: mix(a.dist, b.dist, t), shift: a.shift.map((v, i) => mix(v, b.shift[i], t)) })

export function start(stage) {
  const canvas = stage.querySelector('canvas'), labels = stage.querySelector('.labels')
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'low-power' })
  if (!gl) return null
  const u = setup(gl)
  const pitch = document.querySelector('.pitch'), ask = document.querySelector('.ask'), trip = stage.closest('.trip')
  const marks = STOPS.map((id) => document.querySelector(`[data-stop=${id}]`))
  const state = boxes.map(() => ({ lift: 0, glow: 0, tint: [...BASE] }))
  const instances = new Float32Array((groups.length + 1 + boxes.length + parts.length + 2 * 110) * STRIDE)
  let request = 0, scan = -99, scanning = false, open = 0, arc = 0, at = 0, cam = null, look = [0, 0], lookTo = [0, 0]
  let goalPose = null, heroPose = null, veil = ''
  let last = 0, raf = 0, visible = true, hover = -1, W = 1, H = 1, view = null, labelKey = ''

  const stopNow = () => STOPS[Math.round(at)]
  const suggested = () => new Map(briefs[stopNow() === 'hero' ? request : 0])
  // Where the reader is between the stops, resting a while at each one. The scroll positions are measured
  // on resize only, so scrolling never has to ask the browser for a layout.
  let legs = []
  function progress() {
    const y = scrollY
    for (let i = 0; i < legs.length; i++) if (y < legs[i][1]) return i + smooth(clamp((y - legs[i][0]) / (legs[i][1] - legs[i][0])))
    return legs.length
  }
  function wanted(i, stop, hits) {
    if (stop === 'outline') return i === GITHUB ? [0, 0, BASE] : [0, 0, DIM]
    if (stop === 'where') {
      if (i === GITHUB || i === API) return [0.9, 0.85, SAND]
      return i === COMMANDS ? [0.9, 0.85, SEA] : [0, 0, DIM]
    }
    if (!hits.has(i)) return [0, 0, BASE]
    return scanning && boxes[i].x > scan ? [0, 0, BASE] : [1.25, 0.9, SEA]
  }

  function labelSpecs(stop, hits) {
    if (stop === 'outline') return open > 0.75 ? parts.flatMap((p, i) => (p.fix || p.def || p.name.includes('impl GitHub') || p.name.includes('mod tests') ? [{ part: i, text: p.name.replace(/\(.*|^pub /g, ''), sub: `${p.from}-${p.to}`, cls: p.fix ? 'hit' : '' }] : [])) : []
    if (stop === 'where') return arc > 0.6 ? [[GITHUB, TEXT.def(3), 'def'], [API, TEXT.def(2), 'def'], [COMMANDS, TEXT.once, 'hit']].map(([box, sub, cls]) => ({ box, text: name(box), sub, cls })) : []
    if (scanning) return []
    return [...hits].map(([box, ranges]) => ({ box, text: name(box), sub: ranges.join(', '), cls: 'hit' }))
  }
  const name = (i) => boxes[i].path.split('/').pop()

  let sizes = []
  function drawLabels(stop, hits) {
    const specs = labelSpecs(stop, hits)
    if (hover >= 0 && !hits.has(hover) && stop !== 'outline') specs.push({ box: hover, text: name(hover), sub: TEXT.lines(boxes[hover].lines), cls: '' })
    const key = JSON.stringify(specs)
    if (key !== labelKey) {
      labelKey = key
      labels.replaceChildren(...specs.map((s) => {
        const el = document.createElement('div'), b = document.createElement('b'), i = document.createElement('span')
        el.className = s.cls; b.textContent = s.text; i.textContent = s.sub
        el.append(b, i); return el
      }))
      sizes = [...labels.children].map((el) => [el.offsetWidth, el.offsetHeight])
    }
    const placed = [...labels.children].map((el, i) => {
      const s = specs[i]
      let p
      if (s.box !== undefined) { const b = boxes[s.box]; p = [b.x, b.h + state[s.box].lift + 0.1, b.z] } else p = partTop[s.part]
      const [x, y] = project(view.m, p, W, H)
      return { el, x, y, w: sizes[i][0], h: sizes[i][1], side: s.part !== undefined }
    })
    // labels share the space above their boxes: the nearest to the top moves up until it is free
    const done = []
    for (const l of placed.sort((a, b) => b.y - a.y)) {
      const left = l.side ? Math.min(l.x + 14, W - l.w - 8) : clamp(l.x - l.w / 2, 8, W - l.w - 8)
      let top = l.side ? l.y - l.h / 2 : l.y - l.h - 20
      for (let pass = 0; pass < 8; pass++) {
        const hit = done.find((d) => left < d.left + d.w + 6 && left + l.w + 6 > d.left && top < d.top + d.h + 5 && top + l.h + 5 > d.top)
        if (!hit) break
        top = hit.top - l.h - 6
      }
      done.push({ left, top, w: l.w, h: l.h })
      l.el.style.visibility = top < 2 ? 'hidden' : ''
      l.el.style.transform = `translate(${left}px,${top}px)`
      l.el.style.setProperty('--stem', l.side ? '0px' : `${Math.max(0, l.y - top - l.h)}px`)
      l.el.style.setProperty('--at', `${clamp(l.x - left, 8, l.w - 8)}px`)
    }
  }

  const partTop = parts.map(() => [0, 0, 0])
  function frame(now) {
    raf = 0
    if (!goalPose) return
    const dt = Math.min(0.05, (now - last) / 1000 || 0.016); last = now
    const jump = still.matches, ease = (k) => (jump ? 1 : 1 - Math.exp(-dt * k))
    const goal = jump ? Math.round(progress()) : progress()
    at = Math.abs(goal - at) < 0.0005 ? goal : mix(at, goal, ease(9))
    const stop = stopNow(), hits = suggested(), i0 = Math.floor(at), i1 = Math.min(i0 + 1, STOPS.length - 1)
    let moving = Math.abs(goal - at) > 0.0005
    const settle = (from, to, k, eps = 0.002) => { const v = mix(from, to, ease(k)); if (Math.abs(v - to) < eps) return to; moving = true; return v }

    if (scanning) { scan += dt * 21; moving = true; if (scan > 15) { scanning = false; scan = -99 } }
    open = settle(open, stop === 'outline' ? 1 : 0, 4.5)
    arc = settle(arc, stop === 'where' ? 1 : 0, 3)
    look = look.map((v, i) => settle(v, jump ? 0 : lookTo[i], 4, 0.0005))

    const out = instances; let n = 0
    const put = (x, y, z, w, h, d, c, g) => { out.set([x, y, z, w, h, d, c[0], c[1], c[2], g], n * STRIDE); n++ }
    for (const [, x, z, w, d] of groups) put(x + w / 2, -0.12, z + d / 2, w - 0.12, 0.12, d - 0.12, DIM, 0)
    const lp = new Float32Array(MAX_LIGHTS * 4), lc = new Float32Array(MAX_LIGHTS * 3); let nl = 0
    const light = (x, y, z, power, c) => { if (nl < MAX_LIGHTS && power > 0.01) { lp.set([x, y, z, power], nl * 4); lc.set(c, nl * 3); nl++ } }

    boxes.forEach((b, i) => {
      const s = state[i], [lift, glow, tint] = wanted(i, stop, hits)
      s.lift = settle(s.lift, lift, 5.5); s.glow = settle(s.glow, glow, 7); s.tint = s.tint.map((v, k) => settle(v, tint[k], 6, 0.004))
      const bump = scanning ? Math.exp(-((b.x - scan) ** 2) * 1.6) * 0.3 : 0
      if (i === GITHUB && open > 0.002) return
      put(b.x, s.lift + bump, b.z, b.w, b.h, b.d, s.tint, s.glow)
      light(b.x, s.lift * 0.45, b.z, s.glow * 2.1, s.tint)
    })
    if (open > 0.002) {
      const total = parts.reduce((sum, p) => sum + p.h, 0), e = smooth(open)
      let y = state[GITHUB].lift
      parts.forEach((p, i) => {
        const h = mix((p.h / total) * gh.h, p.h, e), c = p.fix ? SEA : p.def ? SAND : [0.27, 0.36, 0.335]
        const out = p.fix ? 0.5 * e : 0
        put(gh.x - out, y, gh.z + out, gh.w, h, gh.d, c, p.fix ? 0.9 * e : p.def ? 0.45 * e : 0)
        partTop[i] = [gh.x - out + gh.w / 2, y + h / 2, gh.z + out + gh.d / 2]
        if (p.fix) light(gh.x - out, y + h / 2, gh.z + out, 1.5 * e, SEA)
        y += h + GAP * e
      })
    }
    if (arc > 0.01) for (const [to, c] of [[API, SAND], [COMMANDS, SEA]]) {
      const a = boxes[GITHUB], b = boxes[to], N = 110
      for (let k = 0; k < N; k++) {
        const t = k / (N - 1); if (t > arc * 1.05) break
        const ya = a.h + state[GITHUB].lift, yb = b.h + state[to].lift
        put(mix(a.x, b.x, t), mix(ya, yb, t) + Math.sin(Math.PI * t) * 2.6, mix(a.z, b.z, t), 0.07, 0.05, 0.07, c, 1)
      }
    }

    const near = (from, to) => settle(from, to, 3.4, 0.004)
    heroPose = heroPose ? { target: heroPose.target.map((v, i) => near(v, goalPose.target[i])), yaw: goalPose.yaw, pitch: goalPose.pitch, dist: near(heroPose.dist, goalPose.dist), shift: heroPose.shift.map((v, i) => near(v, goalPose.shift[i])) } : goalPose
    const posed = (i) => (i ? pose(STOPS[i]) : heroPose)
    cam = blend(posed(i0), posed(i1), at - i0)
    cam.yaw += look[0] * 0.07; cam.pitch += look[1] * 0.04
    view = camera(cam, W / H, FOV)
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.clearColor(...BG, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    gl.uniformMatrix4fv(u.vp, false, view.m); gl.uniform3fv(u.eye, view.eye); gl.uniform3fv(u.bg, BG)
    gl.uniform1f(u.scan, scanning ? scan : -99); gl.uniform2f(u.fog, cam.dist * 1.02, cam.dist * 0.75)
    gl.uniform4fv(u.lp, lp); gl.uniform3fv(u.lc, lc)
    gl.bufferData(gl.ARRAY_BUFFER, out.subarray(0, n * STRIDE), gl.DYNAMIC_DRAW)
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 30, n)
    drawLabels(stop, hits)
    const v = clamp(1 - at * 1.6).toFixed(2)
    if (v !== veil) { veil = v; stage.style.setProperty('--veil', v) }
    if (moving && visible) wake()
  }
  const wake = () => { if (!raf && visible) raf = requestAnimationFrame(frame) }

  let room = null
  const frameRequest = () => { goalPose = fit(request, room, W / H, wide() ? 34 : 50) }
  function resize() {
    W = canvas.clientWidth; H = canvas.clientHeight
    const top = trip.getBoundingClientRect().top, text = pitch.getBoundingClientRect(), asked = ask.getBoundingClientRect().top - top
    // On a phone the stage begins in the gap below the text and scrolls with the page until it reaches the
    // top, where it sticks. The browser does the moving: a script that did it would always be a frame late.
    const from = wide() ? 0 : Math.round(text.bottom - top - 10)
    stage.parentNode.style.top = `${from}px`
    const x = (px) => (px / W) * 2 - 1, y = (px) => 1 - (px / H) * 2
    room = wide() ? [x(text.right + 100), x(W - 105), y(Math.min(asked, H) - 60), y(110)] : [x(58), x(W - 62), y(asked - from - 46), y(72)]
    const page = top + scrollY, bar = parseFloat(getComputedStyle(stage).top), pinned = page + from - bar
    const rest = marks.map((m) => { const r = m.getBoundingClientRect(); return r.top + scrollY + r.height / 2 - (H + bar) / 2 })
    legs = rest.slice(1).map((end, i) => { const d = end - rest[i]; return [Math.max(rest[i] + d * 0.2, pinned), end - d * 0.2] })
    frameRequest()
    const dpr = Math.min(devicePixelRatio || 1, wide() ? 2 : 1.75), pw = Math.round(W * dpr), ph = Math.round(H * dpr)
    if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph }
    wake()
  }
  // the box under the pointer, by casting a ray back through the picture
  function pick(x, y) {
    let best = -1, bestD = 18
    boxes.forEach((b, i) => { const [px, py] = project(view.m, [b.x, b.h + state[i].lift, b.z], W, H), d = Math.hypot(px - x, py - y); if (d < bestD) { best = i; bestD = d } })
    return best
  }
  const measure = new ResizeObserver(resize)
  measure.observe(canvas); measure.observe(trip)
  new IntersectionObserver((seen) => { visible = seen.at(-1).isIntersecting; last = performance.now(); wake() }).observe(stage)
  addEventListener('scroll', () => { if (progress() !== at) wake() }, { passive: true })
  still.addEventListener('change', wake)
  if (matchMedia('(hover: hover)').matches) addEventListener('pointermove', (e) => {
    if (!visible || !view) return
    const r = canvas.getBoundingClientRect()
    lookTo = [(e.clientX / innerWidth) * 2 - 1, (e.clientY / innerHeight) * 2 - 1]
    hover = e.target.closest('a, button, pre, .card') ? -1 : pick(e.clientX - r.left, e.clientY - r.top)
    wake()
  }, { passive: true })
  canvas.addEventListener('webglcontextlost', () => stage.closest('.trip').classList.remove('on'))

  return {
    total: files.length,
    ask(n) { request = n; if (room) frameRequest(); scanning = !still.matches; scan = -14.5; labelKey = ''; last = performance.now(); wake() },
  }
}
