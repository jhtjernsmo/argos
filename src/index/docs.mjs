// Sections of Markdown documents: each heading becomes a symbol that runs until the next heading of
// the same or a higher level, so a long README or design note can be searched, briefed and outlined
// by section instead of as one block.

const ATX = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/
const FENCE = /^ {0,3}(`{3,}|~{3,})/
const LIST_OR_QUOTE = /^\s*([-*+>]|\d+[.)])\s/
const MAX_NAME = 120

/** Heading text without inline markup: links, emphasis, code ticks and HTML tags. */
export function headingText(raw) {
  return raw
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/<[^>]+>/g, '')
    .trim()
    .slice(0, MAX_NAME)
}

/** The first line after YAML front matter (0 when there is none). */
function bodyStart(lines) {
  if (lines[0]?.trim() !== '---') return 0
  const close = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l))
  return close < 0 ? 0 : close + 1
}

/** Headings outside fenced code blocks, as { level, name, line } with 0-based lines. */
function headings(lines) {
  const out = []
  let fence = null
  for (let i = bodyStart(lines); i < lines.length; i++) {
    const line = lines[i]
    const f = line.match(FENCE)
    if (f) {
      if (!fence) fence = f[1][0]
      else if (f[1][0] === fence) fence = null
      continue
    }
    if (fence) continue
    const atx = line.match(ATX)
    if (atx) {
      const name = headingText(atx[2])
      if (name) out.push({ level: atx[1].length, name, line: i })
      continue
    }
    const under = lines[i + 1]?.match(SETEXT)
    if (!under || !line.trim() || LIST_OR_QUOTE.test(line) || line.includes('|')) continue
    const name = headingText(line)
    if (name) out.push({ level: under[1][0] === '=' ? 1 : 2, name, line: i })
    i++
  }
  return out
}

/** Sections as symbols, in the shape parseSource returns. Documents have no references or imports. */
export function parseMarkdown(text) {
  const lines = text.split('\n')
  const offsets = []
  let pos = 0
  for (const l of lines) {
    offsets.push(pos)
    pos += l.length + 1
  }
  let last = lines.length
  while (last > 1 && !lines[last - 1].trim()) last--
  const found = headings(lines)
  const symbols = found.map((h, i) => {
    const next = found.slice(i + 1).find((x) => x.level <= h.level)
    let end = next ? next.line : last // 1-based: the line before the next heading
    while (end > h.line + 1 && !lines[end - 1].trim()) end--
    return {
      name: h.name,
      kind: 'section',
      start: h.line + 1,
      end,
      startByte: offsets[h.line],
      endByte: offsets[end - 1] + lines[end - 1].length,
      signature: `${'#'.repeat(h.level)} ${h.name}`,
    }
  })
  const stack = []
  symbols.forEach((s, i) => {
    while (stack.length && symbols[stack[stack.length - 1]].endByte < s.endByte) stack.pop()
    s.parent = stack.length ? stack[stack.length - 1] : -1
    stack.push(i)
  })
  return { symbols, refs: [], imports: [] }
}
