// A Model Context Protocol server over stdio (newline-delimited JSON-RPC 2.0), no dependencies.
// Tools: `context` (code for a task, within a token budget), `symbol` (definition, uses and what it uses),
// `impact`, `changes`, `overview` and `path` (the call graph).

import { createInterface } from 'node:readline'
import { buildContext, DEFAULT_BUDGET, lookupSymbol } from './context.mjs'
import { changes } from './changes.mjs'
import { callPath, impact, overview } from './graph.mjs'

export const PROTOCOL_VERSION = '2025-06-18'
const MIN_BUDGET = 500
const MAX_BUDGET = 40_000

const INSTRUCTIONS = `Argos indexes this repository (symbols, references, file importance) and answers with exact source spans.
Use "context" first when you start a task or need to find where something is handled: it returns the most relevant code within a token budget, usually instead of several Grep and Read calls. Without a query it searches for the user's latest request in this conversation.
Use "symbol" when you know a name and need its definition, every place it is used and what it uses.
Use "impact" before changing a function, class or file: what depends on it, and which tests to run.
Use "changes" after editing, before you finish: what your change can break and which tests to run.
Use "overview" once in an unfamiliar repository: its central files, most used symbols and modules.
Use "path" to see how one function reaches another.
Results are always fresh: changed files are re-indexed before answering. Code you already have in this conversation (files you read, earlier answers) is named instead of repeated.`

export const TOOLS = [
  {
    name: 'context',
    description:
      'Find the code relevant to a task or question. Returns exact source spans (path:start-end) of the best matching functions, classes and types, packed into a token budget, then a short map of other relevant files. Prefer this over repeated Grep/Read when exploring.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: "The task, bug report or question in plain words; include any identifiers you know. Default: the user's latest request in this conversation." },
        budget: { type: 'integer', description: `Max tokens to return (default ${DEFAULT_BUDGET}).`, minimum: MIN_BUDGET, maximum: MAX_BUDGET },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'symbol',
    description: 'Look up a function, class, type or constant by exact name: its definition source and every file and line that uses it.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact identifier, for example parseInvoice or UserStore.' },
        source: { type: 'boolean', description: 'Include the definition source (default true).' },
      },
      required: ['name'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'impact',
    description: 'What depends on a function, class or file: how many files use it directly, their users (3 levels, a lower bound), module-level uses and the tests that reach it. Calls through strings or other languages are not seen, so run the tests rather than trust it alone.',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string', description: 'A symbol name (parseInvoice) or a file path (src/billing/invoice.ts).' } },
      required: ['target'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'changes',
    description: 'The current change: files and symbols changed against HEAD (or a base branch, uncommitted and untracked files included), the code outside the change that uses them, and the tests to run.',
    inputSchema: {
      type: 'object',
      properties: { base: { type: 'string', description: 'Branch or commit to compare with (default HEAD, i.e. uncommitted work). Use main to review a whole branch.' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'overview',
    description: 'A first look at the repository: size and languages, the most central files, the most used symbols and the modules (groups of files that use each other).',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'path',
    description: 'The shortest chain of calls from one symbol to another, with the line of each call.',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string', description: 'Starting symbol name.' }, to: { type: 'string', description: 'Target symbol name.' } },
      required: ['from', 'to'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]

const requireText = (args, key) => {
  if (typeof args[key] !== 'string' || !args[key].trim()) throw new Error(`${key} is required`)
  return args[key].trim()
}

const clampBudget = (b) => (Number.isInteger(b) ? Math.min(MAX_BUDGET, Math.max(MIN_BUDGET, b)) : DEFAULT_BUDGET)

/**
 * Handles one JSON-RPC message. `index` gives { db, root, refresh() }; `session` (a session tracker)
 * says what the agent already has in its context and which files it works on. Returns the response
 * object, or null for notifications.
 */
export async function handleMessage(msg, { index, version, session = null, seedFiles = () => [], onCall = () => {} }) {
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result })
  const fail = (code, message) => ({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code, message } })
  if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request')
  const isNotification = msg.id === undefined || msg.id === null

  switch (msg.method) {
    case 'initialize':
      return reply({
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'argos', version },
        instructions: INSTRUCTIONS,
      })
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({ tools: TOOLS })
    case 'tools/call': {
      const { name, arguments: args = {} } = msg.params ?? {}
      try {
        await index.refresh()
        let text
        if (name === 'context') {
          session?.update()
          const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : session?.lastPrompt()
          if (!query) throw new Error('query is required: call context again with {"query": "<the task in plain words>"}')
          const r = buildContext(index.db, index.root, query, {
            budget: clampBudget(args.budget),
            seedFiles: session ? session.seedFiles() : seedFiles(),
            known: session ? (p) => session.knownRanges(p) : undefined,
          })
          onCall({ tool: name, query, tokens: r.tokens, spans: r.spans.length, saved: r.savedTokens })
          text = r.text
        } else if (name === 'symbol') {
          if (typeof args.name !== 'string' || !args.name.trim()) throw new Error('name is required')
          const r = lookupSymbol(index.db, index.root, args.name.trim(), { withSource: args.source !== false })
          onCall({ tool: name, query: args.name, defs: r.defs.length, refs: r.refs.length })
          text = r.text
        } else if (name === 'impact') {
          const r = impact(index.db, requireText(args, 'target'))
          onCall({ tool: name, query: args.target, files: r.files.length })
          text = r.text
        } else if (name === 'changes') {
          const base = typeof args.base === 'string' && args.base.trim() ? args.base.trim() : 'HEAD'
          if (base.startsWith('-')) throw new Error('base must be a branch or commit')
          const r = changes(index.db, index.root, { base })
          onCall({ tool: name, query: base, files: r.files.length, tests: r.tests.length })
          text = r.text
        } else if (name === 'overview') {
          onCall({ tool: name, query: '' })
          text = overview(index.db).text
        } else if (name === 'path') {
          const r = callPath(index.db, requireText(args, 'from'), requireText(args, 'to'))
          onCall({ tool: name, query: `${args.from} -> ${args.to}`, steps: r.path.length })
          text = r.text
        } else {
          return fail(-32602, `Unknown tool: ${name}`)
        }
        return reply({ content: [{ type: 'text', text }] })
      } catch (err) {
        return reply({ content: [{ type: 'text', text: `argos: ${err.message}` }], isError: true })
      }
    }
    default:
      return isNotification ? null : fail(-32601, `Method not found: ${msg.method}`)
  }
}

/** Serves MCP on stdin/stdout until stdin closes. Logs go to stderr only. */
export function serveStdio(opts) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
  let queue = Promise.resolve()
  rl.on('line', (line) => {
    if (!line.trim()) return
    queue = queue.then(async () => {
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      }
      const res = await handleMessage(msg, opts)
      if (res) send(res)
    })
  })
  return new Promise((resolve) => rl.on('close', () => queue.then(resolve)))
}
