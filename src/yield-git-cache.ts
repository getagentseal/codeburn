import { createHash, randomBytes, type Hash } from 'crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync, type BigIntStats } from 'fs'
import { dirname, join, resolve } from 'path'

import { getCodeburnCacheDir } from './cache-dir.js'

// What git answered for one repository, kept while nothing an answer depends on
// has changed. Two fingerprints guard it: `stable` covers what can change the
// answer for a commit id (git, its environment and config, the folders, and
// what rewrites history: grafts, replace refs, shallow), `full` adds every ref,
// HEAD and reflog and the object store's listing.
const VERSION = 1
const MAX_ANSWER_BYTES = 512 * 1024
const MAX_FILE_BYTES = 4 * 1024 * 1024
const UNUSED_FOR_MS = 30 * 24 * 60 * 60 * 1000
/** A file this small is hashed whole; a larger one, or any reflog, by its stats. */
const SMALL_FILE_BYTES = 64 * 1024

export type Answers = Map<string, string>
export type Fingerprint = { stable: string; full: string }
type Section = { stable: string; full: string; byStable: Record<string, string>; byFull: Record<string, string> }
type RepoFile = { version: number; repo: string; cwds: Record<string, Section> }

export function gitCacheDir(): string {
  return join(getCodeburnCacheDir(), `yield-git.v${VERSION}`)
}

function fileOf(repo: string): string {
  return join(gitCacheDir(), `${createHash('sha1').update(repo).digest('hex')}.json`)
}

export function fitsAnswer(value: string): boolean {
  return value.length <= MAX_ANSWER_BYTES
}

function isAnswers(value: unknown): value is Record<string, string> {
  return !!value && typeof value === 'object' && Object.values(value).every(v => typeof v === 'string')
}

/** The saved answers of one repository; anything unreadable, foreign or of another version reads as none. */
export function readRepoFile(repo: string): Record<string, Section> {
  try {
    if (!lstatSync(fileOf(repo)).isFile()) return {}
    const parsed = JSON.parse(readFileSync(fileOf(repo), 'utf-8')) as Partial<RepoFile>
    if (parsed.version !== VERSION || parsed.repo !== repo || !parsed.cwds || typeof parsed.cwds !== 'object') return {}
    const cwds: Record<string, Section> = {}
    for (const [cwd, section] of Object.entries(parsed.cwds)) {
      if (typeof section?.stable === 'string' && typeof section.full === 'string' && isAnswers(section.byStable) && isAnswers(section.byFull)) cwds[cwd] = section
    }
    return cwds
  } catch {
    return {}
  }
}

/**
 * Saves each folder's answers that fit, this run's first, over what the
 * file held; atomic, so of two runs the last writer wins. With nothing new,
 * only marks the file used. Never throws.
 */
export function writeRepoFile(repo: string, sections: Map<string, { fingerprint: Fingerprint; byStable: Answers; byFull: Answers }>, touchOnly: boolean): void {
  try {
    const target = fileOf(repo)
    if (touchOnly) {
      if (existsSync(target)) utimesSync(target, new Date(), new Date())
      return
    }
    const cwds = readRepoFile(repo)
    let budget = MAX_FILE_BYTES
    const fill = (answers: Iterable<[string, string]>): Record<string, string> => {
      const kept: Record<string, string> = {}
      for (const [key, value] of answers) {
        const size = JSON.stringify(key).length + JSON.stringify(value).length + 2
        if (Object.hasOwn(kept, key) || size > budget) continue
        budget -= size
        kept[key] = value
      }
      return kept
    }
    const next: Record<string, Section> = {}
    for (const [cwd, { fingerprint, byStable, byFull }] of sections) {
      const old = cwds[cwd]
      next[cwd] = {
        ...fingerprint,
        byStable: fill([...byStable, ...old?.stable === fingerprint.stable ? Object.entries(old.byStable) : []]),
        byFull: fill([...byFull, ...old?.full === fingerprint.full ? Object.entries(old.byFull) : []]),
      }
    }
    for (const [cwd, section] of Object.entries(cwds)) {
      if (next[cwd]) continue
      const byStable = fill(Object.entries(section.byStable))
      next[cwd] = { stable: section.stable, full: section.full, byStable, byFull: fill(Object.entries(section.byFull)) }
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify({ version: VERSION, repo, cwds: next } satisfies RepoFile), { mode: 0o600 })
      renameSync(tmp, target)
    } catch {
      rmSync(tmp, { force: true })
    }
  } catch {
    // A missed save only means the next run asks git again.
  }
}

export function sweepRepoFiles(now = Date.now()): void {
  try {
    const dir = gitCacheDir()
    for (const name of readdirSync(dir)) {
      if (!/^[0-9a-f]{40}\.json(\.[0-9a-f]{12}\.tmp)?$/.test(name)) continue
      const path = join(dir, name)
      const stats = lstatSync(path)
      if (stats.isFile() && now - stats.mtimeMs > (name.endsWith('.tmp') ? 24 * 60 * 60 * 1000 : UNUSED_FOR_MS)) rmSync(path, { force: true })
    }
  } catch {
    // Housekeeping never fails a run.
  }
}

function statLine(path: string, stats: BigIntStats): string {
  return [path, stats.dev, stats.ino, stats.mode, stats.uid, stats.size, stats.mtimeNs, stats.ctimeNs, stats.birthtimeNs].join(' ')
}

/** A folder by its identity only: a lock file git makes and removes in it must not count as a change. */
function identityLine(path: string): string {
  const stats = statSync(path, { bigint: true })
  return [path, stats.dev, stats.ino, stats.uid, stats.birthtimeNs].join(' ') + '\n'
}

/** Each file below `dir` (relative path), whole or by its stats. */
function addTree(hash: Hash, root: string, rel: string, byStats: boolean): void {
  const dir = join(root, rel)
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
  } catch {
    hash.update(`absent ${rel}\n`)
    return
  }
  for (const entry of entries) {
    const path = join(rel, entry.name)
    if (entry.isDirectory()) addTree(hash, root, path, byStats)
    else addFile(hash, root, path, byStats)
  }
}

function addFile(hash: Hash, root: string, rel: string, byStats = false): void {
  const path = join(root, rel)
  let stats: BigIntStats
  try {
    stats = statSync(path, { bigint: true })
  } catch {
    hash.update(`absent ${rel}\n`)
    return
  }
  hash.update(`${statLine(rel, stats)}\n`)
  if (!byStats && stats.isFile() && stats.size <= SMALL_FILE_BYTES) {
    try {
      hash.update(readFileSync(path))
    } catch {
      hash.update('unreadable')
    }
  }
}

/** Files of an administrative folder (the common one or a worktree's) that refs, HEAD, reflogs and history depend on. */
function addAdminFolder(hash: Hash, folder: string): void {
  let names: string[] = []
  try {
    // The index and FETCH_HEAD change without any ref moving, and no read uses them.
    names = readdirSync(folder, { withFileTypes: true }).filter(e => !e.isDirectory() && !/^(index|sharedindex\.|FETCH_HEAD$)/.test(e.name)).map(e => e.name).sort()
  } catch {
    hash.update(`absent ${folder}\n`)
  }
  for (const name of names) addFile(hash, folder, name)
  addTree(hash, folder, 'refs', false)
  addTree(hash, folder, 'logs', true)
  addTree(hash, folder, 'reftable', true)
  addFile(hash, folder, join('reftable', 'tables.list'))
  addFile(hash, folder, join('info', 'grafts'))
}

/** The `.git` entry that ties `cwd` to its repository. */
function addWorktreeLink(hash: Hash, cwd: string): void {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) {
      if (statSync(join(dir, '.git')).isDirectory()) hash.update(identityLine(join(dir, '.git')))
      else addFile(hash, dir, '.git')
      return
    }
    if (dirname(dir) === dir) return
  }
}

/** An object store by the folders git adds objects to: a loose object or a pack written or removed changes them. */
function addObjectStore(hash: Hash, objects: string): void {
  for (const name of ['', ...readdirSync(objects).sort()]) {
    const stats = statSync(join(objects, name), { bigint: true })
    if (stats.isDirectory()) hash.update(`${statLine(join(objects, name), stats)}\n`)
  }
  addTree(hash, objects, 'pack', true)
}

const ENV_PATTERN = /^(GIT_|LANG$|LANGUAGE$|LC_|HOME$|XDG_CONFIG_HOME$|TZ$|PREFIX$)/

/**
 * Both fingerprints for answers read in `cwd` of the repository whose common
 * folder is `repo`. `config` is what `git config --list --show-origin -z`
 * printed there, `version` what `git --version` printed. Null when a folder
 * cannot be read.
 */
export function fingerprint(repo: string, cwd: string, config: string, version: string): Fingerprint | null {
  try {
    const stable = createHash('sha256')
    stable.update(`v${VERSION}\n${version}\n${config}\n`)
    for (const name of Object.keys(process.env).filter(k => ENV_PATTERN.test(k)).sort()) stable.update(`${name}=${process.env[name]}\n`)
    stable.update(identityLine(repo) + identityLine(cwd))
    addWorktreeLink(stable, cwd)
    for (const rel of ['shallow', join('info', 'grafts'), join('objects', 'info', 'alternates'), join('reftable', 'tables.list'), 'packed-refs']) addFile(stable, repo, rel)
    addTree(stable, repo, join('refs', 'replace'), false)
    const full = createHash('sha256')
    full.update(stable.copy().digest('hex'))
    addAdminFolder(full, repo)
    let worktrees: string[] = []
    try {
      worktrees = readdirSync(join(repo, 'worktrees')).sort()
    } catch { /* none */ }
    for (const name of worktrees) {
      full.update(identityLine(join(repo, 'worktrees', name)))
      addAdminFolder(full, join(repo, 'worktrees', name))
    }
    const objects = join(repo, 'objects')
    addObjectStore(full, objects)
    let alternates = ''
    try {
      alternates = readFileSync(join(objects, 'info', 'alternates'), 'utf-8')
    } catch { /* none */ }
    for (const line of alternates.split('\n').filter(line => line && !line.startsWith('#'))) addObjectStore(full, resolve(objects, line))
    return { stable: stable.digest('hex'), full: full.digest('hex') }
  } catch {
    return null
  }
}
