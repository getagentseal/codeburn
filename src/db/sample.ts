// The check of the answers, on in every test build: what the database answered is worked out from the logs too, after the reply, and held
// against it. Another process does that, one at a time and only while nobody waits for an answer, so the server gives nothing for it but
// the text of the answer, and only until that process has it.
import { fork, type ChildProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { constants, setPriority } from 'node:os'
import type { Command } from 'commander'
import pkg from '../../package.json' with { type: 'json' }
import { getDateRange } from '../cli-date.js'
import { readConfig, readPlans } from '../config.js'
import { getCurrency } from '../currency.js'
import { activePlansFromMap, computePeriodFromResetDay } from '../plan-usage.js'
import { fileDaySpan, localDateKey, readServeOption, runCaptured } from '../serve.js'
import { parseContributionPart } from '../session-contributions.js'
import { configureSqliteUsage } from './cli.js'
import { openReadDatabase } from './connection.js'
import { count, flushCounts, noteDifference, type Difference } from './counts.js'
import { LIGHT } from './full-pass.js'
import { fullPassRuns, logsServerRuns } from './heavy.js'
import { changedInputs, sha, storedInputs, type Inputs } from './inputs.js'
import { KEPT_BY_WRITER } from './kept.js'
import { dayKey } from './reader/range.js'
import { snapshotKey } from './refresh.js'
import { scanInputs } from './watch.js'

/** CODEBURN_DB_CHECK stands in for the build, for tests. */
export function checksAnswers(): boolean {
  const said = process.env['CODEBURN_DB_CHECK']
  return said === 'on' || said !== 'off' && /-rc\.\d+$/.test(pkg.version)
}

/** What an answer was made from. */
export type Made = {
  generation: string
  /** The marks of the settings and prices, of the settings file and of the day. */
  ready: string
  config: string
  day: string
  rate: number
  /** Undefined for all of them. */
  tools?: readonly string[]
  /** Undefined for the plans, which have a range each. */
  range?: { from: number; to: number }
}
export type Answer = { args: string[]; output: string; asOf: string; made: Made }
type Verdict = { found: 'equal' | 'logs' | 'kept' | 'other' } | { found: 'different'; where: string; logs: string; database: string }

export const CHECK = 'check-answer'
const QUIET_MS = 1000
/** The check takes gigabytes, so it comes after a full pass and after the server of the logs, and stops for them. */
const comesLater = () => fullPassRuns() || logsServerRuns()
const LONGEST_MS = 5 * 60_000
const WAITING = 20
/** Not checked again for a while. */
const SELDOM = ['status', 'sessions', 'spend', 'compare-periods']
const SELDOM_MS = 15 * 60_000

/** For a server. `busy`: whether somebody waits for an answer. */
export function answerChecks(busy: () => boolean) {
  const waiting: Answer[] = []
  const lately = new Map<string, { at: number; times: number }>()
  let child: ChildProcess | undefined
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  function later(ms = QUIET_MS) {
    clearTimeout(timer)
    timer = undefined
    if (!stopped && !child && waiting.length) timer = setTimeout(next, ms).unref()
  }
  function next() {
    if (busy() || comesLater()) return later()
    const answer = waiting.shift()!
    const { args, output, asOf, made } = answer
    const began = Date.now()
    let verdict: Verdict | undefined
    let limit: NodeJS.Timeout | undefined
    let look: NodeJS.Timeout | undefined
    let putBack = false
    const done = () => {
      clearTimeout(limit)
      clearInterval(look)
      if (!child) return
      child = undefined
      if (putBack && !verdict) {
        waiting.unshift(answer)
        return later()
      }
      if (verdict?.found === 'equal' || verdict?.found === 'different') {
        count('check.compared')
        if (verdict.found === 'different') noteDifference({ at: new Date().toISOString(), args, where: verdict.where, logs: verdict.logs, database: verdict.database })
      } else count(`check.${verdict?.found ?? 'other'}`)
      flushCounts()
      // At most half of the time goes into this.
      later(Math.max(QUIET_MS, Date.now() - began))
    }
    try {
      const own = child = fork(process.argv[1]!, ['db', CHECK], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: [...process.execArgv, ...LIGHT],
        env: { ...process.env, CODEBURN_DB_BACKGROUND: '0', CODEBURN_SERVE_PROGRESSIVE: undefined, MallocSpaceEfficient: '1' },
      })
      try { setPriority(own.pid!, constants.priority.PRIORITY_LOW) } catch { /* It runs like any other. */ }
      own.on('message', message => { verdict = message as Verdict })
      own.once('error', done)
      own.once('close', done)
      own.unref()
      own.channel?.unref()
      limit = setTimeout(() => own.kill('SIGKILL'), LONGEST_MS).unref()
      look = setInterval(() => {
        if (!comesLater()) return
        putBack = true
        own.kill('SIGKILL')
      }, QUIET_MS).unref()
      own.send({ args, output, asOf, made } satisfies Answer, () => {})
    } catch {
      child ??= {} as ChildProcess
      done()
    }
  }
  return {
    add(answer: Answer) {
      // The page of a session is mostly read from its log, and would be read again for it.
      if (answer.args.includes('--why')) return
      // The Overview is asked again every half minute by whoever shows it, and the logs of all time take seconds to say who worked on what.
      if (SELDOM.includes(answer.args[0]!)) {
        const part = parseContributionPart(readServeOption(answer.args, '--part') ?? '')
        const question = answer.args.filter((_, i) => !part || answer.args[i - 1] !== '--part').join('\0')
        const last = lately.get(question)
        // Of a report in parts one part, each time the next one.
        if (last && Date.now() - last.at < SELDOM_MS || part && part.index !== (last?.times ?? 0) % part.count) return
        lately.set(question, { at: Date.now(), times: (last?.times ?? 0) + 1 })
      }
      waiting.push(answer)
      if (waiting.length > WAITING) {
        waiting.shift()
        count('check.other')
      }
      later()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      const left = waiting.splice(0).length + (child ? 1 : 0)
      if (left) count('check.other', left)
      const own = child
      child = undefined
      own?.kill('SIGKILL')
    },
  }
}

/** `db check-answer`: checks the one answer it is given and ends. */
export async function checkOneAnswer(build: () => Command): Promise<void> {
  if (!process.send) throw new Error(`Only a server starts db ${CHECK}`)
  process.once('disconnect', () => process.exit(1))
  const answer = await new Promise<Answer>(resolve => process.once('message', message => resolve(message as Answer)))
  const verdict = await check(build, answer).catch((): Verdict => ({ found: 'other' }))
  process.send(verdict, () => process.exit(0))
}

type Asked = { tools?: readonly string[]; from: number; to: number }

async function askedFor({ tools, range }: Made): Promise<Asked> {
  if (range) return { tools, ...range }
  const now = new Date()
  const starts = activePlansFromMap(await readPlans()).map(plan => computePeriodFromResetDay(plan.resetDay, now).periodStart)
  return { from: Math.min(...[getDateRange('month').range.start, ...starts].map(Number)), to: now.getTime() }
}

async function check(build: () => Command, { args, output, asOf, made }: Answer): Promise<Verdict> {
  const config = await configureSqliteUsage()
  const asked = await askedFor(made)
  let before: Inputs
  let since: number | undefined
  const db = openReadDatabase()
  try {
    db.exec('BEGIN')
    const state = (key: string) => db.prepare('SELECT value FROM state WHERE key = ?').get(key)?.['value']
    if (sha(config) !== made.config || snapshotKey(db) !== made.ready || localDateKey() !== made.day ||
        state('snapshot:ready') !== made.ready || state('input-fact:config') !== made.config || state('snapshot:day') !== made.day) return { found: 'other' }
    // The logs no longer say what such a session used.
    const asks = asked.tools ? JSON.stringify(asked.tools) : null
    if (db.prepare(`SELECT 1 FROM sessions s JOIN providers p ON p.id = s.provider_id WHERE s.retained_since IS NOT NULL AND ${KEPT_BY_WRITER}
      AND (? IS NULL OR p.name IN (SELECT value FROM json_each(?))) AND EXISTS (SELECT 1 FROM calls c WHERE c.session_id = s.id AND c.day BETWEEN ? AND ?) LIMIT 1`)
      .get(asks, asks, dayKey(new Date(asked.from)), dayKey(new Date(asked.to)))) return { found: 'kept' }
    before = storedInputs(db)
    // Another update came after the answer. What it took in was then a change for the answer.
    if (state('snapshot:generation') !== made.generation) since = Date.parse(asOf)
  } finally { db.close() }
  // The database knows the stamps the logs had when it read them, which was before it answered.
  const changed = async () => anyChanged(before, await scanInputs(), asked, since)
  if (await changed()) return { found: 'logs' }
  const { code, output: right } = await runCaptured(build, args, () => {})
  if (await changed()) return { found: 'logs' }
  if (JSON.stringify(await readConfig()) !== config || localDateKey() !== made.day || getCurrency().rate !== made.rate) return { found: 'other' }
  if (code !== 0) return { found: 'different', where: '$', logs: `an error (${code})`, database: 'an answer' }
  const difference = right === output ? undefined : firstDifference(lasting(right), lasting(output))
  return difference ? { found: 'different', ...difference } : { found: 'equal' }
}

/** An answer without what tells the moment it was made: its time, and the sessions at work just then. */
export function lasting(output: string): unknown {
  const answer = JSON.parse(output)
  if (answer && typeof answer === 'object' && 'generated' in answer) {
    delete answer.generated
    delete answer.liveSessions
  }
  return answer
}

/** Whether a log that can hold something of the asked days is not as it was. One that is new or gone may be from any day. */
export function anyChanged(before: Inputs, now: Inputs, { tools, from, to }: Asked, since?: number): boolean {
  const asks = (tool: string) => !tools || tools.includes(tool)
  const reaches = (path: string) => {
    const info = statSync(path, { throwIfNoEntry: false })
    if (!info) return true
    const { startMs, endMs } = fileDaySpan(info)
    return startMs <= to && endMs >= from
  }
  for (const [tool, change] of changedInputs(before, now)) {
    if (asks(tool) && (change.about || change.added.length || change.gone.length || change.changed.some(reaches))) return true
  }
  if (since !== undefined) for (const [tool, { files }] of now) if (asks(tool)) for (const path of files.keys()) {
    const info = statSync(path, { throwIfNoEntry: false })
    if (!info || Math.max(info.mtimeMs, info.ctimeMs) >= since && reaches(path)) return true
  }
  return false
}

const short = (value: unknown) => (JSON.stringify(value) ?? 'nothing').slice(0, 80)

/** Text and whole numbers are equal, other numbers up to a billionth of their size: the two ways add money in another order. */
export function firstDifference(logs: unknown, database: unknown, where = '$'): Pick<Difference, 'where' | 'logs' | 'database'> | undefined {
  if (logs === database) return undefined
  const differ = { where, logs: short(logs), database: short(database) }
  if (typeof logs === 'number' && typeof database === 'number') {
    const off = Math.abs(logs - database)
    return !(Number.isInteger(logs) && Number.isInteger(database)) && (off <= 1e-9 * Math.max(Math.abs(logs), Math.abs(database)) || off <= 1e-12) ? undefined : differ
  }
  if (!logs || !database || typeof logs !== 'object' || typeof database !== 'object' || Array.isArray(logs) !== Array.isArray(database)) return differ
  const [keys, others] = [Object.keys(logs), Object.keys(database)]
  if (keys.join('\0') !== others.join('\0')) return { where, logs: Array.isArray(logs) ? `${keys.length} rows` : `the fields ${keys}`.slice(0, 80), database: Array.isArray(database) ? `${others.length} rows` : `the fields ${others}`.slice(0, 80) }
  for (const key of keys) {
    const found = firstDifference((logs as Record<string, unknown>)[key], (database as Record<string, unknown>)[key], Array.isArray(logs) ? `${where}[${key}]` : `${where}.${key}`)
    if (found) return found
  }
  return undefined
}
