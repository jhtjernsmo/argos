import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { lookupSymbol } from '../src/index/context.mjs'
import { callPath, impact, overview } from '../src/index/graph.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'

// checkout -> chargeCard -> sendRequest, plus a Rust function with the same name as a TS one.
const FILES = {
  'web/checkout.ts': `import { chargeCard } from './payments/charge'
export function checkout(cart: number) {
  return chargeCard(cart)
}
`,
  'web/payments/charge.ts': `export function chargeCard(amount: number) {
  return sendRequest('/charge', amount)
}
export function sendRequest(url: string, body: number) {
  return fetch(url)
}
`,
  'web/payments/refund.ts': `import { sendRequest } from './charge'
export function refund(id: number) {
  return sendRequest('/refund', id)
}
`,
  'web/checkout.test.ts': `import { checkout } from './checkout'
function checkoutWorks() { checkout(1) }
`,
  'server/src/lib.rs': `pub fn chargeCard(x: i32) -> i32 { x }
pub fn handler() -> i32 { chargeCard(2) }
`,
}

let root
let index

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'argos-graph-'))
  for (const [rel, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  execFileSync('git', ['-C', root, 'init', '-q'])
  index = openRepoIndex(root, { file: path.join(root, '.git', 'argos-test.db') })
  await index.refresh({ force: true })
})

after(() => {
  index?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('graph', () => {
  it('lists direct and indirect users of a symbol, and the tests that reach it', () => {
    const r = impact(index.db, 'sendRequest')
    const names = (level) => r.levels[level].map((n) => n.name).sort()
    assert.deepEqual(names(0), ['chargeCard', 'refund'])
    assert.deepEqual(names(1), ['checkout'])
    assert.deepEqual(r.tests.map((n) => n.name), ['checkoutWorks'])
    assert.match(r.text, /web\/checkout\.test\.ts {2}checkoutWorks/)
  })

  it('keeps languages apart: the Rust caller links to the Rust function, not the TypeScript one', () => {
    const ts = impact(index.db, 'web/payments/charge.ts')
    assert.ok(!ts.files.includes('server/src/lib.rs'))
    const r = callPath(index.db, 'handler', 'chargeCard')
    assert.deepEqual(r.path.map((n) => n.path), ['server/src/lib.rs', 'server/src/lib.rs'])
  })

  it('takes a file path as target', () => {
    const r = impact(index.db, 'web/payments/charge.ts')
    assert.ok(r.files.includes('web/checkout.ts'))
    assert.ok(r.files.includes('web/payments/refund.ts'))
  })

  it('finds the chain of calls between two symbols', () => {
    const r = callPath(index.db, 'checkout', 'sendRequest')
    assert.deepEqual(r.path.map((n) => n.name), ['checkout', 'chargeCard', 'sendRequest'])
    assert.match(r.text, /2 steps/)
    assert.match(callPath(index.db, 'nope', 'checkout').text, /No symbol named "nope"/)
  })

  it('names what a symbol uses', () => {
    const r = lookupSymbol(index.db, root, 'chargeCard')
    assert.ok(r.calls.some((c) => c.node.name === 'sendRequest' && c.line === 2))
  })

  it('gives an overview with the most used symbols and modules', () => {
    const r = overview(index.db)
    assert.deepEqual(r.usedBy.map((u) => `${u.n.name}:${u.files}`).sort(), ['chargeCard:1', 'sendRequest:1'])
    assert.ok(r.clusters.some((c) => c.files.includes('web/payments/charge.ts')))
    assert.match(r.text, /^## 5 files/)
  })

  it('says so when a target is unknown', () => {
    assert.match(impact(index.db, 'nothingHere').text, /Nothing named "nothingHere"/)
  })
})
