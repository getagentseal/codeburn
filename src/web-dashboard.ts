import { createServer, type Server } from 'http'
import { exec } from 'child_process'
import { readFile } from 'fs/promises'
import { existsSync } from 'fs'
import { join, normalize, extname, dirname, sep } from 'path'
import { fileURLToPath } from 'url'
import { AddressInfo } from 'net'

import { hostname } from 'os'

import { loadPricing } from './models.js'
import { toolOf } from './tools.js'
import { buildMenubarPayloadForRange } from './usage-aggregator.js'
import type { MenubarPayload } from './menubar-json.js'
import { periodInfoFromQuery, UsageQueryError } from './cli-date.js'
import { pullDevices, linkRemote } from './sharing/host.js'
import { browse } from './sharing/discovery.js'
import { loadOrCreateIdentity } from './sharing/identity.js'
import { pairingCode } from './sharing/pairing.js'
import { getSharingDir, loadRemotes, loadShareAlways, saveShareAlways } from './sharing/store.js'
import { ShareController } from './sharing/share-controller.js'
import { sanitizeForSharing } from './sharing/sanitize.js'
import { contextSource, isContextProvider, partRows, snapshotRows, type ContextProvider, type ContextTreeResult, type SessionRef } from './context-tree.js'

function readBody(req: import('http').IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (c) => {
      body += c
      if (body.length > 1_000_000) reject(new Error('request body too large'))
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function writeJsonError(res: import('http').ServerResponse, status: number, error: string): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error }))
}

// Cap on the cached local payload, matched to the parser's own session cache
// (parser.ts) so the assembled payload is never staler than its source data.
const LOCAL_PAYLOAD_TTL_MS = 180_000

const HERE = dirname(fileURLToPath(import.meta.url))

// Locate the built React dashboard (dist/dash). Works both when running from a
// published package (dist/dash next to the bundled CLI) and from source.
function resolveDashDir(): string | null {
  const candidates = [
    process.env['CODEBURN_DASH_DIR'],
    join(HERE, 'dash'),
    join(HERE, '..', 'dist', 'dash'),
    join(HERE, '..', 'dash', 'dist'),
  ].filter(Boolean) as string[]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'index.html'))) return dir
  }
  return null
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
}

const NOT_BUILT_PAGE =
  '<!doctype html><meta charset="utf-8">' +
  '<body style="font-family:system-ui;background:#0a0a0b;color:#e7e7ea;padding:48px;line-height:1.6">' +
  '<h2>Dashboard not built yet</h2>' +
  '<p>Build the web UI once, then reload:</p>' +
  '<pre style="background:#141417;padding:12px 16px;border-radius:8px;color:#ff8c42">cd dash &amp;&amp; npm install &amp;&amp; npm run build</pre>' +
  '<p>The CLI keeps serving the live data API in the meantime.</p></body>'

export function openBrowser(url: string): void {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open'
  try {
    exec(`${cmd} ${url}`)
  } catch {
    /* user can open it manually */
  }
}

/** Listens for this computer only, on a free port when `preferred` is taken. Returns the port. */
export async function listenOnLoopback(server: Server, preferred: number): Promise<number> {
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
      } else {
        reject(err)
      }
    })
    server.listen(preferred, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
  // Durable handler so a post-bind socket error never crashes the process.
  server.on('error', () => {})
  return port
}

export function injectDashboardBootstrap(html: string, payload: unknown): string {
  const json = JSON.stringify(payload)
  if (json === undefined) throw new TypeError('dashboard bootstrap payload is not serializable')
  // Keep the JSON safe at the boundary where it enters an HTML script. This is
  // deliberately inside the helper so callers cannot forget the escape.
  const safeJson = json.replace(/</g, String.fromCharCode(92) + 'u003c')
  return html.replace('<script type="module"', () => `<script>window.__CODEBURN_BOOTSTRAP__=${safeJson}</script>\n    <script type="module"`)
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

/** Hostname of a Host header value or URL authority, lowercased, without port or IPv6 brackets. */
function hostnameOf(authority: string): string {
  const a = authority.trim().toLowerCase()
  if (LOOPBACK_HOSTS.has(a)) return a
  if (a.startsWith('[')) {
    const end = a.indexOf(']')
    return end === -1 ? a : a.slice(1, end)
  }
  return a.replace(/:\d+$/, '')
}

export function isAllowedHost(hostHeader: string | undefined, allowedHosts: ReadonlySet<string>): boolean {
  if (!hostHeader) return false
  const name = hostnameOf(hostHeader)
  return LOOPBACK_HOSTS.has(name) || allowedHosts.has(name)
}

export function isAllowedOrigin(origin: string, allowedHosts: ReadonlySet<string>): boolean {
  let url: URL
  try { url = new URL(origin) } catch { return false }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const name = hostnameOf(url.host)
  return LOOPBACK_HOSTS.has(name) || allowedHosts.has(name)
}

export async function runWebDashboard(opts: {
  period: string
  provider: string
  from?: string
  to?: string
  project: string[]
  exclude: string[]
  port: number
  open: boolean
  /**
   * Extra hostnames, besides the loopback names, that requests may be
   * addressed to and come from, for running behind a reverse proxy that does
   * the authentication. Matched case-insensitively, without the port.
   */
  allowedHosts?: string[]
}): Promise<Server> {
  const allowedHosts = new Set((opts.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean))
  await loadPricing()
  const dashDir = resolveDashDir()

  // Sharing this device serves the SANITIZED aggregate (no project names/paths
  // or per-session detail), unlike the local /api/usage which shows everything.
  const shareGetUsage = async (q: { period?: string; from?: string; to?: string }) => {
    const periodInfo = periodInfoFromQuery(q, opts.period)
    return sanitizeForSharing(await buildMenubarPayloadForRange(periodInfo, { provider: 'all', optimize: false }))
  }
  const share = new ShareController(shareGetUsage)
  if (await loadShareAlways()) await share.start(true).catch(() => {})

  // The server is long-lived, so cache this machine's parsed payload (the CLI
  // process cannot). Store the promise before any await so concurrent identical
  // requests collapse into one parse instead of racing.
  const localPayloadCache = new Map<string, { at: number; payload: Promise<MenubarPayload> }>()
  const rebuildPayload = (key: string, period: string, provider: string, from?: string, to?: string): Promise<MenubarPayload> => {
    const periodInfo = periodInfoFromQuery({ period, from, to }, opts.period)
    const payload = buildMenubarPayloadForRange(periodInfo, { provider, project: opts.project, exclude: opts.exclude, optimize: false })
    const now = Date.now()
    localPayloadCache.set(key, { at: now, payload })
    for (const [k, v] of localPayloadCache) if (now - v.at >= LOCAL_PAYLOAD_TTL_MS) localPayloadCache.delete(k)
    void payload.catch(() => localPayloadCache.delete(key))
    return payload
  }
  const getLocalPayload = (period: string, provider: string, from?: string, to?: string): Promise<MenubarPayload> => {
    const key = `${period}|${provider}|${from ?? ''}|${to ?? ''}`
    const hit = localPayloadCache.get(key)
    if (hit && Date.now() - hit.at < LOCAL_PAYLOAD_TTL_MS) {
      // Stale-while-revalidate: past 75% of the TTL, hand back the cached
      // payload instantly and rebuild behind it, so the TTL expiry never
      // lands its multi-second parse on a user's click.
      if (Date.now() - hit.at > LOCAL_PAYLOAD_TTL_MS * 0.75) void rebuildPayload(key, period, provider, from, to).catch(() => {})
      return hit.payload
    }
    return rebuildPayload(key, period, provider, from, to)
  }

  // Warm every period tab shortly after startup, sequentially, so the first
  // click on 7d/30d/Month answers from the payload cache instead of paying a
  // full parse. Lifetime is deliberately last-and-optional: it is the rarest
  // tab and the costliest parse. Failures are ignored - a prefetch is never
  // load-bearing.
  const prefetchPeriods = async (): Promise<void> => {
    for (const period of ['today', 'week', '30days', 'month', 'all', 'lifetime']) {
      try { await getLocalPayload(period, opts.provider, opts.from, opts.to) } catch { /* not load-bearing */ }
    }
  }
  setTimeout(() => { void prefetchPeriods() }, 500)

  // Context trees re-read a whole transcript (up to 100MB), so cache each by
  // file version. Keyed on mtime: an active session invalidates itself.
  const contextTreeCache = new Map<string, Promise<ContextTreeResult>>()
  const getContextTree = (provider: ContextProvider, ref: SessionRef): Promise<ContextTreeResult> => {
    const key = `${provider}:${ref.sessionId}:${ref.mtimeMs}`
    const hit = contextTreeCache.get(key)
    if (hit) {
      // Re-insert so eviction is LRU rather than insertion order.
      contextTreeCache.delete(key)
      contextTreeCache.set(key, hit)
      return hit
    }
    const tree = contextSource(provider).then(source => source.build(ref))
    contextTreeCache.set(key, tree)
    void tree.catch(() => contextTreeCache.delete(key))
    while (contextTreeCache.size > 12) {
      const oldest = contextTreeCache.keys().next().value
      if (oldest === undefined) break
      contextTreeCache.delete(oldest)
    }
    return tree
  }

  // Embed this machine's prewarmed payload in index.html for an instant first
  // paint with no data round-trip. Only the local device is inlined: no remote
  // network wait, and paired devices stream in via the live fetch right after.
  const serveIndexHtml = async (res: import('http').ServerResponse, filePath: string): Promise<void> => {
    const html = await readFile(filePath, 'utf8')
    const payload = await getLocalPayload(opts.period, opts.provider, opts.from, opts.to)
    const devices = [{ id: 'local', name: hostname(), local: true, payload }]
    const injected = injectDashboardBootstrap(html, { devices })
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(injected)
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')

      // Loopback-only server. Reject any request not addressed to localhost
      // (defeats DNS rebinding, which would otherwise let a website you visit
      // read your local usage) and any cross-origin request (CSRF). The local
      // payload is unsanitized, so this guard is what keeps it on your machine.
      // --allowed-host adds exact hostnames for a reverse proxy that
      // authenticates; nothing else is let through.
      const hostAllowed = isAllowedHost(req.headers.host, allowedHosts)
      const origin = req.headers.origin
      const originOk = !origin || isAllowedOrigin(origin, allowedHosts)
      if (!hostAllowed || !originOk) {
        res.writeHead(403, { 'content-type': 'text/plain' })
        res.end('Forbidden')
        return
      }

      if (url.pathname === '/api/usage') {
        const period = url.searchParams.get('period') ?? opts.period
        const provider = toolOf(url.searchParams.get('provider') ?? opts.provider)
        const from = url.searchParams.get('from') ?? opts.from
        const to = url.searchParams.get('to') ?? opts.to
        let payload
        try {
          payload = await getLocalPayload(period, provider, from, to)
        } catch (err) {
          if (!(err instanceof UsageQueryError)) throw err
          writeJsonError(res, 400, err.message)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(payload))
        return
      }

      // This machine plus every paired device, each kept separate. Remote
      // payloads arrive already sanitized (aggregate numbers only).
      if (url.pathname === '/api/devices') {
        const period = url.searchParams.get('period') ?? opts.period
        const provider = toolOf(url.searchParams.get('provider') ?? opts.provider)
        const from = url.searchParams.get('from') ?? opts.from
        const to = url.searchParams.get('to') ?? opts.to
        let results
        try {
          results = await pullDevices(() => getLocalPayload(period, provider, from, to), { period, from, to }, hostname(), {})
        } catch (err) {
          if (!(err instanceof UsageQueryError)) throw err
          writeJsonError(res, 400, err.message)
          return
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        const {range}=periodInfoFromQuery({period,from,to},opts.period)
        const synced=results.length>1?await import('./sharing/overview.js').then(async m=>{
          const {toDateString}=await import('./daily-cache.js')
          return m.savedSummary({from:toDateString(range.start),to:toDateString(range.end)},provider,undefined,results)
        }).catch(()=>undefined):undefined
        res.end(JSON.stringify({ devices: results,synced }))
        return
      }

      // This device's own identity (name + fingerprint) for the pairing UI.
      if (url.pathname === '/api/identity') {
        const id = await loadOrCreateIdentity(getSharingDir())
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ name: id.name, fingerprint: id.fingerprint }))
        return
      }

      // Discover devices currently sharing on the local network (mDNS). Each
      // carries the confirm code to match, and whether it is already paired.
      if (url.pathname === '/api/devices/scan') {
        const dir = getSharingDir()
        const id = await loadOrCreateIdentity(dir)
        const pairedFps = new Set((await loadRemotes(dir)).map((r) => r.fingerprint))
        const found = await browse(2500)
        const list = found
          .filter((d) => d.fingerprint !== id.fingerprint)
          .map((d) => ({
            name: d.name,
            host: d.host,
            port: d.port,
            fingerprint: d.fingerprint,
            code: pairingCode(id.fingerprint, d.fingerprint),
            paired: pairedFps.has(d.fingerprint),
          }))
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ found: list }))
        return
      }

      // Pair with a chosen discovered device. Blocks until the other device
      // approves (or declines / times out), then stores the link.
      if (url.pathname === '/api/devices/pair' && req.method === 'POST') {
        if (!(req.headers['content-type'] ?? '').includes('application/json')) {
          res.writeHead(415, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'content-type must be application/json' }))
          return
        }
        const body = JSON.parse((await readBody(req)) || '{}') as { name: string; host: string; port: number; fingerprint: string }
        try {
          const device = await linkRemote(body)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: true, name: device.name }))
        } catch (err) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
        }
        return
      }

      // Share-this-device controls. Status carries the pending pairing requests
      // so the SPA can poll one endpoint and surface approvals in the browser.
      if (url.pathname === '/api/share/status') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(await share.status()))
        return
      }
      if (url.pathname === '/api/share/start' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}') as { always?: boolean }
        let startError: string | undefined
        try {
          await share.start(!!body.always)
          await saveShareAlways(!!body.always)
        } catch (err) {
          // e.g. EADDRINUSE when a CLI `codeburn share` already holds the port.
          startError = err instanceof Error ? err.message : String(err)
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ...(await share.status()), error: startError }))
        return
      }
      if (url.pathname === '/api/share/stop' && req.method === 'POST') {
        await share.stop()
        await saveShareAlways(false)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(await share.status()))
        return
      }
      // Session ids are resolved against the discovered session files only,
      // never joined into a path from user input, and responses never carry
      // local file paths.
      if (url.pathname === '/api/context/sessions') {
        const provider = url.searchParams.get('provider') ?? 'claude'
        if (!isContextProvider(provider)) {
          writeJsonError(res, 400, 'provider must be claude, codex or grok')
          return
        }
        const refs = await (await contextSource(provider)).list(15)
        const sessions = refs.map((r) => ({ provider, sessionId: r.sessionId, project: r.project, title: r.title, mtimeMs: r.mtimeMs, sizeBytes: r.sizeBytes }))
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ sessions }))
        return
      }
      if (url.pathname === '/api/context/tree') {
        const provider = url.searchParams.get('provider') ?? 'claude'
        const id = url.searchParams.get('id') ?? ''
        if (!isContextProvider(provider) || !id) {
          writeJsonError(res, 400, 'provider (claude|codex|grok) and id are required')
          return
        }
        // A source's find resolves an id prefix the same way
        // `codeburn context <session>` does (see context-tree.ts's resolveSession) -
        // trust that match instead of re-requiring the full id here, so a prefix
        // that works on the CLI works through the API too.
        const ref = await (await contextSource(provider)).find(id)
        if (!ref) {
          writeJsonError(res, 404, `no ${provider} session ${id}`)
          return
        }
        const tree = await getContextTree(provider, ref)
        const payload = {
          ...tree,
          session: { sessionId: tree.session.sessionId, project: tree.session.project, mtimeMs: tree.session.mtimeMs, sizeBytes: tree.session.sizeBytes },
          effectiveRows: snapshotRows(tree.effective),
          fullRows: snapshotRows(tree.full),
          partRows: tree.parts ? partRows(tree.parts) : null,
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(payload))
        return
      }

      if (url.pathname === '/api/share/approve' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)) || '{}') as { id?: string; approve?: boolean }
        const ok = typeof body.id === 'string' && share.resolvePending(body.id, !!body.approve)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok }))
        return
      }

      if (!dashDir) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(NOT_BUILT_PAGE)
        return
      }

      let pathname = decodeURIComponent(url.pathname)
      if (pathname === '/' || pathname === '') pathname = '/index.html'
      const filePath = normalize(join(dashDir, pathname))
      if (filePath !== dashDir && !filePath.startsWith(dashDir + sep)) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      try {
        if (extname(filePath) === '.html') {
          await serveIndexHtml(res, filePath)
        } else {
          const buf = await readFile(filePath)
          res.writeHead(200, { 'content-type': CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream' })
          res.end(buf)
        }
      } catch {
        // Unknown path: serve index.html so the SPA can route it.
        await serveIndexHtml(res, join(dashDir, 'index.html'))
      }
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
    }
  })

  const port = await listenOnLoopback(server, opts.port)

  void Promise.resolve().then(() => getLocalPayload(opts.period, opts.provider, opts.from, opts.to)).catch(() => {})

  const url = `http://127.0.0.1:${port}`
  if (!dashDir) {
    process.stdout.write(`\n  Dashboard UI is not built. Run: cd dash && npm install && npm run build\n`)
  }
  process.stdout.write(`\n  CodeBurn dashboard at ${url}\n  Press Ctrl+C to stop.\n\n`)
  if (opts.open) openBrowser(url)

  // Withdraw the mDNS advertisement and close the share server cleanly on exit.
  process.on('SIGINT', () => {
    void share.stop().finally(() => process.exit(0))
  })

  return server

  await new Promise<never>(() => {
    /* run until interrupted */
  })
}
