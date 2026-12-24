import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { DatabaseSync } from 'node:sqlite'
import type { Command } from 'commander'
import { readConfig } from '../config.js'
import { getCurrency, loadCurrency } from '../currency.js'
import { getPricingContentKey } from '../models.js'
import { allowed, runCaptured, scansTranscripts } from '../serve.js'
import { closeDbWriter } from './connection.js'
import { withUsageSnapshot } from './context.js'
import { snapshot, withReportDatabase } from './snapshot.js'

type Build = () => Command
const limit = 128 * 1024 * 1024
// Increment when report semantics change independently of the schema.
const reportVersion = 2

function publication(db: DatabaseSync) {
  const state = db.prepare('SELECT value FROM state WHERE key=?')
  const id = state.get('snapshot:generation')?.value ?? state.get('snapshot:asOf')?.value
  const ready = state.get('snapshot:ready')?.value
  if (typeof id !== 'string' || typeof ready !== 'string') throw new Error('No complete SQLite snapshot. Run db refresh.')
  return { id, ready }
}

export function reportKey(args: string[], db: DatabaseSync, config: string) {
  const now = new Date()
  const day = [now.getFullYear(), now.getMonth(), now.getDate(), now.getTimezoneOffset()]
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const { code, rate } = getCurrency()
  const parts = [reportVersion, publication(db), config, getPricingContentKey(), code, rate, zone, day, args]
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function assertReportArgs(args: string[]) {
  if (!allowed(args, true) || args.some((arg, i) =>
    arg === '--scope' ? args[i + 1] !== 'local' : arg.startsWith('--scope=') && arg !== '--scope=local') ||
    args[0] === 'yield' || scansTranscripts(args)) throw new Error('Unsupported SQLite report')
  if (args.some(arg => /^--to(=|$)/.test(arg)) && !args.some(arg => /^--from(=|$)/.test(arg))) {
    throw new Error('Provide --from and --to for a stable prepared range')
  }
}

/// These answers carry the time they were made, elapsed buckets and session activity. The key only pins the day.
function carriesClock(args: string[]) {
  let format: string | undefined
  args.forEach((arg, i) => {
    if (arg === '--format') format = args[i + 1]
    else if (arg.startsWith('--format=')) format = arg.slice('--format='.length)
  })
  return args[0] === 'status' ? format === 'menubar-json' : ['report', 'today', 'month'].includes(args[0]!) && format === 'json'
}

/** Each instance serves one serialized stream. It never writes, and remembers
 * its last answers within a fixed amount of memory. */
export function reportReader(build: Build, config: string) {
  const memory = new Map<string, { output: string; reader: string }>()
  let size = 0
  return async function read(args: string[], again = 2): Promise<{ output: string; cached: boolean; key: string; generation?: string; reader: string }> {
    assertReportArgs(args)
    if (JSON.stringify(await readConfig()) !== config) throw new Error('Configuration changed. Restart the reader.')
    await loadCurrency()
    const answer = await withReportDatabase(async db => {
      const key = reportKey(args, db, config)
      // Every slice must identify the same publication, prices, config and day.
      const generation = args.includes('--contributions') ? reportKey([], db, config) : undefined
      const hit = memory.get(key)
      if (hit) {
        memory.delete(key)
        memory.set(key, hit)
        return { ...hit, cached: true, key, generation }
      }
      const source = snapshot(db, true)
      const { code, output } = await withUsageSnapshot(source, () => runCaptured(build, args, () => {}))
      if (code !== 0 || !output.trim()) throw new Error('Report command failed')
      if (key !== reportKey(args, db, JSON.stringify(await readConfig()))) return undefined
      return { output, reader: source.fast?.outcome() ?? 'full', cached: false, key, generation }
    })
    // A report loads the price list when it runs. One that came since the last report, or midnight, needs it made once more.
    if (!answer) {
      if (!again) throw new Error('Report inputs changed')
      return read(args, again - 1)
    }
    const { output, cached, key, generation, reader } = answer
    if (!cached && !carriesClock(args) && output.length * 2 <= limit) {
      size += output.length * 2
      while (size > limit) {
        const oldest = memory.keys().next().value!
        size -= memory.get(oldest)!.output.length * 2
        memory.delete(oldest)
      }
      memory.set(key, { output, reader })
    }
    // Which reader made the output: 'fast', or 'full' with the reason when a fast reader failed.
    return { output, cached, key, ...(generation ? { generation } : {}), reader }
  }
}

/** One request per line and no overlapping commands: runCaptured temporarily owns stdout. */
export async function serveReports(build: Build, config: string) {
  const read = reportReader(build, config)
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const send = process.stdout.write.bind(process.stdout)
  try {
    for await (const line of input) {
      let id: string | number | null = null
      try {
        const request = JSON.parse(line)
        if (!request || !['string', 'number'].includes(typeof request.id) ||
            !Array.isArray(request.args) || !request.args.every((arg: unknown) => typeof arg === 'string')) {
          throw new Error('Invalid request')
        }
        id = request.id
        const result = await read(request.args)
        send(JSON.stringify({ id, ok: true, ...result }) + '\n')
      } catch (error) {
        send(JSON.stringify({ id, ok: false, error: error instanceof Error ? error.message : 'Report failed' }) + '\n')
      }
    }
  } finally {
    input.close()
    closeDbWriter()
  }
}
