import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { taskPack } from '../src/pack.mjs'

let base
let root
let index
const saved = process.env.ARGOS_CACHE_DIR

before(async () => {
  base = mkdtempSync(path.join(tmpdir(), 'argos-pack-'))
  root = path.join(base, 'shop')
  mkdirSync(path.join(root, 'src'), { recursive: true })
  mkdirSync(path.join(root, 'test'), { recursive: true })
  writeFileSync(path.join(root, 'src/shipping.ts'), 'export function shippingCost(weight: number) {\n  return weight > 10 ? 99 : 49\n}\n')
  writeFileSync(path.join(root, 'test/shipping.test.ts'), "import { shippingCost } from '../src/shipping'\nexport function heavyParcelsCostMore() {\n  return shippingCost(20) > shippingCost(1)\n}\n")
  execFileSync('git', ['-C', root, 'init', '-q'])
  process.env.ARGOS_CACHE_DIR = path.join(base, 'cache')
  index = openRepoIndex(root)
  await index.refresh({ force: true })
})

after(() => {
  index.close()
  if (saved === undefined) delete process.env.ARGOS_CACHE_DIR
  else process.env.ARGOS_CACHE_DIR = saved
  rmSync(base, { recursive: true, force: true })
})

describe('task pack', () => {
  it('gives the code and the tests that reach it', () => {
    const pack = taskPack(index.db, root, 'shipping cost is wrong for heavy parcels')
    assert.match(pack, /### src\/shipping\.ts:1-3\n[\s\S]*return weight > 10/)
    assert.match(pack, /### Tests that reach this code\ntest\/shipping\.test\.ts {2}heavyParcelsCostMore/)
  })

  it('gives nothing when no code matches', () => {
    assert.equal(taskPack(index.db, root, 'quantum flux capacitor calibration'), null)
  })
})
