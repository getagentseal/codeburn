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
import { periodInfoFromQuery, UsageQueryError } from '../cli-date.js'
import { allProviderNames } from '../providers/index.js'

function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address
    }
  }
  return null
}

const IDLE_TIMEOUT_MS = 10 * 60_000

// A peer's provider filter. Peers can run builds that know different provider
// sets, so an unknown name is a bad request (an error row on that peer), never
// a crash of this long-running server.
export function sharedProviderFromQuery(q: UsageQuery): string {
  const provider = q.provider ?? 'all'
  if (provider === 'all' || allProviderNames().includes(provider)) return provider
  throw new UsageQueryError(`Unknown provider "${provider}".`)
}

// The sanitized usage a paired device pulls. Shared by the CLI share server and
// the dashboard's share, so both honor the same query.
export async function buildSharedUsage(q: UsageQuery, defaultPeriod: string): Promise<unknown> {
  const periodInfo = periodInfoFromQuery(q, defaultPeriod)
  const provider = sharedProviderFromQuery(q)
  const payload = sanitizeForSharing(await buildMenubarPayloadForRange(periodInfo, { provider, optimize: false }))
  // Echoed so a puller can tell a filtered answer from an older peer that
  // ignored the parameter and sent every provider.
  return provider === 'all' ? payload : { ...payload, providerFilter: provider }
}

// Run the secure share server. On-demand by default: it stops after 10 minutes
// of no requests. `--always` keeps it up until Ctrl+C (the opt-in persistent
// mode). `--pair` opens a one-time pairing window and prints the PIN + command.
export async function runShareServer(opts: { port: number; host: string; pair: boolean; always: boolean }): Promise<void> {
  await loadPricing()
  const dir = getSharingDir()
  const identity = await loadOrCreateIdentity(dir)
  const peers = new PeerStore(await loadPeers(dir))

  const getUsage = (q: UsageQuery): Promise<unknown> => buildSharedUsage(q, 'month')

  const server = new ShareServer({
    identity,
    peers,
    getUsage,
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

  if (!opts.always) {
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
