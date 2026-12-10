// Every language must give definitions and references on a small sample. This catches query
// patterns that do not fit a grammar (they can make later patterns silently match nothing).

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { FALLBACK, LANGUAGES, languageFor } from '../src/index/languages.mjs'
import { parseSource } from '../src/index/parse.mjs'

const SAMPLES = {
  typescript: ['class Cart { total(): number { return sum(1) } }\nexport function load(): Cart { return new Cart() }', 'total', 'sum'],
  tsx: ['export function App() { return <Card title="x" /> }\nfunction helper() { render() }', 'App', 'Card'],
  javascript: ['export function load(x) { return fetchData(x) }\nclass Store { save() { this.flush() } }', 'load', 'fetchData'],
  python: ['class Cart:\n    def total(self):\n        return compute(self)\n', 'total', 'compute'],
  rust: ['struct Cart;\nimpl Cart { fn total(&self) -> i32 { compute(1) } }\nfn main() { Cart.total(); }', 'total', 'compute'],
  go: ['package main\nfunc Total(c Cart) int { return compute(c) }\ntype Cart struct{}', 'Total', 'compute'],
  java: ['class Cart { int total() { return compute(1); } }', 'total', 'compute'],
  csharp: ['class Cart { int Total() { return Compute(1); } }', 'Total', 'Compute'],
  cpp: ['int total(int x) { return compute(x); }\nclass Cart { };', 'total', 'compute'],
  ruby: ['class Cart\n  def total\n    compute(1)\n  end\nend\n', 'total', 'compute'],
  php: ['<?php\nfunction total($x) { return compute($x); }\nclass Cart { function save() {} }', 'total', 'compute'],
  bash: ['deploy() {\n  build_image\n}\n', 'deploy', 'build_image'],
  swift: ['struct Cart { func total() -> Int { return compute(1) } }', 'total', 'compute'],
  kotlin: ['class Cart { fun total(): Int = compute(1) }', 'total', 'compute'],
  dart: ['class Cart extends Base { int total() { return 1; } }\nvoid main() { runApp(Cart()); }', 'total', 'Base'],
  lua: ['local M = {}\nfunction M.total(x) return compute(x) end\nreturn M', 'total', 'compute'],
  elixir: ['defmodule Cart do\n  def total(c), do: compute(c)\nend\n', 'total', 'compute'],
  scala: ['class Cart { def total(x: Int): Int = compute(x) }', 'total', 'compute'],
  zig: ['pub fn total(x: i32) i32 { return compute(x); }', 'total', 'compute'],
  c: ['int total(int x) { return compute(x); }\nstruct cart { int n; };', 'total', 'compute'],
  solidity: ['contract Cart { function total() public returns (uint) { return compute(); } }', 'total', 'compute'],
}

describe('languages', () => {
  it('has a sample for every grammar', () => {
    assert.deepEqual(Object.keys(SAMPLES).sort(), Object.keys(LANGUAGES).sort())
  })
  for (const [id, [code, def, ref]] of Object.entries(SAMPLES)) {
    it(`${id}: finds ${def} and a reference to ${ref}`, async () => {
      const r = await parseSource(id, code)
      assert.ok(r.symbols.some((s) => s.name === def), `defs: ${r.symbols.map((s) => s.name).join(', ')}`)
      assert.ok(r.refs.some((x) => x.name === ref), `refs: ${r.refs.map((x) => x.name).join(', ')}`)
    })
  }

  it('maps file extensions to languages and other code to the fallback', () => {
    assert.equal(languageFor('ui/App.tsx'), 'tsx')
    assert.equal(languageFor('Sources/Cart.swift'), 'swift')
    assert.equal(languageFor('scripts/player.gd'), FALLBACK)
    assert.equal(languageFor('notes.txt'), null)
  })

  it('reads GDScript and other languages without a grammar line by line', async () => {
    const gd = 'class_name Hotel\nconst FLOORS = 3\n\nfunc open_room(n):\n\tif n > FLOORS:\n\t\treturn\n\tspawn_guest(n)\n\nfunc _ready():\n\topen_room(1)\n'
    const r = await parseSource(FALLBACK, gd)
    const open = r.symbols.find((s) => s.name === 'open_room')
    assert.deepEqual([open.kind, open.start, open.end], ['function', 4, 7])
    assert.ok(r.symbols.some((s) => s.name === 'Hotel' && s.kind === 'class'))
    assert.ok(r.refs.some((x) => x.name === 'spawn_guest' && x.line === 7))
    assert.ok(!r.refs.some((x) => x.name === 'open_room' && x.line === 4), 'the declaration is not a use')
  })
})
