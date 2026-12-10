// parses the Swift sample, then ends the way argv[2] says
import { parseSource } from '../src/index/parse.mjs'
await parseSource('swift', 'struct Cart { func total() -> Int { return compute(1) } }')
console.log('parsed')
const how = process.argv[2]
if (how === 'exit') process.exit(0)
if (how === 'really') process.reallyExit(0)
