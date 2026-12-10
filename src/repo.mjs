// Reads a git repository into a flat list of files with line counts and churn
// (how many commits touched each file). Binary and very large files are skipped.

import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const SKIP_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico|icns|svg|mp4|webm|mov|mp3|wav|ogg|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|tar|xz|7z|wasm|so|dylib|dll|exe|bin|psd|blend|fbx|glb|gltf|lock)$/i
const SKIP_NAMES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.lock', 'bun.lockb'])
const MAX_FILE_BYTES = 2_000_000
const CHURN_COMMITS = 5000
const GIT_BUFFER = 512 * 1024 * 1024

export function git(root, args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: GIT_BUFFER, stdio: ['ignore', 'pipe', 'ignore'] })
}

/** The top folder of the git repository that holds `dir`, or null when it is not in one. */
export function findRepoRoot(dir) {
  try {
    return path.resolve(git(dir, ['rev-parse', '--show-toplevel']).trim()) // git prints C:/x on Windows
  } catch {
    return null
  }
}

/** Number of lines in a text buffer, or null when the buffer looks binary. */
export function countLines(buf) {
  if (buf.length === 0) return 0
  if (buf.subarray(0, 8000).includes(0)) return null
  let lines = 0
  for (const byte of buf) if (byte === 10) lines++
  return buf[buf.length - 1] === 10 ? lines : lines + 1
}

/** Counts commits per path from `git log --name-only --format=` output. */
export function parseChurn(log) {
  const churn = new Map()
  for (const line of log.split('\n')) {
    const p = line.trim()
    if (p) churn.set(p, (churn.get(p) ?? 0) + 1)
  }
  return churn
}

export function isSkipped(file) {
  return SKIP_EXT.test(file) || SKIP_NAMES.has(path.basename(file))
}

const HISTORY_COMMITS = 2000
const HISTORY_PER_FILE = 40 // the most recent messages per file; older ones describe code that has moved on

/**
 * The commit subjects that touched each path, newest first: what the code in a file has been changed
 * for. A request often reads like the next commit message for the files it will change.
 */
export function parseHistory(log) {
  const history = new Map()
  for (const entry of log.split('\x01')) {
    const [subject, files = ''] = entry.split('\x02')
    const text = subject?.trim()
    if (!text) continue
    for (const line of files.split('\n')) {
      const p = line.trim()
      if (!p) continue
      const list = history.get(p) ?? []
      if (list.length < HISTORY_PER_FILE) history.set(p, [...list, text])
    }
  }
  return history
}

export function readHistory(root) {
  try {
    return parseHistory(git(root, ['log', `-n${HISTORY_COMMITS}`, '--no-merges', '--name-only', '--format=%x01%s%x02']))
  } catch {
    return new Map()
  }
}

/** Commits per path over the last CHURN_COMMITS commits. */
export function readChurn(root) {
  try {
    return parseChurn(git(root, ['log', `-n${CHURN_COMMITS}`, '--no-merges', '--name-only', '--format=']))
  } catch {
    return new Map() // a repository without commits yet
  }
}

/** Every tracked or new, non-ignored path in the repository, skipping binaries and lockfiles by name. */
export function listRepoFiles(root) {
  const listed = git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean)
  return [...new Set(listed)].filter((rel) => !isSkipped(rel))
}

/** Reads a repository file as text, or null when it is missing, too big or binary. */
export function readText(root, rel) {
  const abs = path.join(root, rel)
  try {
    const st = statSync(abs)
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null
    const buf = readFileSync(abs)
    return countLines(buf) === null ? null : buf.toString('utf8')
  } catch {
    return null
  }
}

/** Scans the repository at `root`: every tracked or new, non-ignored text file. */
export function scanRepo(root) {
  const listed = listRepoFiles(root)
  const churn = readChurn(root)
  const files = []
  for (const rel of listed) {
    const abs = path.join(root, rel)
    let size
    try {
      const st = statSync(abs)
      if (!st.isFile()) continue
      size = st.size
    } catch {
      continue // deleted in the working tree
    }
    if (size > MAX_FILE_BYTES) continue
    const lines = countLines(readFileSync(abs))
    if (lines === null || lines === 0) continue
    files.push({ path: rel, lines, churn: churn.get(rel) ?? 0 })
  }
  return { name: path.basename(root), root, files }
}

/** The commit HEAD points at, or '' outside a repository or before the first commit. */
export function headCommit(root) {
  try {
    return git(root, ['rev-parse', 'HEAD']).trim()
  } catch {
    return ''
  }
}
