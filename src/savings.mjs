// A local ledger of what the hooks saved, so users see real savings from their own sessions
// (`argos savings`) instead of trusting a benchmark. One JSON line per event in the cache folder;
// nothing leaves the machine.
//
//   outline         a full read became an outline: file tokens minus outline tokens
//   outline-undone  the agent then read the whole file anyway: the same amount back
//   squeeze         test or build output squeezed: full tokens minus squeezed tokens

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { indexPath } from './index/store.mjs'

const CHARS_PER_TOKEN = 3.6
const DAY_MS = 86_400_000

export const tokensOf = (text) => Math.round(String(text).length / CHARS_PER_TOKEN)
const ledgerFile = () => path.join(path.dirname(indexPath('/ledger')), 'savings.jsonl')

/** Records one saving. Never throws: a ledger problem must not break a hook. */
export function recordSaving(kind, repo, tokens) {
  try {
    const file = ledgerFile()
    mkdirSync(path.dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), kind, repo: repo ? path.basename(repo) : null, tokens })}\n`)
  } catch {
    // ignore
  }
}

/** What the hooks saved in one repository since `sinceMs`: for the live map panel. */
export function savingsSince(repo, sinceMs) {
  const file = ledgerFile()
  const out = { total: 0, outline: 0, squeeze: 0, events: 0 }
  if (!existsSync(file)) return out
  const name = path.basename(repo)
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    let e
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (e.repo !== name || !(Date.parse(e.ts) >= sinceMs)) continue
    const kind = e.kind === 'outline-undone' ? 'outline' : e.kind
    if (!(kind in out) || kind === 'total') continue
    const tokens = e.kind === 'outline-undone' ? -e.tokens : e.tokens
    out[kind] += tokens
    out.total += tokens
    if (e.kind !== 'outline-undone') out.events++
  }
  return out
}

/** Totals per kind and per repository over the last `days` days. */
export function savingsReport({ days = 7, now = Date.now() } = {}) {
  const file = ledgerFile()
  const since = now - days * DAY_MS
  const byKind = { outline: 0, squeeze: 0 }
  const counts = { outline: 0, squeeze: 0 }
  const byRepo = new Map()
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      let e
      try {
        e = JSON.parse(line)
      } catch {
        continue
      }
      if (!(Date.parse(e.ts) >= since)) continue
      const kind = e.kind === 'outline-undone' ? 'outline' : e.kind
      if (!(kind in byKind)) continue
      const tokens = e.kind === 'outline-undone' ? -e.tokens : e.tokens
      byKind[kind] += tokens
      if (e.kind !== 'outline-undone') counts[kind]++
      byRepo.set(e.repo ?? '?', (byRepo.get(e.repo ?? '?') ?? 0) + tokens)
    }
  }
  const total = byKind.outline + byKind.squeeze
  const k = (n) => `${(n / 1000).toFixed(1)}k`
  const lines = [
    `Argos saved about ${k(total)} tokens of tool output in the last ${days} days.`,
    `  outlines instead of whole files  ${k(byKind.outline).padStart(8)}  (${counts.outline} reads)`,
    `  squeezed test and build output   ${k(byKind.squeeze).padStart(8)}  (${counts.squeeze} runs)`,
  ]
  if (byRepo.size) lines.push('', ...[...byRepo].sort((a, b) => b[1] - a[1]).map(([r, t]) => `  ${r.padEnd(30)} ${k(t).padStart(8)}`))
  lines.push('', 'Each token saved here is also not resent on later turns, so the real saving is larger.')
  return { total, byKind, counts, byRepo: Object.fromEntries(byRepo), text: lines.join('\n') }
}
