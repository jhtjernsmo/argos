// Squeeze long test and build output down to what an agent acts on: failures and errors with a few
// lines around them, the summary at the end, and a count of what was left out. Deterministic, no model.
// The full output is saved to a file the squeezed text names, so nothing is lost.

import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const MIN_LINES = 80 // shorter output passes through unchanged
const TAIL = 25 // the summary most runners print last
const AROUND = 3 // lines kept before and after a line that matters
const LAST = 5
const MAX_KEPT = 220
const ZERO_COUNT = /\b0 (failed|failures?|errors?|warnings?)\b/gi // "0 failed" is good news
const SIGNAL = /\b(error|errors|fail|failed|failing|failure|panic|panicked|exception|traceback|assert|expected|actual|warning|undefined|cannot|unable|not found|denied|fatal|segfault|timeout|timed out)\b|✗|✖|×|FAIL|ERR!|^E\s|-->\s|^\s+at\s/i
const NOISE = /^\s*(✓|✔|ok\b|PASS\b|passed\b|\.+$|Compiling\s|Downloading\s|Downloaded\s|Fresh\s|Checking\s|Building\s|test .* \.\.\. ok$|\[\d+\/\d+\])/

// eslint-disable-next-line no-control-regex
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')

/** The squeezed text of `output`, or the output itself when it is short. */
export function squeeze(output, { savedTo = null } = {}) {
  const lines = stripAnsi(output).split('\n')
  if (lines.length < MIN_LINES) return output
  const keep = new Set()
  const tailStart = Math.max(0, lines.length - TAIL)
  const noise = (i) => NOISE.test(lines[i])
  // the summary at the end, minus progress lines; the very last lines always
  for (let i = tailStart; i < lines.length; i++) if (!noise(i) || i >= lines.length - LAST) keep.add(i)
  for (let i = 0; i < tailStart && keep.size < MAX_KEPT; i++) {
    if (noise(i) || !SIGNAL.test(lines[i].replace(ZERO_COUNT, ''))) continue
    for (let j = Math.max(0, i - AROUND); j <= Math.min(lines.length - 1, i + AROUND); j++) if (j === i || !noise(j)) keep.add(j)
  }
  const out = []
  let skipped = 0
  let lastLine = null
  const flush = () => {
    if (skipped) out.push(`… ${skipped} lines`)
    skipped = 0
  }
  for (let i = 0; i < lines.length; i++) {
    if (!keep.has(i) || lines[i] === lastLine) {
      skipped++
      continue
    }
    flush()
    out.push(lines[i])
    lastLine = lines[i]
  }
  flush()
  const note = `[argos squeeze: ${lines.length} lines shown as ${out.length}${savedTo ? `; full output in ${savedTo}` : ''}]`
  return `${note}\n${out.join('\n')}`
}

/** Saves the full output where the agent can read it, and returns the path. */
export function saveFull(output) {
  const dir = path.join(tmpdir(), 'argos-squeeze')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${Date.now()}-${process.pid}.log`)
  writeFileSync(file, output)
  return file
}

// Commands whose output is mostly progress and passing tests. Only these are squeezed.
const RUNNERS = /^(npm|pnpm|yarn|bun)\s+(run\s+)?(test|build|lint|check|typecheck)\b|^npx\s+(jest|vitest|tsc|eslint|playwright)\b|^(pytest|python3?\s+-m\s+(pytest|unittest))\b|^cargo\s+(test|build|check|clippy|nextest)\b|^go\s+(test|build|vet)\b|^(\.\/)?gradlew?\s|^mvn\s|^dotnet\s+(test|build)\b|^make(\s|$)|^swift\s+(test|build)\b|^flutter\s+(test|analyze)\b|^(jest|vitest|tsc|eslint|rspec|phpunit)\b|^node\s+--test\b/

/** The command rewritten to pipe through squeeze, or null when it is not a test or build run. */
export function squeezeCommand(command, squeezeBin) {
  const raw = String(command ?? '').trim()
  // agents often change directory first: cd ui && npm test
  const cd = raw.match(/^cd\s+([^\s'"`$;&|<>]+)\s*&&\s*([\s\S]*)$/)
  if (cd) {
    const inner = squeezeCommand(cd[2], squeezeBin)
    return inner ? `cd ${cd[1]} && { ${inner}; }` : null
  }
  const cmd = raw
  // one plain runner invocation only: no pipes, redirects, chains or background jobs
  if (!RUNNERS.test(cmd) || /[|><;&`$]/.test(cmd) || cmd.includes('\n')) return null
  return `set -o pipefail; ${cmd} 2>&1 | ${squeezeBin}`
}
