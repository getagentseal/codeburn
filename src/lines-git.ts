import { spawn, type ChildProcess } from 'child_process'
import { createHash } from 'crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { availableParallelism, devNull, tmpdir } from 'os'
import { join } from 'path'

import type { Carrier } from './yield.js'

/** One git command on one file. A file that takes longer is left out. */
const COMMAND_MS = 60_000
const AT_ONCE = Math.max(2, Math.min(8, availableParallelism() - 2))
/** Longer lines are cut while reading: only their number and start matter. */
const LONG_LINE = 64 * 1024
/** A file that gains more lines than this in one commit is data or generated, not written. */
export const LARGE_FILE_LINES = 10_000
/** Fewer in one file can be the same by chance. */
const ENOUGH_LINES = 10

export class TimeUp extends Error {}

type Range = readonly [line: number, count: number]
/** `files` as the diff has them, `wrote` as blame does; `texts` stands for what each file gained; `born` are new in a commit that also removed a file, so that they can hold its lines. */
type Patch = { files: Map<string, Range[]>; wrote: Map<string, Range[]>; texts: Map<string, string>; hash: string; born: string[] }
/** Lines `sha` wrote, from `line` of `path` on. */
type Spot = { sha: string; path: string; line: number }
/** `count` of them, found at line `at` of the file asked about. */
type Piece = Spot & { at: number; count: number }
/** Lines `at` and on that a main commit has in a file are the lines `to` wrote. */
type Link = { at: number; count: number; to: Spot }
/** A commit that removes a file may have moved it to any file it adds. */
type Move = { gone: string[]; added: string[] }
/** Lines `at` and on of one file are the lines `to` and on of another. */
type Same = { at: number; to: number; count: number }
type Change = Move & { sha: string; changed: string[] }

/** What stands at the lines of a file, found by line. */
class Rows<T extends { at: number; count: number }> {
  private readonly rows: T[] = []
  /** For each row, how far it and those before it reach. */
  private reach: number[] | null = null

  constructor(rows: Iterable<T> = []) {
    for (const row of rows) this.rows.push(row)
  }

  add(row: T): void {
    this.rows.push(row)
    this.reach = null
  }

  each(visit: (row: T) => void): void {
    this.rows.forEach(visit)
  }

  /** From the first to the last row that shares lines with the `count` from `at` on: which ones. */
  shared(at: number, count: number, visit: (row: T, from: number, count: number) => void): void {
    if (!this.reach) {
      this.rows.sort((a, b) => a.at - b.at)
      let end = 0
      this.reach = this.rows.map(row => end = Math.max(end, row.at + row.count))
    }
    let low = 0
    for (let high = this.rows.length; low < high;) {
      const middle = (low + high) >> 1
      if (this.reach[middle]! <= at) low = middle + 1
      else high = middle
    }
    for (let row; (row = this.rows[low]) && row.at < at + count; low++) {
      const from = Math.max(at, row.at)
      const to = Math.min(at + count, row.at + row.count)
      if (from < to) visit(row, from, to - from)
    }
  }

  /** Every two rows that share lines. */
  twice(visit: (row: T, other: T, from: number, count: number) => void): void {
    for (const row of [...this.rows]) this.shared(row.at, row.count, (other, from, count) => { if (other !== row) visit(row, other, from, count) })
  }
}

const TEMPORARY = 'codeburn-lines-'
const DAY_MS = 24 * 60 * 60 * 1000

/** The folders of runs that were killed. */
export function sweepTemporary(): void {
  for (const name of existsSync(tmpdir()) ? readdirSync(tmpdir()) : []) {
    if (!name.startsWith(TEMPORARY)) continue
    const dir = join(tmpdir(), name)
    try {
      if (statSync(dir).mtimeMs < Date.now() - DAY_MS) rmSync(dir, { recursive: true, force: true })
    } catch { /* another run's */ }
  }
}

const open = new Set<Objects>()
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
function leave(signal: NodeJS.Signals): void {
  for (const git of open) git.close()
  process.kill(process.pid, signal)
}

/** The list of commits a clone was cut off at. */
export const shallowOf = (repos: readonly string[]): string | undefined => repos.map(repo => join(repo, 'shallow')).find(existsSync)

/** Paths are kept byte for byte, one character per byte, so a name in any encoding stays itself. */
const asArgument = (path: string): string => {
  const name = Buffer.from(path, 'latin1').toString('utf-8')
  if (Buffer.from(name, 'utf-8').toString('latin1') !== path) throw new Error('a file name that is not UTF-8')
  return name
}

const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' }
const unquoted = (path: string): string => !path.startsWith('"') ? path
  : path.slice(1, path.lastIndexOf('"')).replace(/\\([0-7]{3}|.)/g, (_, c: string) => c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : ESCAPES[c] ?? c)

/** In percent. A file as much like the one it was made from is its successor, whichever other file was like it as well. */
const ALIKE = 90
const DIFF = ['diff-tree', '-r', '-p', '-U0', '-w', '-M', '-l10000', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all']
/** The path of a `---` or `+++` line, empty for no file. */
const named = (line: string, side: 'a/' | 'b/'): string => {
  const name = unquoted(line.slice(4).replace(/\t$/, ''))
  return name.startsWith(side) ? name.slice(2) : ''
}
const hunkOf = (line: string) => {
  const [, old, minus = '1', start, plus = '1'] = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line) ?? []
  return { old: Number(old), minus: Number(minus), start: Number(start), plus: Number(plus) }
}

/**
 * Git over the objects of one repository, or of several copies of it, and
 * nothing else of them: an empty folder of our own stands in for the
 * repository, so its config, hooks, text converters, index and refs are never
 * read. Objects git makes go there too.
 */
class Objects {
  private readonly dir = mkdtempSync(join(tmpdir(), TEMPORARY))
  private readonly env: NodeJS.ProcessEnv
  private readonly children = new Set<ChildProcess>()
  private running = 0
  private readonly waiting: Array<() => void> = []
  /** Of every commit blame named: when it was written, and when it became this commit. */
  private readonly times = new Map<string, { wrote: number; made: number; author: string; copied: boolean }>()

  constructor(repos: readonly string[], private readonly deadline: number, sha256: boolean) {
    if (open.size === 0) for (const signal of SIGNALS) process.once(signal, leave)
    open.add(this)
    for (const name of ['objects/info', 'refs']) mkdirSync(join(this.dir, name), { recursive: true })
    writeFileSync(join(this.dir, 'objects', 'info', 'alternates'), repos.map(repo => `${JSON.stringify(join(repo, 'objects'))}\n`).join(''))
    writeFileSync(join(this.dir, 'HEAD'), 'ref: refs/heads/none\n')
    writeFileSync(join(this.dir, 'config'), `[core]\nrepositoryformatversion = 1\nbare = true\nquotePath = false\nprecomposeunicode = false\n[diff]\nrenameLimit = 1000\n${sha256 ? '[extensions]\nobjectformat = sha256\n' : ''}`)
    const shallow = shallowOf(repos)
    if (shallow) copyFileSync(shallow, join(this.dir, 'shallow'))
    this.env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
      HOME: this.dir, XDG_CONFIG_HOME: this.dir, LC_ALL: 'C',
      GIT_DIR: this.dir,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    }
  }

  close(): void {
    for (const child of this.children) child.kill('SIGKILL')
    rmSync(this.dir, { recursive: true, force: true })
    open.delete(this)
    if (open.size === 0) for (const signal of SIGNALS) process.removeListener(signal, leave)
  }

  /** Each line git prints. Fails when git does, `TimeUp` when the whole reading is out of time. */
  async read(args: string[], onLine: (line: string) => void, input: readonly string[] = [], end = '\n', inputEnd = end): Promise<void> {
    if (this.running >= AT_ONCE) await new Promise<void>(resolve => this.waiting.push(resolve))
    else this.running++
    try {
      await this.run(args, onLine, input.map(line => line + inputEnd).join(''), end)
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.running--
    }
  }

  private run(args: string[], onLine: (line: string) => void, input: string, end: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const left = this.deadline - Date.now()
      if (left <= 0) return reject(new TimeUp())
      const child = spawn('git', args, { cwd: this.dir, env: this.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      this.children.add(child)
      const timer = setTimeout(() => child.kill('SIGKILL'), Math.min(left, COMMAND_MS))
      let rest = ''
      child.stdout.setEncoding('latin1')
      child.stdout.on('data', (chunk: string) => {
        let from = 0
        for (let to; (to = chunk.indexOf(end, from)) !== -1; from = to + 1) {
          onLine(rest + chunk.slice(from, to))
          rest = ''
        }
        rest = (rest + chunk.slice(from)).slice(0, LONG_LINE)
      })
      child.stdin.on('error', () => {})
      child.stdin.end(input, 'latin1')
      child.on('error', error => { clearTimeout(timer); this.children.delete(child); reject(error) })
      child.on('close', code => {
        clearTimeout(timer)
        this.children.delete(child)
        if (rest) onLine(rest)
        if (code === 0) resolve()
        else reject(Date.now() >= this.deadline ? new TimeUp() : new Error(`git ${args[0]} failed`))
      })
    })
  }

  async list(args: string[], input: readonly string[] = [], end = '\n', inputEnd = end): Promise<string[]> {
    const lines: string[] = []
    await this.read(args, line => { if (line) lines.push(line) }, input, end, inputEnd)
    return lines
  }

  /** The lines each commit added, by its own change; `<commit> <base>` compares with `base` instead. Merges have none. */
  async patches(commits: readonly string[], options: readonly string[] = []): Promise<Map<string, Patch>> {
    const patches = new Map<string, Patch>()
    let files = new Map<string, Range[]>()
    let hash = createHash('sha1')
    let texts = new Map<string, string>()
    let text = createHash('sha1')
    let sha = ''
    let path = ''
    let link = false
    let left = 0
    let gone = false
    let fresh = false
    let born: string[] = []
    const finishFile = () => {
      if (!path) return
      const all = text.digest('hex')
      text = createHash('sha1')
      if (files.has(path)) texts.set(path, all)
      hash.update(`\n${path}\n${all}`, 'latin1')
      path = ''
    }
    const finish = () => {
      finishFile()
      if (sha) patches.set(sha, { files, wrote: files, texts, hash: hash.digest('hex'), born: gone ? born : [] })
    }
    if (commits.length === 0) return patches
    await this.read([...DIFF, ...options, '--stdin', '--root'], line => {
      if (left > 0) {
        if (line[0] === '\\') return
        left--
        if (line[0] === '+') text.update(`${line}\n`, 'latin1')
      } else if (/^[0-9a-f]{40,64}$/.test(line)) {
        finish()
        sha = line
        files = new Map()
        texts = new Map()
        hash = createHash('sha1')
        gone = false
        born = []
      } else if (line.startsWith('diff --git ')) {
        finishFile()
        link = false
        fresh = false
      } else if (/^(index .*|new file mode|new mode) 120000$/.test(line)) {
        link = true
      } else if (line.startsWith('deleted file mode ')) {
        gone = true
      } else if (line.startsWith('similarity index ')) {
        gone = true
        fresh = parseInt(line.slice('similarity index '.length)) < ALIKE
      } else if (line.startsWith('new file mode ')) {
        fresh = true
      } else if (line.startsWith('+++ ')) {
        path = named(line, 'b/')
      } else if (line.startsWith('@@ ')) {
        const { minus, start, plus } = hunkOf(line)
        left = minus + plus
        if (!path || link || plus === 0) return
        const ranges = files.get(path)
        if (ranges) return void ranges.push([start, plus])
        files.set(path, [[start, plus]])
        if (fresh) born.push(path)
      }
    }, commits)
    finish()
    return patches
  }

  /** Lines that stayed the same from `before` to `after`, for each file that did change (null when `after` lacks it): line `at` became line `to`. */
  async kept(before: string, after: string): Promise<Map<string, { path: string; rows: Rows<Same> } | null>> {
    const files = new Map<string, { path: string; rows: Rows<Same> } | null>()
    let old = ''
    let rows = new Rows<Same>()
    let [at, to, left] = [1, 1, 0]
    const finish = () => { if (files.get(old)) rows.add({ at, to, count: Number.MAX_SAFE_INTEGER / 2 }) }
    await this.read([...DIFF, before, after], line => {
      if (left > 0) {
        if (line[0] !== '\\') left--
      } else if (line.startsWith('diff --git ')) {
        finish()
        ;[old, at, to] = ['', 1, 1]
        rows = new Rows()
      } else if (line.startsWith('rename from ')) {
        old = unquoted(line.slice('rename from '.length))
      } else if (line.startsWith('rename to ')) {
        files.set(old, { path: unquoted(line.slice('rename to '.length)), rows })
      } else if (line.startsWith('--- ')) {
        old = named(line, 'a/')
      } else if (line.startsWith('+++ ')) {
        const path = named(line, 'b/')
        if (old) files.set(old, path ? { path, rows } : null)
      } else if (line.startsWith('@@ ')) {
        const hunk = hunkOf(line)
        const from = hunk.minus === 0 ? hunk.old + 1 : hunk.old
        if (from > at) rows.add({ at, to, count: from - at })
        at = from + hunk.minus
        to = (hunk.plus === 0 ? hunk.start + 1 : hunk.start) + hunk.plus
        left = hunk.minus + hunk.plus
      }
    })
    finish()
    return files
  }

  /** The lines of a file that one of `wanted` wrote, whitespace changes aside; `until` and what came before it are not looked at. */
  async blame(commit: string, path: string, until: string | null, wanted: { has(sha: string): boolean }): Promise<Piece[]> {
    const pieces: Piece[] = []
    let head: [string, number, number, number] | null = null
    let of = { wrote: 0, made: 0, author: '', copied: false }
    await this.read(['blame', '--incremental', '-w', '--no-textconv', commit, ...(until ? [`^${until}`] : []), '--', asArgument(path)], line => {
      const found = /^([0-9a-f]{40,64}) (\d+) (\d+) (\d+)$/.exec(line)
      if (found) head = [found[1]!, Number(found[2]), Number(found[3]), Number(found[4])]
      else if (head && line.startsWith('author-mail ')) this.times.set(head[0], of = { wrote: 0, made: 0, author: line.slice(12), copied: false })
      else if (line.startsWith('author-time ')) of.wrote = Number(line.slice(12))
      // Somebody else's commit, copied: it was not written here before that.
      else if (line.startsWith('committer-mail ')) of.copied = line.slice(15) !== of.author
      else if (line.startsWith('committer-time ')) {
        of.made = Number(line.slice(15))
        if (of.copied) of.wrote = of.made
      }
      else if (head && line.startsWith('filename ')) {
        if (wanted.has(head[0])) pieces.push({ sha: head[0], path: unquoted(line.slice(9)), line: head[1], at: head[2], count: head[3] })
        head = null
      }
    })
    return pieces
  }

  /** Whether main had a line before the branch wrote it, so that the branch has it from there. */
  hadFirst(main: string, branch: string): boolean {
    const [there, here] = [this.times.get(main), this.times.get(branch)]
    // An amended commit keeps its first date, but can have taken in what somebody else wrote since.
    return !!there && !!here && there.made < (there.author === here.author ? here.wrote : here.made)
  }

  /** Every commit after `since` up to `commit`, with the paths it changed against all of its parents. */
  async changes(commit: string, since: string | null): Promise<Change[]> {
    const commits: Change[] = []
    const placed = new Set<Change>()
    let status: string | null = null
    await this.read(['log', '-z', '--raw', '-c', '--no-renames', '--no-abbrev', '--format=%x01%H', commit, ...(since ? [`^${since}`] : [])], token => {
      if (status !== null) {
        const last = commits[commits.length - 1]!
        ;(/^D+$/.test(status) ? last.gone : status.includes('A') ? last.added : last.changed).push(token)
        if (/^A{2,}$/.test(status)) placed.add(last)
        status = null
        return
      }
      const text = token.replace(/^\n/, '')
      if (text.startsWith('\x01')) commits.push({ sha: text.slice(1), gone: [], added: [], changed: [] })
      else if (text.startsWith(':')) status = text.slice(text.lastIndexOf(' ') + 1)
    }, [], '\0')
    // A merge puts a file one side added into a folder the other renamed; only against that side was it moved.
    await Promise.all([...placed].map(async change => {
      const names = await this.list(['diff-tree', '-r', '-z', '-m', '--no-commit-id', '--name-only', '--no-renames', '--diff-filter=D', change.sha], [], '\0')
      change.gone.push(...names)
    }))
    return commits
  }

  /** The files of folders that don't count which one of `commits`, the newest first, moved there from where they did. */
  async movedOut(commits: readonly Change[]): Promise<Set<string>> {
    const moved = new Set<string>()
    const can = commits.filter(({ gone, added }) => gone.some(isWritten) && added.some(path => !isWritten(path))).map(({ sha }) => sha).reverse()
    const parts = can.length > 0 ? await this.list(['diff-tree', '-r', '-z', '-M', '-l10000', '--diff-filter=R', '--name-status', '--no-commit-id', '--stdin'], can, '\0', '\n') : []
    for (let index = 0; index < parts.length; index += 3) {
      const [from, to] = [parts[index + 1]!, parts[index + 2]!]
      if (!isWritten(to) && (isWritten(from) || moved.has(from))) moved.add(to)
    }
    return moved
  }

  /** The last commit that all of `commits` have in common. */
  async fork(commits: readonly string[]): Promise<string | null> {
    if (commits.length < 2) return commits[0] ?? null
    return (await this.list(['merge-base', '--octopus', ...commits]).catch((error: unknown) => { if (error instanceof TimeUp) throw error; return [] }))[0] ?? null
  }

  /** The lines each commit wrote, told by blame where the diff alone can take a moved file for another: main is read by blame, and the two have to agree. */
  async settle(patches: ReadonlyMap<string, Patch>, unknown: Set<string>): Promise<void> {
    await Promise.all([...patches].flatMap(([sha, patch]) => patch.born.filter(isWritten).map(async path => {
      try {
        const lines = (await this.blame(sha, path, `${sha}^`, new Set([sha]))).map(({ at, count }): Range => [at, count]).sort((a, b) => a[0] - b[0])
        if (patch.wrote === patch.files) patch.wrote = new Map(patch.files)
        if (lines.length > 0) patch.wrote.set(path, lines)
        else patch.wrote.delete(path)
      } catch (error) {
        if (error instanceof TimeUp) throw error
        unknown.add(path)
      }
    })))
  }
}

/** Every path that one of `paths` became, or when looking `back`, came from. */
function follow(paths: Set<string>, moves: readonly Move[], back = false): void {
  for (let grew = true; grew;) {
    grew = false
    for (const { gone, added } of moves) {
      const [from, to] = back ? [added, gone] : [gone, added]
      if (to.every(path => paths.has(path)) || !from.some(path => paths.has(path))) continue
      for (const path of to) paths.add(path)
      grew = true
    }
  }
}

/** Numbers every counted line, so one byte each says whether it was seen. */
class Ledger {
  size = 0
  private readonly spans = new Map<string, Rows<{ at: number; count: number; from: number }>>()

  add(sha: string, path: string, ranges: readonly Range[]): void {
    this.spans.set(`${sha}\0${path}`, new Rows(ranges.map(([at, count]) => {
      this.size += count
      return { at, count, from: this.size - count }
    })))
  }

  find({ sha, path, line }: Spot): number | undefined {
    let found: number | undefined
    this.spans.get(`${sha}\0${path}`)?.shared(line, 1, span => { found = span.from + line - span.at })
    return found
  }

  mark(marks: Uint8Array, { sha, path, line }: Spot, count: number): void {
    this.spans.get(`${sha}\0${path}`)?.shared(line, count, (span, start, shared) => marks.fill(1, span.from + start - span.at, span.from + start - span.at + shared))
  }

  markPaths(marks: Uint8Array, paths: ReadonlySet<string>): void {
    for (const [key, spans] of this.spans) {
      if (paths.has(key.slice(key.indexOf('\0') + 1))) spans.each(span => marks.fill(1, span.from, span.from + span.count))
    }
  }
}

const size = (ranges: readonly Range[]) => ranges.reduce((sum, [, count]) => sum + count, 0)

/** The two lists of lines, one after the other, as pairs: the nth line of `a` is the nth of `b`. Null when they differ in number. */
function pairs(a: readonly Range[], b: readonly Range[]): Array<{ a: number; b: number; count: number }> | null {
  if (size(a) !== size(b)) return null
  const found = []
  for (let i = 0, j = 0, x = 0, y = 0; i < a.length && j < b.length;) {
    const count = Math.min(a[i]![1] - x, b[j]![1] - y)
    found.push({ a: a[i]![0] + x, b: b[j]![0] + y, count })
    x += count
    y += count
    if (x === a[i]![1]) { i++; x = 0 }
    if (y === b[j]![1]) { j++; y = 0 }
  }
  return found
}

const LOCK_FILE = /(^|\/)([^/]*[.-])?lock(\.(json|ya?ml|hcl))?$|\.lock(b|file)$|(^|\/)(go\.sum|npm-shrinkwrap\.json|package\.resolved|cartfile\.resolved)$/i
const VENDORED = /(^|\/)(node_modules|bower_components|jspm_packages|vendor|vendored|third[_-]?party|pods|carthage|\.yarn|\.?venv|site-packages|dist|\.next|coverage|__generated__|__snapshots__)\//i
const GENERATED = /\.(min\.(js|css|mjs|cjs)|map|snap|designer\.cs|freezed\.dart)$|([._]pb2?(_grpc)?|[._](g|gen|generated))\.[a-z]+$/i

/** Lock files, copied-in packages and generated files say nothing about what a session wrote. */
export const isWritten = (path: string): boolean => !LOCK_FILE.test(path) && !VENDORED.test(path) && !GENERATED.test(path)

/** `squashOf` is the branch of a commit that is its squash, when others have commits there. */
export type RepoCommit = { sha: string; at: number; carrier?: Carrier; squashOf?: Carrier }
export type RepoWork = {
  sha: string
  /** The same for every copy of one change, whatever its id. */
  key: string
  added: number
  /** How many of the added lines main still had at each point; the last is now. */
  present: number[]
  /** Its lines in lock, copied-in, generated and very large files, and in files that could not be followed. */
  leftOut: number
  /** It has a change of its own, but none that adds a line that counts. */
  bare: boolean
}
export type RepoAnswer = {
  works: RepoWork[]
  /** Commits not on main yet; `present` is empty. */
  loose: RepoWork[]
  /** Commits whose own change is not known: the start of a shallow clone, or no history in common with main. */
  unclear: string[]
  /** Commits of others whose lines a commit that is counted brought to main. */
  others: string[]
}

/**
 * How many lines each commit added and how many of them git still attributes
 * to it on main, now and at each of `ends` (milliseconds; the last is now and
 * reads the tip). `commits` are on main or have a `carrier` there; of the ones
 * `waiting` elsewhere only the added lines are counted. The lines of `others`
 * are nobody's here, whoever squashed them. `repos` are the copies of one
 * repository; a shallow one has to come alone.
 */
export async function readRepository(repos: readonly string[], tips: ReadonlyArray<{ sha: string }>, commits: readonly RepoCommit[], waiting: readonly string[], others: { has(sha: string): boolean }, ends: readonly number[], deadline: number, onPoint: () => void = () => {}): Promise<RepoAnswer> {
  const git = new Objects(repos, deadline, tips[0]!.sha.length === 64)
  try {
    return await readObjects(git, shallowOf(repos), tips, commits, waiting, others, ends, onPoint)
  } finally {
    git.close()
  }
}

/**
 * Which of `pairs` are a branch and its squash: merging `tip` into what main
 * was before gives exactly what `main` has. An older git than 2.40 can't tell: there
 * those that added the same lines to the same files, and unless `few` will do, not only a few.
 */
export async function squashesOf(repo: string, pairs: ReadonlyArray<{ main: string; tip: string; few?: boolean }>, deadline: number): Promise<boolean[]> {
  if (pairs.length === 0) return []
  const git = new Objects([repo], deadline, pairs[0]!.main.length === 64)
  try {
    const trees = new Map((await git.list(['log', '--no-walk=unsorted', '--stdin', '--format=%H %T'], pairs.map(({ main }) => main))).map(line => line.split(' ') as [string, string]))
    const fits: boolean[] = []
    // For each: whether it went without a conflict, the tree, and with a conflict its files, until an empty one.
    let record: string[] = []
    await git.read(['merge-tree', '--write-tree', '--stdin', '--no-messages'], part => {
      if (part) return void record.push(part)
      fits.push(record[0] === '1' && record[1] === trees.get(pairs[fits.length]!.main))
      record = []
    }, pairs.map(({ main, tip }) => `${main}^ ${tip}`), '\0', '\n').catch((error: unknown) => { if (error instanceof TimeUp) throw error })
    if (fits.length === pairs.length) return fits
    const wrote = await git.patches([...new Set(pairs.map(({ main }) => main))])
    return await Promise.all(pairs.map(async ({ main, tip, few }) => {
      const patch = wrote.get(main)
      if (![...patch?.files.values() ?? []].some(ranges => few || size(ranges) >= ENOUGH_LINES)) return false
      const base = await git.fork([`${main}^`, tip])
      return base !== null && (await git.patches([`${tip} ${base}`])).get(tip)?.hash === patch!.hash
    }))
  } finally {
    git.close()
  }
}

/** Lines are linked by the commit and the path that main has them under. */
const shaOf = (key: string) => key.slice(0, key.indexOf('\0'))

async function readObjects(git: Objects, shallow: string | undefined, tips: ReadonlyArray<{ sha: string }>, commits: readonly RepoCommit[], waiting: readonly string[], others: { has(sha: string): boolean }, ends: readonly number[], onPoint: () => void): Promise<RepoAnswer> {
  // The first commit of a shallow clone looks as if it had added every file.
  const cutAt = new Set(shallow ? readFileSync(shallow, 'utf-8').split('\n') : [])
  const known = commits.filter(commit => !cutAt.has(commit.sha) && !commit.carrier?.mains.some(main => cutAt.has(main)))
  const patches = await git.patches([...new Set([...known.flatMap(commit => [commit.sha, ...commit.carrier?.mains ?? [], ...commit.squashOf ? [commit.squashOf.tip] : []]), ...waiting.filter(sha => !cutAt.has(sha))])])
  const unknown = new Set<string>()
  await git.settle(patches, unknown)

  // --- Where the lines of a branch commit are on main when main has them under another commit ---
  const links = new Map<string, Rows<Link>>()
  const addLink = (key: string, link: Link) => {
    const rows = links.get(key)
    if (rows) rows.add(link)
    else links.set(key, new Rows([link]))
  }
  const undone: Array<Spot & { count: number }> = []
  const covered = new Set<string>()
  const changes = new Map<string, string>()
  const moves: Move[] = []
  const carried = new Map<string, { carrier: Carrier; members: RepoCommit[] }>()
  for (const commit of known) {
    const carrier = commit.carrier ?? commit.squashOf
    if (!carrier) continue
    const key = [carrier.mains[0], carrier.tip, carrier.base].join()
    if (!carried.has(key)) carried.set(key, { carrier, members: [] })
    if (commit.carrier) carried.get(key)!.members.push(commit)
  }
  const credited = new Set([...carried.values()].flatMap(({ members }) => members.map(member => member.sha)))
  // Where two hold the same lines the first one keeps them: the one that began first, and of an amended or rebased branch the fuller, newer one.
  const groups = [...carried.values()].map(group => ({ ...group, times: group.members.map(({ at }) => at).sort((a, b) => a - b) }))
    .sort((a, b) => (a.times[0] ?? 0) - (b.times[0] ?? 0) || b.times.length - a.times.length || (b.times.at(-1) ?? 0) - (a.times.at(-1) ?? 0))
  const plans = await Promise.all(groups.map(async ({ carrier }) => ({ carrier, found: await linksOf(git, carrier, patches) })))
  const unclear = commits.filter(commit => !known.includes(commit)).map(commit => commit.sha)
  const direct = new Set(known.flatMap(commit => commit.carrier ? [] : [commit.sha]))
  const theirs = new Set<string>()
  const idle: string[] = []
  for (const [index, { carrier, found }] of plans.entries()) {
    const { members } = groups[index]!
    if (!found) {
      unclear.push(...members.map(member => member.sha))
      continue
    }
    if (found === 'nothing') {
      idle.push(...members.map(member => member.sha))
      continue
    }
    for (const { key, link } of found.links) {
      const [sha = '', path = ''] = key.split('\0')
      if (!direct.has(sha) || !others.has(link.to.sha)) continue
      undone.push({ sha, path, line: link.at, count: link.count })
      theirs.add(link.to.sha)
    }
    const list = found.links.filter(({ link }) => credited.has(link.to.sha))
    // Copies of one change (a commit rebased or amended before its merge) lead to the same lines: the first one holds them.
    const copies = new Set<string>()
    for (const { key, link } of list) links.get(key)?.shared(link.at, link.count, other => { if (other.to.sha !== link.to.sha) copies.add(link.to.sha) })
    const linked = new Set(list.map(({ link }) => link.to.sha))
    const change = (sha: string) => `${carrier.mains[0]} ${patches.get(sha)?.hash}`
    const fresh = [...found.branch].filter(sha => credited.has(sha) && !copies.has(sha) && (linked.has(sha) || copies.size === 0) && (changes.get(change(sha)) ?? sha) === sha)
    for (const sha of fresh) {
      covered.add(sha)
      changes.set(change(sha), sha)
    }
    for (const { key, link } of list) if (covered.has(link.to.sha) && !copies.has(link.to.sha)) addLink(key, link)
    for (const path of found.unknown) unknown.add(path)
    for (const spot of found.undone) undone.push(spot)
    for (const move of found.moves) moves.push(move)
  }
  // Of several versions of one line the one on main itself holds it.
  const counted = [...known.filter(commit => !commit.carrier), ...known.filter(commit => commit.carrier && covered.has(commit.sha))]

  // --- The lines each commit added ---
  const attributes = await generatedPaths(git, tips[0]!.sha, new Set([...patches.values()].flatMap(patch => [...patch.wrote.keys()])))
  const isCounted = (path: string, lines: number) => isWritten(path) && !attributes.has(path) && lines <= LARGE_FILE_LINES
  const ledger = new Ledger()
  // What a commit added to a file, which a copy of it by a cherry-pick or a rebase added as well.
  const copies = new Map<string, Array<{ from: number; lines: number }>>()
  const works = counted.map(({ sha, at }) => {
    const patch = patches.get(sha)
    const from = ledger.size
    let leftOut = 0
    for (const [path, ranges] of patch?.wrote ?? []) {
      const lines = size(ranges)
      if (isCounted(path, lines)) {
        const same = `${at} ${lines} ${patch!.texts.get(path)} ${path}`
        copies.set(same, [...copies.get(same) ?? [], { from: ledger.size, lines }])
        ledger.add(sha, path, ranges)
      } else leftOut += lines
    }
    return { sha, key: patch?.hash ?? '', from, to: ledger.size, leftOut, bare: !!patch && ledger.size === from }
  })

  // --- What main has of them ---
  const seen = ends.map(() => new Uint8Array(ledger.size))
  const note = (marks: Uint8Array, spot: Spot, count: number, depth = 0) => {
    ledger.mark(marks, spot, count)
    if (depth < 5) links.get(`${spot.sha}\0${spot.path}`)?.shared(spot.line, count, ({ at, to }, from, shared) => note(marks, { ...to, line: to.line + from - at }, shared, depth + 1))
  }
  let pending = new Set([...direct, ...[...links.keys()].map(shaOf)])
  for (const { sha: tip } of tips) {
    if (pending.size === 0) break
    const elsewhere = new Set(await git.list(['rev-list', '--stdin'], [...pending, `^${tip}`]))
    const here = new Set([...pending].filter(sha => !elsewhere.has(sha)))
    pending = new Set([...pending].filter(sha => elsewhere.has(sha)))
    if (here.size === 0) continue
    const start = await startOf(git, tip, here)
    const known = new Set([...here, ...covered])
    let returned = await returnedOf(git, [tip, ...covered], start.before, known)
    for (const { key } of returned.links) here.add(shaOf(key))
    const joins = await joinsOf(git, tip, start.before, here, patches)
    // A revert can put back lines that only one of these ties to who wrote them.
    const joined = new Set(joins.links.map(({ key }) => shaOf(key)))
    if ([...joined].some(sha => !known.has(sha))) returned = await returnedOf(git, [tip, ...covered], start.before, new Set([...known, ...joined]))
    for (const { key, link } of returned.links) {
      addLink(key, link)
      here.add(shaOf(key))
    }
    for (const spot of [...returned.undone, ...joins.undone]) undone.push(spot)
    for (const { key, link } of joins.links) {
      const sha = shaOf(key)
      let back = false
      links.get(`${link.to.sha}\0${link.to.path}`)?.shared(link.to.line, link.count, ({ to }) => { back ||= to.sha === sha })
      if (back) continue
      addLink(key, link)
      here.add(sha)
    }
    await readMain(git, tip, joins.links.length > 0 ? await startOf(git, tip, here) : start, here, ends, moves, unknown, (point, piece) => note(seen[point]!, piece, piece.count), onPoint)
  }
  if (pending.size > 0) throw new Error('main moved while it was read')

  // --- Lines in neither number ---
  const out = new Uint8Array(ledger.size)
  for (const { count, ...spot } of undone) ledger.mark(out, spot, count)
  // The same lines under a commit that is counted as well, such as the squash a session made: they are those of the first one.
  for (const [key, list] of links) {
    const [sha = '', path = ''] = key.split('\0')
    list.each(({ at, count }) => ledger.mark(out, { sha, path, line: at }, count))
  }
  /** Of these lines, which are all the same one, only the first counts. */
  const hold = (lines: readonly number[]) => {
    const [held, ...rest] = lines.filter(line => !out[line])
    for (const line of rest) {
      for (const marks of seen) if (marks[line]) marks[held!] = 1
      out[line] = 1
    }
  }
  // What a commit brought to main can be there again after the commit was amended: a line of each version, and one on main.
  for (const rows of links.values()) {
    const versions = new Map<number, Set<number>>()
    rows.twice((link, other, from, count) => {
      for (let line = from; line < from + count; line++) {
        for (const { at, to } of [link, other]) {
          const index = ledger.find({ ...to, line: to.line + line - at })
          if (index !== undefined) versions.set(line, (versions.get(line) ?? new Set()).add(index))
        }
      }
    })
    for (const lines of versions.values()) hold([...lines].sort((a, b) => a - b))
  }
  for (const same of copies.values()) {
    for (let index = 0; same.length > 1 && index < same[0]!.lines; index++) hold(same.map(({ from }) => from + index))
  }
  const twice = out.slice()
  follow(unknown, moves, true)
  ledger.markPaths(out, unknown)

  return {
    unclear,
    others: [...theirs],
    loose: [...waiting, ...idle].map(sha => {
      const added = [...patches.get(sha)?.wrote ?? []].reduce((sum, [path, ranges]) => sum + (isCounted(path, size(ranges)) ? size(ranges) : 0), 0)
      return { sha, key: patches.get(sha)?.hash ?? '', added, present: [], leftOut: 0, bare: patches.has(sha) && added === 0 }
    }),
    works: works.map(({ sha, key, from, to, leftOut, bare }) => {
      const count = (counts: (index: number) => unknown) => {
        let sum = 0
        for (let index = from; index < to; index++) if (counts(index)) sum++
        return sum
      }
      return {
        sha, key, bare, added: count(index => !out[index]), present: seen.map(marks => count(index => marks[index] && !out[index])),
        leftOut: leftOut + count(index => out[index] && !twice[index]),
      }
    }),
  }
}

type Joins = {
  links: Array<{ key: string; link: Link }>
  /** Lines that main had before the branch: taken over from there, or taken out and put back. */
  undone: Array<Spot & { count: number }>
}
type Found = Joins & {
  unknown: string[]
  branch: Set<string>
  moves: Move[]
}

/** Links the lines of the main side to the branch commits that wrote them. 'nothing' when the branch ends as it began, null when it has no history in common with main. */
async function linksOf(git: Objects, { mains, tip, sameTree, base }: Carrier, patches: ReadonlyMap<string, Patch>): Promise<Found | 'nothing' | null> {
  const found: Found = { links: [], unknown: [], undone: [], branch: new Set([tip]), moves: [] }
  const add = (sha: string, path: string, at: number, count: number, to: Spot) => found.links.push({ key: `${sha}\0${path}`, link: { at, count, to } })

  if (!sameTree && base === null) {
    for (const [path, ranges] of patches.get(tip)?.files ?? []) {
      for (const [index, main] of mains.entries()) {
        const same = pairs(patches.get(main)?.files.get(path) ?? [], ranges)
        if (!same && index === 0) found.unknown.push(path)
        for (const { a, b, count } of same ?? []) add(main, path, a, count, { sha: tip, path, line: b })
      }
    }
    return found
  }

  // A branch that took main in has several edges to it. Its first one is where the lines of its oldest commits begin.
  const listed = (await git.list(['rev-list', '--boundary', '--parents', tip, ...[...mains, ...(base ? [base] : [])].map(main => `^${main}`)])).map(line => line.split(' '))
  const from = await git.fork(listed.filter(([sha = '']) => sha.startsWith('-')).map(([sha = '']) => sha.slice(1)))
  if (!from) return null
  found.branch = new Set(listed.map(([sha = '']) => sha).filter(sha => !sha.startsWith('-')))
  const names = await git.list(['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, tip], [], '\0')
  if (names.length === 0) return 'nothing'
  const all = await git.changes(tip, from)
  found.moves = all.map(({ gone, added }) => ({ gone, added })).filter(({ gone, added }) => gone.length > 0 && added.length > 0)
  const touched = new Set(all.filter(({ sha }) => found.branch.has(sha)).flatMap(({ added, changed }) => [...added, ...changed]))
  follow(touched, found.moves)
  const gone = new Set(await git.list(['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--diff-filter=D', from, tip], [], '\0'))
  const moved = await git.movedOut(all.filter(({ sha }) => found.branch.has(sha)))

  /** The file at the tip, as main wrote it. */
  const onMain: Array<(path: string) => Promise<Piece[]> | Piece[]> = []
  const own = (main: string, path: string, at: number, line: number, count: number): Piece => ({ sha: main, path, line, at, count })
  /** Lines the tip still has as `main` has them, which can be in a file of another name there. */
  const trace = async (main: string) => {
    const side = new Set(await git.list(['rev-list', main, `^${from}`]))
    const kept = new Map([...await git.kept(main, tip)].flatMap(([old, now]) => now ? [[now.path, { old, rows: now.rows }] as const] : []))
    const created = new Set(await git.list(['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--diff-filter=A', main, tip], [], '\0'))
    const patch = side.size === 1 ? patches.get(main) : undefined
    onMain.push(async path => {
      const same = kept.get(path)
      if (!same && created.has(path)) return []
      const old = same?.old ?? path
      return carried(patch ? (patch.wrote.get(old) ?? []).map(([line, count]) => own(main, old, line, line, count)) : await git.blame(main, old, from, side), same?.rows)
    })
  }
  if (sameTree) {
    for (const main of mains) await trace(main)
  } else {
    // The nth line the branch added is the nth line the main commit added; the others came with `base`.
    const change = (await git.patches([`${tip} ${base}`])).get(tip)
    for (const [index, main] of mains.entries()) {
      onMain.push(path => {
        const mine = change?.files.get(path)
        if (!mine) return []
        const same = pairs(mine, patches.get(main)?.files.get(path) ?? [])
        if (!same && index === 0) throw new Error('the two changes differ')
        return (same ?? []).map(({ a, b, count }) => own(main, path, a, b, count))
      })
    }
    if (base !== from) await trace(base!)
  }

  await Promise.all(names.filter(path => (isWritten(path) || moved.has(path)) && touched.has(path) && !gone.has(path)).map(async path => {
    try {
      const written = await git.blame(tip, path, from, found.branch)
      if (written.length === 0) return
      const there = new Rows((await Promise.all(onMain.map(read => read(path)))).flat())
      for (const { at, count, ...spot } of written) {
        const place = (line: number): Spot => ({ ...spot, line: spot.line + line - at })
        let next = at
        const older = (until: number) => { if (until > next) found.undone.push({ ...place(next), count: until - next }) }
        there.shared(at, count, (piece, start, shared) => {
          if (git.hadFirst(piece.sha, spot.sha)) return
          older(start)
          next = Math.max(next, start + shared)
          add(piece.sha, piece.path, piece.line + start - piece.at, shared, place(start))
        })
        older(at + count)
      }
    } catch (error) {
      if (error instanceof TimeUp) throw error
      found.unknown.push(path)
    }
  }))

  // Where the branch took main in, it may have taken main's copy of its own lines.
  for (const [sha = '', ...parents] of listed) {
    const side = parents.find(parent => found.branch.has(parent))
    if (!side || sha.startsWith('-')) continue
    for (const main of parents.filter(parent => !found.branch.has(parent))) {
      const paths = (await git.list(['diff-tree', '-r', '-z', '--name-only', '--no-renames', side, sha], [], '\0')).filter(path => touched.has(path) && isWritten(path))
      if (paths.length > 0) await joinAt(git, { sha, branch: side, main, from, ours: found.branch, theirs: new Set(await git.list(['rev-list', main, `^${from}`])), paths }, found.branch, found)
    }
  }
  return found
}

/** Pieces of a file where they stand after a change that kept `rows` of its lines. */
const carried = (pieces: Piece[], rows: Rows<Same> | undefined): Piece[] => !rows ? pieces : pieces.flatMap(piece => {
  const found: Piece[] = []
  rows.shared(piece.at, piece.count, (row, start, count) => found.push({ ...piece, line: piece.line + start - piece.at, at: row.to + start - row.at, count }))
  return found
})

/**
 * Lines a merge has that both its sides wrote after they went apart at `from`.
 * Whoever wrote one first has it, and git can name either: links the other
 * commit to the first, or takes the line from the other if the first is not `wanted`.
 */
async function joinAt(git: Objects, { sha, branch, main, from, ours, theirs, paths }: { sha: string; branch: string; main: string; from: string | null; ours: ReadonlySet<string>; theirs: ReadonlySet<string>; paths: readonly string[] }, wanted: ReadonlySet<string>, joins: Joins): Promise<void> {
  const [onBranch, onMain] = await Promise.all([git.kept(branch, sha), git.kept(main, sha)])
  const before = new Map([...onMain].flatMap(([old, now]) => now ? [[now.path, { old, rows: now.rows }] as const] : []))
  await Promise.all(paths.map(async path => {
    const now = onBranch.get(path)
    if (now === null) return
    const name = now?.path ?? path
    const its = before.get(name)
    try {
      const written = carried(await git.blame(branch, path, from, ours), now?.rows)
      if (written.length === 0) return
      const there = new Rows(carried(await git.blame(main, its?.old ?? name, from, theirs), its?.rows))
      for (const mine of written) there.shared(mine.at, mine.count, (piece, start, count) => {
        const [own, other] = [mine, piece].map(({ at, line, ...spot }): Spot => ({ sha: spot.sha, path: spot.path, line: line + start - at }))
        const [first, second] = git.hadFirst(other!.sha, own!.sha) || (!wanted.has(own!.sha) && !git.hadFirst(own!.sha, other!.sha)) ? [other!, own!] : [own!, other!]
        if (wanted.has(first.sha)) joins.links.push({ key: `${second.sha}\0${second.path}`, link: { at: second.line, count, to: first } })
        else if (wanted.has(second.sha)) joins.undone.push({ ...second, count })
      })
    } catch (error) {
      // The other side has no such file. Otherwise the lines count as gone, as git has it.
      if (error instanceof TimeUp) throw error
    }
  }))
}

/** Files the project itself marks as generated, copied in, binary or kept elsewhere. */
async function generatedPaths(git: Objects, tip: string, paths: ReadonlySet<string>): Promise<Set<string>> {
  const marked = new Set<string>()
  if (paths.size === 0) return marked
  try {
    const answer = await git.list(['check-attr', `--source=${tip}`, '-z', '--stdin', 'linguist-generated', 'linguist-vendored', 'diff', 'filter'], [...paths], '\0')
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

type Start = {
  /** Main by first parents, newest first. */
  chain: Array<{ sha: string; at: number }>
  /** A commit of it that nothing wanted is part of, so git need not look further back. */
  before: string | null
}

async function startOf(git: Objects, tip: string, wanted: ReadonlySet<string>): Promise<Start> {
  const chain = (await git.list(['log', '--first-parent', '--format=%H %ct', tip])).map(line => {
    const [sha = '', at = ''] = line.split(' ')
    return { sha, at: Number(at) * 1000 }
  })
  const times = await git.list(['log', '--no-walk=unsorted', '--stdin', '--format=%ct'], [...wanted])
  const oldest = times.reduce((least, time) => Math.min(least, Number(time) * 1000), Infinity)
  const before = chain.find(commit => commit.at < oldest)?.sha ?? null
  if (!before) return { chain, before }
  const after = new Set(await git.list(['rev-list', '--stdin'], [...wanted, `^${before}`]))
  return { chain, before: [...wanted].every(sha => after.has(sha)) ? before : null }
}

type Merge = {
  sha: string
  /** The side that came to main with it, or took main in, and the other one. */
  branch: string
  main: string
  /** Commits of the branch that were not on main before, those of merges inside it included. Null where it took main in. */
  brought: ReadonlySet<string> | null
}

/** The merges on the way to `tip` that bring one of `wanted`, and those inside such a branch that took main in. */
function mergesOf(graph: ReadonlyMap<string, readonly string[]>, tip: string, wanted: ReadonlySet<string>): Merge[] {
  const found: Merge[] = []
  const known = new Set<string>()
  const isNew = (sha: string) => graph.has(sha) && !known.has(sha)
  const lineTo = (head: string) => {
    const line: string[] = []
    for (let sha: string | undefined = head; sha !== undefined && isNew(sha); sha = graph.get(sha)![0]) line.push(sha)
    return line
  }
  const lines = [{ line: lineTo(tip), counts: false, sha: '', first: '', others: [] as string[] }]
  for (let top; (top = lines[lines.length - 1]);) {
    const second = top.others.shift()
    if (second !== undefined) {
      const { sha, first } = top
      if (!isNew(second)) {
        if (top.counts) found.push({ sha, branch: first, main: second, brought: null })
        continue
      }
      const brought = new Set<string>()
      for (const stack = [second]; stack.length > 0;) {
        const next = stack.pop()!
        if (brought.has(next) || !isNew(next)) continue
        brought.add(next)
        stack.push(...graph.get(next)!)
      }
      const counts = [...brought].some(commit => wanted.has(commit))
      if (counts) found.push({ sha, branch: second, main: first, brought })
      lines.push({ line: lineTo(second), counts, sha: '', first: '', others: [] })
      continue
    }
    const sha = top.line.pop()
    if (sha === undefined) {
      lines.pop()
      continue
    }
    known.add(sha)
    top.sha = sha
    ;[top.first = '', ...top.others] = graph.get(sha)!
  }
  return found
}

/**
 * Lines that both sides of a merge had, from a squash or a cherry-pick of the
 * same work: git gives them to one side only.
 */
async function joinsOf(git: Objects, tip: string, before: string | null, wanted: ReadonlySet<string>, patches: ReadonlyMap<string, Patch>): Promise<Joins> {
  const joins: Joins = { links: [], undone: [] }
  const graph = new Map((await git.list(['rev-list', '--parents', tip, ...(before ? [`^${before}`] : [])])).map(line => {
    const [sha = '', ...parents] = line.split(' ')
    return [sha, parents] as const
  }))
  const merges = (await Promise.all(mergesOf(graph, tip, wanted).map(async merge => {
    const { branch, main, brought } = merge
    const edges = brought ? [...new Set([...brought].flatMap(sha => graph.get(sha)!.filter(parent => !brought.has(parent))))] : [branch, main]
    return { ...merge, updated: edges.length > 1, from: await git.fork(edges) }
  }))).filter(({ from }) => from !== null)
  // What the branch added, and what of it main did not have: only where the second is less do they share lines.
  const [branches, news] = await Promise.all([git.patches([...new Set(merges.map(({ branch, from }) => `${branch} ${from}`))]), git.patches(merges.map(({ sha, main }) => `${sha} ${main}`))])
  await Promise.all(merges.map(async ({ sha, branch, main, brought, updated, from }) => {
    const shared = [...branches.get(branch)?.files ?? []].filter(([path, lines]) => isWritten(path) && size(lines) > size(news.get(sha)?.files.get(path) ?? [])).map(([path]) => path)
    if (shared.length === 0) return
    const theirs = new Set((await git.list(['rev-list', main, `^${from}`])).filter(commit => !brought?.has(commit)))
    const ours = brought ?? new Set((await git.list(['rev-list', branch, `^${main}`])))
    const touched = new Set([...ours, ...theirs].filter(commit => wanted.has(commit)).flatMap(commit => [...patches.get(commit)?.files.keys() ?? []]))
    const paths = updated ? shared.filter(path => touched.has(path)) : shared
    if (paths.length > 0) await joinAt(git, { sha, branch, main, from, ours, theirs, paths }, wanted, joins)
  }))
  return joins
}

/**
 * Lines a revert put back, which git gives to the revert: links them to who
 * had written them before the change that was undone, or takes them from the
 * revert if that is not one of `wanted`. Only a revert that put back exactly
 * what the change removed counts as one.
 */
async function returnedOf(git: Objects, heads: readonly string[], before: string | null, wanted: ReadonlySet<string>): Promise<Joins> {
  const joins: Joins = { links: [], undone: [] }
  const reverts: Array<{ sha: string; undone: string }> = []
  let sha = ''
  for (const line of await git.list(['log', '--topo-order', '--reverse', '--grep=^This reverts commit ', '--format=%x01%H%n%B', '--stdin'], [...heads, ...(before ? [`^${before}`] : [])])) {
    if (line.startsWith('\x01')) sha = line.slice(1)
    const undone = /^This reverts commit ([0-9a-f]{40,64})\b/.exec(line)?.[1]
    if (undone) reverts.push({ sha, undone })
  }
  if (reverts.length === 0) return joins
  const parents = new Map((await git.list(['rev-list', '--ignore-missing', '--no-walk=unsorted', '--parents', '--stdin'], reverts.map(({ undone }) => undone))).map(line => {
    const [sha = '', parent = ''] = line.split(' ')
    return [sha, parent] as const
  }))
  const undoes = reverts.filter(({ undone }) => parents.get(undone))
  // `-R` turns a change and its prefixes around, so that it adds what the commit took away.
  const [backs, takens] = await Promise.all([git.patches([...new Set(undoes.map(({ sha }) => sha))]), git.patches([...new Set(undoes.map(({ undone }) => `${undone} ${parents.get(undone)}`))], ['-R', '--src-prefix=b/', '--dst-prefix=a/'])])
  const files = undoes.flatMap(({ sha, undone }) => {
    const [back, taken] = [backs.get(sha), takens.get(undone)]
    // The file can have another name by then.
    const left = new Map(taken?.texts)
    const from = new Map([...back?.texts ?? []].sort(([a], [b]) => Number(left.has(b)) - Number(left.has(a))).map(([path, text]) => {
      const old = left.get(path) === text ? path : [...left].find(([, other]) => other === text)?.[0]
      if (old !== undefined) left.delete(old)
      return [path, old] as const
    }))
    return back && left.size === 0 && ![...from.values()].includes(undefined) ? [...back.files].filter(([path]) => isWritten(path)).map(([path, ranges]) => ({ sha, path, old: from.get(path)!, parent: parents.get(undone)!, lines: pairs(ranges, taken!.files.get(from.get(path)!) ?? []) ?? [] })) : []
  })
  const known = new Set(wanted)
  const older = await Promise.all(files.map(({ parent, old }) => git.blame(parent, old, before, { has: () => true }).catch(error => {
    if (error instanceof TimeUp) throw error
    return []
  })))
  // The oldest first: a later one can undo it.
  for (const [index, { sha, path, lines }] of files.entries()) {
    const there = new Rows(older[index])
    for (const { a, b, count } of lines) there.shared(b, count, (piece, start, shared) => {
      const [line, to] = [a + start - b, { sha: piece.sha, path: piece.path, line: piece.line + start - piece.at }]
      if (!known.has(piece.sha)) return void joins.undone.push({ sha, path, line, count: shared })
      joins.links.push({ key: `${sha}\0${path}`, link: { at: line, count: shared, to } })
      known.add(sha)
    })
  }
  return joins
}

/** The lines `wanted` commits still have on main, at each point in time. */
async function readMain(git: Objects, tip: string, { chain, before }: Start, wanted: ReadonlySet<string>, ends: readonly number[], moves: Move[], unknown: Set<string>, onPiece: (point: number, piece: Piece) => void, onPoint: () => void): Promise<void> {
  const tracked = new Set<string>()
  const files = new Map<string, { blob: string; pieces: Rows<Piece> }>()
  let last = before
  for (const [point, end] of ends.entries()) {
    const now = point === ends.length - 1 ? tip : chain.slice(0, before ? chain.findIndex(commit => commit.sha === before) : undefined).find(commit => commit.at <= end)?.sha
    if (now && now !== last) {
      const touched = new Set<string>()
      const recent = new Set<string>()
      for (const { sha, gone, added, changed } of await git.changes(now, last)) {
        recent.add(sha)
        for (const path of [...added, ...changed]) {
          touched.add(path)
          if (wanted.has(sha)) tracked.add(path)
        }
        if (gone.length > 0 && added.length > 0) moves.push({ gone, added })
      }
      follow(tracked, moves)
      const blobs = new Map<string, string>()
      await git.read(['ls-tree', '-r', '-z', now], entry => {
        const path = entry.slice(entry.indexOf('\t') + 1)
        if (entry.startsWith('100') && tracked.has(path)) blobs.set(path, entry.slice(12, entry.indexOf('\t')))
      }, [], '\0')
      const then = new Map(files)
      /** Git looks back to the point before; for what is older, the answer of that point holds. */
      const read = async (path: string): Promise<Piece[]> => {
        const pieces = last === before ? [] : await git.blame(now, path, last, { has: () => true })
        if (last === before || pieces.some(({ sha }) => sha !== last && !recent.has(sha))) return git.blame(now, path, before, wanted)
        const found: Piece[] = []
        for (const piece of pieces) {
          if (piece.sha !== last) {
            if (wanted.has(piece.sha)) found.push(piece)
          } else then.get(piece.path)?.pieces.shared(piece.line, piece.count, (old, start, count) => found.push({ ...old, line: old.line + start - old.at, at: piece.at + start - piece.line, count }))
        }
        return found
      }
      for (const path of files.keys()) if (!blobs.has(path)) files.delete(path)
      await Promise.all([...blobs].filter(([path, blob]) => touched.has(path) || files.get(path)?.blob !== blob).map(async ([path, blob]) => {
        try {
          files.set(path, { blob, pieces: new Rows(await read(path)) })
        } catch (error) {
          if (error instanceof TimeUp) throw error
          files.set(path, { blob, pieces: new Rows() })
          unknown.add(path)
        }
      }))
      last = now
    }
    for (const { pieces } of files.values()) pieces.each(piece => onPiece(point, piece))
    onPoint()
  }
}
