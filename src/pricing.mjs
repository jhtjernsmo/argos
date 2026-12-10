// Estimated USD cost of Claude usage, from Anthropic's published per-million-token list prices.
// Cache writes cost 1.25x input (5 minute) or 2x input (1 hour).

const PER_MILLION = 1_000_000
const CACHE_WRITE_5M = 1.25
const CACHE_WRITE_1H = 2
const DEFAULT_CACHE_READ = 0.1

// [model id prefix, input $/M, output $/M, cache read $/M or null for 0.1x input]
const PRICES = [
  ['claude-fable-5-2', 8, 40, 0.2],
  ['claude-mythos-5-2', 8, 40, 0.2],
  ['claude-fable-5', 10, 50, null],
  ['claude-mythos-5', 10, 50, null],
  ['claude-opus-5-5', 4, 20, 0.2],
  ['claude-opus-5', 5, 25, null],
  ['claude-opus-4', 5, 25, null],
  ['claude-sonnet-5-5', 2, 10, 0.1],
  ['claude-sonnet-5', 2, 10, null],
  ['claude-sonnet-4', 3, 15, null],
  ['claude-haiku-5-5', 0.1, 0.5, null],
  ['claude-haiku-4', 1, 5, null],
]

/** Price row for a model id, matching the longest known prefix. Null when unknown. */
export function priceFor(model) {
  if (!model) return null
  const row = PRICES.find(([prefix]) => model.startsWith(prefix))
  if (!row) return null
  const [, input, output, cacheRead] = row
  return { input, output, cacheRead: cacheRead ?? input * DEFAULT_CACHE_READ }
}

/** Estimated cost in USD of one usage record. Unknown models cost 0 and are flagged by the caller. */
export function costOf(usage) {
  const p = priceFor(usage.model)
  if (!p) return 0
  return (
    usage.input * p.input +
    usage.output * p.output +
    usage.cacheWrite5m * p.input * CACHE_WRITE_5M +
    usage.cacheWrite1h * p.input * CACHE_WRITE_1H +
    usage.cacheRead * p.cacheRead
  ) / PER_MILLION
}
