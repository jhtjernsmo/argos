// impact must not under-count. A Rust app where `validate` in src/rules.rs is called from 8 files: a
// Tauri command, the MCP server, a CLI, sync, import, the board, an integration test and a test
// module. Other structs have a `validate` method too, as Rust code often does.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { lookupSymbol } from '../src/index/context.mjs'
import { impact } from '../src/index/graph.mjs'
import { openRepoIndex } from '../src/index/repo-index.mjs'

const CALLERS = {
  'src-tauri/src/commands.rs': `use crate::rules;
#[tauri::command]
pub fn save_task(t: Task) -> Result<(), String> {
    if !rules::validate(&t) { return Err("ugyldig oppgave".into()) }
    Ok(())
}
`,
  'src/mcp.rs': `pub fn call_tool(t: &Task) -> bool {
    rules::validate(t)
}
`,
  'src/cli.rs': `pub fn run(t: &Task) -> i32 {
    if rules::validate(t) { 0 } else { 1 }
}
`,
  'src/sync.rs': `pub fn push(t: &Task) {
    if !validate(t) { return }
}
`,
  'src/import.rs': `pub fn import_row(t: &Task) -> Option<Task> {
    validate(t).then(|| t.clone())
}
`,
  'src/board.rs': `pub fn move_task(t: &Task) -> bool {
    rules::validate(t)
}
`,
  'tests/rules_test.rs': `#[test]
fn empty_title_is_refused() {
    assert!(!validate(&Task::default()));
}
`,
  'src/api.rs': `pub fn handler() {}

#[cfg(test)]
mod tests {
    #[test]
    fn handler_validates() {
        assert!(super::rules::validate(&Task::default()));
    }
}
`,
}

const RULES = `pub fn validate(t: &Task) -> bool {
    !t.title.is_empty()
}
`
// `count` other structs with their own validate method, never called.
const others = (count) =>
  Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`src/models/m${i}.rs`, `pub struct M${i};\nimpl M${i} {\n    pub fn validate(&self) -> bool { true }\n}\n`]),
  )

async function repo(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'argos-impact-'))
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  execFileSync('git', ['-C', root, 'init', '-q'])
  const index = openRepoIndex(root, { file: path.join(root, '.git', 'argos-test.db') })
  await index.refresh({ force: true })
  return { root, index }
}

const CALLER_FILES = Object.keys(CALLERS).sort()
const directFiles = (r) => [...new Set(r.direct.map((u) => u.path))].sort()

describe('impact counts every caller', () => {
  // validate defined 4 times: below the limit where a name is too ambiguous to link at all
  let few
  // validate defined 8 times: above it
  let many
  before(async () => {
    few = await repo({ 'src/rules.rs': RULES, ...others(3), ...CALLERS })
    many = await repo({ 'src/rules.rs': RULES, ...others(7), ...CALLERS })
  })
  after(() => {
    for (const r of [few, many]) {
      r?.index.close()
      if (r) rmSync(r.root, { recursive: true, force: true })
    }
  })

  it('a function called from 8 files reports 8, also when the name is defined elsewhere too', () => {
    const r = impact(few.index.db, 'validate')
    assert.deepEqual(directFiles(r), CALLER_FILES)
    assert.match(r.text, /Used directly in 8 files \(2 of them tests\)/)
  })

  it('a function called from 8 files reports 8 when its name is defined too often to link', () => {
    const r = impact(many.index.db, 'validate')
    assert.deepEqual(directFiles(r), CALLER_FILES)
    assert.match(r.text, /Used directly in 8 files/)
  })

  it('agrees with the use count from symbol', () => {
    for (const { index, root } of [few, many]) {
      const uses = new Set(lookupSymbol(index.db, root, 'validate').refs.map((u) => u.path))
      assert.deepEqual(directFiles(impact(index.db, 'validate')), [...uses].sort())
    }
  })

  it('for a file, names callers it cannot tell apart from other definitions, and says the count is a lower bound', () => {
    for (const { index } of [few, many]) {
      const r = impact(index.db, 'src/rules.rs')
      assert.deepEqual(directFiles(r), CALLER_FILES)
      assert.match(r.text, /At least 8 files depend on it/)
      assert.match(r.text, /validate is also defined in \d+ other places/)
    }
  })
})
