import { randomBytes } from 'crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { isAbsolute, join } from 'path'

import { getCodeburnCacheDir } from './cache-dir.js'
import { toDateString } from './daily-cache.js'
import { copyOf, sweepTemporary, TimeUp, type Copy } from './lines-git.js'
import { groupBy, whoseLines, type Work } from './lines-whose.js'
import { emitScanProgress, makeProjectFilter } from './parser.js'
import { inferSessionProvider } from './session-output.js'
import { readersOf } from './tools.js'
import type { DateRange, SessionSummary } from './types.js'
import { computeYield, isPartialClone, listGit, YIELD_EVIDENCE, type SessionYield, type YieldEvidence } from './yield.js'

/** All repositories together get this long after the commits are found; the ones not reached are left out and named as such. */
const READING_MS = 4 * 60_000
const MONTHS = 12
/** The session's own record names the commit it made, so it counts whoever the author is. */
const RECORDED: readonly YieldEvidence[] = ['recorded', 'confirmed']

export const LINES_LEFT_OUT = ['others', 'mixed', 'no-lines', 'dropped', 'no-main', 'partial-clone', 'gone', 'unreadable', 'unclear', 'time'] as const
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
    /** Lines of counted commits in lock, copied-in, generated and very large files, and those that can't be told from what somebody else wrote. */
    lines: number
    commits: Record<LinesLeftOut, number>
    /** Sessions, each with its helpers, that changed files but whose commits, if any, can't be named. */
    sessions: number
  }
}

/** A commit a session is credited with. */
type Known = { sha: string; repo: string; at: number; route: YieldEvidence; provider: string; project: string; projectPath: string; session: string }
/** The copies of one project, the one whose main moved last first, and which commits of sessions they have. */
type Project = { copies: Copy[]; shas: Set<string> }

/** Twelve calendar months, the current one included. */
export function linesRange(now = new Date()): DateRange {
  return { start: new Date(now.getFullYear(), now.getMonth() - MONTHS + 1, 1), end: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999) }
}

export async function computeLines(range: DateRange, provider = 'all', include: string[] = [], exclude: string[] = [], now = new Date(), readingMs = READING_MS): Promise<LinesReport> {
  // A line belongs to the commit that had it first, and that can be older than the days asked for.
  // So the same commits are looked at whatever is asked, and only the answer is cut to those days.
  const year = linesRange(now)
  const whole = { start: new Date(Math.min(+range.start, +year.start)), end: new Date(Math.max(+range.end, +year.end)) }
  // What is dated after today has no month in the answer yet.
  const isAsked = (at: number) => at >= +range.start && at <= Math.min(+range.end, +year.end)
  const { entries, sessions, save } = await creditsOf(whole, range, provider, include, exclude)
  const known = new Map(strongest(entries, ({ sha }) => sha).map(entry => [entry.sha, entry]))

  const unread: Array<{ reason: LinesLeftOut; sha: string; at: number; version?: string }> = []
  const leave = (reason: LinesLeftOut, shas: Iterable<string>) => { for (const sha of shas) unread.push({ reason, sha, at: known.get(sha)!.at }) }
  const places: Project[] = []
  for (const [repo, list] of groupBy(entries, ({ repo }) => repo)) {
    const own = list.map(({ sha }) => sha)
    if (!existsSync(repo)) {
      leave('gone', own)
      continue
    }
    try {
      const copy = copyOf(repo)
      const here = listGit(['cat-file', '--batch-check=%(objecttype) %(objectname)'], repo, [...known.keys()].join('\n')).split('\n').flatMap(line => line.startsWith('commit ') ? [line.slice('commit '.length)] : [])
      const shas = new Set(here.filter(sha => !copy.aside.has(sha)))
      leave('gone', own.filter(sha => !here.includes(sha)))
      if (isPartialClone(repo)) leave('partial-clone', shas)
      else if (copy.tips.length === 0) leave('no-main', shas)
      else places.push({ copies: [copy], shas })
    } catch {
      leave('unreadable', own)
    }
  }
  const aside = new Set(places.flatMap(({ copies }) => [...copies[0]!.aside]))
  save(aside, now)
  const projects = projectsOf(places)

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
    leftOut: { lines: 0, commits: left, sessions },
  }

  sweepTemporary()
  const deadline = Date.now() + readingMs
  const total = projects.length * ends.length
  const works: Array<Work & { project: Project }> = []
  for (const [index, project] of projects.entries()) {
    let points = 0
    const tick = () => emitScanProgress({ kind: 'tick', provider: 'lines', done: Math.min(total, index * ends.length + points++), total })
    tick()
    try {
      const whose = await whoseLines(project.copies, new Map([...project.shas].map(sha => [sha, { recorded: RECORDED.includes(known.get(sha)!.route) }])), ends, deadline, tick)
      works.push(...whose.works.map(work => ({ ...work, project })))
      for (const { sha, at, version } of whose.others) unread.push({ reason: 'others', sha, at, version })
    } catch (error) {
      leave(error instanceof TimeUp ? 'time' : 'unreadable', project.shas)
    }
  }

  // The same change in a second project counts once, and a commit that several branches have a version of waits once.
  const homes = new Map<string, Project>()
  const read = new Set<Project>(), counted = new Set<string>(), waiting = new Set<string>()
  for (const { sha, at, key, version, project, why, added, present, leftOut } of works) {
    if (why) unread.push({ reason: why, sha, at, version })
    if (!isAsked(at)) continue
    if (added === 0) {
      report.leftOut.lines += leftOut
      continue
    }
    if ((homes.get(key) ?? project) !== project) continue
    homes.set(key, project)
    report.leftOut.lines += leftOut
    const date = new Date(at)
    const month = report.months[(date.getFullYear() - first.getFullYear()) * 12 + date.getMonth() - first.getMonth()]!
    for (const count of [report, month, report.byEvidence[known.get(sha)!.route]]) {
      if (!counted.has(version)) count.commits++
      count.added += added
    }
    for (const [point, lines] of present.entries()) month.present[point]! += lines
    report.present += present.at(-1)!
    counted.add(version)
    read.add(project)
  }
  report.repositories = read.size
  for (const work of works) {
    if (work.waiting === 0 || homes.has(work.key) || waiting.has(work.key) || !isAsked(work.at)) continue
    waiting.add(work.key)
    if (!waiting.has(work.version)) report.notOnMain.commits++
    waiting.add(work.version)
    report.notOnMain.added += work.waiting
  }

  const placed = new Set(works.map(({ sha }) => sha)), listed = new Set<string>()
  for (const { reason, sha, at, version } of unread) {
    // What one copy of a project lacks another one may have.
    if (!isAsked(at) || aside.has(sha) || (!version && placed.has(sha))) continue
    const name = `${reason} ${version ?? sha}`
    if (!listed.has(name)) left[reason]++
    listed.add(name)
  }
  return report
}

/**
 * Copies of one project share commits. They are read as one, so that each
 * commit counts once and what one copy knows holds for all. Git can't look past
 * the end of a shallow copy: that one is read alone, for what no other has.
 */
function projectsOf(places: readonly Project[]): Project[] {
  const newest = (a: Copy, b: Copy) => b.tips[0]!.at - a.tips[0]!.at || (a.repo < b.repo ? -1 : 1)
  let projects: Project[] = []
  for (const { copies, shas } of [...places].sort((a, b) => Number(a.copies[0]!.shallow) - Number(b.copies[0]!.shallow))) {
    const same = projects.filter(project => [...shas].some(sha => project.shas.has(sha)))
    if (copies[0]!.shallow) projects.push({ copies, shas: new Set([...shas].filter(sha => !same.some(project => project.shas.has(sha)))) })
    else projects = [...projects.filter(project => !same.includes(project)), { copies: [...copies, ...same.flatMap(({ copies }) => copies)].sort(newest), shas: new Set([...shas, ...same.flatMap(({ shas }) => [...shas])]) }]
  }
  return projects.filter(({ shas }) => shas.size > 0).sort((a, b) => newest(a.copies[0]!, b.copies[0]!))
}

/** The commits sessions are credited with, those that earlier runs found among them, and how many sessions there are whose commits can't be named. */
async function creditsOf(whole: DateRange, range: DateRange, provider: string, include: string[], exclude: string[]): Promise<{ entries: Known[]; sessions: number; save: (aside: ReadonlySet<string>, now: Date) => unknown }> {
  const found: Known[] = []
  const families = new Map<string, Array<{ verdict: SessionYield; session: SessionSummary }>>()
  const summary = await computeYield(whole, provider, include, exclude, ({ commit, route, repo, session, projectPath }) => found.push({
    sha: commit.sha, repo, at: commit.timestamp.getTime(), route, provider: inferSessionProvider(session), project: session.project, projectPath, session: session.sessionId,
  }), (family, verdict, session) => families.set(family, [...(families.get(family) ?? []), { verdict, session }]))
  const ran = ({ firstTimestamp = '', lastTimestamp = firstTimestamp }: SessionSummary) => !(Date.parse(lastTimestamp) < range.start.getTime() || Date.parse(firstTimestamp) > range.end.getTime())

  // Tools delete old sessions, and git what no branch has. What an earlier run found still holds.
  const saved = readCredits()
  const readers = provider === 'all' ? null : readersOf(provider)
  const isWanted = makeProjectFilter(include, exclude)
  const credits = [...found, ...saved.filter(credit => credit.at >= whole.start.getTime() && credit.at <= whole.end.getTime() && isWanted(credit))]
  const best = new Map(strongest(credits, ({ sha }) => sha).map(({ sha, provider }) => [sha, provider]))
  return {
    entries: credits.filter(({ sha }) => !readers || readers.includes(best.get(sha)!)),
    sessions: [...families.values()].filter(family => isUnnamed(family.map(({ verdict }) => verdict)) && family.some(({ session }) => ran(session))).length,
    // With a filter the session with the best evidence may not have been asked.
    save: (aside, now) => provider === 'all' && include.length + exclude.length === 0 && writeCredits(strongest([...found, ...saved], ({ sha, repo }) => `${sha} ${repo}`).filter(({ sha }) => !aside.has(sha)), now),
  }
}

/** Of several credits for one thing the one with the best evidence. */
function strongest(credits: readonly Known[], key: (credit: Known) => string): Known[] {
  return [...groupBy(credits, key).values()].map(same => same.reduce((best, credit) => YIELD_EVIDENCE.indexOf(credit.route) < YIELD_EVIDENCE.indexOf(best.route) ? credit : best))
}

const LEFT_OUT_WORDS: Record<LinesLeftOut, string> = {
  'others': 'not known to be yours, made while a session ran or taken into a commit of yours',
  'mixed': 'with somebody else named as an author too, and git does not show whose line is whose',
  'no-lines': 'that added no lines that count',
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
  const share = (part: number, whole: number) => whole === 0 ? '' : part > 0 && part / whole < 0.01 ? '<1%' : `${Math.floor(part / whole * 100)}%`
  const row = (month: string, commits: string, added: string, present: string, percent: string) => `${month.padEnd(9)}${commits.padStart(9)}${added.padStart(16)}${present.padStart(16)}${percent.padStart(6)}`
  const timed = report.byEvidence['time-window'].added
  const { lines, commits, sessions } = report.leftOut
  const left = [
    ...report.notOnMain.commits > 0 ? [`${many(report.notOnMain.commits, 'commit')} not on main yet, with ${many(report.notOnMain.added, 'line')}`] : [],
    ...LINES_LEFT_OUT.flatMap(reason => commits[reason] > 0 ? [`${many(commits[reason], 'commit')} ${LEFT_OUT_WORDS[reason]}`] : []),
    ...lines > 0 ? [`${many(lines, 'line')} in lock, copied-in, generated and very large files, or that can't be told from what somebody else wrote`] : [],
    ...sessions > 0 ? [`${many(sessions, 'session')} that changed files but whose commits can't be named`] : [],
  ]
  return [
    '',
    ...report.commits === 0 ? ['No lines of a session were found on main in this time.'] : [
      row('Written', 'Commits', 'Lines', 'Still on main', ''),
      ...report.months.filter(month => month.commits > 0).map(month => row(month.month, count(month.commits), count(month.added), count(month.present.at(-1)!), share(month.present.at(-1)!, month.added))),
      row('Total', count(report.commits), count(report.added), count(report.present), share(report.present, report.added)),
      '',
      `From ${report.repositories === 1 ? '1 repository' : `${count(report.repositories)} repositories`}. A line counts until it is changed, moved to another file or removed; indentation does not count.`,
      'Main is the newest one on this computer: its own, or the server\'s as last fetched.',
      ...timed / report.added >= 0.01 ? [`${share(timed, report.added)} of the lines are from commits matched only by the time a session ran.`] : [],
    ],
    ...left.length > 0 ? ['', 'Not counted:', ...left.map(text => `  ${text}`)] : [],
    '',
  ].join('\n')
}

/** Whether a session and its helpers changed files and none of them has a known commit. */
function isUnnamed(family: readonly SessionYield[]): boolean {
  return !family.some(({ evidence }) => evidence) && family.some(({ category, reason }) => category === 'untracked'
    ? reason !== 'no-edits' && reason !== 'outside-git' && reason !== 'not-committed'
    // Its branch was found on main as a whole, none of its commits.
    : category === 'productive' || category === 'reverted')
}

// --- The commits earlier runs found, for sessions their tool has deleted since ---

const CREDITS_VERSION = 3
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
