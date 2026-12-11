import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { buildContext, estimateTokens, lookupSymbol } from '../src/index/context.mjs'
import { isTestSymbol } from '../src/index/indexer.mjs'
import { handleMessage } from '../src/index/mcp.mjs'
import { parseSource } from '../src/index/parse.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { search } from '../src/index/search.mjs'
import { codeIdentifiers, queryTerms, splitIdentifier } from '../src/index/words.mjs'

const FILES = {
  'src/invoice.ts': `import { formatKr } from './money'

export interface Invoice { id: string; lines: Line[] }
export interface Line { amount: number }

/** Sum of all invoice lines in øre. */
export function invoiceTotal(inv: Invoice): number {
  return inv.lines.reduce((n, l) => n + l.amount, 0)
}

export class InvoiceStore {
  save(inv: Invoice) { return formatKr(invoiceTotal(inv)) }
}
`,
  'src/money.ts': `export function formatKr(ore: number): string {
  return (ore / 100).toFixed(2) + ' kr'
}
`,
  'src/mail/send.py': `def send_reminder(to, invoice_id):
    """Sends a payment reminder mail."""
    return smtp_send(to, f"Reminder {invoice_id}")

def smtp_send(to, body):
    pass
`,
  'src/reports/yearly.ts': `export function buildReport(year: number) {
  const rows = []
${Array.from({length: 60}, (_, i) => `  rows.push(step${i}(year))`).join('\n')}
  const discount = applyLoyaltyDiscount(rows)
  return discount
}
`,
  'test/invoice.test.ts': `import { invoiceTotal } from '../src/invoice'
test('invoice total sums lines', () => { invoiceTotal({ id: 'a', lines: [] }) })
`,
}

let root
let index
const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'argos-idx-'))
  for (const [rel, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
  index = openRepoIndex(root, { file: path.join(root, '.git', 'argos-test.db') })
  await index.refresh({ force: true })
})

after(() => {
  index?.close()
  rmSync(root, { recursive: true, force: true })
})

describe('words', () => {
  it('splits camelCase, PascalCase, snake_case and acronyms', () => {
    assert.deepEqual(splitIdentifier('parseHTTPResponse_v2'), ['parse', 'http', 'response', 'v2'])
    assert.deepEqual(splitIdentifier('InvoiceStore'), ['invoice', 'store'])
  })
  it('drops instructions about how to work but keeps the same words in the task', () => {
    const wrapped = 'Make the change described below in this repository: edit the code, then run the tests that cover it and fix what breaks. Keep the change focused. When you are done, reply with one line saying what you changed.\n\nTask:\nfix the invoice total'
    assert.deepEqual(queryTerms(wrapped), ['fix', 'invoice', 'total'])
    assert.deepEqual(queryTerms('Change the retry test so it covers timeouts. Make sure all tests still pass.'), ['change', 'retry', 'test', 'so', 'covers', 'timeouts'])
  })
  it('finds code identifiers in a free-text query and drops stop words', () => {
    assert.deepEqual(codeIdentifiers('why does invoiceTotal() fail in mail.send_reminder'), ['invoiceTotal', 'mail', 'send_reminder'])
    assert.deepEqual(queryTerms('where is the invoice total'), ['invoice', 'total'])
  })
})

describe('parse', () => {
  it('finds definitions with their nesting, references and imports in TypeScript', async () => {
    const r = await parseSource('typescript', FILES['src/invoice.ts'])
    const names = r.symbols.map((s) => `${s.kind}:${s.name}`)
    assert.ok(names.includes('function:invoiceTotal'))
    assert.ok(names.includes('class:InvoiceStore'))
    const save = r.symbols.find((s) => s.name === 'save')
    assert.equal(r.symbols[save.parent].name, 'InvoiceStore')
    assert.ok(r.refs.some((x) => x.name === 'formatKr'))
    assert.deepEqual(r.imports, ['./money'])
  })
  it('parses Python functions', async () => {
    const r = await parseSource('python', FILES['src/mail/send.py'])
    assert.deepEqual(r.symbols.map((s) => s.name), ['send_reminder', 'smtp_send'])
    assert.ok(r.refs.some((x) => x.name === 'smtp_send'))
  })
})

describe('index', () => {
  it('indexes every file and marks test code', () => {
    const n = index.db.prepare('SELECT COUNT(*) AS n FROM files').get().n
    assert.equal(n, 5)
    const testSyms = index.db.prepare("SELECT COUNT(*) AS n FROM symbols s JOIN files f ON f.id = s.file_id WHERE f.path LIKE 'test/%' AND s.is_test = 0").get().n
    assert.equal(testSyms, 0)
  })
  it('recognises test symbols by module, name and attribute', () => {
    assert.ok(isTestSymbol({ kind: 'module', name: 'tests', start: 1 }, false, []))
    assert.ok(isTestSymbol({ kind: 'function', name: 'test_parse', start: 1 }, false, []))
    assert.ok(isTestSymbol({ kind: 'function', name: 'works', start: 2 }, false, ['#[test]', 'fn works() {}']))
    assert.ok(!isTestSymbol({ kind: 'function', name: 'latest', start: 1 }, false, ['fn latest() {}']))
  })
  it('re-parses only changed files and drops deleted ones', async () => {
    const file = path.join(root, 'src/money.ts')
    writeFileSync(file, `${FILES['src/money.ts']}export function formatEur(c: number) { return c }\n`)
    const future = new Date(Date.now() + 5000)
    utimesSync(file, future, future)
    rmSync(path.join(root, 'src/mail/send.py'))
    const stats = await index.refresh({ force: true })
    assert.equal(stats.parsed, 1)
    assert.equal(stats.removed, 1)
    assert.equal(stats.unchanged, 3)
    assert.ok(index.db.prepare("SELECT 1 FROM symbols WHERE name = 'formatEur'").get())
    writeFileSync(path.join(root, 'src/mail/send.py'), FILES['src/mail/send.py'])
    await index.refresh({ force: true })
  })
})

describe('search and context', () => {
  it('ranks the defining file first for words and for an exact identifier', () => {
    assert.equal(search(index.db, 'how is the invoice total computed').files[0].path, 'src/invoice.ts')
    assert.equal(search(index.db, 'formatKr').files[0].path, 'src/money.ts')
    assert.equal(search(index.db, 'payment reminder mail').files[0].path, 'src/mail/send.py')
  })
  it('ranks real code above tests unless the query asks for tests', () => {
    const files = search(index.db, 'invoice total').files.map((f) => f.path)
    assert.ok(files.indexOf('src/invoice.ts') < files.indexOf('test/invoice.test.ts'))
  })
  it('returns exact source spans within the budget', () => {
    const r = buildContext(index.db, root, 'invoice total', { budget: 600 })
    assert.ok(r.tokens <= 600, `${r.tokens} tokens`)
    assert.match(r.text, /### src\/invoice\.ts:\d+-\d+\nexport function invoiceTotal/)
    assert.ok(r.text.includes('return inv.lines.reduce((n, l) => n + l.amount, 0)'))
  })
  it('boosts files the query names by path or by a rare folder name', () => {
    const trace = 'Traceback (most recent call last):\n  File "/home/x/site-packages/app/src/money.ts", line 2, in formatKr\nTypeError: bad'
    assert.equal(search(index.db, `invoice total breaks ${trace}`).files[0].path, 'src/money.ts')
    const r = search(index.db, 'something about reports and totals')
    assert.equal(r.files[0].path, 'src/reports/yearly.ts')
    assert.ok(r.files[0].why.includes('folder'))
  })
  it('shows the lines of a long symbol that match the query, and says what it left out', () => {
    const r = buildContext(index.db, root, 'where is the loyalty discount applied in buildReport', { budget: 2000 })
    const span = r.spans.find((s) => s.symbol === 'buildReport')
    assert.ok(span.cut)
    assert.match(r.text, /applyLoyaltyDiscount\(rows\)/)
    assert.match(r.text, /… lines \d+-\d+ not shown/)
    assert.deepEqual(span.shown[0], [span.start, span.start + 1])
  })
  it('says so when nothing matches', () => {
    assert.match(buildContext(index.db, root, 'zzqx').text, /No code matched/)
  })
  it('looks up a symbol with its definition and uses', () => {
    const r = lookupSymbol(index.db, root, 'invoiceTotal')
    assert.equal(r.defs.length, 1)
    assert.ok(r.refs.some((x) => x.path === 'src/invoice.ts' && x.inside === 'save'))
    assert.match(lookupSymbol(index.db, root, 'nope').text, /No symbol named/)
  })
  it('estimates tokens from characters', () => {
    assert.equal(estimateTokens('x'.repeat(36)), 10)
  })
})

describe('mcp', () => {
  const ctx = () => ({ index, version: '0.0.0' })
  it('initializes, lists the read-only tools and ignores notifications', async () => {
    const init = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, ctx())
    assert.equal(init.result.serverInfo.name, 'argos')
    const list = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx())
    assert.deepEqual(list.result.tools.map((t) => t.name), ['context', 'symbol', 'impact', 'changes', 'overview', 'path'])
    assert.ok(list.result.tools.every((t) => t.annotations.readOnlyHint))
    assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx()), null)
  })
  it('answers tool calls and reports bad input as a tool error', async () => {
    const ok = await handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'context', arguments: { query: 'format kroner' } } }, ctx())
    assert.match(ok.result.content[0].text, /src\/money\.ts/)
    const bad = await handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'context', arguments: {} } }, ctx())
    assert.equal(bad.result.isError, true)
    const unknown = await handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'x' } }, ctx())
    assert.equal(unknown.error.code, -32602)
    const missing = await handleMessage({ jsonrpc: '2.0', id: 6, method: 'nope' }, ctx())
    assert.equal(missing.error.code, -32601)
  })
})

describe('file and folder names in the request', () => {
  let small
  let smallRoot
  before(async () => {
    smallRoot = mkdtempSync(path.join(tmpdir(), 'argos-names-'))
    const same = 'pub fn create() {}\n'
    const files = ['src/tasks.rs', 'src/projects.rs', 'src/board.rs', 'src/notes.rs', 'src/links.rs', 'src/sync.rs', 'src/store.rs', 'src/cli.rs', 'tests/x.rs', 'tests/y.rs']
    for (const rel of files) {
      mkdirSync(path.dirname(path.join(smallRoot, rel)), { recursive: true })
      writeFileSync(path.join(smallRoot, rel), same)
    }
    execFileSync('git', ['-C', smallRoot, 'init', '-q'])
    small = openRepoIndex(smallRoot, { file: path.join(smallRoot, '.git', 'argos-test.db') })
    await small.refresh({ force: true })
  })
  after(() => {
    small?.close()
    rmSync(smallRoot, { recursive: true, force: true })
  })

  it('matches a file named after the plural of a word in the request', () => {
    const r = search(small.db, 'create a task')
    assert.equal(r.files[0].path, 'src/tasks.rs')
    assert.ok(r.files[0].why.includes('folder'))
  })
  it('matches folder names only as written, so "test" does not lift a tests/ folder', () => {
    const r = search(small.db, 'create a test')
    assert.ok(!r.files.some((f) => f.path.startsWith('tests/') && f.why.includes('folder')))
    assert.ok(search(small.db, 'create in tests').files.slice(0, 2).every((f) => f.path.startsWith('tests/')))
  })
})
