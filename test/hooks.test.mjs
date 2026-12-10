import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { bashPattern, catFiles, runHook, shellCommand } from '../src/hooks.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'

let base
let root
const saved = process.env.ARGOS_CACHE_DIR

before(async () => {
  base = mkdtempSync(path.join(tmpdir(), 'argos-hooks-'))
  root = path.join(base, 'shop')
  mkdirSync(path.join(root, 'src'), { recursive: true })
  writeFileSync(path.join(root, 'src/shipping.ts'), 'export function shippingCost(weight: number) {\n  return weight > 10 ? 99 : 49\n}\n')
  writeFileSync(path.join(root, 'src/cart.ts'), "import { shippingCost } from './shipping'\nexport function cartTotal(items: number[]) {\n  return items.length + shippingCost(2)\n}\n")
  execFileSync('git', ['-C', root, 'init', '-q'])
  process.env.ARGOS_CACHE_DIR = path.join(base, 'cache')
})

after(() => {
  if (saved === undefined) delete process.env.ARGOS_CACHE_DIR
  else process.env.ARGOS_CACHE_DIR = saved
  rmSync(base, { recursive: true, force: true })
})

const prompt = (text) => runHook({ hook_event_name: 'UserPromptSubmit', cwd: root, prompt: text })

describe('hooks', () => {
  it('stays silent until the repository has an index', async () => {
    assert.equal(await prompt('shipping cost is wrong for heavy parcels'), null)
  })

  it('adds the likely functions to a request, and nothing to small talk', async () => {
    const index = openRepoIndex(root)
    await index.refresh({ force: true })
    index.close()
    const out = await prompt('shipping cost is wrong for heavy parcels')
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
    assert.match(out.hookSpecificOutput.additionalContext, /src\/shipping\.ts \(4 lines\)\n {2}1-3 {2}function shippingCost\(weight: number\)/)
    assert.equal(await prompt('thanks, looks good'), null)
    assert.equal(await prompt('/compact keep the shipping notes'), null)
  })

  it('tells a Grep where the symbols it looks for are defined', async () => {
    const out = await runHook({ hook_event_name: 'PostToolUse', cwd: root, tool_name: 'Grep', tool_input: { pattern: 'shippingCost|nothingHere' } })
    assert.match(out.hookSpecificOutput.additionalContext, /shippingCost: defined at src\/shipping\.ts:1-3 \(function\); used 1 times in 1 files/)
    assert.equal(await runHook({ hook_event_name: 'PostToolUse', cwd: root, tool_name: 'Read', tool_input: {} }), null)
  })

  it('reads the pattern of grep and rg commands run through Bash', async () => {
    assert.equal(bashPattern("cd src && rg -n 'shippingCost|cartTotal' --type ts | head -20"), 'shippingCost|cartTotal')
    assert.equal(bashPattern('grep -rn shippingCost src/'), 'shippingCost')
    assert.equal(bashPattern('ls -la src && cat src/cart.ts'), null)
    const out = await runHook({ hook_event_name: 'PostToolUse', cwd: root, tool_name: 'Bash', tool_input: { command: 'rg -n "cartTotal" src' } })
    assert.match(out.hookSpecificOutput.additionalContext, /cartTotal: defined at src\/cart\.ts:2-4/)
  })

  it('understands the shell tools of other agents, including argv commands', async () => {
    assert.equal(shellCommand({ tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'rg -n cartTotal src'] } }), 'rg -n cartTotal src')
    assert.equal(shellCommand({ tool_name: 'Read', tool_input: { command: 'ls' } }), null)
    const out = await runHook({ hook_event_name: 'PostToolUse', cwd: root, tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'rg -n cartTotal src'] } })
    assert.match(out.hookSpecificOutput.additionalContext, /cartTotal: defined at src\/cart\.ts:2-4/)
    // an argv command cannot be rewritten as one string, so it is not squeezed
    assert.equal(await runHook({ hook_event_name: 'PreToolUse', cwd: root, tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'npm test'] } }), null)
    const squeezed = await runHook({ hook_event_name: 'PreToolUse', cwd: root, tool_name: 'exec_command', tool_input: { command: 'npm test' } }, { self: 'argos' })
    assert.equal(squeezed.hookSpecificOutput.updatedInput.command, 'set -o pipefail; npm test 2>&1 | argos squeeze')
  })
})

describe('read outline', () => {
  it('turns the first full read of a long file into its outline, and lets the second through', async () => {
    const lines = Array.from({ length: 450 }, (_, i) => `  const v${i} = ${i}`).join('\n')
    writeFileSync(path.join(root, 'src/big.ts'), `export class Ledger {\n  total() {\n${lines}\n    return 0\n  }\n}\nexport function audit() { return 1 }\n`)
    const read = (input) => runHook({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Read', cwd: root, tool_input: input })
    const file = path.join(root, 'src/big.ts')
    const first = await read({ file_path: file })
    assert.equal(first.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(first.hookSpecificOutput.permissionDecisionReason, /src\/big\.ts has 457 lines[\s\S]*\n1-455 {2}class Ledger\n {2}2-454 {2}total\(\)\n456-456 {2}function audit\(\)/)
    assert.equal(await read({ file_path: file }), null)
    assert.equal(await read({ file_path: file, offset: 2, limit: 50 }), null)
    assert.equal(await read({ file_path: path.join(root, 'src/cart.ts') }), null)
  })

  it('reads which files a cat prints whole', () => {
    const r = path.resolve('/r')
    const ab = [path.join(r, 'src/a.ts'), path.join(r, 'src/b.ts')]
    assert.deepEqual(catFiles('cat src/a.ts src/b.ts', r), ab)
    assert.deepEqual(catFiles('cd src && cat a.ts; cat b.ts', r), ab)
    assert.equal(catFiles('cat src/a.ts | head -40', '/r'), null)
    assert.equal(catFiles('cat -n src/a.ts', '/r'), null)
    assert.equal(catFiles('cat src/a.ts > copy.ts', '/r'), null)
    assert.equal(catFiles('ls src', '/r'), null)
  })

  it('gives the outline for a cat of a long file through the shell, once', async () => {
    const run = (command) => runHook({ hook_event_name: 'PreToolUse', session_id: 's2', tool_name: 'Bash', cwd: root, tool_input: { command } })
    const first = await run('cat src/big.ts src/cart.ts')
    assert.equal(first.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(first.hookSpecificOutput.permissionDecisionReason, /src\/big\.ts has 457 lines[\s\S]*sed -n 'START,ENDp' big\.ts[\s\S]*Running the same cat again/)
    assert.equal(await run('cat src/big.ts src/cart.ts'), null)
    assert.equal(await run('cat src/cart.ts'), null)
  })
})
