// `argos uninstall` undoes `argos init` and keeps everything the user wrote.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { initRepo } from '../src/init.mjs'
import { indexPath } from '../src/index/store.mjs'
import { uninstallRepo } from '../src/uninstall.mjs'

const dirs = []
const saved = process.env.ARGOS_CACHE_DIR
let cache

const repo = (files = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'argos-uninstall-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    writeFileSync(path.join(dir, name), text)
  }
  return dir
}
const read = (dir, name) => readFileSync(path.join(dir, name), 'utf8')
const has = (dir, name) => existsSync(path.join(dir, name))

before(() => {
  cache = mkdtempSync(path.join(tmpdir(), 'argos-uninstall-cache-'))
  dirs.push(cache)
  process.env.ARGOS_CACHE_DIR = path.join(cache, 'argos')
})

after(() => {
  if (saved === undefined) delete process.env.ARGOS_CACHE_DIR
  else process.env.ARGOS_CACHE_DIR = saved
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }))
})

describe('uninstall', () => {
  it('deletes the files init created when nothing else is in them', () => {
    const dir = repo()
    initRepo(dir, { agents: ['claude', 'codex', 'cursor'] })
    uninstallRepo(dir)
    for (const f of ['CLAUDE.md', 'AGENTS.md', '.mcp.json', '.claude/settings.json', '.codex/config.toml', '.codex/hooks.json', '.cursor/mcp.json']) {
      assert.equal(has(dir, f), false, `${f} is gone`)
    }
    for (const folder of ['.claude', '.codex', '.cursor']) assert.equal(has(dir, folder), false, `${folder} is gone`)
  })

  it('restores files the user had to exactly what they were', () => {
    const before = {
      'CLAUDE.md': '# Shop\nUse pnpm.\n',
      'AGENTS.md': '# Agents\n\nBe brief.\n',
      '.mcp.json': '{\n  "mcpServers": {\n    "db": {\n      "command": "pg"\n    }\n  }\n}\n',
      '.claude/settings.json': '{\n  "model": "sonnet",\n  "hooks": {\n    "Stop": [\n      {\n        "hooks": [\n          {\n            "type": "command",\n            "command": "say done"\n          }\n        ]\n      }\n    ]\n  }\n}\n',
      '.codex/config.toml': 'model = "o4"\n\n[mcp_servers.db]\ncommand = "pg"\n',
    }
    const dir = repo(before)
    initRepo(dir, { agents: ['claude', 'codex'] })
    assert.notEqual(read(dir, 'CLAUDE.md'), before['CLAUDE.md'])
    uninstallRepo(dir)
    for (const [f, text] of Object.entries(before)) assert.equal(read(dir, f), text, f)
    assert.equal(has(dir, '.codex/hooks.json'), false)
  })

  it('keeps a section the user added after the Argos note', () => {
    const dir = repo({ 'CLAUDE.md': '# Shop\n' })
    initRepo(dir)
    writeFileSync(path.join(dir, 'CLAUDE.md'), `${read(dir, 'CLAUDE.md')}\n## Style\n\nTabs.\n`)
    uninstallRepo(dir)
    assert.equal(read(dir, 'CLAUDE.md'), '# Shop\n\n## Style\n\nTabs.\n')
  })

  it('deletes the index of the repository, or keeps it when asked', () => {
    const dir = repo()
    const file = indexPath(dir)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, 'db')
    assert.deepEqual(uninstallRepo(dir, { keepIndex: true }), [])
    assert.ok(existsSync(file))
    assert.deepEqual(uninstallRepo(dir), [{ file: 'index', result: 'deleted' }])
    assert.equal(existsSync(file), false)
  })

  it('with all, deletes the whole cache folder', () => {
    const dir = repo()
    writeFileSync(path.join(path.dirname(indexPath(dir)), 'feedback.jsonl'), '{}\n')
    uninstallRepo(dir, { all: true })
    assert.equal(existsSync(process.env.ARGOS_CACHE_DIR), false)
  })

  it('leaves files it cannot parse alone and says so', () => {
    const dir = repo({ '.mcp.json': '{ not json' })
    const out = uninstallRepo(dir)
    assert.match(out.find((r) => r.file === '.mcp.json').result, /left alone/)
    assert.equal(read(dir, '.mcp.json'), '{ not json')
  })
})
