import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { groupOf, layoutMap, ROOT_GROUP } from '../src/layout.mjs'
import { squarify } from '../web/treemap.js'
import { costOf, priceFor } from '../src/pricing.mjs'
import { countLines, isSkipped, parseChurn, parseHistory } from '../src/repo.mjs'
import { safeJoin } from '../src/server.mjs'
import { candidateDirs, encodeProjectDir, eventsFromLine, latestSession, relativeTo, shortPath, splitLines } from '../src/session.mjs'
import { applyEvents, createSession, snapshot } from '../src/state.mjs'

const ROOT = '/work/app'

function assistant(content, extra = {}) {
  return {
    type: 'assistant',
    cwd: ROOT,
    timestamp: '2026-12-08T12:00:00.000Z',
    message: { id: 'msg_1', model: 'claude-opus-5-5', content, usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 200 } } },
    ...extra,
  }
}
const read = (file, id = 'tu_1') => ({ type: 'tool_use', id, name: 'Read', input: { file_path: file } })

describe('repo', () => {
  it('counts lines with and without a final newline', () => {
    assert.equal(countLines(Buffer.from('a\nb\n')), 2)
    assert.equal(countLines(Buffer.from('a\nb')), 2)
    assert.equal(countLines(Buffer.from('')), 0)
  })

  it('treats a buffer with NUL bytes as binary', () => {
    assert.equal(countLines(Buffer.from([65, 0, 66])), null)
  })

  it('counts commits per path from git log output', () => {
    const churn = parseChurn('src/a.ts\nsrc/b.ts\n\nsrc/a.ts\n')
    assert.equal(churn.get('src/a.ts'), 2)
    assert.equal(churn.get('src/b.ts'), 1)
  })

  it('collects the commit subjects that touched each path, newest first', () => {
    const log = '\x01fix: branch names with slashes\x02\nsrc/vcs.rs\nsrc/ui.ts\n\x01feat: start a branch from a task\x02\nsrc/vcs.rs\n'
    const history = parseHistory(log)
    assert.deepEqual(history.get('src/vcs.rs'), ['fix: branch names with slashes', 'feat: start a branch from a task'])
    assert.deepEqual(history.get('src/ui.ts'), ['fix: branch names with slashes'])
  })

  it('skips images, fonts and lockfiles', () => {
    assert.ok(isSkipped('docs/shot.png'))
    assert.ok(isSkipped('package-lock.json'))
    assert.ok(!isSkipped('src/main.rs'))
  })
})

describe('layout', () => {
  const files = [
    { path: 'crates/core/src/lib.rs', lines: 900, churn: 30 },
    { path: 'crates/core/Cargo.toml', lines: 20, churn: 3 },
    { path: 'ui/App.tsx', lines: 400, churn: 12 },
    { path: 'README.md', lines: 80, churn: 5 },
  ]

  it('groups files by their first two folders', () => {
    assert.equal(groupOf('crates/core/src/lib.rs'), 'crates/core')
    assert.equal(groupOf('ui/App.tsx'), 'ui')
    assert.equal(groupOf('README.md'), ROOT_GROUP)
  })

  it('sums lines per folder area, largest first, the same way twice', () => {
    const map = layoutMap({ name: 'app', files })
    assert.deepEqual(map.groups.map((g) => [g.name, g.lines]), [['crates/core', 920], ['ui', 400], [ROOT_GROUP, 80]])
    assert.equal(map.lines, 1400)
    const withData = layoutMap({ name: 'app', files: [...files, { path: 'eval/results.json', lines: 9000, churn: 1 }, { path: 'package.json', lines: 40, churn: 2 }] })
    assert.deepEqual(withData.groups.flatMap((g) => g.files.map((f) => f.path)).filter((p) => p.endsWith('.json')), ['package.json'])
    assert.deepEqual(layoutMap({ name: 'app', files }), map)
  })

  it('fills the rectangle with boxes in proportion to their lines', () => {
    const boxes = squarify(files.map((f) => ({ ...f, value: f.lines })), { x: 0, y: 0, w: 300, h: 200 })
    assert.equal(boxes.length, files.length)
    const total = files.reduce((s, f) => s + f.lines, 0)
    for (const b of boxes) {
      assert.ok(Math.abs((b.w * b.h) / (300 * 200) - b.lines / total) < 1e-9, b.path)
      assert.ok(b.x >= -1e-9 && b.y >= -1e-9 && b.x + b.w <= 300 + 1e-9 && b.y + b.h <= 200 + 1e-9, b.path)
    }
    assert.deepEqual(squarify([{ value: 0 }], { x: 0, y: 0, w: 10, h: 10 }), [])
  })
})

describe('session log', () => {
  it('names project folders the way Claude Code does', () => {
    assert.equal(encodeProjectDir('/home/me/Prog/my.app'), '-home-me-Prog-my-app')
  })

  it('makes paths relative to the repository and rejects outside ones', () => {
    assert.equal(relativeTo(ROOT, '/work/app/src/x.ts'), 'src/x.ts')
    assert.equal(relativeTo(ROOT, '/work/other/x.ts'), null)
    assert.equal(relativeTo(ROOT, '/work/app'), null)
  })

  it('shortens outside paths for the log', () => {
    assert.equal(shortPath('/home/me/a/b/c/d/e.ts', '/home/me'), '~/…/c/d/e.ts')
    assert.equal(shortPath('/home/me/x.ts', '/home/me'), '~/x.ts')
  })

  it('turns a Read into a file visit and records usage', () => {
    const events = eventsFromLine(assistant([read('/work/app/src/x.ts')]), ROOT)
    assert.equal(events[0].kind, 'tool')
    assert.equal(events[0].action, 'read')
    assert.equal(events[0].file, 'src/x.ts')
    assert.equal(events[1].kind, 'usage')
    assert.equal(events[1].cacheWrite5m, 200)
  })

  it('turns the Argos brief into a step that names the suggested files', () => {
    const brief = 'Argos index: the code most likely relevant to this request (a ranking, not a verdict):\nsrc/a.ts (90 lines)\n  3-20  function load()\n  30-41  function save()\ntest/a.test.ts (40 lines)\nRead those line ranges directly.'
    const line = { type: 'attachment', uuid: 'u1', timestamp: '2026-12-10T11:35:32.847Z', cwd: ROOT, attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [brief] } }
    const [ev] = eventsFromLine(line, ROOT)
    assert.deepEqual([ev.kind, ev.action, ev.detail, ev.files], ['tool', 'brief', '2 files, 2 functions', ['src/a.ts', 'test/a.test.ts']])
    const other = { ...line, attachment: { ...line.attachment, content: ['something else'] } }
    assert.deepEqual(eventsFromLine(other, ROOT), [])
  })

  it('maps edits, writes and searches', () => {
    const line = assistant([
      { type: 'tool_use', id: 'a', name: 'Edit', input: { file_path: '/work/app/a.ts' } },
      { type: 'tool_use', id: 'b', name: 'Write', input: { file_path: '/work/app/b.ts' } },
      { type: 'tool_use', id: 'c', name: 'Grep', input: { pattern: 'todo', path: '/work/app/src' } },
    ])
    const [edit, write, search] = eventsFromLine(line, ROOT)
    assert.equal(edit.action, 'edit')
    assert.equal(write.action, 'write')
    assert.equal(search.action, 'search')
    assert.equal(search.detail, 'todo')
  })

  it('ignores sessions that ran in another folder unless asked to follow them', () => {
    const line = assistant([read('/work/app/x.ts')], { cwd: '/work/app-web' })
    assert.deepEqual(eventsFromLine(line, ROOT), [])
    assert.equal(eventsFromLine(line, ROOT, { anyCwd: true })[0].file, 'x.ts')
  })

  it('keeps an unfinished line for the next chunk', () => {
    const first = splitLines('', '{"type":"assistant","n":1}\n{"type":"assis')
    assert.equal(first.lines.length, 1)
    const second = splitLines(first.rest, 'tant","n":2}\n')
    assert.equal(second.lines[0].n, 2)
  })

  it('finds the newest session in the repository or its subfolders', () => {
    const projects = mkdtempSync(path.join(tmpdir(), 'argos-'))
    const own = path.join(projects, encodeProjectDir(ROOT))
    const sub = path.join(projects, `${encodeProjectDir(ROOT)}-ui`)
    const other = path.join(projects, '-work-other')
    for (const d of [own, sub, other]) mkdirSync(d)
    const touch = (file, secondsAgo) => {
      writeFileSync(file, '')
      const t = Date.now() / 1000 - secondsAgo
      utimesSync(file, t, t)
    }
    touch(path.join(own, 'old.jsonl'), 60)
    touch(path.join(sub, 'new.jsonl'), 30)
    touch(path.join(other, 'newest.jsonl'), 0)
    assert.equal(candidateDirs(ROOT, projects).length, 2)
    assert.equal(path.basename(latestSession(ROOT, projects)), 'new.jsonl')
  })
})

describe('session state', () => {
  it('counts a message once even when its usage repeats on several lines', () => {
    const line = assistant([read('/work/app/a.ts')])
    const s = createSession('x.jsonl')
    applyEvents(s, eventsFromLine(line, ROOT))
    applyEvents(s, eventsFromLine({ ...line, message: { ...line.message, content: [read('/work/app/b.ts', 'tu_2')] } }, ROOT))
    assert.equal(s.totals.output, 100)
    assert.equal(s.totals.cacheRead, 1000)
  })

  it('tracks reads and edits per file and the current file', () => {
    const s = createSession('x.jsonl')
    applyEvents(s, [
      { kind: 'tool', id: '1', action: 'read', file: 'a.ts', ts: '2026-12-08T12:00:00Z' },
      { kind: 'tool', id: '2', action: 'edit', file: 'a.ts', ts: '2026-12-08T12:01:00Z' },
      { kind: 'tool', id: '2', action: 'edit', file: 'a.ts', ts: '2026-12-08T12:01:00Z' },
    ])
    const snap = snapshot(s)
    assert.deepEqual({ reads: snap.files['a.ts'].reads, edits: snap.files['a.ts'].edits }, { reads: 1, edits: 1 })
    assert.equal(snap.current.id, '2')
    assert.equal(snap.lastTs, '2026-12-08T12:01:00Z')
  })

  it('flags models it has no price for', () => {
    const s = createSession('x.jsonl')
    applyEvents(s, [{ kind: 'usage', messageId: 'm', model: 'other-model', input: 5, output: 5, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 }])
    assert.deepEqual(s.totals.unpricedModels, ['other-model'])
    assert.equal(s.totals.cost, 0)
  })
})

describe('pricing', () => {
  it('prices Opus 5.5 usage including cache reads and writes', () => {
    const cost = costOf({ model: 'claude-opus-5-5', input: 1e6, output: 1e6, cacheWrite5m: 1e6, cacheWrite1h: 1e6, cacheRead: 1e6 })
    assert.equal(cost.toFixed(2), (4 + 20 + 5 + 8 + 0.2).toFixed(2))
  })

  it('matches the most specific model name first', () => {
    assert.equal(priceFor('claude-opus-5-5').input, 4)
    assert.equal(priceFor('claude-opus-5').input, 5)
    assert.equal(priceFor('gpt-x'), null)
  })
})

describe('server paths', () => {
  it('refuses paths that leave the web folder', () => {
    const web = path.resolve('/srv/web')
    assert.equal(safeJoin(web, '../secret'), path.join(web, 'secret'))
    assert.equal(safeJoin(web, '%2e%2e/%2e%2e/etc/passwd'), path.join(web, 'etc/passwd'))
    assert.equal(safeJoin(web, 'app.js'), path.join(web, 'app.js'))
  })
})

describe('code reading meter', () => {
  const root = '/repo'
  const use = (id, name, input) => ({ type: 'assistant', cwd: root, timestamp: '2026-12-08T10:00:00Z', message: { content: [{ type: 'tool_use', id, name, input }] } })
  const result = (id, text, extra = {}) => ({ type: 'user', cwd: root, timestamp: '2026-12-08T10:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] }, ...extra })

  it('counts tokens the agent pulled in by Read, Grep and Argos, and what Argos did not repeat', () => {
    const lines = [
      use('a', 'Read', { file_path: '/repo/src/x.ts' }),
      result('a', 'x'.repeat(360)),
      use('b', 'Grep', { pattern: 'foo' }),
      result('b', 'y'.repeat(36)),
      use('c', 'mcp__argos__context', { query: 'foo' }),
      result('c', [{ type: 'text', text: `${'z'.repeat(72)}\n(500 tokens of code you already have were not repeated)` }]),
      use('d', 'Bash', { command: 'ls' }),
      result('d', 'w'.repeat(3600)),
      result('a', 'x'.repeat(360)),
    ]
    const state = applyEvents(createSession(), lines.flatMap((l) => eventsFromLine(l, root)))
    const r = snapshot(state).reading
    assert.deepEqual(
      { read: r.read, readCalls: r.readCalls, search: r.search, searchCalls: r.searchCalls, argosCalls: r.argosCalls, notRepeated: r.notRepeated },
      { read: 100, readCalls: 1, search: 10, searchCalls: 1, argosCalls: 1, notRepeated: 500 },
    )
    assert.ok(r.argos > 20)
  })

  it('keeps tool results in when splitting log lines', () => {
    const { lines } = splitLines('', `${JSON.stringify(result('a', 'text'))}\n{"type":"user","message":{"content":"hi"}}\n`)
    assert.equal(lines.length, 1)
  })
})
