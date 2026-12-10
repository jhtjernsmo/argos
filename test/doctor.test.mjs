import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { checkNode, diagnose, formatDiagnosis } from '../src/doctor.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { initRepo } from '../src/init.mjs'

let base
let root
let home
const saved = process.env.ARGOS_CACHE_DIR

before(() => {
  base = mkdtempSync(path.join(tmpdir(), 'argos-doctor-'))
  root = path.join(base, 'shop')
  home = path.join(base, 'home')
  mkdirSync(path.join(root, 'src'), { recursive: true })
  mkdirSync(home)
  writeFileSync(path.join(root, 'src/main.ts'), 'export function main() {\n  return 1\n}\n')
  execFileSync('git', ['-C', root, 'init', '-q'])
  process.env.ARGOS_CACHE_DIR = path.join(base, 'cache')
})

after(() => {
  if (saved === undefined) delete process.env.ARGOS_CACHE_DIR
  else process.env.ARGOS_CACHE_DIR = saved
  rmSync(base, { recursive: true, force: true })
})

const byLabel = (results) => Object.fromEntries(results.map((r) => [r.label, r.status]))

describe('doctor', () => {
  it('checks the Node version', () => {
    assert.equal(checkNode('22.16.0').status, 'ok')
    assert.equal(checkNode('24.1.0').status, 'ok')
    assert.equal(checkNode('22.15.1').status, 'fail')
    assert.equal(checkNode('23.11.1').status, 'fail')
    assert.equal(checkNode('20.18.0').status, 'fail')
  })

  it('names what is missing in a repository that is not set up, with the command that fixes it', async () => {
    const results = await diagnose(root, { home })
    const status = byLabel(results)
    assert.equal(status.Index, 'fail')
    assert.equal(status['Claude Code hooks'], 'fail')
    assert.equal(status['Claude Code MCP server'], 'fail')
    assert.equal(results.find((r) => r.label === 'Index').fix, 'npx argos-map index')
    assert.match(formatDiagnosis(results), /FAIL {2}Index: not built yet[\s\S]*fix: npx argos-map index[\s\S]*things to fix\./)
  })

  it('passes once the repository is indexed and set up, for each agent', async () => {
    const index = openRepoIndex(root)
    await index.refresh({ force: true })
    index.close()
    initRepo(root, { agents: ['claude', 'codex', 'cursor'] })
    const results = await diagnose(root, { home, agents: ['claude', 'codex', 'cursor'] })
    // How long the hook takes depends on the machine; a slow CI runner may only warn about it
    const hook = results.find((r) => r.label === 'Hook run')
    assert.ok(hook && hook.status !== 'fail', hook?.detail)
    assert.deepEqual(results.filter((r) => r.status !== 'ok' && r !== hook), [])
    if (hook.status === 'ok') assert.match(formatDiagnosis(results), /Everything is set up\.$/)
  })
})
