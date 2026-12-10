// Symbols for languages without a tree-sitter grammar here (GDScript, Haskell, R, SQL, ...):
// declaration keywords at the start of a line, with the block ending where the indentation does.

const DECL = [
  [/^\s*(?:export\s+|public\s+|private\s+|protected\s+|static\s+|async\s+|pub(?:\([\w:]+\))?\s+|override\s+|inline\s+)*(?:def|defn|fn|func|function|fun|sub|proc|procedure|method)\s+([A-Za-z_][\w!?]*)/, 'function'],
  [/^\s*(?:export\s+|public\s+|abstract\s+|sealed\s+|data\s+)*(?:class|class_name|struct|interface|trait|protocol|record|object)\s+([A-Za-z_]\w*)/, 'class'],
  [/^\s*(?:module|namespace|package)\s+([A-Za-z_][\w.]*)/, 'module'],
  [/^\s*(?:enum|type|typedef|data|newtype|message|service|signal)\s+([A-Za-z_]\w*)/, 'type'],
  [/^\s*create\s+(?:or\s+replace\s+)?(?:table|view|function|procedure)\s+(?:if\s+not\s+exists\s+)?([A-Za-z_][\w.]*)/i, 'type'],
  [/^(?:const|let|var)\s+([A-Z_][A-Z0-9_]+)\b/, 'const'],
  [/^([a-z_][\w']*)\s*::/, 'function'], // Haskell signature
  [/^([A-Za-z_][\w.]*)\s*(?:<-|=)\s*function\b/, 'function'], // R
]
const CALL = /([A-Za-z_]\w*)\s*\(/g
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'return', 'match', 'case', 'catch', 'func', 'function', 'def', 'fn', 'elif', 'and', 'or', 'not', 'print', 'super', 'self', 'this', 'new', 'typeof', 'sizeof'])
const MAX_LINES = 20_000

const indentOf = (line) => line.match(/^\s*/)[0].replace(/\t/g, '    ').length

/** The last line (1-based) of the block that starts at `i` (0-based): until the next line that is not indented deeper. */
function blockEnd(lines, i) {
  const base = indentOf(lines[i])
  let end = i
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j]
    if (!l.trim()) continue
    if (indentOf(l) <= base && !/^\s*[)}\]]/.test(l)) break
    end = j
  }
  // a closing brace at the base indentation belongs to the block
  if (end + 1 < lines.length && /^\s*[}\]]/.test(lines[end + 1] ?? '') && indentOf(lines[end + 1]) === base) end++
  return end + 1
}

export function parseFallback(text) {
  const lines = text.split('\n').slice(0, MAX_LINES)
  const offsets = []
  let pos = 0
  for (const l of lines) {
    offsets.push(pos)
    pos += l.length + 1
  }
  const symbols = []
  lines.forEach((line, i) => {
    for (const [re, kind] of DECL) {
      const m = line.match(re)
      if (!m) continue
      const end = blockEnd(lines, i)
      symbols.push({
        name: m[1], kind, start: i + 1, end, startByte: offsets[i],
        endByte: (offsets[end - 1] ?? pos) + (lines[end - 1]?.length ?? 0), signature: line.trim().slice(0, 200),
      })
      break
    }
  })
  const stack = []
  symbols.forEach((s, i) => {
    while (stack.length && symbols[stack[stack.length - 1]].endByte < s.endByte) stack.pop()
    s.parent = stack.length ? stack[stack.length - 1] : -1
    stack.push(i)
  })
  const refs = []
  lines.forEach((line, i) => {
    if (/^\s*(#|\/\/|--|;)/.test(line)) return
    for (const m of line.matchAll(CALL)) {
      if (KEYWORDS.has(m[1]) || symbols.some((s) => s.start === i + 1 && s.name === m[1])) continue
      refs.push({ name: m[1], line: i + 1, byte: offsets[i] + m.index })
    }
  })
  return { symbols, refs, imports: [] }
}
