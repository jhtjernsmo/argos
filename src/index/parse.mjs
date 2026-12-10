// Extracts symbols (definitions), references and imports from source text with tree-sitter.

import { createRequire } from 'node:module'
import path from 'node:path'
import v8 from 'node:v8'
import { fileURLToPath } from 'node:url'
import { parseFallback } from './fallback.mjs'
import { FALLBACK, LANGUAGES } from './languages.mjs'

const require = createRequire(import.meta.url)
// The grammars are large wasm modules. Optimizing them in the background ran V8 out of zone memory
// on Node 22 and 24 once many languages were loaded; the baseline compiler (Liftoff) is fast enough.
v8.setFlagsFromString('--liftoff-only')
v8.setFlagsFromString('--no-wasm-tier-up')
const WASM_DIR = path.dirname(require.resolve('@vscode/tree-sitter-wasm'))
const VENDOR_DIR = fileURLToPath(new URL('../../grammars/', import.meta.url))
const TS = require('@vscode/tree-sitter-wasm')

const MAX_SIGNATURE = 200
const MAX_PARSE_BYTES = 1_000_000

let ready = null
const loaded = new Map() // language id -> { parser, defs, refs, imports }

function init() {
  ready ??= TS.Parser.init({ locateFile: (f) => path.join(WASM_DIR, f) })
  return ready
}

function compile(lang, sources) {
  const queries = []
  for (const src of sources) {
    try {
      queries.push(new TS.Query(lang, src))
    } catch {
      // the pattern does not fit this grammar version; leave it out
    }
  }
  return queries
}

async function loadLanguage(id) {
  if (loaded.has(id)) return loaded.get(id)
  await init()
  const spec = LANGUAGES[id]
  const lang = await TS.Language.load(path.join(spec.vendored ? VENDOR_DIR : WASM_DIR, spec.wasm))
  const parser = new TS.Parser()
  parser.setLanguage(lang)
  const entry = {
    parser,
    defs: spec.defs.map(([kind, src]) => ({ kind, queries: compile(lang, [src]) })).filter((d) => d.queries.length),
    refs: compile(lang, spec.refs),
    imports: compile(lang, spec.imports),
  }
  loaded.set(id, entry)
  return entry
}

/** The declaration line of a definition: its first line, cut before the body opens. */
export function signatureOf(text) {
  const first = text.split('\n', 1)[0]
  const cut = first.replace(/\s*[{:]\s*$/, '').replace(/\s*\{.*$/, '')
  const sig = (cut || first).trim()
  return sig.length > MAX_SIGNATURE ? `${sig.slice(0, MAX_SIGNATURE - 1)}…` : sig
}

function stripQuotes(s) {
  return s.replace(/^['"<`]|['">`]$/g, '')
}

/**
 * Symbols, references and imports of one file. Lines are 1-based and inclusive.
 * Each symbol gets the index of its innermost enclosing symbol as `parent` (or -1).
 */
export async function parseSource(languageId, text) {
  if (text.length > MAX_PARSE_BYTES) return { symbols: [], refs: [], imports: [] }
  if (languageId === FALLBACK) return parseFallback(text)
  if (!LANGUAGES[languageId]) return { symbols: [], refs: [], imports: [] }
  const lang = await loadLanguage(languageId)
  const tree = lang.parser.parse(text)
  try {
    const seen = new Set()
    const symbols = []
    for (const { kind, queries } of lang.defs) {
      for (const q of queries) {
        for (const m of q.matches(tree.rootNode)) {
          const def = m.captures.find((c) => c.name === 'def')?.node
          const name = m.captures.find((c) => c.name === 'name')?.node
          // @body: a body that the grammar puts next to the declaration instead of inside it (Dart)
          const body = m.captures.find((c) => c.name === 'body')?.node
          if (!def || !name) continue
          const key = `${def.startIndex}:${name.text}`
          if (seen.has(key)) continue
          seen.add(key)
          symbols.push({
            name: name.text,
            kind,
            start: def.startPosition.row + 1,
            end: (body ?? def).endPosition.row + 1,
            startByte: def.startIndex,
            endByte: (body ?? def).endIndex,
            signature: signatureOf(def.text),
          })
        }
      }
    }
    symbols.sort((a, b) => a.startByte - b.startByte || b.endByte - a.endByte)
    // Innermost enclosing symbol: walk a stack of open ranges.
    const stack = []
    symbols.forEach((s, i) => {
      while (stack.length && symbols[stack[stack.length - 1]].endByte < s.endByte) stack.pop()
      s.parent = stack.length ? stack[stack.length - 1] : -1
      stack.push(i)
    })

    const refs = []
    for (const q of lang.refs) {
      for (const c of q.captures(tree.rootNode)) if (c.name === 'call') refs.push({ name: c.node.text, line: c.node.startPosition.row + 1, byte: c.node.startIndex })
    }
    const imports = [...new Set(lang.imports.flatMap((q) => q.captures(tree.rootNode).filter((c) => c.name === 'import').map((c) => stripQuotes(c.node.text))))]
    return { symbols, refs, imports }
  } finally {
    tree.delete()
  }
}

/** Index of the innermost symbol containing `byte`, or -1. Symbols must be sorted as parseSource returns them. */
export function enclosingSymbol(symbols, byte) {
  let best = -1
  for (let i = 0; i < symbols.length; i++) {
    const s = symbols[i]
    if (s.startByte > byte) break
    if (s.endByte >= byte) best = i
  }
  return best
}
