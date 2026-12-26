import { spawn, type ChildProcess } from 'child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join, sep } from 'path'

import { listGit, mainTips, unreachableCommits } from './yield.js'

/** Longer lines are cut while reading. */
const LONG_LINE = 64 * 1024

export class TimeUp extends Error {}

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

/**
 * Git over the objects of one repository, or of several copies of it, and
 * nothing else of them: an empty folder of our own stands in for the
 * repository, so its config, hooks, text converters, index and refs are never
 * read. Paths and texts are kept byte for byte, one character per byte.
 */
export class Objects {
  private readonly dir = mkdtempSync(join(tmpdir(), TEMPORARY))
  private readonly env: NodeJS.ProcessEnv
  private readonly children = new Set<ChildProcess>()
  /** Where a shallow clone was cut off: such a commit looks as if it had added every file. */
  readonly cutAt = new Set<string>()

  constructor(repos: readonly string[], isSha256: boolean, private readonly deadline: number) {
    if (open.size === 0) for (const signal of SIGNALS) process.once(signal, leave)
    open.add(this)
    for (const name of ['objects/info', 'refs']) mkdirSync(join(this.dir, name), { recursive: true })
    writeFileSync(join(this.dir, 'objects', 'info', 'alternates'), repos.map(repo => `${JSON.stringify(join(repo, 'objects'))}\n`).join(''))
    writeFileSync(join(this.dir, 'HEAD'), 'ref: refs/heads/none\n')
    writeFileSync(join(this.dir, 'config'), `[core]\nrepositoryformatversion = 1\nbare = true\nquotePath = false\nprecomposeunicode = false\n${isSha256 ? '[extensions]\nobjectformat = sha256\n' : ''}`)
    const shallow = repos.map(repo => join(repo, 'shallow')).find(existsSync)
    if (shallow) {
      copyFileSync(shallow, join(this.dir, 'shallow'))
      for (const sha of readFileSync(shallow, 'utf-8').split('\n')) this.cutAt.add(sha)
    }
    this.env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
      HOME: this.dir, XDG_CONFIG_HOME: this.dir, LC_ALL: 'C',
      GIT_DIR: this.dir,
      // Git takes this name on Windows too, and there it refuses the one of `os.devNull`.
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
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
  read(args: string[], onLine: (line: string) => void, input: Iterable<string> = [], end = '\n', inputEnd = '\n'): Promise<void> {
    return new Promise((resolve, reject) => {
      const left = this.deadline - Date.now()
      if (left <= 0) return reject(new TimeUp())
      const child = spawn('git', args, { cwd: this.dir, env: this.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      this.children.add(child)
      const timer = setTimeout(() => child.kill('SIGKILL'), left)
      let rest = '', broken: unknown
      const hand = (line: string) => {
        try {
          if (!broken) onLine(line)
        } catch (error) {
          broken = error
          child.kill('SIGKILL')
        }
      }
      child.stdout.setEncoding('latin1')
      child.stdout.on('data', (chunk: string) => {
        let from = 0
        for (let to; (to = chunk.indexOf(end, from)) !== -1; from = to + 1) {
          hand((rest + chunk.slice(from, to)).slice(0, LONG_LINE))
          rest = ''
        }
        rest = (rest + chunk.slice(from)).slice(0, LONG_LINE)
      })
      child.stdin.on('error', () => {})
      child.stdin.end([...input].map(line => line + inputEnd).join(''), 'latin1')
      child.on('error', error => { clearTimeout(timer); this.children.delete(child); reject(error) })
      child.on('close', code => {
        clearTimeout(timer)
        this.children.delete(child)
        if (rest) hand(rest)
        if (code === 0 && !broken) resolve()
        else reject(broken ?? (Date.now() >= this.deadline ? new TimeUp() : new Error(`git ${args[0]} failed`)))
      })
    })
  }

  async list(args: string[], input?: Iterable<string>, end?: string, inputEnd?: string): Promise<string[]> {
    const lines: string[] = []
    await this.read(args, line => { lines.push(line) }, input, end, inputEnd)
    return lines
  }
}

/** What the git of one copy of a project knows: where its main is, every commit it can name, and who works here. */
export type Copy = {
  repo: string
  tips: ReturnType<typeof mainTips>
  shallow: boolean
  /** The ends of its branches, and all that its reflogs still name. */
  heads: string[]
  past: string[]
  /** What git still has of deleted branches. */
  unnamed: string[]
  /** Replaced by an amend; in the stash or in a note, and so no work of its own. */
  amended: Set<string>
  aside: Set<string>
  /** Of the commits asked for, those it has. */
  here?: ReadonlySet<string>
  /** `Name <address>`, as git would write the author of a commit made here now. */
  people: string[]
}

export function copyOf(repo: string): Copy {
  const list = (args: string[]) => listGit(args, repo).split('\n').filter(Boolean)
  const trees = list(['worktree', 'list', '--porcelain'])
  const folders = trees.flatMap(line => line.startsWith('worktree ') ? [line.slice('worktree '.length)] : []).filter(existsSync)
  const heads = [...list(['rev-list', '--no-walk', '--exclude=refs/stash', '--exclude=refs/notes/*', '--all']), ...trees.flatMap(line => /^HEAD ([0-9a-f]*[1-9a-f][0-9a-f]*)$/.exec(line)?.[1] ?? [])]
  const past: string[] = [], amended = new Set<string>(), aside = new Set(list(['rev-list', '--glob=refs/notes/*']))
  // Newest first, so what an amend replaced is the next one of the same ref.
  const amends = new Map<string, boolean>()
  for (const line of list(['log', '-g', '--all', '--format=%H%x1f%P%x1f%gD%x1f%gs'])) {
    const [sha = '', parents = '', at = '', what = ''] = line.split('\x1f')
    const ref = at.replace(/@\{.*/, '')
    if (ref === 'refs/stash') for (const part of [sha, ...parents.split(' ').slice(1)]) aside.add(part)
    else past.push(sha)
    if (amends.get(ref)) amended.add(sha)
    amends.set(ref, what.startsWith('commit (amend)'))
  }
  const people = [[repo], ...folders.map(folder => [folder]), ...linksTo(repo).map(link => [repo, '--git-dir', link])].flatMap(([dir, ...from]) => {
    try { return [listGit([...from, 'var', 'GIT_AUTHOR_IDENT'], dir!).replace(/ \d+ [+-]\d+$/, '')] } catch { return [] }
  })
  const shallow = existsSync(join(repo, 'shallow'))
  let unnamed: string[] = []
  // In a shallow copy they have no parents.
  if (!shallow) try { unnamed = unreachableCommits(repo, repo, new Map()).log.split('\n').filter(Boolean).map(line => line.slice(0, line.indexOf('|'))) } catch { /* it took too long */ }
  return { repo, tips: mainTips(repo), shallow, unnamed, heads, past: past.filter(sha => !aside.has(sha)), amended, aside, people: [...new Set(people)] }
}

/** The names a repository has through a linked folder that an `includeIf "gitdir:"` names: git goes by the name it was entered with. */
function linksTo(repo: string): string[] {
  let keys = ''
  try { keys = listGit(['config', '-z', '--name-only', '--get-regexp', '^includeif\\.gitdir'], repo) } catch { /* there is none */ }
  return keys.split('\0').flatMap(key => {
    const folder = /^includeif\.gitdir(?:\/i)?:(.*?)\/?(?:\*\*)?\.path$/s.exec(key)?.[1]
    try {
      const link = folder!.replace(/^~(?=\/|$)/, realpathSync(homedir()))
      const [real, inside] = [realpathSync(link), realpathSync(repo)]
      return real !== link && inside.startsWith(real + sep) ? [join(link, inside.slice(real.length))] : []
    } catch { return [] }
  })
}
