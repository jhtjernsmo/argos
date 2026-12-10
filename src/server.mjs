// Local web server: serves the map page, the map data, and a live event stream (SSE).
// Binds to 127.0.0.1 only; nothing leaves the machine.

import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB = path.join(HERE, '..', 'web')
const THREE = path.dirname(fileURLToPath(import.meta.resolve('three')))
const THREE_ADDONS = path.join(THREE, '..', 'examples', 'jsm')
const HEARTBEAT_MS = 20_000

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2' }

/** Resolves a URL path under `base`, refusing anything that escapes it. */
export function safeJoin(base, urlPath) {
  const decoded = decodeURIComponent(urlPath)
  const full = path.resolve(base, `.${path.posix.normalize(`/${decoded}`)}`)
  return full === base || full.startsWith(base + path.sep) ? full : null
}

async function sendFile(res, file) {
  if (!file) return notFound(res)
  try {
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' })
    res.end(body)
  } catch {
    notFound(res)
  }
}

function notFound(res) {
  res.writeHead(404, { 'content-type': 'text/plain' })
  res.end('not found')
}

function sendJson(res, data) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}

/**
 * Starts the server. `hub` provides map() and snapshot(), and calls the subscriber
 * with (type, data) for every update.
 */
export function startServer(hub, { port, host = '127.0.0.1' }) {
  const clients = new Set()
  hub.subscribe((type, data) => {
    const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of clients) res.write(msg)
  })

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const p = url.pathname
    if (req.method !== 'GET') return notFound(res)
    if (p === '/api/map') return sendJson(res, hub.map())
    if (p === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      res.write(`event: state\ndata: ${JSON.stringify(hub.snapshot())}\n\n`)
      clients.add(res)
      const beat = setInterval(() => res.write(': beat\n\n'), HEARTBEAT_MS)
      req.on('close', () => {
        clearInterval(beat)
        clients.delete(res)
      })
      return
    }
    if (p.startsWith('/vendor/three/')) return sendFile(res, safeJoin(THREE, p.slice('/vendor/three/'.length)))
    if (p.startsWith('/vendor/addons/')) return sendFile(res, safeJoin(THREE_ADDONS, p.slice('/vendor/addons/'.length)))
    return sendFile(res, safeJoin(WEB, p === '/' ? 'index.html' : p.slice(1)))
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}
