import { pipeline } from 'node:stream/promises'
import { parseArgs } from 'node:util'
import type { Writable } from 'node:stream'
import { getDateRange, parseDateRangeFlags, PERIODS } from '../cli-date.js'
import { readConfig } from '../config.js'
import { toDateString } from '../daily-cache.js'
import { applyPricingConfig, loadPricing } from '../models.js'
import { shadowSettings } from '../shadow/capture.js'
import { readShadowStatus } from '../shadow/stats.js'
import { isSqliteBusyError } from '../sqlite.js'
import { getAdapter } from './adapter.js'
import { buildArchive } from './build.js'
import { archivePath } from './database.js'
import { days, show, stats } from './queries.js'
import { shadowBoundary } from './shadow.js'
import { origin } from './origin.js'
import { removeArchive } from './remove.js'
import { daysWithImported, importSaved, toolStats } from './imports.js'
import { verify } from './verify.js'

function* jsonArray(lines: Iterable<unknown>) {
  let prefix = '['
  for (const line of lines) {
    yield prefix
    yield JSON.stringify(line)
    prefix = ','
  }
  yield prefix === '[' ? '[]\n' : ']\n'
}

export async function run(command: string, args: string[], output: Writable = process.stdout) {
  const flags: Record<string, string[]> = {
    build: ['provider', 'max-seconds'],
    stats: [],
    days: ['provider', 'period', 'from', 'to', 'include-imported'],
    show: ['provider', 'session', 'turn'],
    verify: [],
    shadow: [],
    origin: ['provider'],
    remove: [],
  }
  if (!Object.hasOwn(flags, command)) throw new Error('Expected build, stats, days, show, verify, origin or remove')
  const options = Object.fromEntries([...flags[command], 'format'].map(key =>
    [key, { type: key === 'include-imported' ? 'boolean' as const : 'string' as const }]))
  const values = parseArgs({ args, options }).values as Record<string, string | undefined> & { 'include-imported'?: boolean }
  if (values.format !== undefined && values.format !== 'json') throw new Error('Expected --format json')
  const adapter = values.provider === undefined ? undefined : getAdapter(values.provider)
  if (process.env.CODEBURN_TZ) {
    Intl.DateTimeFormat(undefined, { timeZone: process.env.CODEBURN_TZ })
    process.env.TZ = process.env.CODEBURN_TZ
  }
  if (command === 'build' || command === 'verify') {
    const config = await readConfig()
    await loadPricing({ localOnly: true })
    applyPricingConfig(config)
  }

  const db = archivePath()
  switch (command) {
    case 'build': {
      if (!adapter) throw new Error('Expected --provider')
      const seconds = values['max-seconds'] === undefined ? undefined : Number(values['max-seconds'])
      if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 0)) {
        throw new Error('Expected a non-negative --max-seconds')
      }
      const result = await buildArchive(seconds, adapter)
      if ('setAside' in result && result.setAside) {
        process.stderr.write(`codeburn archive: moved a broken archive (${result.setAside.reason}) to ${result.setAside.keptAs} beside it and built again from the logs.\n`)
      }
      return { ...result, imported: importSaved(db) }
    }
    case 'days': {
      if (!adapter) throw new Error('Expected --provider')
      const { period, from, to } = values
      const query = values['include-imported'] ? daysWithImported : days
      if (period !== undefined && from === undefined && to === undefined) {
        const periods = PERIODS.filter(value => value !== 'lifetime')
        const valid = periods.find(value => value === period)
        if (!valid) throw new Error(`Invalid --period "${period}". Expected ${periods.join(', ')}`)
        const { start, end } = getDateRange(valid).range
        return query(db, toDateString(start), toDateString(end), adapter.provider)
      }
      if (period !== undefined || !from || !to) throw new Error('Expected --period or both --from and --to')
      parseDateRangeFlags(from, to)
      return query(db, from, to, adapter.provider)
    }
    case 'stats': return { ...stats(db), tools: toolStats(db) }
    case 'shadow': {
      const config = await readConfig()
      const { read, ...status } = readShadowStatus()
      const { enabled, readEnabled } = shadowSettings(config)
      const showRead = readEnabled || read.answered > 0 || Object.keys(read.fallbacksByReason).length > 0
      return { enabled, ...status, ...shadowBoundary(), ...(showRead ? { readEnabled, read } : {}) }
    }
    case 'remove': {
      const { enabled } = shadowSettings(await readConfig())
      // With the setting still on, the next serve helper rebuilds from the logs.
      return { ...removeArchive(), enabled }
    }
    case 'verify': return verify(db)
    case 'origin': return origin(db, adapter?.provider)
    case 'show': {
      if (!values.session) throw new Error('Expected --session')
      const turn = values.turn === undefined ? undefined : Number(values.turn)
      if (turn !== undefined && (!Number.isSafeInteger(turn) || turn < 1)) throw new Error('Expected a positive --turn')
      return pipeline(jsonArray(show(db, values.session, turn, adapter?.provider)), output, { end: false })
    }
  }
}

export async function main(args = process.argv.slice(3), output: Writable = process.stdout, errorOutput: Writable = process.stderr): Promise<number> {
  const command = args[0]
  try {
    const data = await run(command, args.slice(1), output)
    errorOutput.write('codeburn archive is experimental.\n')
    if (data !== undefined) output.write(JSON.stringify(data) + '\n')
    return 0
  } catch (error) {
    const message = command === 'build' && isSqliteBusyError(error)
      ? 'another archive build is running' : (error as Error).message
    errorOutput.write(`codeburn archive (experimental): ${message.replace(/[\r\n]+/g, ' ')}\n`)
    return 1
  }
}
