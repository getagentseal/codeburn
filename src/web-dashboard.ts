import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { exec, spawn } from 'child_process'
import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import { readFile } from 'fs/promises'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { join, normalize, extname, dirname, sep } from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import { AddressInfo } from 'net'

import * as cli from '../app/electron/cli.js'
import { getQuota } from '../app/electron/quota/index.js'
import { KEY_HEADER, OLD_KEY, type Access, type Boot, type Envelope, type Line } from '../app/renderer/web/calls.js'
import { loadPricing } from './models.js'
import { buildMenubarPayloadForRange } from './usage-aggregator.js'
import { parseDateRangeFlags, periodInfoFromQuery } from './cli-date.js'
import { toDateString } from './daily-cache.js'
import { loadShareAlways } from './sharing/store.js'
import { ShareController } from './sharing/share-controller.js'
import { sanitizeForSharing } from './sharing/sanitize.js'
import { createWebCalls, type Tool } from './web-calls.js'

const { version } = createRequire(import.meta.url)('../package.json') as { version: string }

const MAX_BODY = 1_000_000
/// Long enough for a browser that has to start first.
const CODE_LASTS_MS = 5 * 60_000

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = []
  let size = 0
  for await (const part of req) {
    size += (part as Buffer).length
    if (size > MAX_BODY) throw new Error('request body too large')
    parts.push(part as Buffer)
  }
  const body: unknown = JSON.parse(Buffer.concat(parts).toString() || '{}')
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('request body must be an object')
  return body as Record<string, unknown>
}

const HERE = dirname(fileURLToPath(import.meta.url))

// Locate the built pages (dist/dash). Works both when running from a
// published package (dist/dash next to the bundled CLI) and from source.
function resolveDashDir(): string | null {
  const candidates = [
    process.env['CODEBURN_DASH_DIR'],
    join(HERE, 'dash'),
    join(HERE, '..', 'dist', 'dash'),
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
}

/// The pages load nothing from outside and are in nobody else's frame.
const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
}

const NOT_BUILT_PAGE =
  '<!doctype html><meta charset="utf-8">' +
  '<body style="font-family:system-ui;padding:48px;line-height:1.6">' +
  '<h2>The pages are not built yet</h2>' +
  '<p>Build them once, then reload:</p>' +
  '<pre>npm run build:dash</pre></body>'

function openBrowser(url: string): void {
  // Without one the address can still be opened by hand.
  const none = () => {}
  if (process.platform === 'darwin') {
    // As an argument everybody on the computer could read the code in the list of running programs.
    const script = spawn('osascript', { stdio: ['pipe', 'ignore', 'ignore'] }).on('error', none)
    script.stdin.on('error', none).end(`open location "${url}"`)
    return
  }
  exec(`${process.platform === 'win32' ? 'start ""' : 'xdg-open'} "${url}"`, none)
}

export function injectBoot(html: string, boot: unknown): string {
  // Safe inside of a script element, whatever a project is called.
  const json = JSON.stringify(boot).replace(/</g, '\\u003c')
  return html.replace('</head>', () => `<script type="application/json" id="codeburn-boot">${json}</script>\n  </head>`)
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

/** The page itself: the very address the request went to, or a name given with --allowed-host. Another page on
 *  this computer has the same name and another port, and is somebody else's. */
export function isAllowedOrigin(origin: string, host: string | undefined, allowedHosts: ReadonlySet<string>): boolean {
  let url: URL
  try { url = new URL(origin) } catch { return false }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  return url.host === host?.trim().toLowerCase() || allowedHosts.has(hostnameOf(url.host))
}

/// The days and the tool the command was started with. Without any it opens Today.
function startOf({ period, provider, from, to }: { period: string; provider: string; from?: string; to?: string }): Boot['start'] {
  const days = parseDateRangeFlags(from, to)
  if (!days) periodInfoFromQuery({ period }, period)
  if (period === 'today' && provider === 'all' && !days) return null
  return { period, provider, range: days && { from: toDateString(days.start), to: toDateString(days.end) } }
}

/// The command line tool as the desktop app uses it: one process that stays, and one for whatever that can't answer.
const OWN_TOOL: Tool & { start(): void; stop(): Promise<void> } = {
  ...cli,
  getQuota,
  start: () => {
    const own = [join(HERE, 'cli.js'), join(HERE, '..', 'dist', 'cli.js')].find(existsSync)
    if (own) process.env['CODEBURN_BUNDLED_CLI'] = own
    cli.startServe()
  },
  stop: cli.shutdownAll,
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
}, tool: Tool & { start?(): void; stop?(): Promise<void> } = OWN_TOOL): Promise<Server> {
  const allowedHosts = new Set((opts.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean))
  const dashDir = resolveDashDir()
  const boot: Boot = {
    version,
    platform: process.platform,
    arch: process.arch,
    start: startOf(opts),
  }
  const accessOf = (full: boolean): Access => {
    const scope = { project: opts.project, exclude: full ? opts.exclude : [] }
    return { access: full ? 'full' : 'read', scope, id: createHash('sha256').update(JSON.stringify([homedir(), scope])).digest('base64url').slice(0, 12) }
  }

  // Sharing this device serves the SANITIZED aggregate: no project names or
  // paths and no single sessions.
  const share = new ShareController(async (q: { period?: string; from?: string; to?: string }) => {
    await loadPricing()
    return sanitizeForSharing(await buildMenubarPayloadForRange(periodInfoFromQuery(q, opts.period), { provider: 'all', optimize: false }))
  })
  if (await loadShareAlways()) await share.start(true).catch(() => {})
  const calls = createWebCalls({ tool, share, scope: { project: opts.project, exclude: opts.exclude }, version })

  // Whoever has the key may change things until the command ends. The browser that is opened gets a code for one use
  // in its place, because the address can end up in the list of running programs that everybody on the computer can read.
  const key = randomBytes(32).toString('base64url')
  let code: { text: string; until: number } | null = null
  const isKey = (given: unknown): boolean => {
    const own = Buffer.from(key), other = Buffer.from(String(given))
    return own.length === other.length && timingSafeEqual(own, other)
  }

  const answerJson = (res: ServerResponse, status: number, value: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(JSON.stringify(value))
  }
  const refuse = (res: ServerResponse, status: number, message: string): void => answerJson(res, status, { ok: false, error: { kind: 'bad-args', message } } satisfies Envelope)

  const answerApi = async (req: IncomingMessage, res: ServerResponse, path: string): Promise<void> => {
    if (req.method !== 'POST') return refuse(res, 405, 'POST only')
    if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return refuse(res, 415, 'content-type must be application/json')
    const given = req.headers[KEY_HEADER], full = isKey(given)
    let body: Record<string, unknown>
    try { body = await readJson(req) } catch (error) { return refuse(res, 400, (error as Error).message) }

    if (path === '/api/access') {
      const once = code !== null && Date.now() < code.until && body['once'] === code.text
      if (once) code = null
      return answerJson(res, 200, { ...accessOf(once || full), ...(once ? { key } : {}) } satisfies Access)
    }
    // From an earlier run of the command. The page falls back to reading.
    if (given !== undefined && !full) return answerJson(res, 401, { ok: false, error: { kind: OLD_KEY, message: 'This key is no longer valid.' } } satisfies Envelope)

    if (path === '/api/export') {
      if (!full) return refuse(res, 403, 'This page can only read.')
      const file = await calls.download(body['format'], body['provider'])
      if ('error' in file) return refuse(res, 409, file.error)
      res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${file.name}"` })
      res.end(file.data)
      return
    }
    if (path === '/api/call') {
      const line = (value: Line): void => { if (!res.writableEnded) res.write(`${JSON.stringify(value)}\n`) }
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      const project = typeof body['project'] === 'string' ? body['project'] : null
      line(await calls.answer(body['call'], body['args'], { full, project }, progress => line({ progress })))
      res.end()
      return
    }
    refuse(res, 404, 'unknown address')
  }

  const servePage = async (res: ServerResponse): Promise<void> => {
    const html = dashDir ? injectBoot(await readFile(join(dashDir, 'index.html'), 'utf8'), boot) : NOT_BUILT_PAGE
    res.writeHead(200, { 'content-type': CONTENT_TYPES['.html'], ...PAGE_HEADERS })
    res.end(html)
  }

  const server = createServer(async (req, res) => {
    try {
      // Loopback-only server. Reject any request not addressed to localhost
      // (defeats DNS rebinding, which would otherwise let a website you visit
      // read your local usage) and any cross-origin request (CSRF).
      // --allowed-host adds exact hostnames for a reverse proxy that
      // authenticates; nothing else is let through.
      const { host, origin } = req.headers
      if (!isAllowedHost(host, allowedHosts) || (origin !== undefined && !isAllowedOrigin(origin, host, allowedHosts))) {
        refuse(res, 403, 'codeburn web was not told about this address. Start it with --allowed-host and the name in the address bar.')
        return
      }
      const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)
      if (pathname.startsWith('/api/')) {
        await answerApi(req, res, pathname)
        return
      }
      const filePath = dashDir ? normalize(join(dashDir, pathname)) : ''
      // Every other address is a page, which finds its place by itself.
      if (!dashDir || !filePath.startsWith(join(dashDir, 'assets') + sep)) {
        await servePage(res)
        return
      }
      const data = await readFile(filePath).catch(() => null)
      res.writeHead(data ? 200 : 404, { 'content-type': data ? CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream' : 'text/plain', 'x-content-type-options': 'nosniff', ...(data ? { 'cache-control': 'public, max-age=31536000, immutable' } : {}) })
      res.end(data ?? 'Not found')
    } catch (err) {
      if (res.headersSent) return void res.end()
      if (err instanceof URIError) return refuse(res, 400, err.message)
      // It can name a folder, and everybody gets this answer.
      process.stderr.write(`codeburn web: ${err instanceof Error ? err.message : String(err)}\n`)
      refuse(res, 500, 'codeburn web could not answer. The terminal it runs in shows why.')
    }
  })

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
      } else {
        reject(err)
      }
    })
    server.listen(opts.port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
  // Durable handler so a post-bind socket error never crashes the process.
  server.on('error', () => {})

  const url = `http://127.0.0.1:${port}`
  if (!dashDir) process.stdout.write('\n  The pages are not built. Run: npm run build:dash\n')
  process.stdout.write(`\n  CodeBurn is at ${url}/#key=${key}\n  Whoever opens this address can also change settings. Without the part after # it only shows the numbers.\n  Press Ctrl+C to stop.\n\n`)
  if (opts.open) {
    code = { text: randomBytes(24).toString('base64url'), until: Date.now() + CODE_LASTS_MS }
    openBrowser(`${url}/#once=${code.text}`)
  }
  tool.start?.()

  // Withdraw the mDNS advertisement, close the share server and end the resident tool.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => { void Promise.allSettled([share.stop(), tool.stop?.()]).then(() => process.exit(0)) })
  }
  return server
}
