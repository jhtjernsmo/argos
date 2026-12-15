// Argos should say when it is guessing, find Norwegian code from English requests when told how, and
// stay quiet on small talk. The fixture is a map app whose code is English but whose messages are
// Norwegian, with "map" all over it.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { promptBrief } from '../src/hooks.mjs'
import { parseAliases, expandTerms } from '../src/index/aliases.mjs'
import { buildContext } from '../src/index/context.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'
import { matchStrength, search } from '../src/index/search.mjs'
import { queryTerms, wordsOf } from '../src/index/words.mjs'

const FILES = {
  'src/schedule.rs': `/// Sjekker tidsberegning for hver milepæl i prosjektet.
pub fn check_deadlines(p: &Project) -> Result<(), String> {
    for m in &p.milestones {
        if m.end < m.start {
            return Err(format!("Tidsberegning feilet: milepæl {} slutter før den starter", m.name));
        }
    }
    Ok(())
}
`,
  'src/invoice.rs': `pub fn send_invoice(customer: &str) -> Result<(), String> {
    if customer.is_empty() { return Err("Mangler kunde".into()) }
    Ok(())
}
`,
}
// Twenty files that all draw something on the map, so "map" says nothing about where to look.
for (let i = 0; i < 20; i++) {
  FILES[`src/map/layer${i}.rs`] = `pub fn draw_layer${i}(map: &mut Map) {\n    map.render(${i});\n}\n`
}

let root
let index
const refresh = () => index.refresh({ force: true })

before(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'argos-honest-'))
  for (const [rel, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  execFileSync('git', ['-C', root, 'init', '-q'])
  index = openRepoIndex(root, { file: path.join(root, '.git', 'argos-test.db') })
  await refresh()
})

after(() => {
  index?.close()
  rmSync(root, { recursive: true, force: true })
})

const top = (query) => search(index.db, query, { limit: 5 }).files[0]?.path

describe('words in any alphabet', () => {
  it('keeps Norwegian letters inside words, in code and in requests', () => {
    assert.deepEqual(wordsOf('Feil i måling: beregnMåling() for milepæl'), ['feil', 'måling', 'beregn', 'for', 'milepæl'])
    assert.deepEqual(queryTerms('hvor sjekkes tidsberegning for milepæl'), ['sjekkes', 'tidsberegning', 'milepæl'])
  })

  it('finds code by the words of its messages and comments', () => {
    assert.equal(top('hvor sjekkes tidsberegning for milepæl'), 'src/schedule.rs')
  })
})

describe('aliases between English and Norwegian', () => {
  const question = 'where is milestone time calculation checked'

  it('reads pairs and adds the other side when all words of one side are asked', () => {
    const pairs = parseAliases('# English = Norwegian\nmilestone = milepæl\ntime calculation = tidsberegning\nno equals sign here\n')
    assert.deepEqual(pairs, [
      [['milestone'], ['milepæl']],
      [['time', 'calculation'], ['tidsberegning']],
    ])
    assert.deepEqual(expandTerms(['time', 'milestone'], pairs).terms, ['time', 'milestone', 'milepæl'], 'calculation was not asked')
    assert.deepEqual(expandTerms(['tidsberegning'], pairs).terms, ['tidsberegning', 'time', 'calculation'], 'and the other way round')
  })

  it('finds the Norwegian code from an English request once the alias file says how', async () => {
    const before = search(index.db, question, { limit: 5 })
    assert.notEqual(before.files[0]?.path, 'src/schedule.rs', 'no alias: English words do not reach Norwegian ones')
    mkdirSync(path.join(root, '.argos'), { recursive: true })
    writeFileSync(path.join(root, '.argos', 'aliases.txt'), 'milestone = milepæl\ntime calculation = tidsberegning\n')
    await refresh()
    assert.equal(top(question), 'src/schedule.rs')
    rmSync(path.join(root, '.argos'), { recursive: true })
    await refresh()
  })
})

describe('saying when it is guessing', () => {
  it('calls a match weak when the request has no words the code has', () => {
    const result = search(index.db, 'the map shows the wrong export after leap years', { limit: 5 })
    const s = matchStrength(index.db, result)
    assert.equal(s.weak, true)
    assert.ok(s.missing.includes('leap'), s.missing.join(','))
    assert.match(promptBrief(index.db, 'the map shows the wrong export after leap years'), /^Argos index: weak match \(.+\)\. Not in the code: .*leap.*\n/)
  })

  it('is sure when a specific word or a name matches', () => {
    assert.equal(matchStrength(index.db, search(index.db, 'the invoice is sent to the wrong customer', { limit: 5 })).weak, false)
    assert.equal(matchStrength(index.db, search(index.db, 'check_deadlines returns the wrong error', { limit: 5 })).weak, false)
    assert.match(promptBrief(index.db, 'the invoice is sent to the wrong customer'), /^Argos index: the code most likely relevant/)
  })

  it('says so in the context tool too', () => {
    assert.match(buildContext(index.db, root, 'the map shows the wrong export after leap years', { budget: 800 }).text, /^Weak match/)
    assert.doesNotMatch(buildContext(index.db, root, 'the invoice is sent to the wrong customer', { budget: 800 }).text, /Weak match/)
  })
})

describe('no brief for small talk', () => {
  it('skips a short message with no code words and only common matches', () => {
    assert.equal(promptBrief(index.db, 'i cant see the map'), null)
    assert.equal(promptBrief(index.db, 'i cant see the map', { root, budget: 800 }), null)
  })

  it('still briefs a short message with a name or a specific word', () => {
    assert.notEqual(promptBrief(index.db, 'the map breaks in draw_layer3'), null)
    assert.notEqual(promptBrief(index.db, 'invoice never gets sent'), null)
  })
})
