// The 3D view: low-poly islands, one building per file (height = how often it changed),
// and a ship that sails to whatever file the agent is working on.

import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { COLORS, anchorFor, bounds, coast, languageOf } from './geo.js'

const SKY = '#cfe3ea'
const WATER = '#6fa9bb'
const SAND = '#e9d7a6'
const GRASS = '#8fb07a'
const FADED = '#b9bdb4'
const GROUND_TOP = 5
const MAX_HEIGHT = 48
const SHIP_SPEED = 1.8 // higher is faster easing
const TRAIL_POINTS = 90
const TRAIL_EVERY_S = 0.2
const MAX_LABELS = 40
const COAST_SEGMENTS = 48

function buildingSize(f) {
  const w = Math.max(1.8, Math.min(7, Math.sqrt(f.lines) * 0.3))
  const h = 3 + Math.min(MAX_HEIGHT, 7 * Math.log2(1 + f.churn))
  return { w, h }
}

function islandShape(island, scale) {
  const shape = new THREE.Shape()
  for (let i = 0; i <= COAST_SEGMENTS; i++) {
    const t = (i / COAST_SEGMENTS) * Math.PI * 2
    const r = coast(island, t, scale)
    // Shapes are drawn in x/y then laid flat, which flips y: negate so land matches the 2D chart.
    const x = Math.cos(t) * r
    const y = -Math.sin(t) * r
    i ? shape.lineTo(x, y) : shape.moveTo(x, y)
  }
  return shape
}

function makeShip() {
  const ship = new THREE.Group()
  const wood = new THREE.MeshStandardMaterial({ color: COLORS.ship, flatShading: true })
  const hull = new THREE.Mesh(new THREE.BoxGeometry(12, 3.5, 5), wood)
  hull.position.y = 1.8
  const bow = new THREE.Mesh(new THREE.ConeGeometry(2.5, 5, 4), wood)
  bow.rotation.z = -Math.PI / 2
  bow.position.set(8.4, 1.8, 0)
  bow.scale.set(1, 1, 1.0)
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 15), new THREE.MeshStandardMaterial({ color: '#3b2a1c' }))
  mast.position.y = 10
  const sail = new THREE.Mesh(new THREE.PlaneGeometry(4.5, 9), new THREE.MeshStandardMaterial({ color: '#fbf6ea', side: THREE.DoubleSide }))
  sail.position.set(0, 11, 0)
  sail.rotation.y = Math.PI / 2
  ship.add(hull, bow, mast, sail)
  ship.traverse((o) => { o.castShadow = true })
  return ship
}

export function createSea(container, { onHover, onPick, onUserMove }) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio))
  renderer.shadowMap.enabled = true
  container.append(renderer.domElement)

  const scene = new THREE.Scene()
  scene.background = new THREE.Color(SKY)
  const camera = new THREE.PerspectiveCamera(36, 1, 1, 8000)
  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.maxPolarAngle = Math.PI * 0.44
  controls.screenSpacePanning = false
  controls.addEventListener('start', () => onUserMove?.())

  scene.add(new THREE.HemisphereLight('#fff6e6', '#6d8f99', 1.1))
  const sun = new THREE.DirectionalLight('#fff1d6', 1.6)
  sun.castShadow = true
  sun.shadow.mapSize.set(2048, 2048)
  scene.add(sun, sun.target)

  const water = new THREE.Mesh(new THREE.CircleGeometry(1, 96), new THREE.MeshStandardMaterial({ color: WATER, roughness: 0.35, metalness: 0.05 }))
  water.rotation.x = -Math.PI / 2
  water.receiveShadow = true
  scene.add(water)

  const ship = makeShip()
  scene.add(ship)
  const ring = new THREE.Mesh(new THREE.TorusGeometry(1, 0.08, 8, 48), new THREE.MeshBasicMaterial({ color: COLORS.edit }))
  ring.rotation.x = -Math.PI / 2
  ring.visible = false
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 1, 12, 1, true), new THREE.MeshBasicMaterial({ color: COLORS.read, transparent: true, opacity: 0.35, depthWrite: false }))
  beam.visible = false
  scene.add(ring, beam)

  const trailGeo = new THREE.BufferGeometry()
  const trailPos = new Float32Array(TRAIL_POINTS * 3)
  trailGeo.setAttribute('position', new THREE.BufferAttribute(trailPos, 3))
  trailGeo.setDrawRange(0, 0)
  const trail = new THREE.Line(trailGeo, new THREE.LineBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.7 }))
  scene.add(trail)
  const trailPts = []

  let world = null // { group, mesh, files, index, labels }
  let follow = true
  let shipTarget = null
  let current = null
  let lastTrail = 0
  const labelLayer = document.createElement('div')
  labelLayer.className = 'labels'
  container.append(labelLayer)

  function clearWorld() {
    if (!world) return
    scene.remove(world.group)
    world.group.traverse((o) => {
      o.geometry?.dispose()
      if (o.material && !o.material.shared) o.material.dispose?.()
    })
    labelLayer.replaceChildren()
    world = null
  }

  function setMap(map) {
    clearWorld()
    const group = new THREE.Group()
    const sandMat = new THREE.MeshStandardMaterial({ color: SAND, flatShading: true })
    const grassMat = new THREE.MeshStandardMaterial({ color: GRASS, flatShading: true })
    for (const island of map.islands) {
      const sand = new THREE.Mesh(new THREE.ExtrudeGeometry(islandShape(island, 1.08), { depth: 2, bevelEnabled: false, curveSegments: 1 }), sandMat)
      const grass = new THREE.Mesh(
        new THREE.ExtrudeGeometry(islandShape(island, 0.92), { depth: 4, bevelEnabled: true, bevelSize: 1.5, bevelThickness: 1, bevelSegments: 1, curveSegments: 1 }),
        grassMat,
      )
      for (const m of [sand, grass]) {
        m.rotation.x = -Math.PI / 2
        m.position.set(island.x, 0, island.y)
        m.receiveShadow = true
        group.add(m)
      }
      grass.castShadow = true
    }

    const files = map.islands.flatMap((i) => i.files.map((f) => ({ ...f, isle: i })))
    const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.8 }), Math.max(1, files.length))
    mesh.castShadow = true
    mesh.receiveShadow = true
    const m4 = new THREE.Matrix4()
    const index = new Map()
    files.forEach((f, i) => {
      const { w, h } = buildingSize(f)
      m4.compose(new THREE.Vector3(f.x, GROUND_TOP + h / 2, f.y), new THREE.Quaternion(), new THREE.Vector3(w, h, w))
      mesh.setMatrixAt(i, m4)
      mesh.setColorAt(i, new THREE.Color(languageOf(f.path).color))
      f.h = h
      f.w = w
      index.set(f.path, i)
    })
    mesh.count = files.length
    group.add(mesh)
    scene.add(group)

    const labels = [...map.islands]
      .sort((a, b) => b.r - a.r)
      .slice(0, MAX_LABELS)
      .map((island) => {
        const el = document.createElement('div')
        el.className = 'label'
        el.textContent = island.name
        labelLayer.append(el)
        return { el, pos: new THREE.Vector3(island.x, 0, island.y + coast(island, Math.PI / 2, 1.12)) }
      })

    world = { group, mesh, files, index, labels }
    frame(map)
  }

  function frame(map) {
    const b = bounds(map.islands)
    const cx = (b.minX + b.maxX) / 2
    const cz = (b.minY + b.maxY) / 2
    const span = Math.max(80, b.maxX - b.minX, b.maxY - b.minY)
    water.scale.setScalar(span * 3)
    water.position.set(cx, 0, cz)
    scene.fog = new THREE.Fog(SKY, span * 1.4, span * 3.2)
    camera.far = span * 6
    camera.updateProjectionMatrix()
    camera.position.set(cx - span * 0.3, span * 0.72, cz + span * 0.9)
    controls.target.set(cx, 0, cz)
    controls.maxDistance = span * 2.5
    controls.minDistance = 25
    sun.position.set(cx - span * 0.5, span, cz + span * 0.35)
    sun.target.position.set(cx, 0, cz)
    Object.assign(sun.shadow.camera, { left: -span, right: span, top: span, bottom: -span, near: 1, far: span * 3 })
    sun.shadow.camera.updateProjectionMatrix()
    ship.scale.setScalar(Math.min(6, Math.max(1, span / 260)))
    ship.position.set(b.minX - 10, 0, cz)
  }

  /** Recolours buildings: once the agent has touched anything, the rest fade so its path stands out. */
  function setTouched(touched) {
    if (!world) return
    const c = new THREE.Color()
    const read = new THREE.Color(COLORS.read)
    const edit = new THREE.Color(COLORS.edit)
    const faded = new THREE.Color(FADED)
    const any = Object.keys(touched).length > 0
    world.files.forEach((f, i) => {
      const t = touched[f.path]
      c.set(languageOf(f.path).color)
      if (t?.edits) c.copy(edit)
      else if (t?.reads) c.copy(read)
      else if (any) c.lerp(faded, 0.45)
      world.mesh.setColorAt(i, c)
    })
    world.mesh.instanceColor.needsUpdate = true
  }

  function markCurrent(file) {
    current = file
    if (!file || !world?.index.has(file.path)) {
      ring.visible = beam.visible = false
      return
    }
    const f = world.files[world.index.get(file.path)]
    ring.visible = beam.visible = true
    ring.position.set(f.x, GROUND_TOP + 0.6, f.y)
    ring.scale.setScalar(f.w * 0.9 + 3)
    beam.position.set(f.x, GROUND_TOP + f.h + 30, f.y)
    beam.scale.set(f.w * 0.25, 60, f.w * 0.25)
  }

  function sailTo(file, { instant = false } = {}) {
    markCurrent(file)
    if (!file) return
    const a = anchorFor(file)
    shipTarget = new THREE.Vector3(a.x, 0, a.y)
    if (instant) {
      ship.position.copy(shipTarget)
      trailPts.length = 0
    }
  }

  const tmp = new THREE.Vector3()
  function updateShip(dt, time) {
    if (shipTarget) {
      const k = 1 - Math.exp(-dt * SHIP_SPEED)
      tmp.copy(ship.position)
      ship.position.lerp(shipTarget, k)
      const dx = ship.position.x - tmp.x
      const dz = ship.position.z - tmp.z
      if (dx * dx + dz * dz > 1e-4) ship.rotation.y = Math.atan2(-dz, dx)
    }
    ship.position.y = Math.sin(time * 1.6) * 0.35
    ship.rotation.z = Math.sin(time * 1.1) * 0.04
    if (time - lastTrail > TRAIL_EVERY_S) {
      lastTrail = time
      const last = trailPts[trailPts.length - 1]
      if (!last || last.distanceToSquared(ship.position) > 0.5) {
        trailPts.push(new THREE.Vector3(ship.position.x, 0.4, ship.position.z))
        if (trailPts.length > TRAIL_POINTS) trailPts.shift()
        trailPts.forEach((p, i) => trailPos.set([p.x, p.y, p.z], i * 3))
        trailGeo.attributes.position.needsUpdate = true
        trailGeo.setDrawRange(0, trailPts.length)
      }
    }
    if (follow && shipTarget) controls.target.lerp(tmp.set(ship.position.x, 0, ship.position.z), 1 - Math.exp(-dt * 0.8))
  }

  function updateLabels() {
    if (!world) return
    const w = renderer.domElement.clientWidth
    const h = renderer.domElement.clientHeight
    for (const l of world.labels) {
      tmp.copy(l.pos).project(camera)
      const visible = tmp.z < 1 && Math.abs(tmp.x) < 1.1 && Math.abs(tmp.y) < 1.1
      l.el.style.display = visible ? '' : 'none'
      if (visible) l.el.style.transform = `translate(${((tmp.x + 1) / 2) * w}px, ${((1 - tmp.y) / 2) * h + 4}px) translateX(-50%)`
    }
  }

  // Hover and click on buildings.
  const ray = new THREE.Raycaster()
  const pointer = new THREE.Vector2()
  let downAt = null
  function pick(ev) {
    if (!world) return null
    const r = renderer.domElement.getBoundingClientRect()
    pointer.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1)
    ray.setFromCamera(pointer, camera)
    const hit = ray.intersectObject(world.mesh)[0]
    return hit ? world.files[hit.instanceId] : null
  }
  renderer.domElement.addEventListener('pointermove', (ev) => onHover?.(pick(ev), ev))
  renderer.domElement.addEventListener('pointerleave', () => onHover?.(null))
  renderer.domElement.addEventListener('pointerdown', (ev) => { downAt = [ev.clientX, ev.clientY] })
  renderer.domElement.addEventListener('pointerup', (ev) => {
    if (!downAt || Math.hypot(ev.clientX - downAt[0], ev.clientY - downAt[1]) > 4) return
    const f = pick(ev)
    if (f) onPick?.(f)
  })

  function resize() {
    const w = container.clientWidth
    const h = container.clientHeight
    renderer.setSize(w, h, false)
    renderer.domElement.style.width = `${w}px`
    renderer.domElement.style.height = `${h}px`
    camera.aspect = w / Math.max(1, h)
    camera.updateProjectionMatrix()
  }
  window.addEventListener('resize', resize)
  resize()

  const clock = new THREE.Clock()
  let active = true
  renderer.setAnimationLoop(() => {
    if (!active) return
    const dt = Math.min(0.1, clock.getDelta())
    const time = clock.elapsedTime
    updateShip(dt, time)
    if (beam.visible) beam.material.opacity = 0.25 + Math.sin(time * 3) * 0.1
    controls.update()
    renderer.render(scene, camera)
    updateLabels()
  })

  return {
    setMap,
    setTouched,
    sailTo,
    setFollow(on) { follow = on },
    focus(file) {
      follow = false
      controls.target.set(file.x, 0, file.y)
    },
    setActive(on) {
      active = on
      container.hidden = !on
      if (on) { clock.getDelta(); resize() }
    },
    get current() { return current },
  }
}
