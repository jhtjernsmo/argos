// Shared map geometry for both views.

/** FNV-1a hash of a string to [0, 1). Matches src/layout.mjs. */
export function hash(s) {
  let h = 2166136261
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
  return (h >>> 0) / 4294967296
}

/** Irregular coastline radius of an island at angle t. */
export function coast(island, t, scale = 1) {
  const h = hash(island.name)
  return island.r * scale * (1 + 0.13 * Math.sin(3 * t + h * 6) + 0.08 * Math.sin(5 * t + h * 11) + 0.05 * Math.sin(9 * t + h * 3))
}

export function bounds(islands) {
  const xs = islands.flatMap((i) => [i.x - i.r * 1.3, i.x + i.r * 1.3])
  const ys = islands.flatMap((i) => [i.y - i.r * 1.3, i.y + i.r * 1.3])
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) }
}

/** Index of the map: path -> file (with its island). */
export function indexMap(map) {
  const byPath = new Map()
  for (const island of map.islands) for (const f of island.files) byPath.set(f.path, { ...f, isle: island })
  return byPath
}

/** Where the ship anchors for a file: just off the coast, on the side facing the file. */
export function anchorFor(file) {
  const i = file.isle
  const t = Math.atan2(file.y - i.y, file.x - i.x) || 0
  const r = coast(i, t, 1.22)
  return { x: i.x + Math.cos(t) * r, y: i.y + Math.sin(t) * r }
}

const LANGS = [
  [/\.rs$/, 'Rust', '#c8734a'],
  [/\.tsx?$/, 'TypeScript', '#4f86b8'],
  [/\.(m|c)?jsx?$/, 'JavaScript', '#d4b13f'],
  [/\.py$/, 'Python', '#5a9a6e'],
  [/\.go$/, 'Go', '#4fb3bf'],
  [/\.swift$/, 'Swift', '#e0784e'],
  [/\.(kt|kts|java)$/, 'JVM', '#9b6fb0'],
  [/\.(c|h|cc|cpp|hpp)$/, 'C/C++', '#7d8fa8'],
  [/\.(cs|fs)$/, '.NET', '#7f6fc4'],
  [/\.rb$/, 'Ruby', '#b54a4a'],
  [/\.php$/, 'PHP', '#8c8fc4'],
  [/\.(gd|gdscript)$/, 'GDScript', '#6aa7c4'],
  [/\.(vue|svelte)$/, 'Vue/Svelte', '#57a77d'],
  [/\.(css|scss|html)$/, 'Web', '#c77ba0'],
  [/\.(md|mdx|txt|rst)$/, 'Docs', '#8b9a7a'],
  [/\.(json|ya?ml|toml|ini|xml)$/, 'Config', '#b9a65c'],
  [/\.(sh|bash|zsh|ps1)$/, 'Shell', '#8e8e7a'],
]
const OTHER = ['Other', '#a9a49a']

export function languageOf(path) {
  const hit = LANGS.find(([re]) => re.test(path))
  return hit ? { name: hit[1], color: hit[2] } : { name: OTHER[0], color: OTHER[1] }
}

export const COLORS = { read: '#ffd166', edit: '#e5326b', ship: '#5a3a24' }
