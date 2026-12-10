// loads the named grammars (or all), parses a line with each, then exits the way argv[3] says
import { LANGUAGES } from '../src/index/languages.mjs'
import { parseSource } from '../src/index/parse.mjs'
const names = process.argv[2] === 'all' ? Object.keys(LANGUAGES) : process.argv[2].split(',')
for (const n of names) await parseSource(n, 'x')
console.log('loaded', names.join(','))
if (process.argv[3] === 'exit') process.exit(0)
