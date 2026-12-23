import { randomBytes } from 'crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { isAbsolute, join } from 'path'

import { getCodeburnCacheDir } from './cache-dir.js'
import { toDateString } from './daily-cache.js'
import { readRepository, sweepTemporary, TimeUp, type RepoWork } from './lines-git.js'
import { emitScanProgress, makeProjectFilter } from './parser.js'
import { inferSessionProvider } from './session-output.js'
import { readersOf } from './tools.js'
import type { DateRange } from './types.js'
import { computeYield, isPartialClone, judgeKnownCommits, listGit, mainTips, YIELD_EVIDENCE, type Carrier, type SessionYield, type YieldEvidence } from './yield.js'

/** All repositories together get this long after the commits are found; the ones not reached are left out and named as such. */
const READING_MS = 4 * 60_000
const MONTHS = 12
/** The session's own commit call made it, or it was only made while the session ran. */
const MADE_HERE: readonly YieldEvidence[] = ['recorded', 'confirmed', 'commit-call'], BY_TIME: readonly YieldEvidence[] = ['time-window', 'family']

export const LINES_LEFT_OUT = ['others', 'dropped', 'no-main', 'partial-clone', 'gone', 'unreadable', 'unclear', 'time'] as const
export type LinesLeftOut = typeof LINES_LEFT_OUT[number]

type Count = { commits: number; added: number }
export type LinesMonth = Count & {
  month: string
  /** Lines of this month still on main at each of the report's `points`. */
  present: number[]
}
export type LinesReport = {
  period: { start: string; end: string }
  /** The days the state of main was read for: the end of each month, then today. */
  points: string[]
  months: LinesMonth[]
  added: number
  present: number
  commits: number
  repositories: number
  byEvidence: Record<YieldEvidence, Count>
  notOnMain: Count
  leftOut: {
    /** Lines of counted commits in lock, copied-in, generated and very large files. */
    lines: number
    commits: Record<LinesLeftOut, number>
    /** Sessions, each with its helpers, that changed files but whose commits, if any, can't be named. */
    sessions: number
  }
}

type Known = { sha: string; repo: string; at: number; route: YieldEvidence; provider: string; project: string; projectPath: string; session: string }
type Entry = Known & { inMain: boolean; carrier?: Carrier }

/** Twelve calendar months, the current one included. */
export function linesRange(now = new Date()): DateRange {
  return { start: new Date(now.getFullYear(), now.getMonth() - MONTHS + 1, 1), end: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999) }
}

export async function computeLines(range: DateRange, provider = 'all', include: string[] = [], exclude: string[] = [], now = new Date(), readingMs = READING_MS): Promise<LinesReport> {
  const all: Entry[] = []
  const verdicts = new Map<string, SessionYield[]>()
  const summary = await computeYield(range, provider, include, exclude, ({ commit, route, repo, session, projectPath }) => all.push({
    sha: commit.sha, repo, at: commit.timestamp.getTime(), route, provider: inferSessionProvider(session), project: session.project, projectPath, session: session.sessionId,
    inMain: commit.inMain, ...(commit.carrier ? { carrier: commit.carrier } : {}),
  }), (family, verdict) => verdicts.set(family, [...(verdicts.get(family) ?? []), verdict]))

  const current = new Set(all.map(entry => entry.sha))
  const unread: Array<{ reason: LinesLeftOut; shas: string[] }> = []
  // Tools delete old sessions; what an earlier run found for them still holds.
  const seen = new Set(summary.details.map(detail => detail.sessionId))
  const saved = readCredits()
  const inRange = (credit: Known) => credit.at >= range.start.getTime() && credit.at <= range.end.getTime()
  const readers = provider === 'all' ? null : readersOf(provider)
  const wanted = makeProjectFilter(include, exclude)
  const older = saved.filter(credit => inRange(credit) && !seen.has(credit.session) && !current.has(credit.sha) && (!readers || readers.includes(credit.provider)) && wanted(credit))
  for (const [repo, credits] of groupBy(older, credit => credit.repo)) {
    let judged: ReturnType<typeof judgeKnownCommits> = []
    if (existsSync(repo)) try { judged = judgeKnownCommits(repo, credits.map(credit => credit.sha)) } catch { /* not found is gone */ }
    const infos = new Map(judged.map(info => [info.sha, info]))
    for (const credit of credits) {
      const info = infos.get(credit.sha)
      if (info) all.push({ ...credit, inMain: info.inMain, ...(info.carrier ? { carrier: info.carrier } : {}) })
      else unread.push({ reason: 'gone', shas: [credit.sha] })
    }
  }
  // A folder that is away for a while (a drive, a permission) takes nothing back.
  const away = new Map<string, boolean>()
  const isAway = (repo: string) => {
    if (!away.has(repo)) away.set(repo, tipsOf(repo).length === 0)
    return away.get(repo)!
  }
  writeCredits([...saved.filter(credit => !current.has(credit.sha) && (!(seen.has(credit.session) && inRange(credit)) || isAway(credit.repo))), ...all.filter(entry => current.has(entry.sha))], now)

  const left = Object.fromEntries(LINES_LEFT_OUT.map(reason => [reason, 0])) as Record<LinesLeftOut, number>
  const first = range.start
  const months = Array.from({ length: Math.max(1, (now.getFullYear() - first.getFullYear()) * 12 + now.getMonth() - first.getMonth() + 1) }, (_, i) => new Date(first.getFullYear(), first.getMonth() + i, 1))
  const ends = months.map((month, i) => i === months.length - 1 ? now.getTime() : new Date(month.getFullYear(), month.getMonth() + 1, 1).getTime() - 1)
  const report: LinesReport = {
    period: { start: range.start.toISOString(), end: range.end.toISOString() },
    points: ends.map(end => toDateString(new Date(end))),
    months: months.map(month => ({ month: toDateString(month).slice(0, 7), commits: 0, added: 0, present: ends.map(() => 0) })),
    added: 0, present: 0, commits: 0, repositories: 0,
    byEvidence: Object.fromEntries(YIELD_EVIDENCE.map(route => [route, { commits: 0, added: 0 }])) as Record<YieldEvidence, Count>,
    notOnMain: { commits: 0, added: 0 },
    leftOut: { lines: 0, commits: left, sessions: [...verdicts.values()].filter(isUnnamed).length },
  }

  const others = byOthers(all)
  unread.push({ reason: 'others', shas: [...others].map(entry => entry.sha) })
  const repos: Array<{ repo: string; entries: Entry[]; tips: Array<{ sha: string; at: number }> }> = []
  for (const [repo, entries] of groupBy(all.filter(entry => !others.has(entry)), entry => entry.repo)) {
    try {
      const tips = isPartialClone(repo) ? null : mainTips(repo)
      if (tips?.length) {
        // `yield` looks no further than 30 days past the period and not at branches that were deleted.
        // Those it did find are where a branch on top of them begins.
        const off = entries.filter(entry => !entry.inMain || entry.carrier)
        const judged = new Map(off.some(entry => !entry.inMain) ? judgeKnownCommits(repo, off.map(entry => entry.sha)).map(info => [info.sha, info]) : [])
        repos.push({ repo, tips, entries: entries.map(entry => {
          const info = judged.get(entry.sha)
          return !entry.inMain && info?.inMain ? { ...entry, inMain: true, ...(info.carrier ? { carrier: info.carrier } : {}) } : entry
        }) })
      } else unread.push({ reason: tips ? 'no-main' : 'partial-clone', shas: entries.map(entry => entry.sha) })
    } catch {
      unread.push({ reason: 'unreadable', shas: entries.map(entry => entry.sha) })
    }
  }
  // Clones share commits. Each counts once: where it is on main, and there where main moved last.
  repos.sort((a, b) => b.tips[0]!.at - a.tips[0]!.at)
  const found = new Map<string, Entry>()
  for (const { entries } of repos) for (const entry of entries) if (!found.has(entry.sha) || (entry.inMain && !found.get(entry.sha)!.inMain)) found.set(entry.sha, entry)
  for (const { reason, shas } of unread) left[reason] += new Set(shas.filter(sha => !found.has(sha))).size

  sweepTemporary()
  const deadline = Date.now() + readingMs
  const total = repos.length * ends.length
  // One change counted once: the same work in a second copy of the project, or on a branch and on main.
  const homes = new Map<string, string>()
  const loose: RepoWork[] = []
  for (const [index, { repo, tips, ...rest }] of repos.entries()) {
    const entries = rest.entries.filter(entry => found.get(entry.sha) === entry)
    let points = 0
    const tick = () => emitScanProgress({ kind: 'tick', provider: 'lines', done: Math.min(total, index * ends.length + points++), total })
    tick()
    try {
      const { onMain, waiting, dropped } = split(repo, entries)
      const answer = await readRepository(repo, tips, onMain, waiting.map(entry => entry.sha), ends, deadline, tick)
      left.dropped += dropped
      left.unclear += answer.unclear
      report.leftOut.lines += answer.leftOut
      loose.push(...answer.loose)
      let counted = 0
      for (const work of answer.works) {
        const entry = found.get(work.sha)!
        const copy = `${entry.at} ${work.key}`
        if (work.added === 0 || (homes.get(copy) ?? repo) !== repo) continue
        homes.set(copy, repo)
        homes.set(work.key, repo)
        const at = new Date(entry.at)
        const month = report.months[Math.min(months.length - 1, Math.max(0, (at.getFullYear() - first.getFullYear()) * 12 + at.getMonth() - first.getMonth()))]!
        for (const count of [report, month, report.byEvidence[entry.route]]) {
          count.commits++
          count.added += work.added
        }
        for (const [point, lines] of work.present.entries()) month.present[point]! += lines
        report.present += work.present.at(-1)!
        counted++
      }
      if (counted > 0) report.repositories++
    } catch (error) {
      left[error instanceof TimeUp ? 'time' : 'unreadable'] += entries.length
    }
  }
  for (const { key, added } of loose) {
    if (added === 0 || homes.has(key)) continue
    homes.set(key, '')
    report.notOnMain.commits++
    report.notOnMain.added += added
  }
  return report
}

const LEFT_OUT_WORDS: Record<LinesLeftOut, string> = {
  'others': 'that someone else made while a session ran',
  'dropped': 'that no branch has any more and that were not found on main',
  'no-main': 'in repositories with no main branch',
  'partial-clone': 'in partial clones, which do not hold every file',
  'gone': 'whose repository or commit is no longer there',
  'unreadable': 'in repositories git could not read',
  'unclear': 'whose own change is not in the clone',
  'time': 'in repositories there was no time left for',
}

export function formatLines(report: LinesReport): string {
  const count = (n: number) => n.toLocaleString('en-US')
  const many = (n: number, thing: string) => `${count(n)} ${thing}${n === 1 ? '' : 's'}`
  const share = (part: number, whole: number) => whole > 0 ? `${Math.floor(part / whole * 100)}%` : ''
  const row = (month: string, commits: string, added: string, present: string, percent: string) => `${month.padEnd(9)}${commits.padStart(9)}${added.padStart(16)}${present.padStart(16)}${percent.padStart(6)}`
  const timed = report.byEvidence['time-window'].added
  const { lines, commits, sessions } = report.leftOut
  const left = [
    ...report.notOnMain.commits > 0 ? [`${many(report.notOnMain.commits, 'commit')} not on main yet, with ${many(report.notOnMain.added, 'line')}`] : [],
    ...LINES_LEFT_OUT.flatMap(reason => commits[reason] > 0 ? [`${many(commits[reason], 'commit')} ${LEFT_OUT_WORDS[reason]}`] : []),
    ...lines > 0 ? [`${many(lines, 'line')} in lock, copied-in, generated and very large files`] : [],
    ...sessions > 0 ? [`${many(sessions, 'session')} that changed files but whose commits can't be named`] : [],
  ]
  return [
    '',
    ...report.commits === 0 ? ['No commit of a session was found on main in this time.'] : [
      row('Written', 'Commits', 'Lines', 'Still on main', ''),
      ...report.months.filter(month => month.commits > 0).map(month => row(month.month, count(month.commits), count(month.added), count(month.present.at(-1)!), share(month.present.at(-1)!, month.added))),
      row('Total', count(report.commits), count(report.added), count(report.present), share(report.present, report.added)),
      '',
      `From ${report.repositories === 1 ? '1 repository' : `${count(report.repositories)} repositories`}. A line counts until it is changed, moved to another file or removed; indentation does not count.`,
      ...timed / report.added >= 0.01 ? [`${share(timed, report.added)} of the lines are from commits matched only by the time a session ran.`] : [],
    ],
    ...left.length > 0 ? ['', 'Not counted:', ...left.map(text => `  ${text}`)] : [],
    '',
  ].join('\n')
}

/**
 * Those tied to a session by nothing but the time and written by someone else.
 * Whose computer this is: the name and email git has here, and those of the
 * commits that sessions are known to have made themselves.
 */
function byOthers(all: readonly Entry[]): Set<Entry> {
  const people = new Map<Entry, { email: string; name: string }>()
  const emails = new Set<string>(), names = new Set<string>()
  for (const [repo, entries] of groupBy(all, entry => entry.repo)) {
    try {
      for (const [key, known] of [['user.email', emails], ['user.name', names]] as const) known.add(listGit(['config', '--default', '', '--get', key], repo).toLowerCase())
      const authors = new Map(listGit(['log', '--no-walk=unsorted', '--stdin', '--format=%H%x1f%ae%x1f%an%x1f%ce'], repo, entries.map(entry => `${entry.sha}\n`).join('')).split('\n').map(line => {
        const [sha = '', ...person] = line.toLowerCase().split('\x1f')
        return [sha, person] as const
      }))
      for (const entry of entries) {
        const [email = '', name = '', committer] = authors.get(entry.sha) ?? []
        people.set(entry, { email, name })
        if (MADE_HERE.includes(entry.route) && committer === email) {
          emails.add(email)
          names.add(name)
        }
      }
    } catch { /* counted as what stops its lines from being read */ }
  }
  for (const known of [emails, names]) known.delete('')
  if (emails.size + names.size === 0) return new Set()
  return new Set([...people].filter(([entry, { email, name }]) => BY_TIME.includes(entry.route) && !emails.has(email) && !names.has(name)).map(([entry]) => entry))
}

/** A commit that is not on main waits for it while a branch still has it. One only the reflog has was dropped, or replaced: an amend and a rebase keep the time it was written. */
function split(repo: string, entries: readonly Entry[]): { onMain: Entry[]; waiting: Entry[]; dropped: number } {
  const onMain = entries.filter(entry => entry.inMain)
  const off = entries.filter(entry => !entry.inMain)
  if (off.length === 0) return { onMain, waiting: [], dropped: 0 }
  const lost = new Set(listGit(['rev-list', '--stdin', '--not', '--exclude=refs/stash', '--all'], repo, off.map(entry => `${entry.sha}\n`).join('')).split('\n'))
  const written = new Set([...onMain.map(entry => entry.at), ...lost.size > 0 ? listGit(['log', '--exclude=refs/stash', '--all', '--format=%at'], repo).split('\n').map(at => Number(at) * 1000) : []])
  return { onMain, waiting: off.filter(entry => !lost.has(entry.sha)), dropped: new Set(off.filter(entry => lost.has(entry.sha) && !written.has(entry.at)).map(entry => entry.at)).size }
}

function tipsOf(repo: string): ReturnType<typeof mainTips> {
  try {
    return existsSync(repo) ? mainTips(repo) : []
  } catch {
    return []
  }
}

/** Whether a session and its helpers changed files and none of them has a known commit. */
function isUnnamed(family: readonly SessionYield[]): boolean {
  return !family.some(({ evidence }) => evidence) && family.some(({ category, reason }) => category === 'untracked'
    ? reason !== 'no-edits' && reason !== 'outside-git' && reason !== 'not-committed'
    // Its branch was found on main as a whole, none of its commits.
    : category === 'productive' || category === 'reverted')
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const group = groups.get(key(item))
    if (group) group.push(item)
    else groups.set(key(item), [item])
  }
  return groups
}

// --- The commits earlier runs found, for sessions their tool has deleted since ---

const CREDITS_VERSION = 1
const MAX_CREDITS = 50_000
const MAX_CREDITS_BYTES = 64 * 1024 * 1024
const KEPT_FOR_MS = 800 * 24 * 60 * 60 * 1000
const creditsPath = () => join(getCodeburnCacheDir(), `line-credits.v${CREDITS_VERSION}.json`)

function readCredits(): Known[] {
  try {
    const stats = lstatSync(creditsPath())
    if (!stats.isFile() || stats.size > MAX_CREDITS_BYTES) return []
    const credits = JSON.parse(readFileSync(creditsPath(), 'utf-8')) as unknown
    return Array.isArray(credits) ? credits.filter((credit: Known) => !!credit && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(credit.sha) && Number.isFinite(credit.at)
      && [credit.repo, credit.provider, credit.project, credit.projectPath, credit.session].every(value => typeof value === 'string')
      && isAbsolute(credit.repo) && YIELD_EVIDENCE.includes(credit.route)) : []
  } catch {
    return []
  }
}

function writeCredits(credits: readonly Known[], now: Date): void {
  const rows = credits.filter(credit => credit.at > now.getTime() - KEPT_FOR_MS).sort((a, b) => b.at - a.at).slice(0, MAX_CREDITS)
    .map(({ sha, repo, at, route, provider, project, projectPath, session }): Known => ({ sha, repo, at, route, provider, project, projectPath, session }))
  const tmp = `${creditsPath()}.${randomBytes(6).toString('hex')}.tmp`
  try {
    mkdirSync(getCodeburnCacheDir(), { recursive: true, mode: 0o700 })
    writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600 })
    renameSync(tmp, creditsPath())
  } catch {
    // Not saved means only that a later run knows less.
    rmSync(tmp, { force: true })
  }
}
