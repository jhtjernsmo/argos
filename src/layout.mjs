// Groups a flat file list into folder areas for the live view. Pure and deterministic;
// the browser lays the areas out as a treemap (web/treemap.js).

export const ROOT_GROUP = '(root)'

/** The area a file belongs to: its first two folders, or its only folder. */
export function groupOf(file) {
  const parts = file.split('/')
  if (parts.length > 2) return parts.slice(0, 2).join('/')
  if (parts.length === 2) return parts[0]
  return ROOT_GROUP
}

// Large data files (results, fixtures, snapshots) would crowd out the code they sit next to.
const DATA_FILE = /\.(json|jsonl|ndjson|csv|tsv|snap|map)$/i
const MAX_DATA_LINES = 500
const isBigData = (f) => DATA_FILE.test(f.path) && f.lines > MAX_DATA_LINES

const byLines = (a, b) => b.lines - a.lines || (a.name ?? a.path).localeCompare(b.name ?? b.path)

/** Builds the view's data from a scanned repository: folder areas, largest first. */
export function layoutMap(repo) {
  const byGroup = new Map()
  for (const f of repo.files.filter((x) => !isBigData(x))) {
    const g = groupOf(f.path)
    if (!byGroup.has(g)) byGroup.set(g, [])
    byGroup.get(g).push({ path: f.path, lines: f.lines, churn: f.churn })
  }
  const groups = [...byGroup.entries()]
    .map(([name, files]) => ({ name, lines: files.reduce((s, f) => s + f.lines, 0), files: [...files].sort(byLines) }))
    .sort(byLines)
  return { repo: repo.name, fileCount: groups.reduce((s, g) => s + g.files.length, 0), lines: groups.reduce((s, g) => s + g.lines, 0), groups }
}
