// Turns a flat file list into islands (one per folder group) placed on a sea,
// with each file given a spot on its island. Pure and deterministic.

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))
const ISLAND_GAP = 14
const SPIRAL_STEP_ANGLE = 0.45
const SPIRAL_STEP_DIST = 2.5
const WIDE = 1.35 // spread islands wider than tall so they fit a screen

export const ROOT_GROUP = '(root)'

/** The island a file belongs to: its first two folders, or its only folder. */
export function groupOf(file) {
  const parts = file.split('/')
  if (parts.length > 2) return parts.slice(0, 2).join('/')
  if (parts.length === 2) return parts[0]
  return ROOT_GROUP
}

export function islandRadius(totalLines, fileCount) {
  return 8 + Math.sqrt(totalLines) * 0.45 + Math.sqrt(fileCount) * 1.5
}

/** FNV-1a hash of a string to [0, 1). */
export function hash(s) {
  let h = 2166136261
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
  return (h >>> 0) / 4294967296
}

function placeIslands(groups) {
  const placed = []
  return groups.map((g) => {
    let angle = 0
    let dist = 0
    for (;;) {
      const x = Math.cos(angle) * dist * WIDE
      const y = Math.sin(angle) * dist
      if (placed.every((p) => Math.hypot(x - p.x, y - p.y) > g.r + p.r + ISLAND_GAP)) {
        placed.push({ x, y, r: g.r })
        return { ...g, x, y }
      }
      angle += SPIRAL_STEP_ANGLE
      dist += SPIRAL_STEP_DIST
    }
  })
}

function placeFiles(island, files) {
  // Busiest files sit in the middle, like an old town centre.
  const sorted = [...files].sort((a, b) => b.churn - a.churn || b.lines - a.lines || a.path.localeCompare(b.path))
  return sorted.map((f, i) => {
    const rr = island.r * 0.72 * Math.sqrt((i + 0.5) / sorted.length)
    const t = i * GOLDEN_ANGLE
    return { ...f, island: island.name, x: island.x + Math.cos(t) * rr, y: island.y + Math.sin(t) * rr }
  })
}

/** Builds the map from a scanned repository. */
export function layoutMap(repo) {
  const byGroup = new Map()
  for (const f of repo.files) {
    const g = groupOf(f.path)
    if (!byGroup.has(g)) byGroup.set(g, [])
    byGroup.get(g).push(f)
  }
  const groups = [...byGroup.entries()]
    .map(([name, files]) => {
      const lines = files.reduce((s, f) => s + f.lines, 0)
      return { name, files, lines, r: islandRadius(lines, files.length) }
    })
    .sort((a, b) => b.lines - a.lines || a.name.localeCompare(b.name))
  const islands = placeIslands(groups).map(({ files, ...island }) => ({ ...island, files: placeFiles(island, files) }))
  return { repo: repo.name, islands, fileCount: repo.files.length }
}
