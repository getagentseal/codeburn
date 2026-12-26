import { createServer, type Server } from 'http'
import { existsSync } from 'fs'
import { readFile } from 'fs/promises'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

import { fillPage } from '../recap/fill.mjs'
import { buildRecap, recapRange } from './recap.js'
import type { RecapData, RecapPeriod } from './recap-types.js'
import { releaseResidentMemos } from './serve.js'
import { buildDurablePeriod } from './usage-aggregator.js'
import { isAllowedHost, listenOnLoopback, openBrowser } from './web-dashboard.js'

const HERE = dirname(fileURLToPath(import.meta.url))

/// Beside the bundled CLI in a published package, in dist/ when running from source.
const findPage = (): string | undefined => [join(HERE, 'recap.html'), join(HERE, '..', 'dist', 'recap.html')].find(path => existsSync(path))

/// Serves the one page, and only to this computer: a request for another host name can come from a website.
export function createRecapServer(page: string): Server {
  const nobody = new Set<string>()
  return createServer((req, res) => {
    if (!isAllowedHost(req.headers.host, nobody)) {
      res.writeHead(403).end()
    } else if (req.method !== 'GET' || req.url !== '/') {
      res.writeHead(404).end()
    } else {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' }).end(page)
    }
  })
}

async function readRecap(period: RecapPeriod): Promise<RecapData | null> {
  const { days, liveProjects } = await buildDurablePeriod({ range: recapRange(period), label: 'Recap' })
  return buildRecap(days, liveProjects, period)
}

/// Returns the exit code when there is nothing to show; otherwise the server keeps the process running.
export async function runRecap(opts: { period: RecapPeriod; port: number; open: boolean }): Promise<number> {
  const path = findPage()
  if (!path) {
    process.stderr.write('codeburn recap: the page is not built. Run: npm run build:recap\n')
    return 1
  }
  const recap = await readRecap(opts.period)
  if (!recap) {
    process.stdout.write('\n  No AI coding in the last 30 days, so there is nothing to look back on yet.\n  Run codeburn doctor to see which tools CodeBurn finds.\n\n')
    return 0
  }
  const port = await listenOnLoopback(createRecapServer(fillPage(await readFile(path, 'utf8'), recap)), opts.port)
  const url = `http://127.0.0.1:${port}`
  process.stdout.write(`\n  Your recap is ready at ${url}\n  It stays on this computer until you share it. Press Ctrl+C to stop.\n\n`)
  if (opts.open) openBrowser(url)
  await releaseResidentMemos() // a long history takes gigabytes, and the page may stay open for hours
  return 0
}
