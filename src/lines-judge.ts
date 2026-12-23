import { existsSync } from 'fs'

import { squashesOf } from './lines-git.js'
import { changedPaths, getMainRefs, judgeCommits, listGit, resolveCommits, type Carrier, type Listings } from './yield.js'

/** Each can cost three git calls. */
const MAX_TIPS = 300
/** Merges tried in one repository, those that lie closest in time first. */
const MAX_MERGES = 1_000
const MAX_STEPS = 3_000_000
/** What a branch changed is looked up this long before the first commit in question. */
const OPEN_MS = 180 * 24 * 60 * 60 * 1000

/** A commit as git has it: `made` in seconds, `at`, when it was written, in milliseconds; addresses the way `.mailmap` has them. */
export type Commit = { parents: string[]; made: number; at: number; author: string; committer: string; coAuthors: string[] }
/** Whose commits are the person's: those a session recorded, and those by one of the person's addresses. */
export type Own = { shas: ReadonlySet<string>; addresses: ReadonlySet<string> }

const FORMAT = '--format=%H%x1f%P%x1f%ct%x1f%at%x1f%aE%x1f%ce%x1f%(trailers:key=Co-authored-by,valueonly,separator=%x1d)'
const lined = (values: Iterable<string>) => [...values].map(value => `${value}\n`).join('')
const mailmapOf = (tip: string | undefined) => tip ? ['-c', `mailmap.blob=${tip}:.mailmap`] : []

function readCommits(repo: string, tip: string | undefined, args: readonly string[], input: Iterable<string>): Map<string, Commit> {
  return new Map(listGit([...mailmapOf(tip), 'log', ...args, '--stdin', FORMAT], repo, lined(input)).split('\n').flatMap(line => {
    const [sha = '', parents = '', made = '', at = '', author = '', committer = '', coAuthors = ''] = line.split('\x1f')
    return sha ? [[sha, { parents: parents.split(' ').filter(Boolean), made: Number(made), at: Number(at) * 1000, author: author.toLowerCase(), committer: committer.toLowerCase(), coAuthors: coAuthors.toLowerCase().split('\x1d').filter(Boolean) }] as const] : []
  }))
}

/**
 * Those of `shas` the repository still has, and the addresses of the person
 * whose computer this is: who git would name as the author of a commit made
 * here, in the repository or in one of its work trees. None when git can't tell.
 */
export function peopleOf(repo: string, shas: readonly string[], tip?: string): { commits: Map<string, Commit>; addresses: Set<string> } {
  const trees = listGit(['worktree', 'list', '--porcelain'], repo).split('\n').flatMap(line => line.startsWith('worktree ') ? [line.slice('worktree '.length)] : [])
  const names = new Set([repo, ...trees.filter(existsSync)].flatMap(dir => {
    try { return [listGit(['var', 'GIT_AUTHOR_IDENT'], dir).replace(/ \d+ [+-]\d+$/, '')] } catch { return [] }
  }))
  const people = names.size > 0 ? listGit([...mailmapOf(tip), 'check-mailmap', '--stdin'], repo, lined(names)).split('\n') : []
  return { commits: readCommits(repo, tip, ['--no-walk=unsorted', '--ignore-missing'], shas), addresses: new Set(people.flatMap(person => /<([^<>]+)>$/.exec(person)?.[1]?.toLowerCase() ?? [])) }
}

/** Those a tool signs its work with; whoever else a squash names is a person. */
const AGENT = /\[bot\]|\bnoreply@(?!github\.com)|\+copilot@|\bcursoragent@|\baider@/

/** Made on GitHub from the work of several people, by what it says itself. */
const isShared = ({ committer, coAuthors }: Commit, own: Own): boolean => committer === 'noreply@github.com'
  && coAuthors.some(name => !AGENT.test(name) && !own.addresses.has(/<([^<>]*)>/.exec(name)?.[1] ?? ''))

/** What isn't on main, as a graph. */
class Branches {
  private readonly children = new Map<string, string[]>()
  private readonly lists = new Map<string, string[]>()
  private steps = 0

  constructor(private readonly commits: ReadonlyMap<string, Commit>) {
    for (const [sha, { parents }] of commits) for (const parent of parents) this.children.set(parent, [...this.children.get(parent) ?? [], sha])
  }

  private walk(from: Iterable<string>, next: (sha: string) => readonly string[]): string[] {
    const reached = new Set<string>()
    for (const stack = [...from]; stack.length > 0 && this.steps < MAX_STEPS;) {
      const sha = stack.pop()!
      if (reached.has(sha) || !this.commits.has(sha)) continue
      this.steps++
      reached.add(sha)
      stack.push(...next(sha))
    }
    return [...reached]
  }

  /** `sha` and what it is built on. */
  below(sha: string): string[] {
    if (!this.lists.has(sha)) this.lists.set(sha, this.walk([sha], commit => this.commits.get(commit)!.parents))
    return this.lists.get(sha)!
  }

  /** Each of `shas` and all that was built on it. */
  above(shas: readonly string[]): string[] {
    return this.walk(shas, commit => this.children.get(commit) ?? [])
  }
}

/** What `paths` of main can be called on a branch. */
const named = (paths: readonly string[] = [], origins: ReadonlyMap<string, string>) => paths.flatMap(path => [path, ...origins.has(path) ? [origins.get(path)!] : []])

type Squash = { main: string; tip: string; few?: boolean }

/** The later commits of main that changed nothing but what the branch up to one of `tips` changed, and something that one of `wanted` did. */
function squashes(tips: readonly string[], off: ReadonlyMap<string, Commit>, branches: Branches, mains: ReadonlyMap<string, Commit>, files: ReadonlyMap<string, readonly string[]>, origins: ReadonlyMap<string, string>, wanted: { has(sha: string): boolean }): Squash[] {
  const byPath = new Map<string, string[]>()
  for (const [sha, { parents }] of mains) {
    if (parents.length === 1) for (const path of named(files.get(sha), origins)) byPath.set(path, [...byPath.get(path) ?? [], sha])
  }
  const pairs = tips.flatMap(tip => {
    const below = branches.below(tip)
    const touched = new Set(below.flatMap(sha => files.get(sha) ?? []))
    // Of one made long before the others the paths are not known.
    const all = below.every(sha => files.has(sha))
    const near = new Set(below.filter(sha => wanted.has(sha)).flatMap(sha => files.get(sha) ?? []).flatMap(path => byPath.get(path) ?? []))
    return [...near].filter(main => mains.get(main)!.made >= off.get(tip)!.made && (!all || files.get(main)!.every(path => touched.has(path) || touched.has(origins.get(path) ?? '')))).map(main => ({ main, tip }))
  })
  const gap = ({ main, tip }: Squash) => mains.get(main)!.made - off.get(tip)!.made
  return pairs.sort((a, b) => gap(a) - gap(b))
}

/** Every state a branch had, the commits an amend replaced, and those that are in the stash or a note and so nobody's work. */
function refsOf(repo: string): { states: Set<string>; amended: Set<string>; aside: Set<string> } {
  const states = new Set(listGit(['for-each-ref', '--format=%(objectname)', 'refs/heads', 'refs/remotes'], repo).split('\n'))
  const amended = new Set<string>()
  const aside = new Set(listGit(['rev-list', '--glob=refs/notes/*'], repo).split('\n'))
  // Newest first, so what an amend replaced is the next one of the same ref.
  const amends = new Map<string, boolean>()
  for (const line of listGit(['log', '-g', '--all', '--format=%H%x1f%P%x1f%gD%x1f%gs'], repo).split('\n')) {
    const [sha = '', parents = '', at = '', what = ''] = line.split('\x1f')
    const ref = at.replace(/@\{.*/, '')
    if (ref === 'refs/stash') for (const part of [sha, ...parents.split(' ').slice(1)]) aside.add(part)
    else states.add(sha)
    if (amends.get(ref)) amended.add(sha)
    amends.set(ref, what.startsWith('commit (amend)'))
  }
  return { states, amended, aside }
}

export type Judged = {
  /** `replaced` by an amend or a rebase; `aside` in the stash or a note, so no work of its own. */
  state: 'main' | 'waiting' | 'dropped' | 'replaced' | 'aside'
  /** Set when main has its work under another commit. */
  carrier?: Carrier
  /** Set for a commit of main that is the squash of a branch with commits of others: that branch. */
  squashOf?: Carrier
  /** The squash of several people's work, whose branch isn't here any more. */
  mixed?: true
}

/**
 * `commits` judged against main as it is now, however long ago they were made:
 * also through a branch that was deleted since, that went on after its merge,
 * or that others have commits on. `others` are the commits outside main that
 * are not the person's.
 */
export async function judge(repo: string, commits: ReadonlyMap<string, Commit>, own: Own, deadline: number): Promise<{ judged: Map<string, Judged>; others: Map<string, Commit> }> {
  const listings: Listings = new Map()
  const mainRefs = getMainRefs(repo, listings)
  const isOwn = (sha: string, { author }: Commit) => own.shas.has(sha) || own.addresses.has(author)
  const { states, amended, aside } = refsOf(repo)
  const all = ['--exclude=refs/stash', '--exclude=refs/notes/*', '--all']
  const off = readCommits(repo, mainRefs[0], [...all, '--reflog'], [...commits.keys(), ...mainRefs.map(ref => `^${ref}`)])
  for (const sha of aside) off.delete(sha)
  const others = new Map([...off].filter(([sha, commit]) => !isOwn(sha, commit)))
  const judged = new Map([...commits.keys()].map((sha): [string, Judged] => [sha, { state: aside.has(sha) ? 'aside' : off.has(sha) ? 'waiting' : 'main' }]))
  const waiting = [...off.keys()].filter(sha => commits.has(sha))
  const isWaiting = (sha: string) => judged.get(sha)?.state === 'waiting'
  /** Those of main that can be somebody else's work, squashed. */
  const whole = others.size > 0 ? [...commits].filter(([sha, commit]) => judged.get(sha)!.state === 'main' && commit.parents.length === 1 && isOwn(sha, commit)) : []

  if (waiting.length + whole.length > 0) {
    const since = new Date([...waiting.map(sha => off.get(sha)!), ...whole.map(([, commit]) => commit)].reduce((least, { made }) => Math.min(least, made * 1000), Date.now()))
    const files = new Map([...changedPaths(repo, since, new Date(), listings)].map(([sha, commit]) => [sha, commit.files] as const))
    // Not in that listing: what nothing reaches, and what a branch already had by then.
    const unlisted = [...off].filter(([sha, { made }]) => !files.has(sha) && made * 1000 >= since.getTime() - OPEN_MS).map(([sha]) => sha)
    if (unlisted.length > 0) {
      for (const record of listGit(['log', '--no-walk=unsorted', '--stdin', '--no-renames', '--name-only', '--format=%x1e%H'], repo, lined(unlisted)).split('\x1e')) {
        const [sha = '', ...paths] = record.split('\n').filter(Boolean)
        if (sha) files.set(sha, paths)
      }
    }
    const mains = readCommits(repo, mainRefs[0], [`--since=${since.toISOString()}`], mainRefs)
    const branches = new Branches(off)
    // The first name of each file that main renamed, for a branch that has the old one. Oldest first.
    const origins = new Map<string, string>()
    for (const line of listGit(['log', '--reverse', `--since=${since.toISOString()}`, '--stdin', '-M', '--diff-filter=R', '--name-status', '--format='], repo, lined(mainRefs)).split('\n')) {
      const [, old, path] = line.split('\t')
      if (old && path) origins.set(path, origins.get(old) ?? old)
    }

    // --- By the tree or the patch of the commit, or of its branch ---
    const wanted = new Set(waiting)
    const pairs = squashes(branches.above(waiting), off, branches, mains, files, origins, wanted)
    const tips = new Map<string, string[]>()
    for (const tip of [...new Set(pairs.map(pair => pair.tip))].slice(0, MAX_TIPS)) {
      for (const sha of branches.below(tip)) if (wanted.has(sha)) tips.set(sha, [...tips.get(sha) ?? [], tip])
    }
    for (const { sha, inMain, carrier } of judgeCommits(repo, [...resolveCommits(repo, waiting, listings).values()].join('\n'), since, new Date(), mainRefs, listings, tips, true)) {
      if (inMain && carrier) judged.set(sha, { state: 'main', carrier })
    }

    // --- By what git makes of both sides, which holds when main had changed the same places too ---
    // One that has the person's own commits is told apart by them already.
    const brought = new Set([...judged].flatMap(([sha, { carrier }]) => carrier && isOwn(sha, commits.get(sha)!) ? carrier.mains : []))
    const rest = new Map(whole.filter(([sha]) => !brought.has(sha)))
    const shared = squashes([...states].filter(sha => off.has(sha)), off, branches, rest, files, origins, others)
    // The same few lines don't show that a commit came to main, but they do show who had them first.
    const tried = [...pairs.filter(({ tip }) => branches.below(tip).some(isWaiting)), ...shared.map(pair => ({ ...pair, few: true }))].slice(0, MAX_MERGES)
    const fits = await squashesOf(repo, tried, deadline)
    // The tip closest above a commit is the one it came to main with, and the newest squash of it counts first.
    const found = tried.filter((_, index) => fits[index]).sort((a, b) => branches.below(a.tip).length - branches.below(b.tip).length || mains.get(b.main)!.made - mains.get(a.main)!.made)
    for (const { main, tip } of found) {
      const changed = new Set(named(files.get(main), origins))
      if (rest.has(main)) judged.set(main, { state: 'main', squashOf: { mains: [main], tip, sameTree: true, base: null } })
      for (const sha of branches.below(tip)) {
        const carrier = judged.get(sha)?.carrier
        if (isWaiting(sha) && files.get(sha)?.some(path => changed.has(path))) judged.set(sha, { state: 'main', carrier: { mains: [main], tip, sameTree: true, base: null } })
        else if (carrier?.tip === tip && carrier.sameTree && !carrier.mains.includes(main)) carrier.mains.push(main)
      }
    }
  }

  const carriers = new Set([...judged.values()].flatMap(({ carrier }) => carrier?.mains ?? []))
  for (const [sha, commit] of commits) {
    const { state, squashOf } = judged.get(sha)!
    if (state === 'main' && !squashOf && !carriers.has(sha) && !off.has(sha) && isShared(commit, own)) judged.set(sha, { state, mixed: true })
  }

  const left = waiting.filter(isWaiting)
  if (left.length > 0) {
    const lost = new Set(listGit(['rev-list', '--stdin', '--not', ...all], repo, lined(left)).split('\n'))
    // An amend and a rebase keep the time it was written.
    const written = new Set(left.some(sha => lost.has(sha)) ? listGit(['log', ...all, '--format=%at'], repo).split('\n').map(at => Number(at) * 1000) : [])
    for (const sha of left) if (lost.has(sha)) judged.set(sha, { state: amended.has(sha) || written.has(off.get(sha)!.at) ? 'replaced' : 'dropped' })
  }
  return { judged, others }
}
