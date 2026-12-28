import { networkInterfaces } from 'os'

import { loadOrCreateIdentity } from './identity.js'
import { PeerStore } from './pairing.js'
import { ShareServer, type UsageQuery } from './share-server.js'
import { DEFAULT_SHARE_HOST, formatHostPort, isLoopbackHost } from './share-host.js'
import { advertise } from './discovery.js'
import { promptYesNo } from './prompt.js'
import { sanitizeForSharing } from './sanitize.js'
import { getSharingDir, loadPeers, savePeers } from './store.js'
import { loadPricing } from '../models.js'
import { buildMenubarPayloadForRange } from '../usage-aggregator.js'
import { periodInfoFromQuery } from '../cli-date.js'

function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address
    }
  }
  return null
}

const IDLE_TIMEOUT_MS = 10 * 60_000

// Run the secure share server. On-demand by default: it stops after 10 minutes
// of no requests. `--always` keeps it up until Ctrl+C (the opt-in persistent
// mode). `--pair` opens a one-time pairing window and prints the PIN + command.
export async function runShareServer(opts: { port: number; host: string; pair: boolean; always: boolean }): Promise<void> {
  await loadPricing()
  const dir = getSharingDir()
  const identity = await loadOrCreateIdentity(dir)
  const peers = new PeerStore(await loadPeers(dir))

  const getUsage = async (q: UsageQuery): Promise<unknown> => {
    const periodInfo = periodInfoFromQuery(q, 'month')
    return sanitizeForSharing(await buildMenubarPayloadForRange(periodInfo, { provider: 'all', optimize: false }))
  }

  const server = new ShareServer({
    identity,
    peers,
    getUsage,
    sync: async (id, token, body) => {
      const { serveSync } = await import('./sync.js')
      return serveSync(dir, id, token, body, async (keys,quick) => (await import('./sync-source.js')).collect(keys,false,quick))
    },
    onPaired: () => {
      void savePeers(peers.list(), dir)
    },
    approve: async (req) => {
      process.stdout.write(`\n  "${req.name}" wants your usage.\n`)
      process.stdout.write(`  Confirm this code matches on that device:  ${req.code}\n`)
      const ok = await promptYesNo('  Approve?', 60_000)
      process.stdout.write(ok ? `  Approved "${req.name}".\n\n` : `  Declined "${req.name}".\n\n`)
      return ok
    },
  })

  const port = await server.listen(opts.port, opts.host)
  const ip = lanAddress() ?? '127.0.0.1'
  const ad = isLoopbackHost(opts.host) ? null : advertise({ name: identity.name, port, fingerprint: identity.fingerprint })

  const shutdown = async (): Promise<void> => {
    await ad?.stop().catch(() => {})
    await server.close().catch(() => {})
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())

  const isDefault = opts.host === DEFAULT_SHARE_HOST
  const bound = formatHostPort(opts.host, port)
  if (isDefault) {
    process.stdout.write(`\n  Sharing "${identity.name}" - discoverable on your network.\n`)
    process.stdout.write(`  On your other Mac, run:  codeburn devices add\n`)
  } else {
    process.stdout.write(`\n  Sharing "${identity.name}" on ${bound}\n`)
    process.stdout.write(`  To pair a device, run:  codeburn devices add ${bound}\n`)
  }
  if (opts.pair) {
    const pin = server.openPairing(120_000)
    process.stdout.write(`\n  Manual fallback (if discovery is blocked):\n`)
    process.stdout.write(`    codeburn devices add ${isDefault ? `${ip}:${port}` : bound} --pin ${pin}\n`)
  }
  process.stdout.write(`\n  ${peers.list().length} paired device(s). Press Ctrl+C to stop.\n\n`)

  if (opts.always) {
    // A headless source may have no desktop app to refresh monthly reports.
    let scanning = false
    const refresh = async () => {
      if (scanning) return
      scanning = true
      try {
        await (await import('./background.js')).maintain(dir)
      } catch {
        process.stderr.write('CodeBurn: unable to refresh shared monthly reports. Retrying in one hour.\n')
      } finally {
        scanning = false
      }
    }
    setTimeout(refresh, 45000).unref()
    setInterval(refresh, 3600000).unref()
  } else {
    let last = Date.now()
    server.server.on('request', () => {
      last = Date.now()
    })
    const timer = setInterval(() => {
      if (Date.now() - last > IDLE_TIMEOUT_MS) {
        process.stdout.write('\n  Idle, stopping share. Run `codeburn share` again when you need it.\n')
        process.exit(0)
      }
    }, 30_000)
    timer.unref()
  }

  await new Promise<never>(() => {
    /* run until interrupted */
  })
}
