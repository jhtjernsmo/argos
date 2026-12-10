import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { detectAgents, initRepo, launcherFor, NPX_LAUNCHER } from '../src/init.mjs'

const dirs = []
const repo = (files = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'argos-init-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text)
  return dir
}
const read = (dir, name) => readFileSync(path.join(dir, name), 'utf8')

after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

describe('init', () => {
  it('creates CLAUDE.md and .mcp.json in a bare repository', () => {
    const dir = repo()
    assert.deepEqual(initRepo(dir), [
      { file: 'CLAUDE.md', result: 'created' },
      { file: '.mcp.json', result: 'created' },
      { file: path.join('.claude', 'settings.json'), result: 'created' },
    ])
    const { hooks } = JSON.parse(read(dir, '.claude/settings.json'))
    assert.equal(hooks.UserPromptSubmit[0].hooks[0].command, 'npx -y argos-map hook')
    assert.equal(hooks.PostToolUse[0].matcher, 'Grep|Bash')
    assert.equal(hooks.PreToolUse[0].matcher, 'Read|Bash')
    assert.match(read(dir, "CLAUDE.md"), /Its hooks add the likely code/)
    assert.deepEqual(JSON.parse(read(dir, '.mcp.json')).mcpServers.argos.args, ['-y', 'argos-map', 'mcp'])
  })

  it('appends to existing files, keeps other servers, and runs only once', () => {
    const dir = repo({ 'CLAUDE.md': '# Shop\nUse pnpm.\n', 'AGENTS.md': '# Agents\n', '.mcp.json': '{"mcpServers":{"db":{"command":"pg"}}}' })
    initRepo(dir)
    const again = initRepo(dir)
    assert.ok(again.every((r) => r.result === 'already set up'))
    assert.match(read(dir, 'CLAUDE.md'), /^# Shop\nUse pnpm\.\n\n<!-- argos -->\n## Code search/)
    assert.equal(read(dir, 'AGENTS.md').match(/<!-- argos -->/g).length, 1)
    assert.deepEqual(Object.keys(JSON.parse(read(dir, '.mcp.json')).mcpServers), ['db', 'argos'])
  })

  it('keeps existing settings and hooks', () => {
    const dir = repo()
    const own = { matcher: 'Edit', hooks: [{ type: 'command', command: 'prettier' }] }
    mkdirSync(path.join(dir, '.claude'))
    writeFileSync(path.join(dir, '.claude/settings.json'), JSON.stringify({ model: 'opus', hooks: { PostToolUse: [own] } }))
    assert.equal(initRepo(dir).at(-1).result, 'hooks added')
    const s = JSON.parse(read(dir, '.claude/settings.json'))
    assert.equal(s.model, 'opus')
    assert.deepEqual(s.hooks.PostToolUse.map((e) => e.matcher), ['Edit', 'Grep|Bash'])
    assert.equal(initRepo(dir).at(-1).result, 'already set up')
  })

  it('leaves a broken .mcp.json alone', () => {
    const dir = repo({ '.mcp.json': '{ not json' })
    assert.match(initRepo(dir).find((r) => r.file === '.mcp.json').result, /left alone/)
    assert.equal(read(dir, '.mcp.json'), '{ not json')
  })

  it('sets up Codex and Cursor next to Claude Code, once', () => {
    const dir = repo()
    const files = initRepo(dir, { agents: ['claude', 'codex', 'cursor'] }).map((r) => r.file)
    assert.deepEqual(files, ['CLAUDE.md', '.mcp.json', path.join('.claude', 'settings.json'), 'AGENTS.md', path.join('.codex', 'config.toml'), path.join('.codex', 'hooks.json'), path.join('.cursor', 'mcp.json')])
    assert.match(read(dir, 'AGENTS.md'), /argos MCP tools/)
    assert.match(read(dir, '.codex/config.toml'), /\[mcp_servers\.argos\]\ncommand = "npx"/)
    assert.equal(JSON.parse(read(dir, '.codex/hooks.json')).hooks.PostToolUse[0].matcher, 'Bash|shell|local_shell|exec_command')
    assert.deepEqual(JSON.parse(read(dir, '.cursor/mcp.json')).mcpServers.argos.args, ['-y', 'argos-map', 'mcp'])
    assert.ok(initRepo(dir, { agents: ['codex', 'cursor'] }).every((r) => r.result === 'already set up'))
  })

  it('adds the Argos server to an existing Codex config without touching the rest', () => {
    const dir = repo()
    mkdirSync(path.join(dir, '.codex'))
    writeFileSync(path.join(dir, '.codex/config.toml'), 'model = "gpt-5"\n')
    assert.equal(initRepo(dir, { agents: ['codex'] }).find((r) => r.file.endsWith('config.toml')).result, 'server added')
    assert.match(read(dir, '.codex/config.toml'), /^model = "gpt-5"\n\n\[mcp_servers\.argos\]/)
  })

  it('detects agents from folders in the repository or the home folder', () => {
    const dir = repo()
    const home = repo()
    assert.deepEqual(detectAgents(dir, home), ['claude'])
    mkdirSync(path.join(home, '.codex'))
    mkdirSync(path.join(dir, '.cursor'))
    assert.deepEqual(detectAgents(dir, home), ['claude', 'codex', 'cursor'])
  })
})

describe('launcher', () => {
  it('uses npx when Argos runs from npm, and the checkout itself otherwise', () => {
    assert.equal(launcherFor('/home/me/.npm/_npx/1a2b/node_modules/argos-map/bin/argos.mjs'), NPX_LAUNCHER)
    assert.equal(launcherFor('/usr/lib/node_modules/argos-map/bin/argos.mjs'), NPX_LAUNCHER)
    assert.deepEqual(launcherFor('/home/me/code/argos/bin/argos.mjs'), { command: 'node', args: ['--liftoff-only', path.resolve('/home/me/code/argos/bin/argos.mjs')] })
  })

  it('writes the checkout launcher into hooks and servers, and finds them again', () => {
    const dir = repo()
    const launcher = { command: 'node', args: ['/home/me/my code/argos/bin/argos.mjs'] }
    initRepo(dir, { agents: ['claude', 'codex'], launcher })
    const settings = JSON.parse(readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'))
    assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].command, 'node "/home/me/my code/argos/bin/argos.mjs" hook')
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, '.mcp.json'), 'utf8')).mcpServers.argos, { command: 'node', args: ['/home/me/my code/argos/bin/argos.mjs', 'mcp'] })
    assert.match(readFileSync(path.join(dir, '.codex', 'config.toml'), 'utf8'), /command = "node"\nargs = \["\/home\/me\/my code\/argos\/bin\/argos.mjs","mcp"\]/)
    assert.ok(initRepo(dir, { agents: ['claude', 'codex'], launcher }).every((r) => r.result === 'already set up'))
  })
})
