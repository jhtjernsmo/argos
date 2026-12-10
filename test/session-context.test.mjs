import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { buildContext } from '../src/index/context.mjs'
import { handleMessage } from '../src/index/mcp.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { createSessionTracker, parseShownRanges } from '../src/index/session-context.mjs'
import { encodeProjectDir } from '../src/session.mjs'

const CODE = `export function applyDiscount(total: number) {
  return total * 0.9
}

export function shippingCost(weight: number) {
  return weight > 10 ? 99 : 49
}
`

let base
let root
let log
let index
let n = 0

const at = () => new Date(Date.now() - 60_000 + n * 10).toISOString()
const line = (obj) => appendFileSync(log, `${JSON.stringify({ cwd: root, timestamp: at(), ...obj })}\n`)
const toolUse = (name, input, extra = {}) => {
  const id = `t${++n}`
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] }, ...extra })
  return id
}
const toolResult = (id, text) => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] } })

before(async () => {
  base = mkdtempSync(path.join(tmpdir(), 'argos-sess-'))
  root = path.join(base, 'shop')
  mkdirSync(path.join(root, 'src'), { recursive: true })
  writeFileSync(path.join(root, 'src/price.ts'), CODE)
  writeFileSync(path.join(root, 'src/cart.ts'), 'export function addItem(id: string) { return id }\n')
  const old = new Date(Date.now() - 3_600_000)
  utimesSync(path.join(root, 'src/price.ts'), old, old)
  utimesSync(path.join(root, 'src/cart.ts'), old, old)
  execFileSync('git', ['-C', root, 'init', '-q'])
  const projects = path.join(base, 'projects')
  mkdirSync(path.join(projects, encodeProjectDir(root)), { recursive: true })
  log = path.join(projects, encodeProjectDir(root), 'session.jsonl')
  writeFileSync(log, '')
  index = openRepoIndex(root, { file: path.join(base, 'index.db') })
  await index.refresh({ force: true })
})

after(() => {
  index?.close()
  rmSync(base, { recursive: true, force: true })
})

const tracker = () => createSessionTracker(root, { projectsDir: path.join(base, 'projects') })

describe('session context', () => {
  it('reads the line ranges an Argos answer showed, minus the lines it left out', () => {
    const text = '### src/a.ts:10-40\ncode\n    … lines 13-30 not shown\nmore\n### Also relevant\nsrc/b.ts  (3 lines)'
    assert.deepEqual(parseShownRanges(text), [{ path: 'src/a.ts', ranges: [[10, 12], [31, 40]] }])
  })

  it('knows what the agent read, with offset and limit, and ignores subagents', () => {
    toolUse('Read', { file_path: path.join(root, 'src/price.ts'), offset: 1, limit: 3 })
    toolUse('Read', { file_path: path.join(root, 'src/cart.ts') }, { isSidechain: true })
    const t = tracker()
    t.update()
    assert.deepEqual(t.knownRanges('src/price.ts'), [[1, 3]])
    assert.deepEqual(t.knownRanges('src/cart.ts'), [])
    assert.deepEqual(t.seedFiles(), ['src/price.ts'])
  })

  it('names code the agent already has instead of sending it again', () => {
    const t = tracker()
    t.update()
    const r = buildContext(index.db, root, 'apply discount to total', { known: (p) => t.knownRanges(p) })
    assert.ok(!r.spans.some((s) => s.symbol === 'applyDiscount'))
    assert.match(r.text, /### Already in your context \(not repeated\)\nsrc\/price\.ts:1-3 {2}applyDiscount/)
    assert.ok(r.savedTokens > 0)
    const fresh = buildContext(index.db, root, 'apply discount to total')
    assert.ok(fresh.spans.some((s) => s.symbol === 'applyDiscount'))
  })

  it('remembers code from earlier Argos answers', () => {
    const id = toolUse('mcp__argos__context', { query: 'shipping' })
    toolResult(id, '### src/price.ts:5-7\nexport function shippingCost(weight: number) {\n  return weight > 10 ? 99 : 49\n}\n')
    const t = tracker()
    t.update()
    assert.deepEqual(t.knownRanges('src/price.ts'), [[1, 3], [5, 7]])
  })

  it('forgets a file after an edit, and everything after compaction', () => {
    toolUse('Edit', { file_path: path.join(root, 'src/price.ts'), old_string: 'a', new_string: 'b' })
    const t = tracker()
    t.update()
    assert.deepEqual(t.knownRanges('src/price.ts'), [])
    assert.equal(t.seedFiles()[0], 'src/price.ts')
    toolUse('Read', { file_path: path.join(root, 'src/cart.ts') })
    t.update()
    assert.deepEqual(t.knownRanges('src/cart.ts'), [[1, 2000]])
    line({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' })
    t.update()
    assert.deepEqual(t.knownRanges('src/cart.ts'), [])
    assert.deepEqual(t.seedFiles(), [])
  })

  it('forgets lines when the file changed on disk after it was read', () => {
    toolUse('Read', { file_path: path.join(root, 'src/cart.ts') })
    const t = tracker()
    t.update()
    assert.deepEqual(t.knownRanges('src/cart.ts'), [[1, 2000]])
    const future = new Date(Date.now() + 60_000)
    utimesSync(path.join(root, 'src/cart.ts'), future, future)
    assert.deepEqual(t.knownRanges('src/cart.ts'), [])
  })

  it("answers a context call without a query from the user's latest request", async () => {
    line({ type: 'user', message: { content: 'shipping is too expensive for heavy parcels' } })
    const id = toolUse('Read', { file_path: path.join(root, 'src/cart.ts') })
    toolResult(id, 'export function addItem')
    line({ type: 'user', message: { content: '<command-name>/clear</command-name>' } })
    line({ type: 'user', isMeta: true, message: { content: 'Caveat: generated by a command' } })
    const t = tracker()
    t.update()
    assert.equal(t.lastPrompt(), 'shipping is too expensive for heavy parcels')
    const call = (args) => handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context', arguments: args } }, { index, session: t })
    const r = await call({})
    assert.match(r.result.content[0].text, /shippingCost/)
    const none = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'context', arguments: {} } }, { index })
    assert.match(none.result.content[0].text, /query is required: call context again/)
  })
})
