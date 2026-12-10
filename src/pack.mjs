// The task pack: a brief for the first turn of a change, meant to save the exploring turns. It holds
// the code most likely involved (as the context tool gives it) and the tests that reach that code,
// so the agent can edit and run the right tests without first searching for either.
// On with ARGOS_BRIEF=pack; the default brief stays path and line pointers.

import { buildContext } from './index/context.mjs'
import { loadGraph, reach } from './index/graph.mjs'

export const PACK_BUDGET = Number(process.env.ARGOS_PACK_BUDGET) || 2500
const PACK_SPANS = 4 // the top spans whose tests are looked up
const TEST_DEPTH = 3
const TEST_FILES = 4
const TEST_NAMES = 5

/** Tests that reach the given spans, grouped by file: [[path, [names]]]. */
export function testsFor(db, spans) {
  const graph = loadGraph(db)
  const ids = []
  for (const s of spans.slice(0, PACK_SPANS)) {
    for (const n of graph.byName.get(s.symbol) ?? []) if (n.path === s.path) ids.push(n.id)
  }
  if (!ids.length) return []
  const { levels } = reach(graph, ids, { depth: TEST_DEPTH })
  const byFile = new Map()
  // a test among the spans themselves counts too
  for (const id of [...ids, ...levels.flat()]) {
    const n = graph.nodes.get(id)
    if (n.isTest && !byFile.get(n.path)?.includes(n.name)) byFile.set(n.path, [...(byFile.get(n.path) ?? []), n.name])
  }
  return [...byFile].slice(0, TEST_FILES)
}

/** The pack for a request, or null when nothing matched. */
export function taskPack(db, root, request) {
  const ctx = buildContext(db, root, request, { budget: PACK_BUDGET })
  if (!ctx.spans.length) return null
  const out = ['Argos index: the code most likely involved in this request (a ranking, not a verdict).', ctx.text]
  const tests = testsFor(db, ctx.spans)
  if (tests.length) {
    out.push('### Tests that reach this code')
    for (const [p, names] of tests) out.push(`${p}  ${names.slice(0, TEST_NAMES).join(', ')}${names.length > TEST_NAMES ? ', …' : ''}`)
    out.push('Run these while you work; run the full suite once at the end.')
  }
  out.push('Start from this code instead of searching for it; read more only where it is cut or missing.')
  return out.join('\n')
}
