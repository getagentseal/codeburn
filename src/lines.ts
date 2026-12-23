import { randomBytes } from 'crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { isAbsolute, join } from 'path'

import { getCodeburnCacheDir } from './cache-dir.js'
import { toDateString } from './daily-cache.js'
import { readRepository, shallowOf, sweepTemporary, TimeUp, type RepoWork } from './lines-git.js'
import { judge, peopleOf, type Commit, type Judged } from './lines-judge.js'
import { emitScanProgress, makeProjectFilter } from './parser.js'
import { inferSessionProvider } from './session-output.js'
import { readersOf } from './tools.js'
import type { DateRange, SessionSummary } from './types.js'
import { computeYield, isPartialClone, mainTips, YIELD_EVIDENCE, type SessionYield, type YieldEvidence } from './yield.js'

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
    /** Lines of counted commits in lock, copied-in, generated and very large files, and in files git could not follow. */
    lines: number
    commits: Record<LinesLeftOut, number>
    /** Sessions, each with its helpers, that changed files but whose commits, if any, can't be named. */
    sessions: number
  }
}

/** A commit a session is credited with. `own`: its author was the person whose computer this is. */
type Known = { sha: string; repo: string; at: number; route: YieldEvidence; provider: string; project: string; projectPath: string; session: string; own: boolean }
type Entry = Known & Partial<Judged>
type Place = { repo: string; tips: ReturnType<typeof mainTips>; entries: Entry[]; others: ReadonlyMap<string, Commit> }
type Project = { repos: string[]; tips: Place['tips']; entries: Map<string, Entry>; others: Place['others'] }

/** Twelve calendar months, the current one included. */
export function linesRange(now = new Date()): DateRange {
  return { start: new Date(now.getFullYear(), now.getMonth() - MONTHS + 1, 1), end: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999) }
}

export async function computeLines(range: DateRange, provider = 'all', include: string[] = [], exclude: string[] = [], now = new Date(), readingMs = READING_MS): Promise<LinesReport> {
  // A line belongs to the commit that had it first, and that can be older than the days asked for.
  // So the same commits are looked at whatever is asked, and only the answer is cut to those days.
  const year = linesRange(now)
  const whole = { start: new Date(Math.min(+range.start, +year.start)), end: new Date(Math.max(+range.end, +year.end)) }
  const isAsked = (at: number) => at >= range.start.getTime() && at <= range.end.getTime()
  const { entries, sessions, save } = await creditsOf(whole, range, provider, include, exclude)

  // --- Whose the commits are. Every copy of a project is asked about all it has, and what one knows holds for all ---
  const byRepo = groupBy(entries, entry => entry.repo)
  const shas = [...new Set(entries.map(entry => entry.sha))]
  const own = new Set(entries.flatMap(entry => entry.own ? [entry.sha] : []))
  const commits = new Map<string, Commit>()
  const read = new Map<string, ReturnType<typeof peopleOf> & { tips: Place['tips'] | null }>()
  for (const repo of byRepo.keys()) {
    if (!existsSync(repo)) continue
    try {
      const tips = isPartialClone(repo) ? null : mainTips(repo)
      const people = peopleOf(repo, shas, tips?.[0]?.sha)
      read.set(repo, { ...people, tips })
      for (const [sha, commit] of people.commits) {
        commits.set(sha, commit)
        if (people.addresses.has(commit.author)) own.add(sha)
      }
    } catch { /* said below */ }
  }
  for (const entry of entries) entry.own = own.has(entry.sha)
  const counts = new Set(entries.flatMap(entry => entry.own || RECORDED.includes(entry.route) ? [entry.sha] : []))

  let unread: Array<{ reason: LinesLeftOut; sha: string; at: number }> = []
  /** A commit that isn't the person's is that before anything else. A merge holds no lines of its own. */
  const leave = (reason: LinesLeftOut, list: readonly Entry[]) => {
    for (const { sha, at } of list) if (counts.has(sha) || (commits.get(sha)?.parents.length ?? 1) < 2) unread.push({ reason: counts.has(sha) ? reason : 'others', sha, at })
  }

  // --- Where their work is ---
  const deadline = Date.now() + readingMs
  const places: Place[] = []
  const aside = new Set<string>()
  const replaced = new Set<string>()
  for (const [repo, list] of byRepo) {
    const { tips, addresses, commits: here } = read.get(repo) ?? {}
    if (!here && existsSync(repo)) {
      leave('unreadable', list)
      continue
    }
    leave('gone', list.filter(entry => !here?.has(entry.sha)))
    const mine = list.filter(entry => here?.has(entry.sha))
    if (!tips?.length) {
      leave(tips ? 'no-main' : 'partial-clone', mine)
      continue
    }
    const there = [...new Map([...entries.filter(entry => here!.has(entry.sha)).map(entry => ({ ...entry, repo })), ...mine].map(entry => [entry.sha, entry])).values()]
    if (there.length === 0) continue
    try {
      const { judged, others } = await judge(repo, new Map(there.map(entry => [entry.sha, here!.get(entry.sha)!])), { shas: counts, addresses: addresses! }, deadline)
      for (const entry of there) {
        Object.assign(entry, judged.get(entry.sha))
        if (entry.state === 'aside') aside.add(entry.sha)
        if (entry.state === 'replaced') replaced.add(entry.sha)
      }
      leave('others', there.filter(entry => !counts.has(entry.sha)))
      leave('dropped', there.filter(entry => counts.has(entry.sha) && entry.state === 'dropped'))
      leave('mixed', there.filter(entry => entry.mixed))
      places.push({ repo, tips, others, entries: there.filter(entry => counts.has(entry.sha) && !entry.mixed && (entry.state === 'main' || entry.state === 'waiting')) })
    } catch (error) {
      leave(error instanceof TimeUp ? 'time' : 'unreadable', mine)
    }
  }
  save(aside, own, now)

  const projects = projectsOf(places.map(place => ({ ...place, entries: place.entries.filter(({ sha }) => !aside.has(sha)) })))
  const placed = new Map(projects.flatMap(({ entries }) => [...entries]))
  unread = unread.filter(({ reason, sha }) => !placed.has(sha) && !aside.has(sha) && !(reason === 'dropped' && replaced.has(sha)))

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
  const total = projects.length * ends.length
  // One change counted once: the same work in a second copy of the project, or on a branch and on main.
  const homes = new Map<string, string>()
  const loose: Array<RepoWork & { repo: string; entry: Entry }> = []
  const carriers = new Set<string>()
  for (const [index, { repos, tips, others, entries: known }] of projects.entries()) {
    const mine = [...known.values()]
    const repo = repos[0]!
    let points = 0
    const tick = () => emitScanProgress({ kind: 'tick', provider: 'lines', done: Math.min(total, index * ends.length + points++), total })
    tick()
    try {
      const answer = await readRepository(repos, tips, mine.filter(entry => entry.state === 'main'), mine.filter(entry => entry.state === 'waiting').map(entry => entry.sha), others, ends, deadline, tick)
      for (const sha of answer.others) {
        commits.set(sha, others.get(sha)!)
        unread.push({ reason: 'others', sha, at: others.get(sha)!.at })
      }
      for (const sha of answer.unclear) unread.push({ reason: 'unclear', sha, at: placed.get(sha)!.at })
      loose.push(...answer.loose.map(work => ({ ...work, repo, entry: placed.get(work.sha)! })))
      let counted = 0
      for (const work of answer.works) {
        const entry = placed.get(work.sha)!
        for (const sha of entry.carrier?.mains ?? []) carriers.add(sha)
        if (work.bare) unread.push({ reason: 'no-lines', sha: work.sha, at: entry.at })
        if (isAsked(entry.at)) report.leftOut.lines += work.leftOut
        const copy = `${entry.at} ${work.key}`
        if (work.added === 0 || (homes.get(copy) ?? repo) !== repo) continue
        homes.set(copy, repo)
        homes.set(`${repo} ${work.key}`, repo)
        if (!isAsked(entry.at)) continue
        const at = new Date(entry.at)
        const month = report.months[(at.getFullYear() - first.getFullYear()) * 12 + at.getMonth() - first.getMonth()]!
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
      for (const { sha, at } of mine) unread.push({ reason: error instanceof TimeUp ? 'time' : 'unreadable', sha, at })
    }
  }
  for (const { sha, key, added, bare, repo, entry } of loose) {
    const names = [`${entry.at} ${key}`, `${repo} ${key}`]
    if (bare) unread.push({ reason: 'no-lines', sha, at: entry.at })
    if (added === 0 || names.some(name => homes.has(name))) continue
    for (const name of names) homes.set(name, repo)
    if (!isAsked(entry.at)) continue
    report.notOnMain.commits++
    report.notOnMain.added += added
  }

  const listed = new Set<string>()
  for (const { reason, sha, at } of unread) {
    // A squash that isn't the person's brought commits to main that are counted: it is not left out.
    if (!isAsked(at) || carriers.has(sha)) continue
    // A commit that was rebased or amended keeps the time it was written.
    const key = `${reason} ${reason === 'others' ? `${at} ${commits.get(sha)?.author}` : reason === 'dropped' ? at : sha}`
    if (!listed.has(key)) left[reason]++
    listed.add(key)
  }
  return report
}

/** How much a copy knows about a commit: it waits, main has it, or has it from several people. */
const rank = ({ state, squashOf }: Entry) => state !== 'main' ? 0 : squashOf ? 2 : 1

/**
 * Copies of one project share commits. They are read as one, so that each
 * commit counts once and what one copy knows holds for all. Git can't look past
 * the end of a shallow copy: that one is read alone, for what no other has.
 */
function projectsOf(places: readonly Place[]): Project[] {
  const isShallow = ({ repo }: Place) => shallowOf([repo]) ? 1 : 0
  const projects: Project[] = []
  // Main is where it moved last.
  for (const place of [...places].sort((a, b) => isShallow(a) - isShallow(b) || b.tips[0]!.at - a.tips[0]!.at || (a.repo < b.repo ? -1 : 1))) {
    const copies = projects.filter(({ entries }) => place.entries.some(({ sha }) => entries.has(sha)))
    const own: Project = { repos: [place.repo], tips: place.tips, others: place.others, entries: new Map(place.entries.map(entry => [entry.sha, entry])) }
    if (isShallow(place)) {
      for (const copy of copies) for (const sha of copy.entries.keys()) own.entries.delete(sha)
      projects.push(own)
      continue
    }
    const parts = [...copies, own]
    const entries = new Map<string, Entry>()
    for (const [sha, entry] of parts.flatMap(part => [...part.entries])) if (!entries.has(sha) || rank(entry) > rank(entries.get(sha)!)) entries.set(sha, entry)
    const project = { repos: parts.flatMap(({ repos }) => repos), tips: parts.flatMap(({ tips }) => tips), others: new Map(parts.flatMap(({ others }) => [...others])), entries }
    projects.splice(0, projects.length, ...projects.map(other => other === copies[0] ? project : other).filter(other => !copies.includes(other)), ...copies.length > 0 ? [] : [project])
  }
  return projects
}

/** The commits sessions are credited with, those that earlier runs found among them, and how many sessions there are whose commits can't be named. */
async function creditsOf(whole: DateRange, range: DateRange, provider: string, include: string[], exclude: string[]): Promise<{ entries: Entry[]; sessions: number; save: (aside: ReadonlySet<string>, own: ReadonlySet<string>, now: Date) => void }> {
  const found: Known[] = []
  const families = new Map<string, Array<{ verdict: SessionYield; session: SessionSummary }>>()
  const summary = await computeYield(whole, provider, include, exclude, ({ commit, route, repo, session, projectPath }) => found.push({
    sha: commit.sha, repo, at: commit.timestamp.getTime(), route, provider: inferSessionProvider(session), project: session.project, projectPath, session: session.sessionId, own: false,
  }), (family, verdict, session) => families.set(family, [...(families.get(family) ?? []), { verdict, session }]))
  const ran = ({ firstTimestamp = '', lastTimestamp = firstTimestamp }: SessionSummary) => !(Date.parse(lastTimestamp) < range.start.getTime() || Date.parse(firstTimestamp) > range.end.getTime())

  // Tools delete old sessions. What an earlier run found for them still holds, also against a session that only ran at the same time.
  const saved = readCredits()
  const seen = new Set(summary.details.map(detail => detail.sessionId))
  const current = new Set(found.map(credit => credit.sha))
  const readers = provider === 'all' ? null : readersOf(provider)
  const isWanted = makeProjectFilter(include, exclude)
  const isIn = (credit: Known) => credit.at >= whole.start.getTime() && credit.at <= whole.end.getTime()
  const older = saved.filter(credit => !seen.has(credit.session))
  const wanted = older.filter(credit => isIn(credit) && (!readers || readers.includes(credit.provider)) && isWanted(credit))
  const strongest = (credits: readonly Known[]) => {
    const held = new Map(credits.map(credit => [credit.sha, credit]))
    return found.map(credit => {
      const old = held.get(credit.sha)
      return old && YIELD_EVIDENCE.indexOf(old.route) < YIELD_EVIDENCE.indexOf(credit.route) ? { ...old, repo: credit.repo } : credit
    })
  }
  const own = new Set(saved.flatMap(credit => credit.own ? [credit.sha] : []))
  // A folder that is away for a while (a drive, a permission) takes nothing back.
  const away = new Map<string, boolean>()
  const isAway = (repo: string) => {
    if (!away.has(repo)) away.set(repo, tipsOf(repo).length === 0)
    return away.get(repo)!
  }
  return {
    entries: [...strongest(wanted), ...wanted.filter(credit => !current.has(credit.sha))].map(credit => ({ ...credit, own: own.has(credit.sha) })).sort((a, b) => a.at - b.at || (a.sha < b.sha ? -1 : 1)),
    sessions: [...families.values()].filter(family => isUnnamed(family.map(({ verdict }) => verdict)) && family.some(({ session }) => ran(session))).length,
    save: (aside, mine, now) => writeCredits([...saved.filter(credit => !current.has(credit.sha) && (!seen.has(credit.session) || !isIn(credit) || isAway(credit.repo))), ...strongest(older)]
      .filter(credit => !aside.has(credit.sha)).map(credit => ({ ...credit, own: mine.has(credit.sha) || own.has(credit.sha) })), now),
  }
}

const LEFT_OUT_WORDS: Record<LinesLeftOut, string> = {
  'others': 'not known to be yours, made while a session ran or part of a squash',
  'mixed': 'that several people wrote and git no longer shows whose line is whose',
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
    ...lines > 0 ? [`${many(lines, 'line')} in lock, copied-in, generated and very large files, and in files git could not follow`] : [],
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
      ...timed / report.added >= 0.01 ? [`${share(timed, report.added)} of the lines are from commits matched only by the time a session ran.`] : [],
    ],
    ...left.length > 0 ? ['', 'Not counted:', ...left.map(text => `  ${text}`)] : [],
    '',
  ].join('\n')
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

const CREDITS_VERSION = 2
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
      && isAbsolute(credit.repo) && YIELD_EVIDENCE.includes(credit.route) && typeof credit.own === 'boolean') : []
  } catch {
    return []
  }
}

function writeCredits(credits: readonly Known[], now: Date): void {
  const rows = credits.filter(credit => credit.at > now.getTime() - KEPT_FOR_MS).sort((a, b) => b.at - a.at).slice(0, MAX_CREDITS)
    .map(({ sha, repo, at, route, provider, project, projectPath, session, own }): Known => ({ sha, repo, at, route, provider, project, projectPath, session, own }))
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
