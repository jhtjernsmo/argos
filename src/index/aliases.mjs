// Aliases between the words people ask in and the words the code is written in, from a file the user
// keeps in the repository: `.argos/aliases.txt`. For a codebase whose messages are Norwegian but
// whose requests come in English (or the other way round), so "milestone time calculation" can find
// code that says "tidsberegning for milepæl". No model and no network: only the words listed.
//
//   # English = Norwegian, one pair per line
//   milestone = milepæl
//   time calculation = tidsberegning
//
// When every word of one side is in a request, the words of the other side are searched for too.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { getMeta, setMeta } from './store.mjs'
import { wordsOf } from './words.mjs'

export const ALIAS_FILE = path.join('.argos', 'aliases.txt')
const MAX_LINES = 2000

/** Alias pairs from the file's text: [[left words, right words], ...]. Lines without `=` are skipped. */
export function parseAliases(text) {
  const pairs = []
  for (const raw of String(text).split('\n').slice(0, MAX_LINES)) {
    const line = raw.replace(/#.*/, '').trim()
    const eq = line.indexOf('=')
    if (eq < 0) continue
    const left = wordsOf(line.slice(0, eq))
    const right = wordsOf(line.slice(eq + 1))
    if (left.length && right.length) pairs.push([left, right])
  }
  return pairs
}

/** Reads the repository's alias file into the index, so searches use it without knowing the root. */
export function storeAliases(db, root) {
  let text = ''
  try {
    text = readFileSync(path.join(root, ALIAS_FILE), 'utf8')
  } catch {
    // no alias file: no aliases
  }
  const json = JSON.stringify(parseAliases(text))
  if (getMeta(db, 'aliases') !== json) setMeta(db, 'aliases', json)
}

export function loadAliases(db) {
  try {
    return JSON.parse(getMeta(db, 'aliases') ?? '[]')
  } catch {
    return []
  }
}

/**
 * The search terms plus the alias words they bring in. `aliasOf` maps each asked word to the words
 * added for it, so a word counts as found when one of its aliases is.
 */
export function expandTerms(terms, pairs) {
  const asked = new Set(terms)
  const out = [...terms]
  const aliasOf = new Map()
  for (const [a, b] of pairs) {
    for (const [from, to] of [
      [a, b],
      [b, a],
    ]) {
      if (!from.every((w) => asked.has(w))) continue
      for (const w of to) if (!out.includes(w)) out.push(w)
      for (const w of from) aliasOf.set(w, [...new Set([...(aliasOf.get(w) ?? []), ...to])])
    }
  }
  return { terms: out, aliasOf }
}
