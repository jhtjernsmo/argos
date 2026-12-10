import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { changes, parseDiff } from '../src/index/changes.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'

const CHARGE = `export function chargeCard(amount: number) {
  return sendRequest('/charge', amount)
}
export function sendRequest(url: string, body: number) {
  return fetch(url)
}
`
const FILES = {
  'web/payments/charge.ts': CHARGE,
  'web/checkout.ts': `import { chargeCard } from './payments/charge'
export function checkout(cart: number) {
  return chargeCard(cart)
}
`,
  'web/checkout.test.ts': `import { checkout } from './checkout'
function checkoutWorks() { checkout(1) }
`,
}

let root
let index
const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'argos-changes-'))
  for (const [rel, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
  index = openRepoIndex(root, { file: path.join(root, '.git', 'argos-test.db') })
})

after(() => {
  index?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('changes', () => {
  it('reads new-side line ranges from a zero-context diff, deletions included', () => {
    const diff = '+++ b/a.ts\n@@ -3 +3 @@\n@@ -10,2 +11,4 @@\n@@ -20,3 +22,0 @@\n+++ /dev/null\n@@ -1,5 +0,0 @@\n'
    assert.deepEqual([...parseDiff(diff)], [['a.ts', [[3, 3], [11, 14], [22, 22]]]])
  })

  it('says so when nothing changed', async () => {
    await index.refresh({ force: true })
    assert.match(changes(index.db, root).text, /No changes against HEAD/)
  })

  it('finds the touched symbol, the code that uses it and the tests to run', async () => {
    writeFileSync(path.join(root, 'web/payments/charge.ts'), CHARGE.replace('fetch(url)', "fetch(url, { method: 'POST' })"))
    await index.refresh({ force: true })
    const r = changes(index.db, root)
    assert.deepEqual(r.symbols.map((n) => n.name), ['sendRequest'])
    assert.deepEqual(r.dependents.map((n) => n.name), ['checkout'])
    assert.deepEqual(r.tests.map((n) => n.name), ['checkoutWorks'])
    assert.match(r.text, /web\/payments\/charge\.ts {2}\(L5\): sendRequest/)
    assert.match(r.text, /### Tests to run \(1\)\nweb\/checkout\.test\.ts {2}checkoutWorks/)
  })

  it('counts untracked files as new and rejects an unknown base', async () => {
    writeFileSync(path.join(root, 'web/refund.ts'), 'export function refund() { return 1 }\n')
    await index.refresh({ force: true })
    assert.match(changes(index.db, root).text, /web\/refund\.ts {2}\(new file\): refund/)
    assert.throws(() => changes(index.db, root, { base: 'no-such-branch' }), /cannot diff against "no-such-branch"/)
  })
})
