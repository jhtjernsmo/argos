// parses the language test samples without the test runner; argv[2] limits the languages
import { readFileSync } from 'node:fs'
import { parseSource } from '../src/index/parse.mjs'
const src = readFileSync(new URL('../test/languages.test.mjs', import.meta.url), 'utf8')
const SAMPLES = eval('(' + src.slice(src.indexOf('const SAMPLES = ') + 16, src.indexOf('\n}\n', src.indexOf('const SAMPLES')) + 2) + ')')
const only = process.argv[2] ? process.argv[2].split(',') : Object.keys(SAMPLES)
for (const id of only) await parseSource(id, SAMPLES[id][0])
console.log('parsed', only.length)
