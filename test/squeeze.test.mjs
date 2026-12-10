import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { runHook } from '../src/hooks.mjs'
import { squeeze, squeezeCommand } from '../src/squeeze.mjs'

const run = (passing, failure = []) =>
  [...Array.from({ length: passing }, (_, i) => `test case_${i} ... ok`), ...failure, 'test result: FAILED. 1 failed'].join('\n')

describe('squeeze', () => {
  it('leaves short output alone', () => {
    assert.equal(squeeze('ok\nall good\n'), 'ok\nall good\n')
  })

  it('keeps failures and the summary of long output, and says where the rest is', () => {
    const out = squeeze(run(300, ['test parse_total ... FAILED', '  assertion failed: left == right', '  left: 3']), { savedTo: '/tmp/x.log' })
    assert.match(out, /^\[argos squeeze: 304 lines shown as \d+; full output in \/tmp\/x\.log\]/)
    assert.match(out, /test parse_total \.\.\. FAILED\n {2}assertion failed: left == right\n {2}left: 3/)
    assert.match(out, /test result: FAILED\. 1 failed$/)
    assert.ok(out.split('\n').length < 20)
  })

  it('does not count "0 failed" as a failure', () => {
    const out = squeeze([...Array.from({ length: 100 }, (_, i) => `noise ${i}`), 'test result: ok. 9 passed; 0 failed', ...Array.from({ length: 30 }, (_, i) => `tail ${i}`)].join('\n'))
    assert.doesNotMatch(out, /noise 99/)
  })

  it('rewrites only plain test and build runs', () => {
    assert.equal(squeezeCommand('npm test', 'sq'), 'set -o pipefail; npm test 2>&1 | sq')
    assert.equal(squeezeCommand('cargo test -p core', 'sq'), 'set -o pipefail; cargo test -p core 2>&1 | sq')
    assert.equal(squeezeCommand('npm test | tail -5', 'sq'), null)
    assert.equal(squeezeCommand('cd ui && npm run build', 'sq'), 'cd ui && { set -o pipefail; npm run build 2>&1 | sq; }')
    assert.equal(squeezeCommand('cd ui && npm test | tail', 'sq'), null)
    assert.equal(squeezeCommand('cd $(pwd) && npm test', 'sq'), null)
    assert.equal(squeezeCommand('npm install left-pad', 'sq'), null)
    assert.equal(squeezeCommand('pytest -x > out.txt', 'sq'), null)
    assert.equal(squeezeCommand('ls -la', 'sq'), null)
  })

  it('pipes a test run through squeeze from the Bash hook', async () => {
    const out = await runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: '/', tool_input: { command: 'pytest -q', description: 'Run tests' } }, { self: 'argos' })
    assert.deepEqual(out.hookSpecificOutput.updatedInput, { command: 'set -o pipefail; pytest -q 2>&1 | argos squeeze', description: 'Run tests' })
    assert.equal(await runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: '/', tool_input: { command: 'git status' } }), null)
  })
})
