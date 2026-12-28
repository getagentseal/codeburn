import { createServer, type Server } from 'http'
import { existsSync } from 'fs'
import { readFile } from 'fs/promises'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

import { fillPage } from '../recap/fill.mjs'
import { ReadingMeter } from './history-reader.js'
import { loadPricing } from './models.js'
import { onScanProgress, setInteractiveScanUI, type ScanProgressEvent } from './parser.js'
import { providerDisplayName } from './providers/index.js'
import { hostname } from 'node:os'
import { toDateString } from './daily-cache.js'
import { buildRecap, mergeRecapDays, syncedRecapDays, recapRange } from './recap.js'
import type { RecapPeriod, RecapReading, RecapState } from './recap-types.js'
import { releaseResidentMemos } from './serve.js'
import { pullDevices } from './sharing/host.js'
import { daysOf } from './sharing/joint.js'
import { toolOf } from './tools.js'
import { buildDurablePeriod } from './usage-aggregator.js'
import { isAllowedHost, listenOnLoopback, openBrowser } from './web-dashboard.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/// Beside the bundled CLI in a published package, in dist/ when running from source.
const findPage = (): string | undefined => [join(HERE, 'recap.html'), join(HERE, '..', 'dist', 'recap.html')].find(path => existsSync(path))

/// Serves the one page and what it asks for, and only to this computer: a request for another host name can come from a website.
export function createRecapServer(page: string, state: () => RecapState): Server {
  const nobody = new Set<string>()
  return createServer((req, res) => {
    const send = (type: string, body: string) =>
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-frame-options': 'DENY' }).end(body)
    if (!isAllowedHost(req.headers.host, nobody)) res.writeHead(403).end()
    else if (req.method === 'GET' && req.url?.split('?')[0] === '/') send('text/html', page)
    else if (req.method === 'GET' && req.url === '/state') send('application/json', JSON.stringify(state()))
    else res.writeHead(404).end()
  })
}

/// What the page shows while the history is read: each tool that was found, and how far the reading is.
export class RecapProgress {
  private readonly meter = new ReadingMeter()
  private readonly tools = new Map<string, RecapReading['tools'][number]>()

  hear(event: ScanProgressEvent): void {
    this.meter.hear(event)
    // The history is looked through more than once, and a tool that was read stays read.
    if (event.kind === 'providers') for (const provider of event.providers) this.tool(provider)
    else if (event.kind === 'provider' && event.state !== 'start') this.tool(event.provider).isRead = true
  }

  get reading(): RecapReading { return { ...this.meter.bytes, tools: [...this.tools.values()] } }

  private tool(provider: string): RecapReading['tools'][number] {
    const id = toolOf(provider), known = this.tools.get(id) ?? { id, name: providerDisplayName(id), isRead: false }
    this.tools.set(id, known)
    return known
  }
}

/// Opens the page at once and reads the history behind it. The server keeps the process running afterwards.
export async function runRecap(opts: { period: RecapPeriod; scope: 'local' | 'combined'; port: number; open: boolean }): Promise<number> {
  const path = findPage()
  if (!path) {
    process.stderr.write('codeburn recap: the page is not built. Run: npm run build:recap\n')
    return 1
  }
  const progress = new RecapProgress()
  let state = (): RecapState => ({ reading: progress.reading })
  const port = await listenOnLoopback(createRecapServer(fillPage(await readFile(path, 'utf8'), null), () => state()), opts.port)
  const url = `http://127.0.0.1:${port}`
  process.stdout.write(`\n  Your recap opens in the browser: ${url}\n  It stays on this computer until you share it. Press Ctrl+C to stop.\n\n`)
  if (opts.open) openBrowser(url)

  setInteractiveScanUI() // the page shows how far it is
  onScanProgress(event => progress.hear(event))
  await loadPricing()
  // First, because reading a long history can hold everything up for longer than an answer may take.
  const now = new Date(), range = recapRange(opts.period, now)
  const { days, liveProjects } = await buildDurablePeriod({ range, label: 'Recap' })
  onScanProgress(null)
  const devices = opts.scope === 'combined'
    ? await pullDevices(async () => ({}), { from: toDateString(range.start), to: toDateString(range.end) }, hostname()).then(rows => rows.filter(d => !d.local))
    : []
  const { getSharingDir, loadRemotes } = await import('./sharing/store.js')
  const { cached } = await import('./sharing/sync.js')
  const remotes = devices.length ? await loadRemotes() : []
  const snapshots: import('./sharing/sync-types.js').Report[] = []
  for (const device of devices) {
    const remote = remotes.find(r => r.fingerprint === device.id)
    const snapshot = remote && await cached(getSharingDir(), remote).catch(() => undefined)
    if (snapshot) snapshots.push({ ...snapshot, id: device.id, name: device.name, local: false })
  }
  if (snapshots.some(p => p.categories.includes('sessions'))) {
    const { projectDays } = await import('./sharing/sync-source.js')
    snapshots.unshift({ id: 'local', name: 'local', local: true, saved: Date.now(), categories: ['sessions'], days: projectDays(days, liveProjects, ['sessions']) })
  }
  const { viewReports } = await import('./sharing/sync-view.js')
  const unique = viewReports(snapshots)
  const peers = devices.flatMap(device => {
    const snapshot = unique.find(p => p.id === device.id)
    const original = snapshots.find(p => p.id === device.id)
    if (!device.payload?.history?.daily || !snapshot || !original || device.local) return syncedRecapDays(device, range, snapshot)
    const calls = new Map(snapshot.days.map(d => [d.date, d.rows.find(r => r.kind === 'usage')?.calls]))
    const prior = new Map(original.days.map(d => [d.date, d.rows.find(r => r.kind === 'usage')?.calls]))
    const daily = device.payload.history.daily.map(d => {
      if (!d.date || d.calls == null) return d
      const count = calls.get(d.date) ?? 0
      return prior.get(d.date) === d.calls && count < d.calls ? { ...d, calls: count, topModels: [] } : d
    })
    return syncedRecapDays({ ...device, payload: { ...device.payload, history: { ...device.payload.history, daily } } }, range, snapshot)
  })
  if (devices.some(device => !device.local && (device.error || !device.payload?.history?.daily))) {
    process.stderr.write('codeburn recap: some devices could not provide daily history. The recap is partial.\n')
  }
  const enriched = snapshots.filter(p => !p.local)
  const recap = enriched.length
    ? buildRecap(mergeRecapDays(days, peers), liveProjects, opts.period, now)
    : buildRecap(days, liveProjects, opts.period, now, devices.flatMap(daysOf))
  const away = devices.filter(device => !device.payload?.history?.daily).map(device => device.name)
  for (const name of away) process.stdout.write(`  No answer from ${name}, so its days are missing.\n`)
  state = () => ({ recap, ...(away.length > 0 ? { away } : {}) })
  if (recap) process.stdout.write('  Ready.\n')
  else if (away.length === 0) process.stdout.write('  No AI coding in the last 30 days, so there is nothing to look back on yet.\n  Run codeburn doctor to see which tools CodeBurn finds.\n')
  await releaseResidentMemos() // a long history takes gigabytes, and the page may stay open for hours
  return 0
}
