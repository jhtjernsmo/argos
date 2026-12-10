// Markdown documents are split into sections by heading.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileOutline } from '../src/hooks.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { search } from '../src/index/search.mjs'
import { headingText, parseMarkdown } from '../src/index/docs.mjs'
import { DOCS, languageFor } from '../src/index/languages.mjs'
import { parseSource } from '../src/index/parse.mjs'

const DOC = `---
title: Guide
---
# Guide

Intro text.

## Install

Run the installer.

\`\`\`sh
# not a heading
npm install
\`\`\`

## Configure [the cache](docs/cache.md)

### Paths

Where files go.

Other title
-----------

Last words.

`

describe('markdown sections', () => {
  it('maps Markdown extensions to the docs parser', () => {
    assert.equal(languageFor('README.md'), DOCS)
    assert.equal(languageFor('docs/guide.MDX'), DOCS)
    assert.equal(languageFor('notes.txt'), null)
  })

  it('turns headings into nested sections that end before the next heading of the same level', () => {
    const { symbols, refs, imports } = parseMarkdown(DOC)
    const byName = Object.fromEntries(symbols.map((s) => [s.name, s]))
    assert.deepEqual(symbols.map((s) => s.name), ['Guide', 'Install', 'Configure the cache', 'Paths', 'Other title'])
    assert.deepEqual([byName.Guide.start, byName.Guide.end], [4, 26]) // trailing blank lines left out
    assert.deepEqual([byName.Install.start, byName.Install.end], [8, 15])
    assert.deepEqual([byName.Paths.start, byName.Paths.end], [19, 21])
    assert.deepEqual([byName['Other title'].start, byName['Other title'].end], [23, 26])
    assert.equal(byName['Other title'].signature, '## Other title')
    assert.equal(symbols[byName.Paths.parent].name, 'Configure the cache')
    assert.equal(symbols[byName.Install.parent].name, 'Guide')
    assert.ok(symbols.every((s) => s.kind === 'section'))
    assert.deepEqual([refs, imports], [[], []])
  })

  it('ignores headings in code fences and front matter', () => {
    const names = parseMarkdown(DOC).symbols.map((s) => s.name)
    assert.ok(!names.includes('not a heading'))
    assert.ok(!names.includes('title: Guide'))
  })

  it('does not take table rows or list items for setext headings', () => {
    assert.deepEqual(parseMarkdown('| a | b |\n|---|---|\n\n- item\n---\n').symbols, [])
  })

  it('strips inline markup from heading names', () => {
    assert.equal(headingText('The `squeeze` **hook** <a id="x"></a>'), 'The squeeze hook')
  })

  it('is reached through parseSource', async () => {
    const { symbols } = await parseSource(DOCS, '# A\ntext\n## B\nmore\n')
    assert.deepEqual(symbols.map((s) => [s.name, s.start, s.end]), [['A', 1, 4], ['B', 3, 4]])
  })
})

describe('markdown in the index', () => {
  const FILES = {
    'src/refund.ts': 'export function refundOrder(orderId: string) {\n  return issueRefund(orderId)\n}\n',
    'README.md': `# Shop\n\n## Refunds\n\nA refund of an order goes back to the card. Refund refund refund order.\n\n## Shipping\n\nParcels leave daily.\n`,
  }
  let root
  let index
  before(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'argos-docs-'))
    for (const [rel, text] of Object.entries(FILES)) {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
      writeFileSync(path.join(root, rel), text)
    }
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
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

  it('shows the matching section of a document but ranks it on its file match only', () => {
    const { files } = search(index.db, 'refund an order')
    assert.equal(files[0].path, 'src/refund.ts')
    const readme = files.find((f) => f.path === 'README.md')
    assert.ok(readme, 'the document is still found')
    assert.equal(readme.symbols[0].name, 'Refunds')
  })

  it('keeps sections out of the code symbol table', () => {
    const n = index.db.prepare("SELECT COUNT(*) AS n FROM symbol_fts WHERE symbol_fts MATCH 'refunds'").get().n
    assert.equal(n, 0)
  })

  it('outlines a document by its headings', () => {
    assert.match(fileOutline(index.db, 'README.md').text, /3-5 {2}## Refunds/)
  })
})
