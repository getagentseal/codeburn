import { getHeapStatistics } from 'v8'

import { Objects, TimeUp, type Copy } from './lines-git.js'
import { allProviderNames, providerDisplayName } from './providers/index.js'

/** A file that gains more lines than this in one commit is data or generated, not written. */
export const LARGE_FILE_LINES = 10_000
/** Of a file that gains more than this the lines are not even compared. */
const HUGE_FILE_LINES = 200_000
/** A project with more changed files or followed lines than there is memory for is given up, so that the others are not. */
const MOST = getHeapStatistics().heap_size_limit / 700

const LOCK_FILE = /(^|\/)([^/]*[.-])?lock(\.(json|ya?ml|hcl))?$|\.lock(b|file)$|(^|\/)(go\.sum|npm-shrinkwrap\.json|package\.resolved|cartfile\.resolved)$/i
const VENDORED = /(^|\/)(node_modules|bower_components|jspm_packages|vendor|vendored|third[_-]?party|pods|carthage|\.yarn|\.?venv|site-packages|dist|\.next|coverage|__generated__|__snapshots__)\//i
const GENERATED = /\.(min\.(js|css|mjs|cjs)|map|snap|designer\.cs|freezed\.dart)$|([._]pb2?(_grpc)?|[._](g|gen|generated))\.[a-z]+$/i

/** Lock files, copied-in packages and generated files say nothing about what a session wrote. */
export const isWritten = (path: string): boolean => !LOCK_FILE.test(path) && !VENDORED.test(path) && !GENERATED.test(path)

type Commit = {
  sha: string
  parents: Commit[]
  /** When it became this commit, and when it was first written, in milliseconds. */
  made: number
  at: number
  author: string
  main: boolean
  /** A branch or main has it. */
  reached: boolean
  /** Another commit took its place. */
  amended: boolean
  /** Its author, that one's time, and which one it is of several in that second: an amended or rebased commit keeps them. */
  version: string
  nth: number
  credited: boolean
  /** A session is credited with it, and it is the person's or the session's own record names it. */
  counts: boolean
  /** It is a version of one that counts. */
  own: boolean
  /** Somebody else's: neither the person's, nor a session's, nor a tool's. */
  theirs: boolean
  /** It names somebody else as a co-author, or a shallow clone begins with it: whose its new lines are can't be known. */
  shared: boolean
  cut: boolean
  files: File[]
  /** The texts of all lines it added, as one number. */
  sum: number
}
/** What a commit did to a file: the blob each parent had, null for none, the one there is now, '' for none, whether no parent had one of that name, how many lines it added, and which they are. */
type File = { commit: Commit; path: string; old: Array<string | null>; blob: string; isNew: boolean; adds: number; lines: number[] }
/** One place of a patch: before how many lines of the old file it ends, how many of them are gone, and the texts of the new ones. */
type Hunk = { from: number; gone: number; texts: number[] }
type Patch = readonly Hunk[] | null
const addsOf = (patch: Patch) => (patch ?? []).reduce((sum, { texts }) => sum + texts.length, 0)
/** Lines that are not where they were any more, in their order with `NONE` where others were between them, and the places of each text. */
type Gone = { lines: number[]; at: Map<number, number[]> }

/** What a commit a session is credited with comes to. */
export type Work = {
  sha: string
  at: number
  /** The same for every copy of one change, and for every version of one commit. */
  key: string
  version: string
  /** Its lines that main has had, and how many of them main still had at each point; the last is now. */
  added: number
  present: number[]
  /** Its lines that wait on a branch. */
  waiting: number
  /** Its lines in lock, copied-in, generated and very large files, and those of which git can't tell whose they are. */
  leftOut: number
  why: 'others' | 'mixed' | 'no-lines' | 'dropped' | 'unclear' | null
  /** Commits it holds that are not on main and whose lines don't count: the last ones, which have the others. */
  parts: string[]
}
/** `parts`: what an earlier run saw in the commit. */
export type Credit = { recorded: boolean; parts: readonly string[] }
/** `others`: commits that don't count and whose lines the commit `by` brought to main. */
export type Whose = { works: Work[]; others: Array<Pick<Work, 'sha' | 'at' | 'version'> & { why: 'others' | 'no-session'; by: string }> }

const letters = (name: string) => name.toLowerCase().replace(/\(.*|[^\p{L}]/gu, '').replace(/(cli|coder?|agent|ai)$/, '')
const addressOf = (person: string) => /<([^<>]*)>$/.exec(person)?.[1]?.toLowerCase() ?? ''
/** An address nobody reads. */
const isMachine = (person: string) => /\[bot\]/i.test(person) || /^no-?reply@/.test(addressOf(person))

/** A number for the text of a line, whatever its whitespace. Its last four bits say how many letters and digits it has, up to 15. */
function textOf(line: string, from: number): number {
  let a = 0x9e3779b9, b = 0x85ebca6b, letters = 0
  for (let i = from; i < line.length; i++) {
    const char = line.charCodeAt(i)
    if (char === 32 || (char > 8 && char < 14)) continue
    if (letters < 15 && (char > 127 || (char > 47 && char < 58) || (char > 64 && char < 91) || (char > 96 && char < 123))) letters++
    a = Math.imul(a ^ char, 0x9e3779b1)
    b = Math.imul(b ^ char, 0x5bd1e995)
    a ^= b >>> 15
    b ^= a >>> 13
  }
  return ((b & 0x1ffff) * 0x100000000 + (a >>> 0)) * 16 + letters
}

export function groupBy<T, K>(items: Iterable<T>, key: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const group = groups.get(key(item))
    if (group) group.push(item)
    else groups.set(key(item), [item])
  }
  return groups
}

async function readCommits(git: Objects, copies: readonly Copy[], tip: string, credited: ReadonlyMap<string, Credit>): Promise<Commit[]> {
  const mailmap = ['-c', `mailmap.blob=${tip}:.mailmap`]
  const heads = [tip, ...copies.flatMap(copy => copy.heads)]
  const named = [...heads, ...copies.flatMap(copy => copy.past), ...credited.keys()]
  const format = ['%H', '%P', '%ct', '%at', '%aN <%aE>', '%cE', '%(trailers:key=Co-authored-by,valueonly,unfold,separator=%x0a)']
  const fields = await git.list([...mailmap, 'log', '--stdin', '--ignore-missing', '--date-order', '--reverse', '-z', `--format=${format.join('%x00')}`], new Set([...named, ...copies.flatMap(copy => copy.unnamed)]), '\0')
  const all = Array.from({ length: Math.floor(fields.length / format.length) }, (_, i) => fields.slice(i * format.length, (i + 1) * format.length) as [string, string, string, string, string, string, string])
  const parents = new Map(all.map(([sha, of]) => [sha, of.split(' ').filter(Boolean)]))
  const from = (shas: readonly string[]) => {
    const found = new Set<string>()
    for (const stack = [...shas]; stack.length > 0;) {
      const sha = stack.pop()!
      if (found.has(sha) || !parents.has(sha)) continue
      found.add(sha)
      stack.push(...parents.get(sha)!)
    }
    return found
  }
  const [main, reached] = [from([tip]), from(heads)]

  // `.mailmap` holds for the person and for co-authors as it does for authors.
  const people = copies.flatMap(copy => copy.people.map(person => Buffer.from(person, 'utf-8').toString('latin1')))
  const names = [...new Set([...people, ...all.flatMap(row => row[6].split('\n'))])].filter(name => /^[^<>]*<[^<>]+>$/.test(name))
  const known = names.length > 0 ? await git.list([...mailmap, 'check-mailmap', '--stdin'], names) : []
  const mapped = (name: string) => known[names.indexOf(name)] ?? name
  const own = new Set(people.map(mapped).filter(person => !isMachine(person)).map(addressOf))
  const authors = new Set(all.flatMap(row => isMachine(row[4]) ? [] : [addressOf(row[4])]))
  const tools = new Set(allProviderNames().flatMap(name => [letters(name), letters(providerDisplayName(name))]))
  const isTool = (person: string) => {
    const name = letters(person.replace(/<.*/, ''))
    return tools.has(name) && !authors.has(addressOf(person)) || addressOf(person).replace(/.*@/, '').split('.').map(letters).some(site => tools.has(site) && name.startsWith(site))
  }
  const isPerson = (person: string) => !isMachine(person) && !isTool(person)
  // What no branch has any more is read for the sake of others: of the person's own it can be the draft of a commit that a tool put by.
  const kept = from([...named, ...all.flatMap(([sha, , , , author]) => isPerson(author) && !own.has(addressOf(author)) ? [sha] : [])])
  const rows = all.filter(([sha]) => kept.has(sha))

  const commits = new Map<string, Commit>()
  for (const [sha, , made, at, author, committer, names] of rows) {
    const address = addressOf(author), isOwn = own.has(address)
    // Somebody else's commit that a session only copied has their name and their date.
    const isRecorded = !!credited.get(sha)?.recorded && (isMachine(author) || address === committer.toLowerCase() || at === made)
    const before = parents.get(sha)!.flatMap(parent => commits.get(parent) ?? [])
    const nth = before[0]?.version.startsWith(`${at} ${address} `) ? before[0].nth + 1 : 0
    commits.set(sha, {
      sha, parents: before, version: `${at} ${address} ${nth}`, nth, made: Number(made) * 1000, at: Number(at) * 1000, author: address,
      main: main.has(sha), reached: reached.has(sha), amended: copies.some(({ amended }) => amended.has(sha)), credited: credited.has(sha), counts: credited.has(sha) && (isOwn || isRecorded), own: false,
      theirs: !isOwn && !isRecorded && isPerson(author), cut: git.cutAt.has(sha),
      shared: names.split('\n').filter(Boolean).map(mapped).some(name => !own.has(addressOf(name)) && addressOf(name) !== address && isPerson(name))
        || !!credited.get(sha)?.parts.some(part => !kept.has(part)),
      files: [], sum: 0,
    })
  }
  const versions = new Set([...commits.values()].flatMap(({ counts, version }) => counts ? [version] : []))
  for (const commit of commits.values()) commit.own = versions.has(commit.version)
  return [...commits.values()]
}

/** Fills in the files of each commit, and tells for a path which file it is: a renamed one, or one made from another in the same commit, is that one. */
async function readFiles(git: Objects, commits: readonly Commit[]): Promise<(path: string) => string> {
  const names = new Map<string, string>()
  const fileOf = (path: string): string => {
    let top = path
    for (let next; (next = names.get(top)) !== undefined;) top = next
    for (let next; (next = names.get(path)) !== undefined; path = next) if (next !== top) names.set(path, top)
    return top
  }
  const bySha = new Map(commits.map(commit => [commit.sha, commit]))
  let commit = commits[0]!, head = '', paths: string[] = [], left = 0, count = 0
  await git.read(['diff-tree', '--stdin', '--root', '-r', '-c', '-C', '-l0', '--combined-all-paths', '--raw', '--no-abbrev', '-z'], token => {
    if (left > 0) {
      paths.push(token)
      if (--left > 0) return
      const sides = /^:+/.exec(head)![0].length
      const parts = head.slice(sides).split(' ')
      const isThere = parts[sides]!.startsWith('100')
      if (!isThere && (sides > 1 || !parts[0]!.startsWith('100'))) return
      if (++count > MOST) throw new TimeUp()
      const path = paths.at(-1)!
      const old = Array.from({ length: sides }, (_, i) => parts[i]!.startsWith('100') ? parts[sides + 1 + i]! : null)
      for (const [i, blob] of old.entries()) {
        const [one, other] = [fileOf(path), fileOf(paths[i] ?? path)]
        if (blob && one !== other) names.set(one, other)
      }
      commit.files.push({ commit, path, old, blob: isThere ? parts[2 * sides + 1]! : '', isNew: old.every((blob, i) => blob === null || paths[i] !== path), adds: 0, lines: [] })
    } else if (token.startsWith(':')) {
      head = token
      paths = []
      const sides = /^:+/.exec(head)![0].length
      left = sides > 1 ? sides + 1 : /[RC]\d*$/.test(head) ? 2 : 1
    } else if (token) commit = bySha.get(token)!
  }, commits.map(({ sha }) => sha), '\0')
  return fileOf
}

/**
 * The main that is furthest along: of the server's, as each copy last fetched
 * it, the one that has the others in it, or else more commits of its own. A
 * local one takes its place only if it has that in it, so that commits which
 * went out as a squash don't. Without a server the local ones are all there is.
 */
async function mainOf(git: Objects, copies: readonly Copy[]): Promise<string> {
  const own = async (one: string, other: string) => (await git.list(['rev-list', '--left-right', '--count', `${one}...${other}`]))[0]!.split('\t').map(Number) as [number, number]
  const tips = copies.flatMap(copy => copy.tips)
  let main = ''
  for (const isServer of [true, false]) {
    const server = main
    for (const sha of new Set(tips.flatMap(tip => tip.isServer === isServer ? [tip.sha] : []))) {
      main ||= sha
      const [ahead, behind] = await own(main, sha)
      if (behind > ahead && (!server || (await own(server, sha))[0] === 0)) main = sha
    }
  }
  return main
}

/**
 * Whose the lines are that `credited` commits brought to the main of a
 * project, which `copies` are clones of. All of its history is gone through
 * once, from the first commit on: a line that is added to a file is the one
 * somebody had added to that file before, unless the file has that one, and
 * so it stays with whoever wrote it first.
 */
export async function whoseLines(copies: readonly Copy[], credited: ReadonlyMap<string, Credit>, ends: readonly number[], deadline: number, onPoint: () => void = () => {}): Promise<Whose> {
  const git = new Objects(copies.map(({ repo }) => repo), copies[0]!.tips[0]!.sha.length === 64, deadline)
  try {
    const tip = await mainOf(git, copies)
    const commits = await readCommits(git, copies, tip, credited)
    const fileOf = await readFiles(git, commits)
    const own = commits.flatMap(({ counts, files }) => counts ? files : [])
    const marked = await generatedPaths(git, tip, new Set(own.map(({ path }) => path)))
    const isCode = ({ path }: File) => isWritten(path) && !marked.has(path)

    const chain: Commit[] = []
    for (let commit = commits.find(({ sha }) => sha === tip); commit; commit = commit.parents[0]) chain.push(commit)
    const { origins, kin } = copiesOf(commits, fileOf)
    const history = new History(commits, fileOf, origins, ends.length)
    // Then the files that lines which count were moved to, and from there.
    for (let names = new Set(own.filter(isCode).map(({ path }) => fileOf(path))), round = 0; names.size > 0 && round < 4; round++) {
      for (const name of names) for (const other of kin.get(name) ?? []) names.add(other)
      const points: string[][] = []
      for (const [point, end] of ends.entries()) {
        const then = point === ends.length - 1 ? chain[0] : chain.find(({ made }) => made <= end)
        const states: string[] = []
        if (then) await git.read(['ls-tree', '-r', '-z', then.sha], entry => {
          const tab = entry.indexOf('\t'), name = fileOf(entry.slice(tab + 1))
          if (names.has(name)) states.push(stateOf(name, entry.slice(12, tab)))
        }, [], '\0')
        points.push(states)
        if (round === 0) onPoint()
      }
      await history.follow(git, names, points)
      names = await history.arrivals(git)
    }
    await countAdds(git, own.filter(file => !history.followed.has(fileOf(file.path))))
    return history.answer(file => isCode(file) && file.adds <= LARGE_FILE_LINES)
  } finally {
    git.close()
  }
}

/** The files that the project itself marks as generated, copied-in or data. */
async function generatedPaths(git: Objects, tip: string, paths: ReadonlySet<string>): Promise<Set<string>> {
  const marked = new Set<string>()
  if (paths.size === 0) return marked
  try {
    const answer = await git.list(['check-attr', `--source=${tip}`, '-z', '--stdin', 'linguist-generated', 'linguist-vendored', 'diff', 'filter'], paths, '\0', '\0')
    for (let i = 0; i + 2 < answer.length; i += 3) {
      const [path, name, value] = [answer[i]!, answer[i + 1]!, answer[i + 2]!]
      if (name === 'diff' ? value === 'unset' : name === 'filter' ? value === 'lfs' : value === 'set' || value === 'true') marked.add(path)
    }
  } catch (error) {
    // Git before 2.40 cannot read attributes from a commit.
    if (error instanceof TimeUp) throw error
  }
  return marked
}

/** By content the first file that had it, and for each file those it was copied to or from as it was. */
function copiesOf(commits: readonly Commit[], fileOf: (path: string) => string): { origins: Map<string, string>; kin: Map<string, Set<string>> } {
  const origins = new Map<string, string>(), kin = new Map<string, Set<string>>()
  for (const { files } of commits) for (const { path, old, blob } of files) if (blob) {
    const name = fileOf(path), origin = origins.get(blob) ?? name
    origins.set(blob, origin)
    if (origin !== name && isAdded(old)) for (const [one, other] of [[name, origin], [origin, name]] as const) kin.set(one, (kin.get(one) ?? new Set()).add(other))
  }
  return { origins, kin }
}
const isAdded = (old: File['old']) => old.every(blob => blob === null)

/** Two folders made up of the files as they were and as they are, so that git compares them all in one go. */
const foldersOf = (git: Objects, pairs: ReadonlyArray<{ before: string | null; blob: string }>) => Promise.all((['before', 'blob'] as const).map(async side => (await git.list(['mktree'], pairs.flatMap(({ [side]: blob }, i) => blob ? [`100644 blob ${blob}\t${String(i).padStart(9, '0')}`] : [])))[0]!))
const DIFF = ['-w', '--no-renames', '--no-ext-diff', '--no-textconv']

/** Fills in how many lines were added to files that are not followed. */
async function countAdds(git: Objects, files: readonly File[]): Promise<void> {
  const [before, after] = await foldersOf(git, files.map(({ old, blob }) => ({ before: old[0]!, blob })))
  await git.read(['diff-tree', '--numstat', ...DIFF, before!, after!], line => { files[Number(line.slice(-9))]!.adds = parseInt(line, 10) || 0 })
}

/** Hands over what was done to files, by commit, and there by file and parent: `null` where git shows no lines, or too many. */
async function eachPatch(git: Objects, changes: ReadonlyArray<readonly File[]>, onChange: (files: readonly File[], patches: Patch[][]) => void): Promise<void> {
  const pairs = changes.flatMap((files, change) => files.flatMap(({ old, blob }) => blob ? old.map(before => ({ change, before, blob })) : []))
  const [before, after] = await foldersOf(git, pairs)
  const patches = new Map<number, Hunk[] | null>()
  let pair = 0, isInside = false, size = 0, taken = 0, passed = 0
  const takeTo = (change: number) => {
    for (const files of changes.slice(taken, change)) {
      onChange(files, files.map(({ old, blob }) => blob ? old.map(() => patches.get(passed++) ?? (patches.has(passed - 1) ? null : [])) : []))
    }
    taken = change
    for (const old of patches.keys()) if (old < passed) patches.delete(old)
  }
  await git.read(['diff-tree', '-p', '-U0', ...DIFF, before!, after!], line => {
    if (line.startsWith('diff --git ')) {
      pair = Number(line.slice(-9))
      takeTo(pairs[pair]!.change)
      patches.set(pair, [])
      isInside = false
      size = 0
    } else if (line.startsWith('@@ ')) {
      const [, start, gone = '1'] = /^@@ -(\d+)(?:,(\d+))?/.exec(line)!
      // A place without lines is named by the line before it.
      patches.get(pair)?.push({ from: gone === '0' ? Number(start) : Number(start) - 1, gone: Number(gone), texts: [] })
      isInside = true
    } else if (line.startsWith('Binary files ') || size > HUGE_FILE_LINES) patches.set(pair, null)
    else if (isInside && line.startsWith('+')) {
      size++
      patches.get(pair)?.at(-1)!.texts.push(textOf(line, 1))
    }
  })
  takeTo(changes.length)
}

const stateOf = (file: string, blob: string) => `${blob} ${file}`
/** Main has had the line; it can't be told whose it is. */
const ON_MAIN = 1, UNSURE = 2
/** In place of a line: there is none, and it is still to be found out which one it is. */
const NONE = -1, NEW = -2
/** Lines nobody else has a text of tell where they are from if they have this many letters between them. */
const TELLING = 12

/** The lines a file once had and hasn't now that have one text, also by the ones they were last seen below and above. */
type Free = { lying: number[]; above: Map<number, number[]>; below: Map<number, number[]> }
const NOTHING: Free = { lying: [], above: new Map(), below: new Map() }

/** Every line of the followed files, by a number: the lines a file has at a time are a list of them. */
class History {
  /** Who added the line first, who added or moved it last, the first commit that counts for it, and the first of those that a branch has. */
  private readonly first: File[] = []
  private readonly last: Commit[] = []
  private readonly holder: Array<File | undefined> = []
  private readonly waiter: Array<File | undefined> = []
  private readonly marks: number[] = []
  private readonly text: number[] = []
  /** The lines of another text that were above and below it when a file last had it, `NONE` at the ends of the file. */
  private readonly above: number[] = []
  private readonly below: number[] = []
  private readonly seen: number[] = []
  private turn = 0
  private readonly states = new Map<string, number[]>()
  /** How often a state is still asked for. */
  private readonly uses = new Map<string, number>()
  /** The lines of a file by their text, and the only line that has a text, `NONE` if there are several. */
  private readonly pools = new Map<string, Map<number, number[]>>()
  private readonly only = new Map<number, number>()
  /** Files whose lines are followed, and those of them whose lines can't be. */
  readonly followed = new Set<string>()
  private readonly lost = new Set<string>()
  /** What a commit took away of lines that count, and which commits it isn't known of where that went. */
  private readonly gone = new Map<Commit, Gone>()
  private readonly asked = new Set<Commit>()
  private readonly points: string[][]
  /** Commits that don't count, by the first one that counts and brought lines of theirs to main; and commits that brought lines that count, or something new to main. */
  private readonly others = new Map<Commit, Commit>()
  private readonly carriers = new Set<Commit>()
  /** Commits without which it would not be known that a commit has lines that don't count for it. */
  private readonly parts = new Map<Commit, Set<Commit>>()

  constructor(private readonly commits: readonly Commit[], private readonly fileOf: (path: string) => string, private readonly origins: ReadonlyMap<string, string>, points: number) {
    this.points = Array.from({ length: points }, () => [])
  }

  /** Goes through all that was ever done to the files `names`. */
  async follow(git: Objects, names: ReadonlySet<string>, points: readonly string[][]): Promise<void> {
    for (const name of names) this.followed.add(name)
    const changes = this.commits.map(({ files }) => files.filter(({ path }) => names.has(this.fileOf(path)))).filter(files => files.length > 0)
    const asked = changes.flatMap(files => files.flatMap(({ path, old, blob }) => [...old, blob, ...isAdded(old) ? [blob] : []].map((one, i) => stateOf(i > old.length ? this.origins.get(blob)! : this.fileOf(path), one ?? ''))))
    for (const states of [asked, ...points]) for (const state of states) this.uses.set(state, (this.uses.get(state) ?? 0) + 1)
    for (const [point, states] of points.entries()) for (const state of states) this.points[point]!.push(state)
    await eachPatch(git, changes, (files, patches) => this.take(files[0]!.commit, files, patches))
  }

  /** The files not followed yet to which a commit moved lines that count. */
  async arrivals(git: Objects): Promise<Set<string>> {
    const names = new Set<string>()
    const changes = [...this.asked].map(({ files }) => files.filter(({ path, blob }) => blob && isWritten(path) && !this.followed.has(this.fileOf(path))))
    this.asked.clear()
    await eachPatch(git, changes, (files, patches) => {
      for (const [i, { commit, path }] of files.entries()) {
        const added = (patches[i]![0] ?? []).flatMap(({ texts }) => [...texts, NONE])
        if (this.moved(added, this.gone.get(commit)!).length > 0) names.add(this.fileOf(path))
      }
    })
    return names
  }

  /** The places in `added`, a list of texts, where lines are that were taken away elsewhere: in blocks that say enough to be told. */
  private moved(added: readonly number[], { lines, at }: Gone): Array<[place: number, line: number]> {
    const found: Array<[number, number]> = []
    const isSame = (i: number, g: number) => (lines[g] ?? NONE) !== NONE && this.text[lines[g]!] === added[i]
    for (let i = 0, next = 0; i < added.length; i = Math.max(i + 1, next)) {
      let block: Array<[number, number]> = []
      for (const g of at.get(added[i]!) ?? []) {
        let from = 0, to = 1
        while (i + from > next && isSame(i + from - 1, g + from - 1)) from--
        while (isSame(i + to, g + to)) to++
        if (to - from > block.length) block = Array.from({ length: to - from }, (_, n) => [i + from + n, lines[g + from + n]!])
      }
      if (block.reduce((letters, [place]) => letters + added[place]! % 16, 0) < TELLING) continue
      found.push(...block)
      next = block.at(-1)![0] + 1
    }
    return found
  }

  /** The lines of a file at `blob`, if they are known. They are let go when nobody asks again. */
  private linesAt(name: string, blob: string | null): number[] | undefined {
    if (blob === null) return []
    const state = stateOf(name, blob)
    const lines = this.states.get(state)
    this.uses.set(state, this.uses.get(state)! - 1)
    if (this.uses.get(state) === 0) this.states.delete(state)
    return lines
  }

  /** Goes on to what the files are after `commit`, and finds out which lines it added. */
  private take(commit: Commit, files: readonly File[], patches: ReadonlyArray<readonly Patch[]>): void {
    if (this.first.length + patches.flat().reduce((sum, patch) => sum + addsOf(patch), 0) > MOST) throw new TimeUp()
    /** Letters of the lines that nobody but this commit could have written. */
    const telling = new Map<Commit, number>()
    const gone: Gone = { lines: [...this.gone.get(commit)?.lines ?? [], NONE], at: new Map() }
    const changes = files.flatMap((file, index) => {
      const name = this.fileOf(file.path)
      const old = file.old.map(blob => this.linesAt(name, blob))
      const known = this.linesAt(name, file.blob), first = isAdded(file.old) ? this.linesAt(this.origins.get(file.blob)!, file.blob) : undefined
      const same = known ?? first
      const after = file.blob === '' ? { lines: [], texts: [] } : joined(old.map((lines, parent) => lines && patches[index]![parent] ? applied(lines, patches[index]![parent]!) : null))
      if (!after) {
        this.lost.add(name)
        file.adds = Math.min(...patches[index]!.map(addsOf))
        return []
      }
      const { lines, texts } = after
      const places = lines.flatMap((line, i) => line === NEW ? [i] : [])
      file.adds = places.length
      for (const i of places) commit.sum = (commit.sum + texts[i]!) % Number.MAX_SAFE_INTEGER
      for (const [i, line] of lines.entries()) if (line !== NEW) texts[i] = this.text[line]!
      this.turn++
      for (const line of lines) if (line >= 0) this.seen[line] = this.turn
      if (commit.parents.length === 1 && commit.files.length > 1) for (const line of [...old[0] ?? [], NONE]) {
        if (line !== NONE && this.seen[line] !== this.turn) gone.lines.push(line)
        else if (gone.lines.at(-1) !== NONE) gone.lines.push(NONE)
      }
      const up = nextOther(texts, 1), down = nextOther(texts, -1)
      const keep = () => {
        if (this.uses.get(stateOf(name, file.blob))! > 0 && (!known || commit.main)) this.states.set(stateOf(name, file.blob), lines)
        for (const [i, line] of lines.entries()) [this.above[line], this.below[line]] = [lines[up[i]!] ?? NONE, lines[down[i]!] ?? NONE]
        for (const line of file.isNew ? lines : places.map(i => lines[i]!)) this.last[line] = commit
      }
      if (places.length === 0) {
        keep()
        return []
      }

      const pool = this.pools.get(name) ?? new Map<number, number[]>()
      this.pools.set(name, pool)
      const settle = (line: number, text: number) => {
        const lying = pool.get(text)
        if (!lying) pool.set(text, [line])
        else if (!lying.includes(line)) lying.push(line)
      }
      // The file, or the one it is a copy of, has been just like this before: these are the same lines.
      if (same?.length === lines.length) for (const i of places) if (this.seen[same[i]!] !== this.turn) {
        const line = same[i]!
        lines[i] = line
        this.seen[line] = this.turn
        telling.set(this.first[line]!.commit, TELLING)
        if (!known) settle(line, texts[i]!)
      }

      const free = new Map<number, Free>()
      /** Those that were last seen below or above the line that is there now. */
      const near = (i: number) => {
        const { above, below } = free.get(texts[i]!)!
        return [...above.get(lines[up[i]!] ?? NONE) ?? [], ...below.get(lines[down[i]!] ?? NONE) ?? []]
      }
      const isBelow = (i: number, other: number) => this.text[this.above[other]!] === texts[up[i]!]
      const isAbove = (i: number, other: number) => this.text[this.below[other]!] === texts[down[i]!]
      for (const i of places) {
        const text = texts[i]!
        if (lines[i] !== NEW || free.has(text)) continue
        const lying = (pool.get(text) ?? []).filter(line => this.seen[line] !== this.turn)
        free.set(text, lying.length === 0 ? NOTHING : { lying, above: groupBy(lying, line => this.above[line]!), below: groupBy(lying, line => this.below[line]!) })
        const only = this.only.get(text) ?? NONE
        if (only === NONE) continue
        const { commit: first } = this.first[only]!
        if (lying.includes(only)) telling.set(first, (telling.get(first) ?? 0) + (near(i).includes(only) ? TELLING : text % 16))
        // From a branch, in a file that was renamed on the way: between the same two lines as there.
        else if (text % 16 >= TELLING && this.seen[only] !== this.turn && isBelow(i, only) && isAbove(i, only) && !this.isBefore(first, commit)) telling.set(first, TELLING)
      }
      /** Whether somebody else was the first to write such a line here, and beside the same line: it is a copy of theirs. */
      const isCopy = (i: number) => {
        const [twin] = pool.get(texts[i]!) ?? []
        return twin !== undefined && texts[i]! % 16 >= TELLING && isNobodys(this.first[twin]!.commit) && (isBelow(i, twin) || isAbove(i, twin))
      }
      return [{ file, lines, texts, pool, places, free, near, isCopy, settle, keep, had: new Set(old.flatMap(lines => lines ?? [])) }]
    })
    const brought = this.broughtBy(commit, [...telling].flatMap(([first, letters]) => letters >= TELLING ? [first] : []))

    for (const [place, line] of gone.lines.entries()) if (line !== NONE) {
      const at = gone.at.get(this.text[line]!)
      if (!at) gone.at.set(this.text[line]!, [place])
      else if (at.length < 50) at.push(place)
    }

    for (const { file, lines, texts, pool, places, free, near, isCopy, settle, keep, had } of changes) {
      this.turn++
      for (const line of lines) if (line >= 0) this.seen[line] = this.turn
      const isFree = (line: number) => this.seen[line] !== this.turn
      const put = (i: number, line: number | undefined) => {
        if (line === undefined) return
        lines[i] = line
        this.seen[line] = this.turn
      }
      // That a common line of somebody else lay here before can be chance.
      const isChance = (line: number) => {
        const { commit: first } = this.first[line]!
        return !brought.has(first) && (commit.theirs ? !isNobodys(first) : isNobodys(first) && this.isBefore(first, commit))
      }
      const takeNear = (from: readonly number[]) => { for (const i of from) if (lines[i] === NEW) put(i, near(i).find(line => isFree(line) && !isChance(line))) }
      const take = (isIt: (line: number, first: Commit) => boolean) => {
        const fit = new Map<number, number[]>()
        for (const i of places) if (lines[i] === NEW) {
          const text = texts[i]!
          if (!fit.has(text)) fit.set(text, free.get(text)!.lying.filter(line => isFree(line) && isIt(line, this.first[line]!.commit)).reverse())
          put(i, fit.get(text)!.pop())
        }
      }
      take((line, first) => this.only.get(this.text[line]!) === line && brought.has(first))
      takeNear(places)
      takeNear([...places].reverse())
      // Gone from one place of the file and back at another: it was moved.
      take(line => had.has(line))
      if (gone.at.size > 0) for (const [i, line] of this.moved(texts.map((text, i) => lines[i] === NEW ? text : NONE), gone)) if (isFree(line)) {
        put(i, line)
        had.add(line)
        settle(line, texts[i]!)
      }
      take((_, first) => brought.has(first) && isNobodys(first))
      take((_, first) => brought.has(first))
      for (const i of places) if (lines[i] === NEW) {
        const text = texts[i]!, only = this.only.get(text) ?? NONE
        // Brought here from a branch, and moved to another file on the way.
        if (only !== NONE && text % 16 >= TELLING && isFree(only) && brought.has(this.first[only]!.commit)) {
          put(i, only)
          settle(only, text)
          continue
        }
        const line = this.first.push(file) - 1
        const isUnsure = !commit.theirs && ((only !== NONE && free.get(text)!.lying.some(isFree)) || isCopy(i) || near(i).some(other => isFree(other) && isChance(other)))
        this.text.push(text)
        this.marks.push(isUnsure ? UNSURE : 0)
        this.only.set(text, this.only.has(text) ? NONE : line)
        if (pool.has(text)) pool.get(text)!.push(line)
        else pool.set(text, [line])
        lines[i] = line
      }
      file.lines = places.flatMap(i => had.has(lines[i]!) ? [] : [lines[i]!])
      for (const line of file.lines) this.add(line, file)
      keep()
    }
    if (commit.files.length > files.length && gone.lines.some(line => line !== NONE && this.holder[line])) {
      this.gone.set(commit, gone)
      this.asked.add(commit)
    }
  }

  /** The commits that are in `commit` under another name: with the last ones of a branch it has the ones before them. */
  private broughtBy(commit: Commit, found: readonly Commit[]): Set<Commit> {
    const brought = new Set(found)
    for (const stack = found.filter(first => !this.isBefore(first, commit)); stack.length > 0;) for (const parent of stack.pop()!.parents) if (!brought.has(parent) && !this.isBefore(parent, commit)) {
      brought.add(parent)
      stack.push(parent)
    }
    return brought
  }

  private add(line: number, file: File): void {
    const { commit } = file, first = this.first[line]!.commit, had = this.marks[line]! & ON_MAIN
    if (commit.counts && first !== commit) for (const part of isNobodys(first) ? [first, this.last[line]!] : had ? [this.last[line]!] : []) if (part !== commit && !part.main) this.parts.set(commit, (this.parts.get(commit) ?? new Set()).add(part))
    if (commit.counts && commit.main && !had) this.carriers.add(commit)
    // Their own commit, made anew after somebody had copied it. Or an older one of theirs that took the line in since.
    if (commit.theirs && !first.theirs && commit.at < first.at) this.marks[line]! |= UNSURE
    if (commit.main) this.marks[line]! |= ON_MAIN
    if (!commit.counts || commit.parents.length > 1) {
      if (this.holder[line]) this.carriers.add(commit)
    } else if (!isNobodys(first)) {
      if (!had && (!this.holder[line] || this.holder[line].commit.amended)) this.holder[line] = file
      if (commit.reached && !commit.main) this.waiter[line] ??= file
    } else if (!first.counts && commit.main && !had && !first.main && !this.others.has(first)) this.others.set(first, commit)
  }

  private before: { of: Commit; commits: Set<Commit> } | undefined
  /** Whether `commit` was made on top of `first`. */
  private isBefore(first: Commit, commit: Commit): boolean {
    if (this.before?.of !== commit) {
      const commits = new Set<Commit>()
      for (const stack = [commit]; stack.length > 0;) for (const parent of stack.pop()!.parents) if (!commits.has(parent)) {
        commits.add(parent)
        stack.push(parent)
      }
      this.before = { of: commit, commits }
    }
    return this.before.commits.has(first)
  }

  answer(isCounted: (file: File) => boolean): Whose {
    const named = ({ sha, at, version }: Commit) => ({ sha, at, version })
    const works = new Map(this.commits.filter(({ credited, parents }) => credited && parents.length < 2).map(commit => [commit, { ...named(commit), key: `${commit.at} ${commit.sum}`, added: 0, present: this.points.map(() => 0), waiting: 0, leftOut: 0, why: null, parts: lastOf([...this.parts.get(commit) ?? []]) } as Work]))
    const counted = new Set<File>()
    // Of files that nobody follows it is known what main has had of them, and who was the first to add that.
    const told = new Set(this.commits.flatMap(({ main, files }) => main ? files.flatMap(({ path, blob }) => this.followed.has(this.fileOf(path)) ? [] : [stateOf(this.fileOf(path), blob)]) : []))
    for (const [commit, work] of works) {
      if (!commit.counts) {
        // It brought commits to main that are counted: it is not left out.
        if (!this.carriers.has(commit)) work.why = 'others'
        continue
      }
      let adds = 0, unknown = 0, isElsewhere = commit.amended
      for (const file of commit.files) {
        const name = this.fileOf(file.path), isLost = this.lost.has(name), counts = !isLost && isCounted(file)
        if (counts) {
          counted.add(file)
          adds += file.lines.length
        }
        if (isLost ? commit.main : told.delete(stateOf(name, file.blob))) work.leftOut += file.adds
        else if (!isLost) for (const line of file.lines) {
          const marks = this.marks[line]!, first = this.first[line]!.commit
          if (marks & ON_MAIN || this.waiter[line]) isElsewhere = true
          if (first === commit && isNobodys(first)) unknown += counts ? 1 : 0
          else if (marks & ON_MAIN && this.holder[line] === file) counts && !(marks & UNSURE) ? work.added++ : work.leftOut++
          else if (!(marks & ON_MAIN) && this.waiter[line] === file && counts) work.waiting++
        }
      }
      if (work.added > 0) work.leftOut += unknown
      else if (unknown > 0) work.why = commit.cut ? 'unclear' : 'mixed'
      else if (adds === 0 || (commit.main && !this.carriers.has(commit))) work.why = commit.reached && work.leftOut === 0 ? 'no-lines' : null
      else if (!commit.reached && !isElsewhere) work.why = 'dropped'
    }
    for (const [point, states] of this.points.entries()) {
      this.turn++
      for (const line of states.flatMap(state => this.states.get(state) ?? [])) {
        if (this.seen[line] === this.turn) continue
        this.seen[line] = this.turn
        const file = this.holder[line]
        if (file && counted.has(file) && this.marks[line] === ON_MAIN) works.get(file.commit)!.present[point]!++
      }
    }
    return { works: [...works.values()], others: [...this.others].map(([first, by]) => ({ ...named(first), why: first.theirs ? 'others' : 'no-session', by: by.sha })) }
  }
}

/** A line that such a commit was the first to add is never counted. */
const isNobodys = (first: Commit) => !first.own || first.shared || first.cut

/** Those of the commits that none of the others was made on top of. */
function lastOf(commits: readonly Commit[]): string[] {
  const under = new Set<Commit>()
  for (const stack = [...commits]; stack.length > 0;) for (const parent of stack.pop()!.parents) if (!parent.main && !under.has(parent)) {
    under.add(parent)
    stack.push(parent)
  }
  return commits.flatMap(commit => under.has(commit) ? [] : [commit.sha])
}

/** For each line the place of the next one before it (after it if `way` is -1) that has another text: of several alike git can't tell which one is new. */
function nextOther(texts: readonly number[], way: 1 | -1): number[] {
  const places = new Array<number>(texts.length)
  for (let i = way === 1 ? 0 : texts.length - 1; i >= 0 && i < texts.length; i += way) places[i] = texts[i - way] === texts[i] ? places[i - way]! : i - way
  return places
}

type Lines = { lines: number[]; texts: number[] }
/** The lines of a file after a patch, with the texts of the new ones. */
function applied(old: readonly number[], hunks: readonly Hunk[]): Lines {
  const lines: number[] = [], texts: number[] = []
  let at = 0
  const keep = (until: number) => {
    for (; at < until; at++) {
      lines.push(old[at]!)
      texts.push(0)
    }
  }
  for (const { from, gone, texts: added } of hunks) {
    keep(from)
    at += gone
    for (const text of added) {
      lines.push(NEW)
      texts.push(text)
    }
  }
  keep(old.length)
  return { lines, texts }
}

/** The lines of a file as each parent of its commit has them: only what none has is new, and what several have is the one that was there first. */
function joined(sides: ReadonlyArray<Lines | null>): Lines | null {
  return sides.reduce((all, side) => all && side && {
    lines: all.lines.map((line, i) => line === NEW || side.lines[i] === NEW ? Math.max(line, side.lines[i]!) : Math.min(line, side.lines[i]!)),
    texts: all.texts,
  })
}
