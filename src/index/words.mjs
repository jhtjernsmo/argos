// Splits identifiers into words so that "parseInvoiceTotal", "parse_invoice_total" and
// "parse invoice total" all match each other in full-text search.

const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'in', 'is', 'and', 'or', 'for', 'on', 'it', 'be', 'by', 'with', 'this', 'that', 'from', 'as', 'at', 'when', 'how', 'what', 'where', 'which', 'does', 'do', 'not', 'are', 'was', 'i', 'we', 'you', 'should', 'can', 'if', 'but'])

// Instructions about how to work rather than which code: "run the tests", "keep the change focused",
// "reply with one line". They are phrases, not single words, so "change" or "test" in the task itself
// still count. Each one matches a whole instruction and nothing more.
const INSTRUCTIONS = [
  /\bmake\s+the\s+(?:change|changes)\s+(?:described\s+)?(?:below|above)(?:\s+in\s+this\s+(?:repository|repo|project))?/gi,
  /\b(?:then\s+)?(?:re)?run\s+(?:all\s+|the\s+)*(?:unit\s+|relevant\s+)?tests?\b(?:\s+that\s+cover\s+it)?/gi,
  /\b(?:make\s+sure|ensure|check(?:\s+that)?)\s+(?:all\s+|the\s+)*tests?\s+(?:still\s+)?pass\b/gi,
  /\bfix\s+(?:what|anything\s+that|whatever)\s+breaks\b/gi,
  /\bfix\s+(?:any|the)\s+(?:failures|failing\s+tests|errors)\b/gi,
  /\bedit\s+the\s+code\b/gi,
  /\bkeep\s+(?:the\s+)?(?:change|changes|diff|it)\s+(?:focused|small|minimal)\b/gi,
  /\bwhen\s+(?:you\s+are|you're)\s+done\b[^.\n]*/gi,
  /\b(?:reply|answer|respond)\s+with\s+(?:one|a\s+single|a\s+short)\s+(?:line|sentence)\b[^.\n]*/gi,
  /^\s*task:\s*$/gim,
]

/** The request without instructions about how to work, which say nothing about where the code is. */
export function taskText(query) {
  return INSTRUCTIONS.reduce((text, re) => text.replace(re, ' '), String(query))
}

/** Words in one identifier: camelCase, PascalCase, snake_case, kebab-case, dotted and digits. */
export function splitIdentifier(id) {
  return id
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase())
}

/** Unique lower-case words of all identifiers in a text, in first-seen order. */
export function wordsOf(text, limit = 4000) {
  const out = new Set()
  for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    for (const w of splitIdentifier(m[0])) {
      if (w.length > 1) out.add(w)
      if (out.size >= limit) return [...out]
    }
  }
  return [...out]
}

/** Identifiers that look like code in a free-text query: camelCase, snake_case, dotted, :: or followed by (). */
export function codeIdentifiers(query) {
  const ids = new Set()
  for (const m of query.matchAll(/[A-Za-z_]\w*(?:(?:\.|::)[A-Za-z_]\w*)*/g)) {
    const t = m[0]
    const called = query.slice(m.index + t.length, m.index + t.length + 1) === '('
    if (called || /[a-z][A-Z]|_|\.|::|^[A-Z][a-z0-9]+[A-Z]/.test(t)) {
      for (const part of t.split(/\.|::/)) if (part.length > 1) ids.add(part)
    }
  }
  return [...ids]
}

/** Search terms for a query: identifier words without stop words. */
export function queryTerms(query) {
  return wordsOf(taskText(query)).filter((w) => !STOP.has(w))
}
