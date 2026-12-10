import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { recordSaving, savingsReport } from '../src/savings.mjs'

let dir
const saved = process.env.ARGOS_CACHE_DIR
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'argos-savings-'))
  process.env.ARGOS_CACHE_DIR = dir
})
after(() => {
  if (saved === undefined) delete process.env.ARGOS_CACHE_DIR
  else process.env.ARGOS_CACHE_DIR = saved
  rmSync(dir, { recursive: true, force: true })
})

describe('savings', () => {
  it('adds up what the hooks saved, minus outlines the agent undid', () => {
    recordSaving('outline', '/code/shop', 20_000)
    recordSaving('outline', '/code/shop', 5_000)
    recordSaving('outline-undone', '/code/shop', 5_000)
    recordSaving('squeeze', '/code/api', 3_000)
    const r = savingsReport()
    assert.deepEqual(r.byKind, { outline: 20_000, squeeze: 3_000 })
    assert.deepEqual(r.counts, { outline: 2, squeeze: 1 })
    assert.deepEqual(r.byRepo, { shop: 20_000, api: 3_000 })
    assert.match(r.text, /saved about 23\.0k tokens/)
  })

  it('leaves out what is older than the window', () => {
    assert.equal(savingsReport({ now: Date.now() + 30 * 86_400_000 }).total, 0)
  })
})
