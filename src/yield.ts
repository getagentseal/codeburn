import { execFileSync } from 'child_process'
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { cachedProjectIdentitiesForRange } from './daily-cache.js'
import { fingerprint, fitsAnswer, readRepoFile, sweepRepoFiles, writeRepoFile, type Answers, type Fingerprint } from './yield-git-cache.js'
import { gitInvocationsIn } from './bash-utils.js'
import { reportUnmatchedProjectPatterns } from './project-filter-warnings.js'
import { beatProgressIfDue, filterProjectsByName, parseAllSessions } from './parser.js'
import { isTrustedAbsoluteWorkingDirectory } from './path-privacy.js'
import { inferSessionProvider } from './session-output.js'
import { COMMIT_ID, MAX_CALL_COMMITS, PRINTED_ID, type DateRange, type ProjectSummary, type SessionSummary } from './types.js'

export type YieldCategory = 'productive' | 'reverted' | 'abandoned' | 'ambiguous' | 'untracked'

/** Bumped when the rules that sort sessions change, so shares measured under different rules are never compared. */
export const YIELD_RULES_VERSION = 8

/** Why a session could not be judged, in the order the first match wins. */
export const UNTRACKED_REASONS = ['unreadable', 'no-folder', 'commit-not-found', 'commit-unreachable', 'not-committed', 'folder-gone', 'outside-git', 'no-edits'] as const
export type UntrackedReason = typeof UNTRACKED_REASONS[number]

/** `own`: judged on commits attributed or credited to the session; `family`: on its family's commits. */
export type YieldBasis = 'own' | 'family'

/** An abandoned session's work: `unmerged` when its verdict rests on commits none of which reached main, `no-commit` when it rests on none. */
export type AbandonedState = 'unmerged' | 'no-commit'

/** The route that credited a judged session's commits, strongest first; a session credited by several shows the strongest. */
export const YIELD_EVIDENCE = ['recorded', 'confirmed', 'commit-call', 'edited-files', 'time-window', 'family'] as const
export type YieldEvidence = typeof YIELD_EVIDENCE[number]

export type SessionYield = {
  sessionId: string
  project: string
  cost: number
  category: YieldCategory
  commitCount: number
  basis?: YieldBasis
  reason?: UntrackedReason
  state?: AbandonedState
  evidence?: YieldEvidence
}

type YieldBucket = { cost: number; sessions: number }

/** `none`: a verdict that rests on no credited commit (no commit, or rescued by a merged branch). */
type ByEvidence<T> = Record<YieldEvidence | 'none', T>

export type YieldSummary = {
  productive: YieldBucket & { byFamily?: YieldBucket; byEvidence?: ByEvidence<YieldBucket> }
  reverted: YieldBucket & { byFamily?: YieldBucket; byEvidence?: ByEvidence<YieldBucket> }
  abandoned: YieldBucket & { byFamily?: YieldBucket; byEvidence?: ByEvidence<YieldBucket>; unmerged?: YieldBucket; noCommit?: YieldBucket }
  ambiguous: YieldBucket
  untracked: YieldBucket & { reasons?: Record<UntrackedReason, YieldBucket> }
  total: YieldBucket
  details: SessionYield[]
}

export type YieldJsonReport = {
  period: {
    label: string
    start: string
    end: string
  }
  summary: {
    productive: YieldBucketJson & { byFamily?: YieldBucketJson; byEvidence?: ByEvidence<YieldBucketJson> }
    reverted: YieldBucketJson & { byFamily?: YieldBucketJson; byEvidence?: ByEvidence<YieldBucketJson> }
    abandoned: YieldBucketJson & { byFamily?: YieldBucketJson; byEvidence?: ByEvidence<YieldBucketJson>; unmerged?: YieldBucketJson; noCommit?: YieldBucketJson }
    ambiguous: YieldBucketJson
    untracked: YieldBucketJson & { reasons?: Record<UntrackedReason, YieldBucketJson> }
    total: { costUSD: number; sessions: number }
    productiveToRevertedCostRatio: number | null
  }
  methodology: 'timestamp-window'
  details: SessionYieldJson[]
}

type YieldBucketJson = {
  costUSD: number
  sessions: number
  costPercent: number
  sessionPercent: number
}

type SessionYieldJson = Omit<SessionYield, 'cost'> & {
  costUSD: number
}

const SAFE_REF_PATTERN = /^[A-Za-z0-9._/\-]+$/

// Node's 1 MB default would cut off a commit or tree list from a long history.
const GIT_MAX_BUFFER = 512 * 1024 * 1024

/**
 * Every git call reads only. No transport can run: GIT_ALLOW_PROTOCOL naming
 * no protocol wins over any protocol setting in a repository's config, so a
 * lazy fetch of a partial clone's missing objects fails instead of running
 * the remote. Also: no lazy fetch where git knows the switch, no prompt, no
 * optional lock writes, no signature program, and no caller variable that
 * points git at another repository or object store. Config passed through
 * the environment (GIT_CONFIG_*) is kept: it may carry settings such as
 * safe.directory that git needs to read at all, and the switches here win.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[name]
  return env
}

/** A git that hangs (a network-mounted repository, say) must not hang the report. */
const GIT_TIMEOUT_MS = 120_000

// Under the app's 5-minute yield poll; measured real runs took 80 to 146s. Past it the watchdog decides.
const BEAT_BUDGET_MS = 240_000
let yieldStartedAt = 0
function beat(): void {
  if (Date.now() - yieldStartedAt < BEAT_BUDGET_MS) beatProgressIfDue()
}

/** Throws when git fails, times out or its output overflows: for lists a verdict depends on. */
export function listGit(args: string[], cwd: string, input?: string, timeout = GIT_TIMEOUT_MS): string {
  try {
    return execFileSync('git', [...GIT_OPTIONS, ...args], { cwd, input, timeout, env: gitEnv(), encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER }).trim()
  } finally {
    beat()
  }
}

/** Reading a work tree with a submodule would start the file watcher a config names, and a diff inside the submodule its programs. */
const GIT_OPTIONS = ['-c', 'log.showSignature=false', '-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', '-c', 'diff.submodule=short']
const LINES_CHUNK = 64 * 1024

/** Like `listGit`, for a listing too large to hold: git writes to a private temporary file, read back a chunk at a time. */
function eachGitLine(args: string[], cwd: string, timeout: number, onLine: (line: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'codeburn-git-'))
  try {
    const fd = openSync(join(dir, 'out'), 'wx+', 0o600)
    try {
      try { execFileSync('git', [...GIT_OPTIONS, ...args], { cwd, timeout, env: gitEnv(), stdio: ['pipe', fd, 'pipe'], maxBuffer: GIT_MAX_BUFFER }) } finally { beat() }
      const chunk = Buffer.alloc(LINES_CHUNK)
      let rest = Buffer.alloc(0)
      for (let position = 0, read; (read = readSync(fd, chunk, 0, LINES_CHUNK, position)) > 0; position += read) {
        const data = rest.length ? Buffer.concat([rest, chunk.subarray(0, read)]) : chunk.subarray(0, read)
        let start = 0
        for (let end; (end = data.indexOf(10, start)) !== -1; start = end + 1) onLine(data.toString('latin1', start, end))
        rest = Buffer.from(data.subarray(start))
      }
      if (rest.length) onLine(rest.toString('latin1'))
    } finally {
      closeSync(fd)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * `git patch-id --stable` over what `args` prints, which goes through a private
 * temporary file and never into memory: patches of generated or lock files run
 * to hundreds of megabytes. Empty when `args` prints nothing. Throws like `listGit`.
 */
function patchIdsOfOutput(args: string[], cwd: string, input?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'codeburn-git-'))
  try {
    const path = join(dir, 'out')
    const fd = openSync(path, 'wx+', 0o600)
    try {
      try { execFileSync('git', [...GIT_OPTIONS, ...args], { cwd, input, timeout: GIT_TIMEOUT_MS, env: gitEnv(), stdio: ['pipe', fd, 'pipe'], maxBuffer: GIT_MAX_BUFFER }) } finally { beat() }
      const size = fstatSync(fd).size
      // A patch over the buffer limit failed when it was held in memory; it still does.
      if (size > GIT_MAX_BUFFER) throw new Error('git output over the buffer limit')
      if (size === 0) return ''
    } finally {
      closeSync(fd)
    }
    const stdin = openSync(path, 'r')
    try {
      return execFileSync('git', [...GIT_OPTIONS, 'patch-id', '--stable'], { cwd, timeout: GIT_TIMEOUT_MS, env: gitEnv(), encoding: 'utf-8', stdio: [stdin, 'pipe', 'pipe'], maxBuffer: GIT_MAX_BUFFER }).trim()
    } finally {
      closeSync(stdin)
      beat()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runGit(args: string[], cwd: string): string | null {
  try {
    return listGit(args, cwd)
  } catch {
    return null
  }
}

/**
 * What a saved answer depends on: `stable` for config alone, `full` for refs,
 * HEADs, reflogs and objects too. A read of anything else (anything computed
 * from a patch) is not saved.
 */
type GitScope = 'stable' | 'full'
type FolderAnswers = { repo: string; fingerprint: Fingerprint; saved: Record<GitScope, Answers>; used: Record<GitScope, Answers>; fresh: boolean }
type SavedAnswers = { identities: ReadonlyMap<string, RepoIdentity | null>; version?: string | null; folders: Map<string, FolderAnswers | null> }

const runReads = new WeakMap<Listings, Map<string, string>>()
const savedAnswers = new WeakMap<Listings, SavedAnswers>()
const FAILED = '\0'

function readsOf(listings: Listings): Map<string, string> {
  let reads = runReads.get(listings)
  if (!reads) runReads.set(listings, reads = new Map())
  return reads
}

/** From now on, git's answers in this run are saved per repository and answered from what an earlier run saved. */
function useSavedAnswers(listings: Listings, identities: ReadonlyMap<string, RepoIdentity | null>): void {
  savedAnswers.set(listings, { identities, folders: new Map() })
}

function fingerprintIn(state: SavedAnswers, repo: string, cwd: string): Fingerprint | null {
  if (state.version === undefined) state.version = runGit(['--version'], cwd)
  const config = runGit(['config', '--list', '--show-origin', '-z'], cwd)
  return state.version && config !== null ? fingerprint(repo, cwd, config, state.version) : null
}

function folderAnswers(listings: Listings, cwd: string): FolderAnswers | null {
  const state = savedAnswers.get(listings)
  if (!state) return null
  if (!state.folders.has(cwd)) {
    let folder: FolderAnswers | null = null
    const repo = [...state.identities.values()].find(identity => identity?.gitDir === cwd)?.key
    const print = repo ? fingerprintIn(state, repo, cwd) : null
    if (repo && print) {
      const section = readRepoFile(repo)[cwd]
      folder = {
        repo,
        fingerprint: print,
        saved: {
          stable: new Map(section?.stable === print.stable ? Object.entries(section.byStable) : []),
          full: new Map(section?.full === print.full ? Object.entries(section.byFull) : []),
        },
        used: { stable: new Map(), full: new Map() },
        fresh: false,
      }
    }
    state.folders.set(cwd, folder)
  }
  return state.folders.get(cwd)!
}

/** Saves each repository's answers, unless the repository changed during the run. */
function saveAnswers(listings: Listings): void {
  const state = savedAnswers.get(listings)
  if (!state) return
  const byRepo = new Map<string, FolderAnswers[]>()
  for (const folder of state.folders.values()) if (folder) byRepo.set(folder.repo, [...byRepo.get(folder.repo) ?? [], folder])
  for (const [repo, folders] of byRepo) {
    const sections = new Map<string, { fingerprint: Fingerprint; byStable: Answers; byFull: Answers }>()
    for (const [cwd, folder] of state.folders) {
      if (!folder || folder.repo !== repo || !folder.fresh) continue
      const now = fingerprintIn(state, repo, cwd)
      if (now?.full === folder.fingerprint.full) sections.set(cwd, { fingerprint: folder.fingerprint, byStable: folder.used.stable, byFull: folder.used.full })
    }
    writeRepoFile(repo, sections, !folders.some(folder => folder.fresh))
  }
  sweepRepoFiles()
}

/**
 * Per run: a read made again with the same key is answered from the first; a
 * failure is not kept, so it fails again where it did. With a scope, an answer
 * saved by an earlier run is used, and a new one saved; never a failure.
 */
function once(listings: Listings | undefined, cwd: string, key: string, read: () => string, scope: GitScope | null = null, valid?: (value: string) => boolean): string {
  if (!listings) return read()
  const reads = readsOf(listings)
  const memoKey = `${cwd}\0${key}`
  let value = reads.get(memoKey)
  if (value !== undefined) return value
  const folder = scope ? folderAnswers(listings, cwd) : null
  value = folder?.saved[scope!].get(key)
  if (value !== undefined && valid && !valid(value)) value = undefined
  if (value === undefined) {
    value = read()
    if (folder && value !== FAILED && fitsAnswer(value)) folder.fresh = true
  }
  if (folder && value !== FAILED && fitsAnswer(value)) folder.used[scope!].set(key, value)
  reads.set(memoKey, value)
  return value
}

function listGitOnce(args: string[], cwd: string, listings: Listings | undefined, input?: string, scope: GitScope | null = 'full'): string {
  return once(listings, cwd, [input ?? '', ...args].join('\0'), () => listGit(args, cwd, input), scope)
}

/** Like `runGit`; a failure is kept for the run, as an answer (no such ref, say), and never saved. */
function runGitOnce(args: string[], cwd: string, listings: Listings | undefined, scope: GitScope | null = 'full', valid?: (value: string) => boolean): string | null {
  const out = once(listings, cwd, ['run', ...args].join('\0'), () => runGit(args, cwd) ?? FAILED, scope, valid)
  return out === FAILED ? null : out
}

const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const isObjectId = (value: string) => OBJECT_ID.test(value)

/** What git printed, or a saved answer, may go back to git only as a full object id or a full ref name, never as an option. */
function isRev(value: string): boolean {
  return isObjectId(value) || (value.startsWith('refs/') && !/[\s\0]/.test(value))
}

/** Exit status 1 of `git config --get-regexp` means nothing matched; any other failure throws. */
function configMatches(args: string[], cwd: string, listings?: Listings): string {
  return once(listings, cwd, ['config', ...args].join('\0'), () => {
    try {
      return listGit(['config', ...args], cwd)
    } catch (error) {
      if ((error as { status?: number }).status === 1) return ''
      throw error
    }
  }, 'stable')
}

/**
 * A partial clone fetches missing objects on demand, so reads that need trees
 * or blobs (patches, changed paths, every object) are never made there: any
 * `extensions.partialClone`, any `remote.<name>.partialCloneFilter`, or a
 * `remote.<name>.promisor` that git reads as true. `git config` reads the
 * repository's includes and, in a linked worktree, its worktree config.
 * Config git cannot read counts as a partial clone.
 */
const partialClones = new WeakMap<Listings, Map<string, boolean>>()

/** Per run: whether `cwd` is a partial clone, asked of git once. */
export function isPartialClone(cwd: string, listings: Listings = new Map()): boolean {
  let known = partialClones.get(listings)
  if (!known) partialClones.set(listings, known = new Map())
  if (!known.has(cwd)) known.set(cwd, detectPartialClone(cwd, listings))
  return known.get(cwd)!
}

function detectPartialClone(cwd: string, listings: Listings): boolean {
  try {
    if (configMatches(['--get-regexp', '^(extensions\\.partialclone|remote\\..+\\.partialclonefilter)$'], cwd, listings)) return true
    return configMatches(['--type=bool', '--get-regexp', '^remote\\..+\\.promisor$'], cwd, listings).split('\n').some(line => line.endsWith(' true'))
  } catch {
    return true
  }
}

type RepoIdentity = {
  /** Canonical group key: the absolute git-common-dir (shared object store). */
  readonly key: string
  /** A member directory to run `git log` from; --all spans the whole store. */
  readonly gitDir: string
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/**
 * Resolve a directory to its canonical repository identity, or null when it is
 * not inside a git work tree.
 *
 * The key is the absolute `git-common-dir` (the shared object store), NOT the
 * raw path: `git rev-parse --is-inside-work-tree` is true in every subdirectory
 * and `git log --all` returns the same repo-wide list from any of them, so
 * keying groups on the raw path would let two monorepo subdirectories — or two
 * worktrees of one repo — each award the same commit. All subdirectories AND
 * all worktrees of one repo share this common-dir, so they collapse to a single
 * group; distinct repositories keep distinct keys.
 *
 * Cached per directory: resolution runs once per unique path (many sessions
 * share a path), never once per session.
 */
function resolveRepoIdentity(
  dir: string,
  cache: Map<string, RepoIdentity | null>,
): RepoIdentity | null {
  const cached = cache.get(dir)
  if (cached !== undefined) return cached

  let identity: RepoIdentity | null = null
  // One fork answers both questions; line 1 is --is-inside-work-tree, line 2 the
  // --git-common-dir (relative to `dir` for a subdir, absolute for a worktree).
  const out = runGit(['rev-parse', '--is-inside-work-tree', '--git-common-dir'], dir)
  if (out) {
    const [insideWorkTree, commonDir] = out.split('\n')
    if (insideWorkTree === 'true' && commonDir) {
      // realpath canonicalizes symlinks: git reports a linked worktree's
      // common-dir as a realpath but the main worktree's as ".git" relative to
      // its (possibly symlinked) path, so both must be canonicalized to collapse
      // to one key.
      // Accepted residual: moving the main repo after `git worktree add` leaves
      // Git's linked-worktree metadata stale, so its worktrees may not unify;
      // that is Git-state staleness, not a grouping bug.
      identity = { key: canonicalPath(resolve(dir, commonDir)), gitDir: dir }
    }
  }
  cache.set(dir, identity)
  return identity
}

const DEFAULT_BRANCH_REFS = ['refs/heads/main', 'refs/remotes/origin/main', 'refs/heads/master', 'refs/remotes/origin/master']

function getMainBranch(cwd: string, listings?: Listings): string {
  const result = runGitOnce(['symbolic-ref', 'refs/remotes/origin/HEAD'], cwd, listings)
  if (result) {
    const branch = result.replace('refs/remotes/origin/', '')
    if (SAFE_REF_PATTERN.test(branch)) return branch
  }

  const refs = (runGitOnce(['for-each-ref', '--format=%(refname)', ...DEFAULT_BRANCH_REFS], cwd, listings) ?? '').split('\n')
  if (refs.includes('refs/heads/main') || refs.includes('refs/remotes/origin/main')) return 'main'
  if (refs.includes('refs/heads/master') || refs.includes('refs/remotes/origin/master')) return 'master'
  return 'main'
}

/**
 * The refs that count as "main": the local default branch and its
 * remote-tracking ref as it exists locally (never fetched), whichever exist.
 * A local main that is behind origin/main must not hide pushed work.
 */
function getMainRefs(cwd: string, listings?: Listings): string[] {
  const branch = getMainBranch(cwd, listings)
  const wanted = [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]
  const out = runGitOnce(['for-each-ref', '--format=%(refname)', ...wanted], cwd, listings) ?? ''
  return out.split('\n').filter(ref => wanted.includes(ref))
}

/**
 * Normalize a git remote URL to a host-scoped repo identity (`host/org/repo`)
 * usable as a server-side join key. Handles the three common transports:
 *
 *   git@github.com:org/repo.git         -> github.com/org/repo
 *   ssh://git@github.com:22/org/repo.git -> github.com/org/repo
 *   https://user:tok@github.com/org/repo.git -> github.com/org/repo
 *
 * Credentials and ports are stripped (a token embedded in an https remote must
 * never leave the machine), the host is lowercased (path case is preserved),
 * and a trailing `.git` / `/` is removed. Local paths and `file://` remotes
 * return null — a repo with no network remote has no server-side identity.
 */
/** Max length of an emitted repo identity (`host/org/repo`). */
const MAX_REPO_IDENTITY_LENGTH = 200

/**
 * Positive validation (allow-list) of a composed repo identity — the final
 * gate EVERY branch passes through before anything is returned. The host must
 * look like a hostname and every path segment like a repo path segment, so no
 * upstream parsing quirk (transport-helper remotes like `ext::…` or
 * `codecommit::…`, credentials that survived a malformed URL, oversized
 * strings) can reach the wire. Rejecting is always safe: an unrecognizable
 * remote simply has no server-side identity.
 */
function isValidRepoIdentity(host: string, segments: string[]): boolean {
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) return false
  if (segments.length === 0) return false
  return segments.every(s => /^[A-Za-z0-9._~-]+$/.test(s))
}

export function normalizeRemoteUrl(url: string): string | null {
  const trimmed = url.trim()
  if (!trimmed) return null

  // Windows drive-letter paths (`C:\Users\...`, `C:/Users/...`) are local
  // filesystem paths, not scp-like remotes — without this check the scp-like
  // branch would parse `C:` as a host and emit the user's local path as a
  // repo identity.
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return null

  let host: string
  let path: string

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return null
    }
    if (parsed.protocol === 'file:') return null
    if (!parsed.hostname) return null
    host = parsed.hostname
    path = parsed.pathname
  } else {
    // scp-like syntax: [user@]host:path. Credentials (userinfo) are split off
    // at the FIRST `@` BEFORE any host matching — expressing userinfo as an
    // optional regex group lets backtracking abandon the group and re-parse a
    // credential prefix as `host:path`, dumping the token into the path
    // (e.g. `x-access-token:ghp_…@github.com/org/repo`). Host must be at
    // least 2 chars: a single-character "host" is a Windows drive-relative
    // path (`C:repo`), never a real remote host.
    const at = trimmed.indexOf('@')
    const rest = at >= 0 ? trimmed.slice(at + 1) : trimmed
    const scpLike = /^([^:/\\]{2,}):(?!\/\/)(.+)$/.exec(rest)
    if (!scpLike) return null
    host = scpLike[1]
    path = scpLike[2]
  }

  const cleanPath = path
    .replace(/\/+/g, '/')      // collapse doubled slashes → one join key, not two
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')    // case-insensitive: Repo.GIT joins with repo.git
  if (!cleanPath) return null

  const identity = `${host.toLowerCase()}/${cleanPath}`
  if (identity.length > MAX_REPO_IDENTITY_LENGTH) return null
  if (!isValidRepoIdentity(host.toLowerCase(), cleanPath.split('/'))) return null

  return identity
}

/** `git remote get-url origin`, normalized. Null when absent or local-only. */
function getRepoRemote(gitDir: string): string | null {
  const url = runGit(['remote', 'get-url', 'origin'], gitDir)
  return url ? normalizeRemoteUrl(url) : null
}

export type CommitInfo = {
  sha: string
  timestamp: Date
  inMain: boolean
  /** Set when a LATER commit's body says "This reverts commit <sha>" — i.e. the work in this commit was reverted out of main. */
  wasReverted: boolean
  /** Set when the commit is not on main itself but its work is. */
  carrier?: Carrier
}

/**
 * The main commits that carried off-main work, the one that proves it first
 * (more than one after a revert was undone). Their lines are those of `tip`:
 * they have its tree, or the patch of the change from `base` (the parent of
 * `tip` when null) to `tip`.
 */
export type Carrier = { mains: string[]; tip: string; sameTree: boolean; base: string | null }

/** A commit credited to a session, and the repository (its git folder) it lives in. */
export type Credit = { commit: CommitInfo; route: YieldEvidence; repo: string; session: SessionSummary; projectPath: string }

type SessionWindow = {
  readonly start: Date
  readonly end: Date
  readonly sessionId: string
}

type SessionAttribution = {
  readonly session: SessionSummary
  readonly window: SessionWindow | null
  readonly commits: CommitInfo[]
  lostCandidacy: boolean
  /** The sessions that won commits this session's window also contained. */
  readonly lostTo: Set<SessionSummary>
}

/**
 * Find SHAs that were the target of a `git revert` committed on main, at any
 * time (not just the time window); a revert on an unmerged branch undid
 * nothing. The standard `git revert` body format is "This reverts commit
 * <SHA>." which we grep out.
 *
 * The previous implementation flagged a commit as `isRevert` based on the
 * substring "revert" appearing in its OWN subject. Two bugs there:
 * 1. Subjects like "Add revert button" matched.
 * 2. The session that PERFORMED the revert was tagged "reverted", not the
 *    session whose work was being reverted — so the original session always
 *    looked productive even after its work was thrown away.
 */
function getRevertedShas(cwd: string, mainRefs: readonly string[], listings?: Listings): Set<string> {
  if (mainRefs.length === 0) return new Set()
  const bodies = listGitOnce(
    ['log', ...mainRefs, '--grep=^This reverts commit', '--format=%B%x1e'],
    cwd,
    listings,
  )
  const set = new Set<string>()
  const re = /This reverts commit ([0-9a-f]{7,40})/g
  let m: RegExpExecArray | null
  while ((m = re.exec(bodies)) !== null) {
    set.add(m[1].toLowerCase())
  }
  return set
}

function isRevertedIn(reverted: ReadonlySet<string>, sha: string): boolean {
  return reverted.has(sha.toLowerCase()) || reverted.has(sha.toLowerCase().slice(0, 7))
}

const COMMIT_FORMAT = '--format=%H|%aI|%ct|%T|%at|%s'

/** `reflog` false lists only commits a ref reaches, as sync has always sent. */
function getCommitsInRange(cwd: string, since: Date, until: Date, mainRefs: readonly string[], listings: Listings = new Map(), reflog = true): CommitInfo[] {
  // --reflog: a squash-merged branch is often deleted, leaving its commits
  // reachable only from reflogs; without it they could never be attributed.
  const log = listGitOnce(
    ['log', '--all', ...(reflog ? ['--reflog'] : []), `--since=${since.toISOString()}`, `--until=${until.toISOString()}`, COMMIT_FORMAT],
    cwd,
    listings,
  )
  return judgeCommits(cwd, log, since, until, mainRefs, listings)
}

/** The whole unreachable listing of one repository gets this long; past it there is no search. */
const UNREACHABLE_LISTING_MS = 20_000

/**
 * Commits no ref, reflog or worktree HEAD reaches any more (a removed worktree's
 * work, say), as `COMMIT_FORMAT` lines. Only reads: every object is listed and
 * the reachable ones are taken away. Nothing in a partial clone, nor in a
 * repository that borrows objects from another (`objects/info/alternates`),
 * whose commits would all look unreachable; throws past the time limit.
 */
function unreachableCommits(cwd: string, commonDir: string, listings: Listings): { log: string; parents: string } {
  const none = { log: '', parents: '' }
  if (isPartialClone(cwd, listings) || existsSync(join(commonDir, 'objects', 'info', 'alternates'))) return none
  const deadline = Date.now() + UNREACHABLE_LISTING_MS
  const left = () => Math.max(1, deadline - Date.now())
  // Saved as the result, not the two listings, which hold every object of the repository.
  const lost = once(listings, cwd, 'unreachable', () => {
    const reachable = new Set<string>()
    eachGitLine(['rev-list', '--all', '--reflog'], cwd, left(), sha => reachable.add(sha))
    const lost: string[] = []
    eachGitLine(['cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname)'], cwd, left(), line => {
      if (!line.startsWith('commit ')) return
      const sha = line.slice('commit '.length)
      if (isObjectId(sha) && !reachable.has(sha)) lost.push(sha)
    })
    return lost.join('\n')
  }, 'full', value => !value || value.split('\n').every(isObjectId))
  if (!lost) return none
  const input = lost + '\n'
  const read = (args: string[]) => once(listings, cwd, [input, ...args].join('\0'), () => listGit(args, cwd, input, left()), 'full')
  return {
    log: read(['log', '--no-walk=unsorted', '--stdin', COMMIT_FORMAT]),
    parents: read(['log', '--no-walk=unsorted', '--stdin', '--format=%H %P']),
  }
}

/** For each unreachable commit, the last commits of the unreachable chains that contain it. */
function chainEnds(parents: string): Map<string, string[]> {
  const children = new Map<string, string[]>()
  const lost = new Set<string>()
  for (const line of parents.split('\n')) {
    const [sha, ...ofIt] = line.split(' ')
    if (!sha) continue
    lost.add(sha)
    for (const parent of ofIt) children.set(parent, [...(children.get(parent) ?? []), sha])
  }
  const ends = new Map<string, string[]>()
  for (const root of lost) {
    for (const stack = [root]; stack.length > 0;) {
      const sha = stack[stack.length - 1]!
      if (ends.has(sha)) {
        stack.pop()
        continue
      }
      const next = (children.get(sha) ?? []).filter(child => lost.has(child))
      const pending = next.filter(child => !ends.has(child))
      if (pending.length > 0) {
        stack.push(...pending)
        continue
      }
      stack.pop()
      ends.set(sha, next.length === 0 ? [sha] : [...new Set(next.flatMap(child => ends.get(child)!))])
    }
  }
  return ends
}

/** Each `COMMIT_FORMAT` line judged: on main, shipped under another commit, reverted. */
function judgeCommits(cwd: string, log: string, since: Date, until: Date, mainRefs: readonly string[], listings: Listings, chainTips?: ReadonlyMap<string, readonly string[]>, closely = false): CommitInfo[] {
  if (!log) return []

  const mainCommits = new Set(mainRefs.length === 0 ? [] :
    listGitOnce(['log', ...mainRefs, '--format=%H'], cwd, listings).split('\n').filter(Boolean)
  )
  const revertedShas = getRevertedShas(cwd, mainRefs, listings)
  const isReverted = (sha: string) => isRevertedIn(revertedShas, sha)

  const rows = log.split('\n').filter(Boolean).map(line => {
    const [sha = '', author = '', committed = '', tree = '', authoredAt = '', ...subject] = line.split('|')
    return { sha, timestamp: new Date(author), committedAt: Number(committed), tree, authoredAt, subject: subject.join('|') }
  })
  const offMain = rows.filter(row => !mainCommits.has(row.sha))
  const shippedVia = offMain.length > 0 ? findShippedOffMain(cwd, offMain, mainRefs, since, until, listings, isReverted, chainTips, closely) : new Map<string, Carrier>()

  return rows.map(({ sha, timestamp }) => {
    const carrier = shippedVia.get(sha)
    return {
      sha,
      timestamp,
      inMain: mainCommits.has(sha) || carrier !== undefined,
      // wasReverted: matches when ANY later commit's body says
      // "This reverts commit <sha>". Compare against the full SHA AND its
      // 7-char short prefix to be safe; git revert sometimes records the
      // short form. Work that shipped under another SHA is reverted when
      // that main commit was.
      wasReverted: isReverted(sha) || (carrier !== undefined && isReverted(carrier.mains[0]!)),
      ...(carrier ? { carrier } : {}),
    }
  })
}

/** Main commits that can prove off-main work shipped: the report window, one day earlier for clock skew, 30 days later for merges that land after it. */
const SHIP_LOOKBACK_MS = 24 * 60 * 60 * 1000
const SHIP_LOOKAHEAD_MS = 30 * 24 * 60 * 60 * 1000
const MAX_COPY_CANDIDATES = 20
/** Each can cost three git calls. */
const MAX_KNOWN_TIPS = 300

type ChangedPaths = Map<string, { committedAt: number; authoredAt: number; subject: string; files: string[] }>
/** Per run: one name-only listing per repository directory. */
type Listings = Map<string, ChangedPaths>

/**
 * Every path each commit touches, for the report window with the same margin
 * as the main lists: read once per repository per run and shared by the
 * path-set pairing and R6's file evidence. `--no-renames` lists a rename as
 * its old and its new path, so every path a commit touches counts.
 */
function changedPaths(cwd: string, since: Date, until: Date, listings: Listings): ChangedPaths {
  let listing = listings.get(cwd)
  if (listing) return listing
  listing = new Map()
  const log = listGitOnce(['log', '--all', '--reflog', ...(isPartialClone(cwd, listings) ? [] : ['--no-renames', '--name-only']),
    `--since=${new Date(since.getTime() - SHIP_LOOKBACK_MS).toISOString()}`,
    `--until=${new Date(until.getTime() + SHIP_LOOKAHEAD_MS).toISOString()}`,
    '--format=%x1e%H %ct %at %s'], cwd, listings)
  // One string per path, shared by every commit that touches it.
  const names = new Map<string, string>()
  const intern = (path: string) => {
    if (!names.has(path)) names.set(path, path)
    return names.get(path)!
  }
  for (const record of log.split('\x1e')) {
    const [head = '', ...files] = record.split('\n')
    const [sha = '', committed = '', authored = '', ...subject] = head.split(' ')
    if (sha) listing.set(sha, { committedAt: Number(committed), authoredAt: Number(authored), subject: subject.join(' '), files: files.filter(Boolean).map(intern) })
  }
  listings.set(cwd, listing)
  return listing
}

/** A commit's changed paths as one comparable key; empty when it changed none. */
function pathSetKey(paths: string[]): string {
  return paths.filter(Boolean).sort().join('\n')
}

/** Some file with this many changed lines makes a patch comparable without the lines around it. */
const LONG_ENOUGH = 10

/** Whether `--numstat` output has a file with that many. */
const isLong = (numstat: string): boolean => numstat.split('\n').some(line => {
  const [added, removed] = line.split('\t').map(Number)
  return added! + removed! >= LONG_ENOUGH
})

/** Those of the commits whose patch is long enough. */
function longPatches(cwd: string, shas: readonly string[]): string[] {
  if (shas.length === 0) return []
  return listGit(['log', '--numstat', '--no-ext-diff', '--no-textconv', '--format=%x1e%H', '--no-walk=unsorted', '--stdin'], cwd, shas.filter(isObjectId).join('\n') + '\n')
    .split('\x1e').flatMap(record => isLong(record) ? [record.slice(0, record.indexOf('\n'))] : [])
}

/**
 * `<sha> -> <patch-id>` for the given commits, in their order; each commit's is
 * read once per run and never saved, since git attributes in files no
 * fingerprint covers (the work tree's `.gitattributes`) change how a patch reads.
 */
function patchIds(cwd: string, shas: string[], listings: Listings, how: readonly string[] = []): Map<string, string> {
  const key = (sha: string) => ['patch-id', ...how, sha].join('\0')
  const missing = [...new Set(shas.filter(sha => !readsOf(listings).has(`${cwd}\0${key(sha)}`)))]
  const ids = new Map<string, string>()
  if (missing.length > 0) {
    for (const line of patchIdsOfOutput(['log', '-p', ...how, '--no-color', '--no-ext-diff', '--no-textconv', '--format=commit %H', '--no-walk=unsorted', '--stdin'], cwd, missing.filter(isObjectId).join('\n') + '\n').split('\n')) {
      const [patchId, sha] = line.split(' ')
      if (patchId && sha) ids.set(sha, patchId)
    }
  }
  const known = new Map(shas.map(sha => [sha, once(listings, cwd, key(sha), () => ids.get(sha) ?? '')]))
  return new Map(shas.flatMap(sha => known.get(sha) ? [[sha, known.get(sha)!] as const] : []))
}

/**
 * Off-main commits whose work reached main anyway, mapped to the main commit
 * that proves it: (a) a main commit with the same patch-id (cherry-pick,
 * rebase); (b) a main commit, created after the commit, whose tree equals the
 * commit's own tree (single-commit squash); (c) a local or remote-tracking
 * branch containing the commit whose tip tree equals the tree of a main commit
 * created after that tip (squash of the whole branch). A tree match against an
 * OLDER main commit never counts: restoring an earlier state is not shipping.
 * Only main commits near the report window are read, which bounds the work.
 * `closely` also finds a change whose surroundings main had changed before, if
 * it is long enough not to be the same by chance, and a pull request stacked on
 * one that shipped before it.
 */
function findShippedOffMain(
  cwd: string,
  offMain: ReadonlyArray<{ sha: string; committedAt: number; tree: string; authoredAt: string; subject: string }>,
  mainRefs: readonly string[],
  since: Date,
  until: Date,
  listings: Listings,
  isReverted: (sha: string) => boolean,
  chainTips: ReadonlyMap<string, readonly string[]> = new Map(),
  closely = false,
): Map<string, Carrier> {
  const shipped = new Map<string, Carrier>()
  if (mainRefs.length === 0) return shipped
  // What was reverted can have come back: only a main commit that stands ends the search.
  const settled = (sha: string) => shipped.has(sha) && !isReverted(shipped.get(sha)!.mains[0]!)
  const ship = (sha: string, carrier: Carrier) => { if (!shipped.has(sha) || !isReverted(carrier.mains[0]!)) shipped.set(sha, carrier) }
  const window = [
    `--since=${new Date(since.getTime() - SHIP_LOOKBACK_MS).toISOString()}`,
    `--until=${new Date(until.getTime() + SHIP_LOOKAHEAD_MS).toISOString()}`,
  ]

  /** Newest first. */
  const mainByTree = new Map<string, Array<{ sha: string; committedAt: number }>>()
  const mainByAuthorTime = new Map<string, string[]>()
  const mainBySubject = new Map<string, string[]>()
  const mainShas: string[] = []
  const mainCommittedAt = new Map<string, number>()
  for (const line of listGitOnce(['log', ...mainRefs, ...window, '--format=%H %T %ct %at|%s'], cwd, listings).split('\n')) {
    const [head = '', ...subject] = line.split('|')
    const [sha, tree, committed, authoredAt] = head.split(' ')
    if (!sha || !tree || !committed) continue
    mainShas.push(sha)
    mainCommittedAt.set(sha, Number(committed))
    if (authoredAt) mainByAuthorTime.set(authoredAt, [...(mainByAuthorTime.get(authoredAt) ?? []), sha])
    mainBySubject.set(subject.join('|'), [...(mainBySubject.get(subject.join('|')) ?? []), sha])
    const same = mainByTree.get(tree)
    if (same) same.push({ sha, committedAt: Number(committed) })
    else mainByTree.set(tree, [{ sha, committedAt: Number(committed) }])
  }
  if (mainByTree.size === 0) return shipped
  for (const same of mainByTree.values()) if (same.length > 1) same.sort((a, b) => b.committedAt - a.committedAt)
  const mainAfter = (tree: string, committedAt: number): string[] | undefined => {
    const mains = (mainByTree.get(tree) ?? []).filter(main => main.committedAt > committedAt).map(main => main.sha)
    return mains.length > 0 ? mains : undefined
  }

  for (const commit of offMain) {
    const mains = mainAfter(commit.tree, commit.committedAt)
    if (mains) ship(commit.sha, { mains, tip: commit.sha, sameTree: true, base: null })
  }

  // Patch-ids only where a copy could have been made: a rebase or cherry-pick
  // keeps the author time or the subject, and any copy, including a squash of
  // a one-commit pull request, changes the same paths. Diffing every branch
  // commit instead ran to gigabytes on a busy repository. A subject or path
  // set repeated on main more than MAX_COPY_CANDIDATES times pairs with its
  // newest occurrences only.
  const unshipped = offMain.filter(commit => !settled(commit.sha))
  const mainByPaths = new Map<string, string[]>()
  const offMainPaths = new Map<string, string>()
  if (unshipped.length > 0) {
    const listing = changedPaths(cwd, since, until, listings)
    for (const sha of mainShas) {
      const pathSet = pathSetKey(listing.get(sha)?.files ?? [])
      if (pathSet) mainByPaths.set(pathSet, [...(mainByPaths.get(pathSet) ?? []), sha])
    }
    // A commit the listing cannot reach (an unreachable one, say) has its paths read on its own.
    const unlisted = isPartialClone(cwd, listings) ? [] : unshipped.filter(commit => !listing.has(commit.sha)).map(commit => commit.sha)
    const ownPaths = new Map<string, string[]>()
    if (unlisted.length > 0) {
      for (const record of listGitOnce(['log', '--no-walk=unsorted', '--stdin', '--no-renames', '--name-only', '--format=%x1e%H'], cwd, listings, unlisted.filter(isObjectId).join('\n') + '\n').split('\x1e')) {
        const [sha = '', ...files] = record.split('\n')
        if (sha) ownPaths.set(sha, files.filter(Boolean))
      }
    }
    for (const commit of unshipped) {
      const pathSet = pathSetKey(listing.get(commit.sha)?.files ?? ownPaths.get(commit.sha) ?? [])
      if (pathSet) offMainPaths.set(commit.sha, pathSet)
    }
  }
  const candidates = (commit: { sha: string; authoredAt: string; subject: string }) => [...new Set([
    ...(mainByAuthorTime.get(commit.authoredAt) ?? []),
    ...(mainBySubject.get(commit.subject) ?? []).slice(0, MAX_COPY_CANDIDATES),
    ...(mainByPaths.get(offMainPaths.get(commit.sha) ?? '') ?? []).slice(0, MAX_COPY_CANDIDATES),
  ])]
  const pending = isPartialClone(cwd, listings) ? [] : unshipped.filter(commit => candidates(commit).length > 0)
  if (pending.length > 0) {
    const twins = [...new Set(pending.flatMap(candidates))]
    const committedAt = new Map(pending.map(c => [c.sha, c.committedAt]))
    const pair = (from: string[], to: string[], how?: readonly string[]) => {
      const mainByPatch = new Map<string, string[]>()
      for (const [sha, patchId] of patchIds(cwd, to, listings, how)) mainByPatch.set(patchId, [...(mainByPatch.get(patchId) ?? []), sha])
      for (const [sha, patchId] of patchIds(cwd, from, listings, how)) {
        // Like the tree rules: re-applying a patch already on main is not shipping.
        const mains = (mainByPatch.get(patchId) ?? []).filter(main => mainCommittedAt.get(main)! >= committedAt.get(sha)!).sort((a, b) => mainCommittedAt.get(b)! - mainCommittedAt.get(a)!)
        if (mains.length > 0) ship(sha, { mains, tip: sha, sameTree: false, base: null })
      }
    }
    pair(pending.map(c => c.sha), twins)
    if (closely) {
      const left = longPatches(cwd, pending.filter(c => !settled(c.sha)).map(c => c.sha))
      if (left.length > 0) pair(left, longPatches(cwd, twins), ['-U0'])
    }
  }

  const offMainShas = new Set(offMain.map(commit => commit.sha))
  const sinceSeconds = (since.getTime() - SHIP_LOOKBACK_MS) / 1000
  const refs = listGitOnce(['for-each-ref', '--format=%(refname) %(tree) %(committerdate:unix) %(objectname)', 'refs/heads', 'refs/remotes'], cwd, listings)
    .split('\n').filter(line => isRev(line.split(' ')[0] ?? '') && isObjectId(line.split(' ')[3] ?? '')).join('\n')
  // Only commits have a committer date, and every ref read below has one.
  const tipOf = new Map(refs.split('\n').map(line => [line.split(' ')[0]!, line.split(' ')[3]!]))
  // What `rev-list <ref> --not <main>` lists for each ref, from one listing of
  // the off-main history of them all: a commit reachable from a ref and not
  // from main is reached from the tip through off-main commits only.
  const offMainOf = (batch: string[]): Map<string, string[]> => {
    const parents = new Map<string, string[]>()
    const tips = [...new Set(batch.map(ref => tipOf.get(ref)!))]
    for (const line of listGitOnce(['rev-list', '--parents', '--stdin'], cwd, listings, [...tips, ...mainRefs.map(ref => `^${ref}`)].join('\n') + '\n').split('\n')) {
      const [sha, ...ofIt] = line.split(' ')
      if (sha) parents.set(sha, ofIt)
    }
    return new Map(batch.map(ref => {
      const reached = new Set<string>()
      for (const stack = [tipOf.get(ref)!]; stack.length > 0;) {
        const sha = stack.pop()!
        if (reached.has(sha) || !parents.has(sha)) continue
        reached.add(sha)
        stack.push(...parents.get(sha)!)
      }
      return [ref, [...reached]]
    }))
  }
  const twinRefs: Array<[string, string[]]> = []
  for (const line of refs.split('\n')) {
    const [ref, tree, committed] = line.split(' ')
    if (!ref || !tree || !committed || mainRefs.includes(ref) || ref.endsWith('/HEAD')) continue
    // A tip older than the window cannot contain a commit made inside it.
    if (Number(committed) < sinceSeconds) continue
    const mains = mainAfter(tree, Number(committed))
    if (mains) twinRefs.push([ref, mains])
  }
  const twinRefCommits = twinRefs.length > 0 ? offMainOf(twinRefs.map(([ref]) => ref)) : new Map<string, string[]>()
  for (const [ref, mains] of twinRefs) {
    for (const sha of twinRefCommits.get(ref)!) {
      if (offMainShas.has(sha) && !settled(sha)) ship(sha, { mains, tip: tipOf.get(ref)!, sameTree: true, base: null })
    }
  }

  // (d) A squash merge of several commits: the combined change from the merge
  // base with main to a tip (a branch containing the commit, or the last
  // commit of a chain of unreachable commits) has the patch of one main
  // commit made at or after the tip that changes the same paths. A commit of
  // the branch counts only when that main commit changes one of its paths:
  // work undone later on the branch did not ship.
  if (isPartialClone(cwd, listings) || offMain.every(commit => settled(commit.sha))) return shipped
  const refTime = new Map(refs.split('\n').map(line => [line.split(' ')[0]!, Number(line.split(' ')[2])]))
  // A squash marks a commit only through a main commit made at or after the
  // tip that changes one of its paths; without one, nothing is worth diffing.
  const lastChanged = new Map<string, number>()
  for (const [paths, shas] of mainByPaths) {
    for (const sha of shas) for (const path of paths.split('\n')) lastChanged.set(path, Math.max(lastChanged.get(path) ?? 0, mainCommittedAt.get(sha)!))
  }
  const squashTwin = (tip: string, members: string[], under?: string): { carrier: Carrier; paths: string } | undefined => {
    if (!isRev(tip)) return undefined
    const tipAt = refTime.get(tip) ?? Number(runGitOnce(['log', '-1', '--format=%ct', tip], cwd, listings))
    if (!members.some(sha => offMainPaths.get(sha)?.split('\n').some(path => (lastChanged.get(path) ?? -1) >= tipAt))) return undefined
    const base = under ?? runGitOnce(['merge-base', tip, ...mainRefs], cwd, listings, 'full', isObjectId)
    if (!base || !isObjectId(base) || !tipAt) return undefined
    const paths = pathSetKey(listGitOnce(['diff', '--no-renames', '--name-only', base, tip], cwd, listings).split('\n'))
    const twins = (mainByPaths.get(paths) ?? []).filter(sha => mainCommittedAt.get(sha)! >= tipAt).slice(0, MAX_COPY_CANDIDATES)
    if (twins.length === 0) return undefined
    const same = (how: readonly string[] = []) => {
      const combined = once(listings, cwd, ['combined', ...how, base, tip].join('\0'), () =>
        patchIdsOfOutput(['diff', ...how, '--no-color', '--no-ext-diff', '--no-textconv', base, tip], cwd).split(' ')[0]!)
      return combined ? [...patchIds(cwd, twins, listings, how)].filter(([, patchId]) => patchId === combined).map(([sha]) => sha) : []
    }
    let mains = same()
    if (closely && mains.length === 0 && isLong(listGit(['diff', '--numstat', '--no-ext-diff', '--no-textconv', base, tip], cwd))) mains = same(['-U0'])
    return mains.length > 0 ? { carrier: { mains, tip: tipOf.get(tip) ?? tip, sameTree: false, base }, paths } : undefined
  }
  const tips = new Map<string, string[]>()
  const windowRefs = refs.split('\n').map(line => line.split(' ')).flatMap(([ref, , committed]) =>
    !ref || !committed || mainRefs.includes(ref) || ref.endsWith('/HEAD') || Number(committed) < sinceSeconds ? [] : [ref])
  const windowRefCommits = windowRefs.length > 0 ? offMainOf(windowRefs) : new Map<string, string[]>()
  for (const ref of windowRefs) {
    const members = windowRefCommits.get(ref)!.filter(sha => offMainShas.has(sha) && !settled(sha))
    if (members.length > 0) tips.set(ref, members)
  }
  for (const [sha, chainEnds] of chainTips) {
    if (!offMainShas.has(sha) || settled(sha)) continue
    for (const tip of chainEnds) tips.set(tip, [...(tips.get(tip) ?? []), sha])
  }
  const shipAll = (tip: string, members: string[], under?: string): boolean => {
    if (members.every(settled)) return false
    const squash = squashTwin(tip, members.filter(sha => !settled(sha)), under)
    if (!squash) return false
    const changed = new Set(squash.paths.split('\n'))
    for (const sha of members) {
      if (!settled(sha) && offMainPaths.get(sha)?.split('\n').some(path => changed.has(path))) ship(sha, squash.carrier)
    }
    return true
  }
  for (const [tip, members] of tips) shipAll(tip, members)
  if (!closely) return shipped
  const reached = new Map(windowRefCommits)
  for (const [sha, ends] of chainTips) for (const tip of ends) reached.set(tip, [...(reached.get(tip) ?? []), sha])
  // Each that is found can be the one below another.
  for (let more = true, tried = new Set<string>(); more;) {
    more = false
    for (const [tip, members] of tips) {
      const part = new Set(reached.get(tip))
      for (const under of new Set([...part].flatMap(sha => shipped.get(sha)?.tip ?? []))) {
        if (under === tip || !part.has(under) || tried.has(`${under} ${tip}`)) continue
        tried.add(`${under} ${tip}`)
        const above = new Set(listGitOnce(['rev-list', tip, `^${under}`], cwd, listings).split('\n'))
        if (shipAll(tip, members.filter(sha => above.has(sha)), under)) more = true
      }
    }
  }
  return shipped
}

function sessionWindow(session: SessionSummary): SessionWindow | null {
  if (!session.firstTimestamp) return null

  const start = new Date(session.firstTimestamp)
  const lastTs = session.lastTimestamp ?? session.firstTimestamp
  const end = new Date(new Date(lastTs).getTime() + 60 * 60 * 1000)
  return { start, end, sessionId: session.sessionId }
}

/**
 * Branch names a session was observed on, from its turns' `gitBranch` metadata
 * (recorded by providers that capture it, e.g. Claude Code). Empty for
 * providers without branch metadata — the merged-branch rescue is additive and
 * simply never fires for those.
 */
function sessionBranches(session: SessionSummary): Set<string> {
  const names = new Set<string>()
  for (const turn of session.turns) {
    const branch = turn.gitBranch
    if (typeof branch === 'string' && branch) names.add(branch)
  }
  return names
}

function refMatchesSessionBranch(ref: string, branch: string): boolean {
  if (ref === branch) return true
  // Only the remote-tracking shape (`origin/<branch>`, `upstream/<branch>`):
  // a bare suffix match would let an unrelated `topic/<branch>` rescue a
  // session that never touched it.
  if (!ref.endsWith(`/${branch}`)) return false
  const prefix = ref.slice(0, ref.length - branch.length - 1)
  return prefix.length > 0 && !prefix.includes('/')
}

/** What one ref can prove about work having shipped. */
type BranchEvidence = {
  readonly ref: string
  /** Tip tree hash: the squash signature is this tree on a main commit made after the tip. */
  readonly tree: string
  /** Tip committer time, unix seconds. */
  readonly committedAt: number
  /** Merge-base tree: the branch must carry changes beyond it. */
  readonly baseTree: string | null
  /** Author dates of the branch's own commits (`base..ref`), for the per-session cut. */
  readonly commitDates: readonly Date[]
}

type MergedBranchIndex = {
  /** Each tree hash reachable on main, with the newest main commit time that has it (unix seconds). */
  readonly mainTrees: ReadonlyMap<string, number>
  /** Trees whose newest main commit was later reverted on main. */
  readonly revertedTrees: ReadonlySet<string>
  /** Every matching ref per session-observed branch name — local AND remote-tracking. */
  readonly branches: ReadonlyMap<string, readonly BranchEvidence[]>
  /** The main branch's own short name, so it can never rescue a session. */
  readonly mainBranch: string
}

/**
 * Evidence per session-observed branch name for the squash-merge rescue:
 *
 * A GitHub squash merge lands the branch's work on main under a brand-new SHA,
 * so neither the original SHAs nor the branch ref appear in main's history.
 * The signature that survives is the TREE: the squashed commit's tree is
 * byte-identical to the branch tip's. The rule therefore requires the branch
 * to carry commits of its own (tip tree differs from its merge-base tree, and
 * `base..ref` is non-empty) and its tip tree to match a main commit made
 * after the tip.
 *
 * Ancestry is deliberately NOT a rule: a branch that never advanced past an
 * old main commit is an ancestor of main by construction, and rescuing through
 * it calls dead work shipped — on one real corpus, 567 of 600 first-draft
 * rescues came from exactly one such parked ref.
 */
function buildMergedBranchIndex(
  gitDir: string,
  mainBranch: string,
  mainRefs: readonly string[],
  wanted: ReadonlySet<string>,
  listings: Listings,
): MergedBranchIndex | null {
  if (wanted.size === 0 || mainRefs.length === 0) return null

  const mainLog = listGitOnce(['log', ...mainRefs, '--format=%T %ct %H'], gitDir, listings)
  const mainTrees = new Map<string, number>()
  const newest = new Map<string, string>()
  for (const line of mainLog.split('\n')) {
    const [tree, committed, sha] = line.split(' ')
    if (!tree || !committed || !sha) continue
    if (Number(committed) >= (mainTrees.get(tree) ?? 0)) newest.set(tree, sha)
    mainTrees.set(tree, Math.max(mainTrees.get(tree) ?? 0, Number(committed)))
  }
  const reverted = getRevertedShas(gitDir, mainRefs, listings)
  const revertedTrees = new Set([...newest].flatMap(([tree, sha]) => isRevertedIn(reverted, sha) ? [tree] : []))

  // Collect EVERY matching ref per branch name: a stale local copy that does
  // not qualify must not hide a remote-tracking ref that does (and vice
  // versa), so all candidates become evidence rather than first-wins.
  const allRefs = listGitOnce(['for-each-ref', 'refs/heads', 'refs/remotes', '--format=%(refname:short) %(refname)'], gitDir, listings)
    .split('\n').map(line => line.trim().split(' ')).filter(([ref, full]) => ref && full && isRev(full)) as Array<[string, string]>
  const branches = new Map<string, BranchEvidence[]>()
  for (const branch of wanted) {
    const evidence: BranchEvidence[] = []
    for (const [ref, full] of allRefs) {
      if (!refMatchesSessionBranch(ref, branch)) continue
      const [tree, committed] = (runGitOnce(['log', '-1', '--format=%T %ct', full], gitDir, listings) ?? '').split(' ')
      if (!tree || !committed) continue
      const found = runGitOnce(['merge-base', full, ...mainRefs], gitDir, listings, 'full', isObjectId)
      const base = found && isObjectId(found) ? found : null
      const baseTree = base ? runGitOnce(['rev-parse', `${base}^{tree}`], gitDir, listings) : null
      const ownLog = base ? runGitOnce(['log', '--format=%aI', `${base}..${full}`], gitDir, listings) ?? '' : ''
      const commitDates = ownLog.split('\n').filter(Boolean).map(d => new Date(d))
      evidence.push({ ref, tree, committedAt: Number(committed), baseTree, commitDates })
    }
    if (evidence.length > 0) branches.set(branch, evidence)
  }

  return { mainTrees, revertedTrees, branches, mainBranch }
}

/**
 * Whether this session's own work shipped through a squash merge: the branch it
 * was observed on carries commits, its tip tree is on main, and at least one of
 * its own commits was made inside the session's window — the session
 * contributed, rather than merely having run on a branch that later shipped.
 * `reverted` when the main commit that carried it was later reverted on main.
 */
function sessionBranchShipped(session: SessionSummary, branches: ReadonlySet<string>, index: MergedBranchIndex): 'productive' | 'reverted' | false {
  const window = sessionWindow(session)
  if (!window) return false
  let shipped: 'reverted' | false = false
  for (const branch of branches) {
    if (branch === index.mainBranch) continue
    for (const evidence of index.branches.get(branch) ?? []) {
      if (evidence.commitDates.length === 0) continue
      if (evidence.tree === evidence.baseTree) continue
      // Restoring an older main state is not shipping: the main commit must come after the tip.
      if ((index.mainTrees.get(evidence.tree) ?? 0) <= evidence.committedAt) continue
      if (!evidence.commitDates.some(date => date >= window.start && date <= window.end)) continue
      if (!index.revertedTrees.has(evidence.tree)) return 'productive'
      shipped = 'reverted'
    }
  }
  return shipped
}

function attributeCommits(
  sessions: SessionSummary[],
  commits: CommitInfo[],
): SessionAttribution[] {
  const attributions: SessionAttribution[] = sessions.map(session => ({
    session,
    window: sessionWindow(session),
    commits: [],
    lostCandidacy: false,
    lostTo: new Set<SessionSummary>(),
  }))

  for (const commit of commits) {
    const candidates = attributions.filter((attribution): attribution is SessionAttribution & { window: SessionWindow } =>
      attribution.window !== null &&
      commit.timestamp >= attribution.window.start &&
      commit.timestamp <= attribution.window.end,
    )

    const owner = candidates.reduce<SessionAttribution & { window: SessionWindow } | null>((current, candidate) => {
      if (current === null) return candidate

      const currentSpan = current.window.end.getTime() - current.window.start.getTime()
      const candidateSpan = candidate.window.end.getTime() - candidate.window.start.getTime()
      if (candidateSpan !== currentSpan) return candidateSpan < currentSpan ? candidate : current
      if (candidate.window.start.getTime() !== current.window.start.getTime()) {
        return candidate.window.start < current.window.start ? candidate : current
      }
      // sessionId, not array position: session order is cache-state dependent.
      return candidate.window.sessionId < current.window.sessionId ? candidate : current
    }, null)

    for (const candidate of candidates) {
      if (candidate === owner || !owner) continue
      candidate.lostCandidacy = true
      candidate.lostTo.add(owner.session)
    }
    owner?.commits.push(commit)
  }

  return attributions
}

function categorizeSession(
  hasWindow: boolean,
  commits: CommitInfo[],
  lostCandidacy: boolean,
): { category: YieldCategory; commitCount: number } {
  if (!hasWindow) {
    return { category: 'abandoned', commitCount: 0 }
  }

  if (commits.length === 0) {
    // Ambiguous only when this session's window actually contained a commit
    // that a tighter window won — mere overlap with a credited session is not
    // enough to withhold the abandoned classification.
    return {
      category: lostCandidacy ? 'ambiguous' : 'abandoned',
      commitCount: 0,
    }
  }

  const inMainCount = commits.filter(c => c.inMain).length
  // A session is "reverted" when at least half of its in-main commits were
  // later reverted out (revert detected via "This reverts commit <sha>"
  // anywhere later in history, not in the same time window).
  const revertedCount = commits.filter(c => c.inMain && c.wasReverted).length

  if (revertedCount > 0 && revertedCount >= inMainCount / 2) {
    return { category: 'reverted', commitCount: commits.length }
  }

  if (inMainCount > 0) {
    return { category: 'productive', commitCount: inMainCount }
  }

  return { category: 'abandoned', commitCount: commits.length }
}

type RepoGroup = {
  commits: CommitInfo[]
  sessions: SessionSummary[]
  projectNames: string[]
  /** Parallel to `sessions`: true when the session's identity came from its
   * OWN project path. The attribution (sync) path must never egress a repo
   * the session did not record itself. */
  ownIdentity: boolean[]
  /** Parallel to `sessions`: the provider recorded a folder for the session. */
  folders: boolean[]
  /** A directory to run further git queries in (remote lookup); null when the group has no git identity. */
  gitDir: string | null
  /** False for a repository with no commit on any ref, or whose commits git could not list: nothing to judge against. */
  hasHistory: boolean
  /** No repository, or a readable one with no commits: the sessions may be judged where they worked (R6). */
  noHistory: boolean
}

type RepoIdentityMode = 'project-path' | 'trusted-session-cwd'

/**
 * Group sessions by canonical repository identity and load each group's
 * commits for the range. Shared by `computeYield` (categorization) and
 * `computeAttributionRecords` (sync). Each commit is awarded at most once
 * across the whole repo; monorepo subdirectories and worktrees collapse to one
 * group. A session whose own path is missing or not a git repo joins the
 * no-repository group (empty commit list); the directory the command runs
 * from is never used, so results do not depend on it.
 */
function buildRepoGroups(
  projects: ProjectSummary[],
  range: DateRange,
  identityMode: RepoIdentityMode = 'project-path',
  listings: Listings = new Map(),
  repoIdentityCache = new Map<string, RepoIdentity | null>(),
): Map<string, RepoGroup> {

  const repoGroups = new Map<string, RepoGroup>()
  for (const project of projects) {
    for (const session of project.sessions) {
      // A project taken from the folders a session's steps name groups the
      // report; yield judges where the session worked from its steps alone.
      const sourcePath = identityMode === 'trusted-session-cwd'
        ? session.workingDirectory
        : session.turns.some(turn => turn.assistantCalls.some(call => call.projectFromSteps)) ? undefined : project.projectPath
      const identity = isTrustedAbsoluteWorkingDirectory(sourcePath)
        ? resolveRepoIdentity(sourcePath, repoIdentityCache)
        : null
      const groupKey = identity ? identity.key : ''

      let group = repoGroups.get(groupKey)
      if (!group) {
        let commits: CommitInfo[] | null = []
        if (identity) {
          try {
            commits = getCommitsInRange(identity.gitDir, range.start, range.end, getMainRefs(identity.gitDir, listings), listings, identityMode === 'project-path')
          } catch {
            commits = null
          }
        }
        const anyCommit = identity !== null && commits !== null && !!runGitOnce(['rev-list', '-n', '1', '--all'], identity.gitDir, listings)
        group = {
          commits: commits ?? [],
          sessions: [],
          projectNames: [],
          ownIdentity: [],
          folders: [],
          gitDir: identity?.gitDir ?? null,
          hasHistory: anyCommit,
          noHistory: identity === null || (commits !== null && !anyCommit),
        }
        repoGroups.set(groupKey, group)
      }
      group.sessions.push(session)
      group.projectNames.push(project.project)
      group.ownIdentity.push(identity !== null)
      group.folders.push(isTrustedAbsoluteWorkingDirectory(sourcePath))
    }
  }

  return repoGroups
}

type JudgedSession = {
  session: SessionSummary
  project: string
  /** The repository group key; null when the session has no repository of its own. */
  repoKey: string | null
  commits: CommitInfo[]
  lostTo: ReadonlySet<SessionSummary>
  hasHistory: boolean
  /** Lazy: the branch-name squash rescue reads git, so it runs only when a verdict needs it. */
  /** Null when the check could not be completed (git failed). */
  rescued: () => 'productive' | 'reverted' | false | null
  /** R6: the repository the session worked in, and the commits it has evidence for there. */
  redirect?: { repoKey: string; credited: CommitInfo[] }
  /** By commit id: the route that credited each of its own commits when not its time window, and the repository it lives in. */
  credits: Map<string, { route: YieldEvidence; key: string }>
  /** Own folder has no history to check (R6 applies). */
  noHistory: boolean
  /** The provider recorded a folder for the session. */
  hasFolder: boolean
}

// --- R6: where a session worked, when its own folder has no history ---

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
/** Reading a file is a location vote only, never evidence for a commit. */
const READ_TOOLS = new Set(['Read', 'FileReadTool'])
/** E1: a commit made within this long after the `git commit` call. */
const COMMIT_AFTER_CALL_S = 10 * 60

type WorkRepo = { identity: RepoIdentity; top: string }

/** The repository a path sits in, found from the folder that holds `.git`; null when the folder is gone. */
function workRepoOf(dir: string, cache: Map<string, RepoIdentity | null>): WorkRepo | null {
  if (!isTrustedAbsoluteWorkingDirectory(dir) || !existsSync(dir)) return null
  for (let top = dir; ; top = dirname(top)) {
    if (existsSync(join(top, '.git'))) {
      const identity = resolveRepoIdentity(top, cache)
      return identity ? { identity, top } : null
    }
    if (dirname(top) === top) return null
  }
}

type RepoActivity = { info: Map<string, CommitInfo>; list: Array<{ sha: string; committedAt: number; authoredAt: number; subject: string; files: string[] }>; reachable: Set<string> }

/** What a session's own tool calls show about where it worked. */
type WorkScan = {
  votes: Map<string, { repo: WorkRepo; count: number }>
  /** Files it edited or wrote, per repository key, relative to the repository's top. */
  edits: Map<string, Set<string>>
  commitCalls: Array<{ key: string; at: number; subject: string; printed: string[] }>
  /** `git commit` calls in a directory that resolves to no repository (a removed worktree, say). */
  unresolved: Array<{ at: number; subject: string; printed: string[] }>
  /** It ran a `git commit` with a readable message that did not fail. */
  ranCommit: boolean
  /** It edited or wrote a file, inside a repository or not. */
  edited: boolean
  /** It edited or wrote a file in a folder that no longer exists. */
  editedGone: boolean
  /** A tool call named an absolute file or a git directory. */
  hasPath: boolean
}

function addVote(scan: WorkScan, repo: WorkRepo): void {
  const entry = scan.votes.get(repo.identity.key) ?? { repo, count: 0 }
  entry.count++
  scan.votes.set(repo.identity.key, entry)
}

/** Made within 10 minutes after the call; git keeps whole seconds, so the call's own second counts. */
function madeAfter(time: number, at: number): boolean {
  const second = Math.floor(at)
  return time >= second && time <= second + COMMIT_AFTER_CALL_S
}

/** The nearest commit with the call's subject made within 10 minutes after it. */
function nearestCommit<C extends { subject: string; committedAt: number }>(list: Iterable<C>, call: { at: number; subject: string }): C | undefined {
  let made: C | undefined
  for (const c of list) {
    if (c.subject === call.subject && madeAfter(c.committedAt, call.at) && (!made || c.committedAt < made.committedAt)) made = c
  }
  return made
}

/**
 * R6. The repository each tool call points at: files it read, edited or wrote, and
 * the directories of git commands it ran (one vote per tool call and
 * repository, however many git commands it chains), with the `git commit`
 * calls it made there.
 */
function scanWork(session: SessionSummary, repoOf: (dir: string) => WorkRepo | null, folderGone: (dir: string) => boolean, own: WorkRepo | null = null): WorkScan {
  const scan: WorkScan = { votes: new Map(), edits: new Map(), commitCalls: [], unresolved: [], ranCommit: false, edited: false, editedGone: false, hasPath: false }
  const vote = (repo: WorkRepo) => addVote(scan, repo)
  // `git commit --amend` with no message of its own keeps the subject of the
  // session's last commit call in that directory that did not fail.
  const lastSubject = new Map<string, string>()
  for (const turn of session.turns) {
    for (const call of turn.assistantCalls) {
      const tools = (call.toolSequence ?? []).flat()
      // The error and interruption flags are per assistant call: they speak for
      // a commit only when it is the call's one tool and the command's last step.
      const failed = tools.length === 1 && ((call.toolErrors ?? 0) > 0 || call.interrupted === true)
      for (const tool of tools) {
        if (tool.file && isAbsolute(tool.file)) scan.hasPath = true
        if (tool.file && EDIT_TOOLS.has(tool.tool)) {
          scan.edited = true
          const repo = repoOf(dirname(tool.file))
          if (!repo) {
            if (folderGone(dirname(tool.file))) scan.editedGone = true
            continue
          }
          vote(repo)
          const files = scan.edits.get(repo.identity.key) ?? new Set<string>()
          files.add(relative(repo.top, tool.file).split(sep).join('/'))
          scan.edits.set(repo.identity.key, files)
        }
        if (tool.file && READ_TOOLS.has(tool.tool)) {
          const repo = repoOf(dirname(tool.file))
          if (repo) vote(repo)
        }
        if (!tool.command) continue
        const voted = new Set<string>()
        for (const git of gitInvocationsIn(tool.command, tool.cwd)) {
          if (git.dir || git.folderUnknown) scan.hasPath = true
          const repo = git.folderUnknown ? null : git.dir ? repoOf(git.dir) : own
          const place = git.folderUnknown ? '\0' : git.dir ?? ''
          const subject = git.subject ?? (git.isCommit && git.amend ? lastSubject.get(place) : undefined)
          const evidence = git.isCommit && subject && !(failed && git.last)
            ? { at: Date.parse(call.timestamp) / 1000, subject, printed: (tool.printed ?? []).filter(id => PRINTED_ID.test(id)) }
            : null
          if (evidence) lastSubject.set(place, evidence.subject)
          if (evidence) scan.ranCommit = true
          if (!repo) {
            if (evidence) scan.unresolved.push(evidence)
            continue
          }
          if (!voted.has(repo.identity.key)) vote(repo)
          voted.add(repo.identity.key)
          if (evidence) scan.commitCalls.push({ key: repo.identity.key, ...evidence })
        }
      }
    }
  }
  return scan
}

const RESOLVE_MS = 20_000

/** Each id that names exactly one commit, to its `COMMIT_FORMAT` line; an id naming another object, none or several is left out. */
function resolveCommits(cwd: string, ids: readonly string[], listings: Listings): Map<string, string> {
  const found = new Map<string, string>()
  // A missing object in a partial clone would be fetched on demand.
  if (isPartialClone(cwd, listings)) return found
  // Which objects an id names depends on the object store alone, which the full fingerprint covers.
  const read = (args: string[], input: string) => once(listings, cwd, [input, ...args].join('\0'), () => listGit(args, cwd, input, RESOLVE_MS), 'full')
  const types = read(['cat-file', '--batch-check=%(objecttype) %(objectname)'], ids.join('\n') + '\n').split('\n')
  const shas = new Map(ids.flatMap((id, index) => {
    const [type, sha = ''] = (types[index] ?? '').split(' ')
    return type === 'commit' && isObjectId(sha) && sha.startsWith(id) ? [[id, sha] as const] : []
  }))
  if (shas.size === 0) return found
  const lines = new Map(read(['log', '--no-walk=unsorted', '--stdin', COMMIT_FORMAT], [...new Set(shas.values())].join('\n') + '\n')
    .split('\n').map(line => [line.slice(0, line.indexOf('|')), line] as const))
  for (const [id, sha] of shas) {
    const line = lines.get(sha)
    if (line) found.set(id, line)
  }
  return found
}

/**
 * Known commits judged against main as it is now, however long ago they were
 * made, more closely than for a report, and also through a branch that was
 * deleted since or went on after its merge. One the repository no longer has is missing.
 */
export function judgeKnownCommits(cwd: string, shas: readonly string[]): CommitInfo[] {
  const listings: Listings = new Map()
  const lines = [...resolveCommits(cwd, shas, listings).values()]
  if (lines.length === 0) return []
  const since = lines.reduce((least, line) => Math.min(least, Number(line.split('|')[2]) * 1000), Date.now())
  const mainRefs = getMainRefs(cwd, listings)
  const tips = chainEnds(listGit(['rev-list', '--parents', '--reflog', '--not', '--all'], cwd))
  const known = new Set(lines.map(line => line.split('|')[0]!))
  const parents = new Map(listGit(['rev-list', '--parents', '--stdin'], cwd, [...known, ...mainRefs.map(ref => `^${ref}`)].join('\n') + '\n').split('\n').map(line => {
    const [sha = '', ...ofIt] = line.split(' ')
    return [sha, ofIt] as const
  }))
  for (const tip of [...known].filter(sha => parents.has(sha)).slice(-MAX_KNOWN_TIPS)) {
    const reached = new Set<string>()
    for (const stack = [tip]; stack.length > 0;) {
      const sha = stack.pop()!
      if (reached.has(sha) || !parents.has(sha)) continue
      reached.add(sha)
      if (known.has(sha)) tips.set(sha, [...(tips.get(sha) ?? []), tip])
      stack.push(...parents.get(sha)!)
    }
  }
  return judgeCommits(cwd, lines.join('\n'), new Date(since), new Date(), mainRefs, listings, tips, true)
}

/** Where main is now, by the refs that count as main: none, one, or two when the local and the remote-tracking branch differ, the one that is further along first. */
export function mainTips(cwd: string): Array<{ sha: string; at: number }> {
  const refs = getMainRefs(cwd)
  if (refs.length === 0) return []
  // Sorted by name backwards, so that of two that went equally far apart the remote one comes first.
  const tips = new Map(listGit(['for-each-ref', '--sort=-refname', '--format=%(objectname) %(committerdate:unix)', ...refs], cwd).split('\n').map(line => {
    const [sha = '', at = ''] = line.split(' ')
    return [sha, Number(at)] as const
  }).filter(([sha]) => isObjectId(sha)))
  const found = [...tips].map(([sha, at]) => ({ sha, at }))
  const [first, second] = found
  if (!first || !second) return found
  const [ahead = 0, behind = 0] = listGit(['rev-list', '--left-right', '--count', `${first.sha}...${second.sha}`], cwd).split('\t').map(Number)
  return behind > ahead ? [second, first] : [first, second]
}

/** The repository most of the session's tool calls point at. */
function topRepo(scan: WorkScan): WorkRepo | null {
  const winner = [...scan.votes.values()].sort((a, b) => b.count - a.count || (a.repo.identity.key < b.repo.identity.key ? -1 : 1))[0]
  return winner?.repo ?? null
}

type Claim<T> = { owner: T; score: number; tie: boolean }

/** Keep the claim with the highest score; an equal score from another owner leaves it to no one. */
function claim<T>(claims: Map<string, Claim<T>>, key: string, owner: T, score: number): void {
  const held = claims.get(key)
  if (!held || score > held.score) claims.set(key, { owner, score, tie: false })
  else if (score === held.score && held.owner !== owner) held.tie = true
}

/**
 * R6 evidence, each commit to at most one session. (E1) For a `git commit` a
 * session ran in the repository it worked in: the nearest commit with that
 * subject made within 10 minutes after the call, given to the session whose
 * call is nearest before it; when no reachable commit matches, its unreachable
 * commits are searched the same way. (E2) A commit inside a session's window at least
 * half of whose files it edited there, unless E1 gave it to a session: given
 * to the session that edited the largest share of its files. A tie gives a
 * commit to no one. Timing alone is never evidence.
 */
function creditWork<T>(
  located: ReadonlyArray<{ owner: T; key: string; scan: WorkScan; window: SessionWindow | null; activity: RepoActivity }>,
  unreachableOf: (key: string) => ReadonlyArray<{ sha: string; committedAt: number; authoredAt: number; subject: string }>,
  held: ReadonlyMap<string, unknown>,
): { credited: Map<T, Map<string, YieldEvidence>>; found: Set<T> } {
  const byCall = new Map<string, Claim<T>>()
  // Claims whose call also printed the commit's id and authored it: a label only.
  const confirmed = new Set<string>()
  const found = new Set<T>()
  for (const { owner, key, scan, activity } of located) {
    for (const call of scan.commitCalls) {
      if (call.key !== key) continue
      const made = nearestCommit(activity.list, call) ?? nearestCommit(unreachableOf(key), call)
      if (!made) continue
      found.add(owner)
      const k = `${key}\0${made.sha}`
      claim(byCall, k, owner, call.at)
      if (byCall.get(k)!.owner !== owner || byCall.get(k)!.score !== call.at) continue
      if (call.printed.some(id => made.sha.startsWith(id)) && madeAfter(made.authoredAt, call.at)) confirmed.add(k)
      else confirmed.delete(k)
    }
  }
  const byFiles = new Map<string, Claim<T>>()
  for (const { owner, key, scan, window, activity } of located) {
    const edited = scan.edits.get(key)
    if (!edited || !window) continue
    for (const c of activity.list) {
      const at = c.authoredAt * 1000
      if (at < window.start.getTime() || at > window.end.getTime()) continue
      const held = byCall.get(`${key}\0${c.sha}`)
      if (held && !held.tie) continue
      const files = new Set(c.files)
      const ours = [...files].filter(f => edited.has(f)).length
      if (ours > 0 && ours * 2 >= files.size) claim(byFiles, `${key}\0${c.sha}`, owner, ours / files.size)
    }
  }
  const credited = new Map<T, Map<string, YieldEvidence>>()
  for (const [claims, route] of [[byCall, 'commit-call'], [byFiles, 'edited-files']] as const) {
    for (const [k, { owner, tie }] of claims) {
      if (tie || held.has(k.slice(k.indexOf('\0') + 1))) continue
      credited.set(owner, (credited.get(owner) ?? new Map()).set(k.slice(k.indexOf('\0') + 1), route === 'commit-call' && confirmed.has(k) ? 'confirmed' : route))
    }
  }
  return { credited, found }
}

/**
 * One key per session naming its family: the topmost ancestor reachable through
 * provider-recorded parent links, or the parent id itself when that parent has
 * no row in the period, so its subagents still form one family. A session with
 * no parent link keys on itself.
 */
function familyKeys(sessions: SessionSummary[]): string[] {
  const key = (provider: string, id: string) => `${provider}\0${id}`
  const providers = sessions.map(inferSessionProvider)
  const providerOf = new Map<SessionSummary, string>()
  const byKey = new Map<string, SessionSummary>()
  const providersById = new Map<string, Set<string>>()
  for (const [index, session] of sessions.entries()) {
    const provider = providers[index]!
    providerOf.set(session, provider)
    const k = key(provider, session.sessionId)
    if (!byKey.has(k)) byKey.set(k, session)
    providersById.set(session.sessionId, (providersById.get(session.sessionId) ?? new Set()).add(provider))
  }
  // A session with no calls in the period has no inferable provider
  // ('unknown'); it still links by id, so a root without calls keeps its family.
  const find = (provider: string, id: string): SessionSummary | undefined => {
    const same = byKey.get(key(provider, id))
    if (same) return same
    const others = [...(providersById.get(id) ?? [])]
    if (provider === 'unknown') return others.length === 1 ? byKey.get(key(others[0]!, id)) : undefined
    return byKey.get(key('unknown', id))
  }
  return sessions.map((session, index) => {
    let provider = providers[index]!
    let id = session.sessionId
    let current: SessionSummary | undefined = session
    const seen = new Set<string>()
    while (current && !seen.has(id)) {
      seen.add(id)
      const parent: string | undefined = current.lineage?.parentSessionId ?? current.parentSessionId
      if (!parent) break
      id = parent
      current = find(provider, id)
      if (current) provider = providerOf.get(current)!
    }
    return key(provider, id)
  })
}

export async function computeYield(range: DateRange, provider: string = 'all', projectFilter?: string[], excludeFilter?: string[], onCredit?: (credit: Credit) => void, onVerdict?: (family: string, verdict: SessionYield) => void): Promise<YieldSummary> {
  yieldStartedAt = Date.now()
  const parsed = await parseAllSessions(range, provider)
  await reportUnmatchedProjectPatterns(parsed, projectFilter, excludeFilter, () => cachedProjectIdentitiesForRange(range))
  const projects = filterProjectsByName(parsed, projectFilter, excludeFilter)

  const byEvidence = () => Object.fromEntries([...YIELD_EVIDENCE, 'none'].map(route => [route, { cost: 0, sessions: 0 }])) as ByEvidence<YieldBucket>
  const summary: YieldSummary = {
    productive: { cost: 0, sessions: 0, byFamily: { cost: 0, sessions: 0 }, byEvidence: byEvidence() },
    reverted: { cost: 0, sessions: 0, byFamily: { cost: 0, sessions: 0 }, byEvidence: byEvidence() },
    abandoned: { cost: 0, sessions: 0, byFamily: { cost: 0, sessions: 0 }, byEvidence: byEvidence(), unmerged: { cost: 0, sessions: 0 }, noCommit: { cost: 0, sessions: 0 } },
    ambiguous: { cost: 0, sessions: 0 },
    untracked: { cost: 0, sessions: 0, reasons: Object.fromEntries(UNTRACKED_REASONS.map(reason => [reason, { cost: 0, sessions: 0 }])) as Record<UntrackedReason, YieldBucket> },
    total: { cost: 0, sessions: 0 },
    details: [],
  }

  const listings: Listings = new Map()
  const identityCache = new Map<string, RepoIdentity | null>()
  useSavedAnswers(listings, identityCache)
  const repoGroups = buildRepoGroups(projects, range, 'project-path', listings, identityCache)
  const judged: JudgedSession[] = []
  const activities = new Map<string, RepoActivity | null>()
  const failedRepos = new Set<string>()
  const activityOf = (key: string, repoDir: string): RepoActivity | null => {
    if (!activities.has(key)) {
      let activity: RepoActivity | null = null
      try {
        const group = repoGroups.get(key)
        // The group's own directory, so the listing its commit read made is reused.
        const gitDir = group?.gitDir ?? repoDir
        const commits = group?.hasHistory
          ? group.commits
          : getCommitsInRange(gitDir, range.start, range.end, getMainRefs(gitDir, listings), listings)
        const list = [...changedPaths(gitDir, range.start, range.end, listings)]
          .map(([sha, c]) => ({ sha, committedAt: c.committedAt, authoredAt: c.authoredAt, subject: c.subject, files: c.files }))
        // A repository with no history cannot be where the work is judged.
        if (commits.length > 0 || runGitOnce(['rev-list', '-n', '1', '--all'], gitDir, listings)) {
          activity = { info: new Map(commits.map(c => [c.sha, c])), list, reachable: new Set(list.map(c => c.sha)) }
        }
      } catch {
        activity = null
        failedRepos.add(key)
      }
      activities.set(key, activity)
    }
    return activities.get(key)!
  }

  for (const [groupKey, group] of repoGroups) {
    // All branch names observed across this group's sessions, so one index
    // covers every session; built lazily below only if a rescue is attempted.
    const groupBranches = new Set<string>()
    for (const session of group.sessions) {
      for (const branch of sessionBranches(session)) groupBranches.add(branch)
    }
    let mergedBranchIndex: MergedBranchIndex | null | 'failed' | undefined
    const rescueIfShipped = (session: SessionSummary, branches: ReadonlySet<string>): 'productive' | 'reverted' | false | null => {
      if (groupBranches.size === 0 || !group.gitDir) return false
      if (mergedBranchIndex === undefined) {
        try {
          mergedBranchIndex = buildMergedBranchIndex(group.gitDir, getMainBranch(group.gitDir, listings), getMainRefs(group.gitDir, listings), groupBranches, listings)
        } catch {
          mergedBranchIndex = 'failed'
        }
      }
      if (mergedBranchIndex === 'failed') return null
      return mergedBranchIndex !== null && sessionBranchShipped(session, branches, mergedBranchIndex)
    }

    for (const [index, session] of group.sessions.entries()) {
      judged.push({
        session,
        project: group.projectNames[index] ?? session.project,
        repoKey: group.gitDir ? groupKey : null,
        commits: [],
        lostTo: new Set(),
        credits: new Map(),
        hasHistory: group.hasHistory,
        rescued: () => rescueIfShipped(session, sessionBranches(session)),
        noHistory: group.noHistory,
        // A Copilot CLI session records its folder on the session, not on the
        // project row it shares, as a Claude Code session's row records its own.
        hasFolder: (group.folders[index] ?? false) || (inferSessionProvider(session) === 'copilot' && isTrustedAbsoluteWorkingDirectory(session.workingDirectory)),
      })
    }
  }

  const workRepos = new Map<string, WorkRepo | null>()
  const repoOf = (dir: string): WorkRepo | null => {
    if (!workRepos.has(dir)) workRepos.set(dir, workRepoOf(dir, identityCache))
    return workRepos.get(dir)!
  }
  const gone = new Map<string, boolean>()
  const folderGone = (dir: string): boolean => {
    if (!gone.has(dir)) gone.set(dir, isTrustedAbsoluteWorkingDirectory(dir) && !existsSync(dir))
    return gone.get(dir)!
  }
  const locate = (scan: WorkScan) => {
    const repo = topRepo(scan)
    const activity = repo && activityOf(repo.identity.key, repo.identity.gitDir)
    return repo && activity ? { key: repo.identity.key, gitDir: repo.identity.gitDir, activity } : null
  }
  const scans = new Map<JudgedSession, WorkScan>()
  const places = new Map<JudgedSession, { key: string; gitDir: string; activity: RepoActivity }>()
  for (const member of judged) {
    if (!member.noHistory) continue
    const scan = scanWork(member.session, repoOf, folderGone)
    scans.set(member, scan)
    const place = locate(scan)
    if (place) places.set(member, place)
  }

  // R6b: a commit call in a folder that resolves to no repository is tied to
  // the one repository this run reads that holds the commit, never to two.
  const runRepos = new Map<string, string>()
  for (const [key, group] of repoGroups) if (group.hasHistory && group.gitDir) runRepos.set(key, group.gitDir)
  for (const { key, gitDir } of places.values()) if (!runRepos.has(key)) runRepos.set(key, gitDir)
  // R6c: commits nothing reaches any more, listed once per repository and
  // only when a commit call found no reachable commit.
  const unreachables = new Map<string, Array<{ sha: string; committedAt: number; authoredAt: number; subject: string; line: string }>>()
  const chains = new Map<string, Map<string, string[]>>()
  const unreachableOf = (key: string) => {
    if (!unreachables.has(key)) {
      let listed = { log: '', parents: '' }
      try {
        listed = unreachableCommits(runRepos.get(key)!, key, listings)
      } catch { /* a listing that failed or timed out means no search */ }
      chains.set(key, chainEnds(listed.parents))
      unreachables.set(key, listed.log.split('\n').filter(Boolean).map(line => {
        const [sha = '', , committed = '', , authored = '', ...subject] = line.split('|')
        return { sha, committedAt: Number(committed), authoredAt: Number(authored), subject: subject.join('|'), line }
      }))
    }
    return unreachables.get(key)!
  }
  const keys = familyKeys(judged.map(member => member.session))
  const familyKeyOf = new Map(judged.map((member, index) => [member, keys[index]!]))

  const holdersOf = (call: { at: number; subject: string }) => [...runRepos].filter(([key, gitDir]) => {
    const activity = activityOf(key, gitDir)
    return activity !== null && nearestCommit(activity.list, call) !== undefined
  })
  // Members that ran a commit call some searched repository has a match for.
  const found = new Set<JudgedSession>()
  const tied = new Set<JudgedSession>()
  const tie = (member: JudgedSession, scan: WorkScan, call: WorkScan['unresolved'][number], holders: Array<[string, string]>) => {
    if (holders.length > 0) found.add(member)
    if (holders.length !== 1) return
    const [key, gitDir] = holders[0]!
    addVote(scan, { identity: { key, gitDir }, top: gitDir })
    scan.commitCalls.push({ key, ...call })
    tied.add(member)
  }
  const placeTied = () => {
    for (const member of tied) {
      const place = locate(scans.get(member)!)
      if (place) places.set(member, place)
    }
  }
  const unmatched: Array<[JudgedSession, WorkScan, WorkScan['unresolved'][number]]> = []
  for (const [member, scan] of scans) {
    for (const call of scan.unresolved) {
      const holders = holdersOf(call)
      if (holders.length === 0) unmatched.push([member, scan, call])
      else tie(member, scan, call, holders)
    }
  }
  placeTied()
  // Recorded: a commit id Claude Code recorded on a shell call counts when the
  // call created that commit, failed call or not. It outranks every other route.
  const recordedCalls = judged.flatMap(member => member.session.turns.flatMap(turn => turn.assistantCalls.flatMap(call =>
    (call.toolSequence ?? []).flat().flatMap(tool => tool.commits?.length ? [{
      member,
      at: Date.parse(call.timestamp) / 1000,
      ids: tool.commits.filter(id => COMMIT_ID.test(id)).slice(0, MAX_CALL_COMMITS),
      ranIn: gitInvocationsIn(tool.command ?? '', tool.cwd).flatMap(git => (git.isCommit && git.dir && repoOf(git.dir)) || []),
    }] : []))))
  const recordedIds = [...new Set(recordedCalls.flatMap(call => call.ids))]
  // A clone used only through `git -C` is read by no session, yet holds the commit.
  const lookupRepos = new Map(runRepos)
  for (const repo of recordedCalls.flatMap(call => call.ranIn)) if (!lookupRepos.has(repo.identity.key)) lookupRepos.set(repo.identity.key, repo.identity.gitDir)
  const resolved = new Map<string, Map<string, string>>()
  for (const [key, gitDir] of recordedIds.length > 0 ? lookupRepos : []) {
    try {
      resolved.set(key, resolveCommits(gitDir, recordedIds, listings))
    } catch { /* not resolved is not credited */ }
  }
  const copies = new Map<string, Map<string, string>>()
  for (const [key, lines] of resolved) {
    for (const line of lines.values()) {
      const sha = line.slice(0, line.indexOf('|'))
      copies.set(sha, (copies.get(sha) ?? new Map()).set(key, line))
    }
  }
  // R6c for R6b: unreachable commits are searched only where the session has
  // a vote of its own, or a member of its family is placed, by a reachable
  // commit above included, has history, or made a commit its call recorded.
  const familyRepoKeys = new Map<string, Set<string>>()
  const addFamilyRepo = (member: JudgedSession, repoKey: string) => familyRepoKeys.set(familyKeyOf.get(member)!, (familyRepoKeys.get(familyKeyOf.get(member)!) ?? new Set()).add(repoKey))
  for (const member of judged) {
    const repoKey = places.get(member)?.key ?? (member.hasHistory ? member.repoKey : null)
    if (repoKey !== null) addFamilyRepo(member, repoKey)
  }
  for (const { member, at, ids } of recordedCalls) {
    for (const [key, lines] of resolved) {
      for (const id of ids) {
        const [, , committed = '', , authored = ''] = (lines.get(id) ?? '').split('|')
        if (lines.has(id) && madeAfter(Number(committed), at) && madeAfter(Number(authored), at)) addFamilyRepo(member, key)
      }
    }
  }
  for (const [member, scan, call] of unmatched) {
    const near = new Set([...scan.votes.keys(), ...familyRepoKeys.get(familyKeyOf.get(member)!) ?? []])
    tie(member, scan, call, [...runRepos].filter(([key]) => near.has(key) && nearestCommit(unreachableOf(key), call) !== undefined))
  }
  placeTied()

  // One claim per commit id, found first where the call ran, then where the session worked.
  const workedRepos = (member: JudgedSession) => [member.repoKey, places.get(member)?.key].filter((key): key is string => !!key)
  const lookupOrder = (member: JudgedSession, ranIn: WorkRepo[]) => [...new Set([...ranIn.map(repo => repo.identity.key), ...workedRepos(member), ...resolved.keys()])]
  const recorded = new Map<string, Claim<JudgedSession>>()
  for (const { member, at, ids, ranIn } of recordedCalls) {
    for (const id of ids) {
      const key = lookupOrder(member, ranIn).find(k => resolved.get(k)?.has(id))
      if (!key) continue
      const [sha = '', , committed = '', , authored = ''] = resolved.get(key)!.get(id)!.split('|')
      // Created by the call: a cherry-pick, rebase or amend of older work keeps the old author time.
      if (!madeAfter(Number(committed), at) || !madeAfter(Number(authored), at)) continue
      claim(recorded, sha, member, at)
    }
  }
  const held = new Map([...recorded].filter(([, { tie }]) => !tie).map(([sha, { owner }]) => [sha, owner]))
  for (const owner of held.values()) found.add(owner)

  // Time windows share out the commits no recorded id holds.
  for (const [groupKey, group] of repoGroups) {
    const members = judged.filter(member => member.repoKey === groupKey)
    const attributions = attributeCommits(members.map(member => member.session), group.commits.filter(c => !held.has(c.sha)))
    for (const [index, member] of members.entries()) Object.assign(member, { commits: attributions[index]!.commits, lostTo: attributions[index]!.lostTo })
  }

  const located = [...places].map(([member, { key, activity }]) => ({ owner: member, key, scan: scans.get(member)!, window: sessionWindow(member.session), activity }))
  const work = creditWork(located, unreachableOf, held)
  for (const member of work.found) found.add(member)
  // A session judged in its own repository: the same routes only relabel commits its time window gave it,
  // never one another session holds, and never search unreachable commits.
  const taken = new Map<string, unknown>(held)
  for (const shas of work.credited.values()) for (const sha of shas.keys()) taken.set(sha, true)
  // Every session of a repository where one holds a commit, so the nearest call among them decides.
  const holding = new Set(judged.flatMap(member => member.commits.length > 0 ? [member.repoKey] : []))
  const inOwn = judged.flatMap(member => {
    const gitDir = member.repoKey !== null && holding.has(member.repoKey) ? runRepos.get(member.repoKey) : undefined
    const activity = gitDir && activityOf(member.repoKey!, gitDir)
    if (!activity) return []
    const scan = scanWork(member.session, repoOf, folderGone, { identity: { key: member.repoKey!, gitDir }, top: gitDir })
    for (const call of scan.unresolved) {
      const holders = holdersOf(call)
      if (holders.length === 1 && holders[0]![0] === member.repoKey) scan.commitCalls.push({ key: member.repoKey!, ...call })
    }
    return [{ owner: member, key: member.repoKey!, scan, window: sessionWindow(member.session), activity }]
  })
  const labels = creditWork(inOwn, () => [], taken).credited
  // Clones share commit ids: a label held in several keeps only a single commit call's.
  const labelled = new Map<string, Array<{ owner: JudgedSession; key: string; route: YieldEvidence }>>()
  for (const { owner, key } of inOwn) {
    for (const c of owner.commits) {
      const route = labels.get(owner)?.get(c.sha)
      if (route) labelled.set(c.sha, [...(labelled.get(c.sha) ?? []), { owner, key, route }])
    }
  }
  for (const [sha, all] of labelled) {
    const calls = all.filter(l => l.route !== 'edited-files')
    for (const { owner, key, route } of all.length === 1 ? all : calls.length === 1 ? calls : []) owner.credits.set(sha, { route, key })
  }
  const unreadable = new Set([...scans].filter(([member, scan]) => !places.has(member) && failedRepos.has(topRepo(scan)?.identity.key ?? '')).map(([member]) => member))
  const remotes = new Map<string, string | null>()
  const remoteOf = (key: string): string | null => {
    if (!remotes.has(key)) remotes.set(key, lookupRepos.has(key) ? getRepoRemote(lookupRepos.get(key)!) : null)
    return remotes.get(key)!
  }
  const credited = [
    // Another clone's own main may hold work never pushed or pushed to a fork, and a folder a command
    // names or the votes infer proves nothing. A recorded commit's main counts in the session's own
    // repository or the one repository this run reads that holds it; elsewhere only a remote-tracking main of the origin
    // of its own repository or its place.
    ...[...held].map(([sha, owner]) => {
      const all = lookupOrder(owner, []).filter(k => copies.get(sha)!.has(k))
      const trusted = all.length === 1 ? all : all.filter(k => k === owner.repoKey)
      const origins = new Set(workedRepos(owner).flatMap(k => remoteOf(k) ?? []))
      const untrusted = all.filter(k => !trusted.includes(k))
      return { owner, keys: all, untrusted, remoteOnly: untrusted.filter(k => origins.has(remoteOf(k) ?? '')), sha, route: 'recorded' as const }
    }),
    ...located.flatMap(({ owner, key }) => [...work.credited.get(owner) ?? []].map(([sha, route]) => ({ owner, keys: [key], untrusted: [] as string[], remoteOnly: [] as string[], sha, route }))),
  ]
  // Credits outside the commits read for the range are judged like any commit, in one pass per repository.
  const lostLines = new Map<string, string[]>()
  const lateShas = new Map<string, string[]>()
  for (const { keys, untrusted, sha } of credited) {
    for (const key of keys.filter(k => !untrusted.includes(k))) {
      const activity = activityOf(key, lookupRepos.get(key)!)
      if (activity?.info.has(sha)) continue
      const line = copies.get(sha)?.get(key) ?? unreachables.get(key)?.find(c => c.sha === sha)?.line
      if (line) lostLines.set(key, [...(lostLines.get(key) ?? []), line])
      // Made just after the period ended, say: reachable, but not among the commits read for the range.
      else if (activity?.reachable.has(sha)) lateShas.set(key, [...(lateShas.get(key) ?? []), sha])
    }
  }
  for (const [key, shas] of lateShas) {
    try {
      const lines = listGitOnce(['log', '--no-walk=unsorted', '--stdin', COMMIT_FORMAT], lookupRepos.get(key)!, listings, shas.filter(isObjectId).join('\n') + '\n')
      lostLines.set(key, [...(lostLines.get(key) ?? []), ...lines.split('\n').filter(Boolean)])
    } catch { /* not read is not credited */ }
  }
  const judgeLines = (byRepo: Map<string, string[]>, mainRefsOf: (gitDir: string) => string[]) => {
    const judgedInfo = new Map<string, CommitInfo>()
    for (const [key, lines] of byRepo) {
      const gitDir = lookupRepos.get(key)!
      try {
        for (const info of judgeCommits(gitDir, [...new Set(lines)].join('\n'), range.start, range.end, mainRefsOf(gitDir), listings, chains.get(key))) judgedInfo.set(`${key}\0${info.sha}`, info)
      } catch { /* not judged is not credited */ }
    }
    return judgedInfo
  }
  const lostInfo = judgeLines(lostLines, gitDir => getMainRefs(gitDir, listings))
  const remoteOnlyLines = new Map<string, string[]>()
  for (const { remoteOnly, sha } of credited) {
    for (const key of remoteOnly) remoteOnlyLines.set(key, [...(remoteOnlyLines.get(key) ?? []), copies.get(sha)!.get(key)!])
  }
  const remoteOnlyInfo = judgeLines(remoteOnlyLines, gitDir => getMainRefs(gitDir, listings).filter(ref => ref.startsWith('refs/remotes/')))
  // A commit nothing reaches that no rule shows on main is a lost link, not a
  // verdict: it is left out, and a session with nothing else is untracked.
  const stranded = new Set<JudgedSession>()
  for (const { owner, key } of located) owner.redirect = { repoKey: key, credited: [] }
  for (const { owner, keys, untrusted, remoteOnly, sha, route } of credited) {
    const homes = keys.map(key => {
      const activity = activityOf(key, lookupRepos.get(key)!)
      const reachable = activity?.info.get(sha) ?? (activity?.reachable.has(sha) ? lostInfo.get(`${key}\0${sha}`) : undefined)
      const info: CommitInfo | undefined = !untrusted.includes(key) ? reachable ?? lostInfo.get(`${key}\0${sha}`)
        : remoteOnly.includes(key) ? remoteOnlyInfo.get(`${key}\0${sha}`)
        : { sha, timestamp: new Date(copies.get(sha)!.get(key)!.split('|')[1]!), inMain: false, wasReverted: false }
      return { key, reachable, info }
    })
    const home = homes.find(h => h.info?.inMain) ?? homes.find(h => h.reachable && h.info)
    if (home) {
      if (owner.noHistory) owner.redirect ??= { repoKey: home.key, credited: [] }
      ;(owner.redirect?.credited ?? owner.commits).push(home.info!)
      owner.credits.set(sha, { route, key: home.key })
    } else if (homes.some(h => h.info)) stranded.add(owner)
  }

  // Families: a parent session plus its subagents. Belonging to one never
  // upgrades a member whose own commits did not ship.
  const familyOf = new Map(judged.map((member, index) => [member.session, keys[index]!]))

  // R5a: a subagent with nowhere to be judged, no place of work and no path in
  // its calls belongs to the one repository where all members of its family that have one are.
  const familyRepos = new Map<string, Set<string>>()
  for (const [index, member] of judged.entries()) {
    const repoKey = member.redirect?.repoKey ?? (member.hasHistory ? member.repoKey : null)
    if (repoKey !== null) familyRepos.set(keys[index]!, (familyRepos.get(keys[index]!) ?? new Set()).add(repoKey))
  }
  for (const [index, member] of judged.entries()) {
    const isSubagent = !!(member.session.lineage?.parentSessionId ?? member.session.parentSessionId)
    const repos = familyRepos.get(keys[index]!)
    // Only a subagent whose calls name no path at all: calls that point elsewhere are evidence against it.
    if (isSubagent && member.noHistory && !member.redirect && !scans.get(member)?.hasPath && repos?.size === 1) member.redirect = { repoKey: [...repos][0]!, credited: [] }
  }
  // A credited commit counts in the repository it lives in, any other in the member's own.
  const repoOfCommit = (member: JudgedSession, c: CommitInfo, own: string) => member.credits.get(c.sha)?.key ?? own

  // Family pools: a member without commits of its own takes the verdict of its
  // family's commits in the repository it lives or worked in, never anything
  // else. Only the family's root, which orchestrated the work, takes the verdict
  // of all the family's commits when it has nowhere of its own to be judged.
  const workedPools = new Map<string, CommitInfo[]>()
  const workedAll = new Map<string, CommitInfo[]>()
  for (const [index, member] of judged.entries()) {
    const own = member.redirect ? member.redirect.credited : member.commits
    const repoKey = member.redirect?.repoKey ?? member.repoKey
    if (own.length === 0 || repoKey === null) continue
    for (const c of own) {
      const poolKey = `${keys[index]!}\0${repoOfCommit(member, c, repoKey)}`
      workedPools.set(poolKey, [...(workedPools.get(poolKey) ?? []), c])
    }
    workedAll.set(keys[index]!, [...(workedAll.get(keys[index]!) ?? []), ...own])
  }

  const histories = new Map<string, boolean>()
  const hasHistoryAt = (repo: WorkRepo): boolean => {
    const key = repo.identity.key
    if (!histories.has(key)) histories.set(key, repoGroups.get(key)?.hasHistory || !!activities.get(key) || !!runGitOnce(['rev-list', '-n', '1', '--all'], repo.identity.gitDir, listings))
    return histories.get(key)!
  }
  // Before a commit is called not found: every repository the run reads, and
  // the unreachable commits of the repository a resolvable call names.
  const reachableAnywhere = (call: { at: number; subject: string }) => [...runRepos].some(([key, gitDir]) => {
    const activity = activityOf(key, gitDir)
    return activity !== null && nearestCommit(activity.list, call) !== undefined
  })
  const foundAnywhere = (scan: WorkScan): boolean =>
    scan.unresolved.some(reachableAnywhere) ||
    scan.commitCalls.some(call => reachableAnywhere(call) || (runRepos.has(call.key) && nearestCommit(unreachableOf(call.key), call) !== undefined))
  // R7: why a session could not be judged; the first that applies.
  const untrackedReason = (member: JudgedSession): UntrackedReason => {
    const scan = scans.get(member)
    if (!member.noHistory || !scan || unreadable.has(member)) return 'unreadable'
    if (!member.hasFolder && !scan.hasPath) return 'no-folder'
    if (scan.ranCommit && !found.has(member) && !foundAnywhere(scan)) return 'commit-not-found'
    if (stranded.has(member)) return 'commit-unreachable'
    if ([...scan.edits.keys()].some(key => hasHistoryAt(scan.votes.get(key)!.repo))) return 'not-committed'
    if (scan.editedGone) return 'folder-gone'
    return scan.edited ? 'outside-git' : 'no-edits'
  }

  // A lone session's verdict: its own commits, ambiguous only when it lost a
  // commit to a session outside its family.
  const judgeAlone = (member: JudgedSession, key: string): YieldCategory => {
    const lostOutside = [...member.lostTo].some(owner => familyOf.get(owner) !== key)
    let { category } = categorizeSession(!!member.session.firstTimestamp, member.commits, lostOutside)
    // #1442: the timestamp-window heuristics call work abandoned that later
    // shipped — a squash merge lands the work under a SHA the window can
    // never see. When the session was observed on a branch whose tip tree is
    // on main AND whose own commits overlap this session's window, the
    // session's work demonstrably shipped and it is productive, or reverted
    // when main later reverted the commit that carried it. Reverted stays
    // reverted: that verdict already describes shipped-then-undone.
    if (category === 'abandoned' || category === 'ambiguous') {
      const rescued = member.rescued()
      // A check git could not complete is no verdict either way.
      if (rescued === null) category = 'untracked'
      else if (rescued) category = rescued
    }
    // No repository resolved (not a repo, folder gone, git missing or failing),
    // or a repository with no commit on any ref: no history to judge against.
    if (!member.hasHistory) category = 'untracked'
    return category
  }

  const pathOf = new Map(projects.flatMap(project => project.sessions.map(session => [session, project.projectPath] as const)))
  for (const [index, member] of judged.entries()) {
    for (const commit of member.redirect?.credited ?? member.commits) {
      const credit = member.credits.get(commit.sha)
      const repo = credit?.key ?? member.redirect?.repoKey ?? member.repoKey
      if (repo) onCredit?.({ commit, route: credit?.route ?? 'time-window', repo, session: member.session, projectPath: pathOf.get(member.session) ?? '' })
    }
    const key = keys[index]!
    let category: YieldCategory
    let basis: YieldBasis = 'own'
    // The commits the verdict rests on.
    let verdict = member.commits
    if (member.redirect) {
      // R6: judged only on commits it has evidence for; absence of evidence is
      // no verdict, so it never becomes abandoned on that alone.
      const own = member.redirect.credited
      const pool = own.length > 0 ? own : stranded.has(member) ? undefined : workedPools.get(`${key}\0${member.redirect.repoKey}`)
      if (pool?.length) verdict = pool
      category = pool?.length ? categorizeSession(true, pool, false).category : 'untracked'
      if (own.length === 0) basis = 'family'
    } else if (member.noHistory) {
      // A subagent with nowhere to be judged has no evidence of what it worked on.
      const isRoot = !(member.session.lineage?.parentSessionId ?? member.session.parentSessionId)
      const pool = isRoot ? workedAll.get(key) : undefined
      if (pool?.length) basis = 'family'
      if (pool?.length) verdict = pool
      category = pool?.length ? categorizeSession(true, pool, false).category : judgeAlone(member, key)
    } else if (member.commits.length > 0) {
      category = judgeAlone(member, key)
    } else {
      // No commits of its own: take the verdict of the family's commits in
      // this member's repository, or in any repository when it has none.
      const pool = member.repoKey === null ? workedAll.get(key) : workedPools.get(`${key}\0${member.repoKey}`)
      if (pool?.length) basis = 'family'
      if (pool?.length) verdict = pool
      category = pool?.length ? categorizeSession(true, pool, false).category : judgeAlone(member, key)
    }
    const cost = member.session.totalCostUSD
    const add = (bucket: YieldBucket) => {
      bucket.cost += cost
      bucket.sessions += 1
    }
    add(summary[category])
    add(summary.total)
    const reason = category === 'untracked' ? untrackedReason(member) : undefined
    if (reason) add(summary.untracked.reasons![reason])
    if (basis === 'family' && (category === 'productive' || category === 'reverted' || category === 'abandoned')) add(summary[category].byFamily!)
    const state: AbandonedState | undefined = category === 'abandoned' ? (verdict.length > 0 ? 'unmerged' : 'no-commit') : undefined
    // The strongest route among the commits the verdict rests on: the ones on main for productive, the reverted ones for reverted.
    const deciding = verdict.filter(c => category === 'productive' ? c.inMain : category === 'reverted' ? c.inMain && c.wasReverted : true)
    const evidence: YieldEvidence | undefined = category === 'untracked' || verdict.length === 0 ? undefined
      : basis === 'family' ? 'family'
      : YIELD_EVIDENCE.find(route => deciding.some(c => (member.credits.get(c.sha)?.route ?? 'time-window') === route))
    if (state) add(state === 'unmerged' ? summary.abandoned.unmerged! : summary.abandoned.noCommit!)
    if (category !== 'ambiguous' && category !== 'untracked') add(summary[category].byEvidence![evidence ?? 'none'])

    const detail: SessionYield = {
      sessionId: member.session.sessionId,
      project: member.project,
      cost,
      category,
      // The session's own attributed commits, never the family's.
      commitCount: categorizeSession(!!member.session.firstTimestamp, member.redirect?.credited ?? member.commits, false).commitCount,
      ...(reason ? { reason } : { basis }),
      ...(state ? { state } : {}),
      ...(evidence ? { evidence } : {}),
    }
    summary.details.push(detail)
    onVerdict?.(key, detail)
  }

  saveAnswers(listings)
  return summary
}

const REASON_WORDS: Record<UntrackedReason, string> = {
  'unreadable': 'git could not read the repository',
  'no-folder': 'the tool recorded no folder and no file paths',
  'commit-not-found': 'ran git commit, but no matching commit was found',
  'commit-unreachable': 'its commit exists but no branch points at it any more, and it could not be shown to have reached main',
  'not-committed': 'edited files in a repository, never committed',
  'folder-gone': 'edited files in a folder that no longer exists',
  'outside-git': 'edited files, none in a repository with history',
  'no-edits': 'used no edit or write tool (shell commands are not inspected)',
}

const MATCHED: ReadonlyArray<YieldEvidence> = ['confirmed', 'commit-call', 'edited-files']

export function formatYieldSummary(summary: YieldSummary): string {
  const { productive, reverted, abandoned, ambiguous, untracked, total } = summary

  const pct = (n: number) => total.cost > 0 ? Math.round((n / total.cost) * 100) : 0
  // A sum that cancels to a hair below zero prints 0.00, never -0.00.
  const fmt = (n: number) => `$${n.toFixed(2).replace(/^-(?=0\.00$)/, '')}`

  const viaFamily = (bucket: { byFamily?: YieldBucket }) => bucket.byFamily?.sessions ? `, of which ${bucket.byFamily.sessions} sessions through their family` : ''
  const reasons = UNTRACKED_REASONS.flatMap(reason => {
    const bucket = untracked.reasons?.[reason]
    return bucket?.sessions ? [`${' '.repeat(18)}${fmt(bucket.cost).padStart(8)} - ${bucket.sessions} sessions: ${REASON_WORDS[reason]}`] : []
  })
  // Proven: the tool recorded the commit; matched: its message or files; inferred: everything else, so the three add up to productive.
  const shipped = productive.byEvidence
  const proven = shipped?.recorded.cost ?? 0
  const matched = MATCHED.reduce((sum, route) => sum + (shipped?.[route].cost ?? 0), 0)
  const shippedSplit = shipped && productive.sessions ? [`${' '.repeat(18)}${fmt(proven)} proven, ${fmt(matched)} matched, ${fmt(productive.cost - proven - matched)} inferred`] : []
  // Only an unmerged verdict can come through the family: a family verdict always rests on commits.
  const unshipped = [
    abandoned.unmerged?.sessions ? [`Not merged yet: ${fmt(abandoned.unmerged.cost).padStart(8)} (${pct(abandoned.unmerged.cost)}%) - ${abandoned.unmerged.sessions} sessions with commits not on main yet${viaFamily(abandoned)}`] : [],
    abandoned.noCommit?.sessions ? [`No commit:      ${fmt(abandoned.noCommit.cost).padStart(8)} (${pct(abandoned.noCommit.cost)}%) - ${abandoned.noCommit.sessions} sessions with no commit in their time window`] : [],
  ].flat()

  const lines = [
    '',
    `Productive:     ${fmt(productive.cost).padStart(8)} (${pct(productive.cost)}%) - ${productive.sessions} sessions shipped to main${viaFamily(productive)}`,
    ...shippedSplit,
    `Reverted:       ${fmt(reverted.cost).padStart(8)} (${pct(reverted.cost)}%) - ${reverted.sessions} sessions were reverted`,
    ...unshipped,
    `Ambiguous:      ${fmt(ambiguous.cost).padStart(8)} (${pct(ambiguous.cost)}%) - ${ambiguous.sessions} sessions lost commits to concurrent sessions`,
    `Untracked:      ${fmt(untracked.cost).padStart(8)} (${pct(untracked.cost)}%) - ${untracked.sessions} sessions that could not be judged`,
    ...reasons,
    '',
    'Evidence, strongest first: commits git reported, commit calls and edits matched to commits, then family and timing',
    '',
    `Total:          ${fmt(total.cost).padStart(8)}     - ${total.sessions} sessions`,
    '',
  ]

  return lines.join('\n')
}

export function buildYieldJsonReport(
  summary: YieldSummary,
  periodLabel: string,
  range: DateRange,
): YieldJsonReport {
  const bucket = (value: { cost: number; sessions: number }): YieldBucketJson => ({
    costUSD: value.cost,
    sessions: value.sessions,
    costPercent: summary.total.cost > 0
      ? Math.round((value.cost / summary.total.cost) * 1000) / 10
      : 0,
    sessionPercent: summary.total.sessions > 0
      ? Math.round((value.sessions / summary.total.sessions) * 1000) / 10
      : 0,
  })

  const withFamily = (value: YieldBucket & { byFamily?: YieldBucket; byEvidence?: ByEvidence<YieldBucket> }) => ({
    ...bucket(value),
    ...(value.byFamily ? { byFamily: bucket(value.byFamily) } : {}),
    ...(value.byEvidence ? { byEvidence: Object.fromEntries(Object.entries(value.byEvidence).map(([route, totals]) => [route, bucket(totals)])) as ByEvidence<YieldBucketJson> } : {}),
  })

  return {
    period: {
      label: periodLabel,
      start: range.start.toISOString(),
      end: range.end.toISOString(),
    },
    summary: {
      productive: withFamily(summary.productive),
      reverted: withFamily(summary.reverted),
      abandoned: {
        ...withFamily(summary.abandoned),
        ...(summary.abandoned.unmerged ? { unmerged: bucket(summary.abandoned.unmerged) } : {}),
        ...(summary.abandoned.noCommit ? { noCommit: bucket(summary.abandoned.noCommit) } : {}),
      },
      ambiguous: bucket(summary.ambiguous),
      untracked: {
        ...bucket(summary.untracked),
        ...(summary.untracked.reasons ? { reasons: Object.fromEntries(UNTRACKED_REASONS.map(reason => [reason, bucket(summary.untracked.reasons![reason])])) as Record<UntrackedReason, YieldBucketJson> } : {}),
      },
      total: {
        costUSD: summary.total.cost,
        sessions: summary.total.sessions,
      },
      productiveToRevertedCostRatio: summary.reverted.cost > 0
        ? Math.round((summary.productive.cost / summary.reverted.cost) * 100) / 100
        : null,
    },
    methodology: 'timestamp-window',
    details: summary.details.map(detail => ({
      sessionId: detail.sessionId,
      project: detail.project,
      costUSD: detail.cost,
      category: detail.category,
      commitCount: detail.commitCount,
      ...(detail.basis ? { basis: detail.basis } : {}),
      ...(detail.reason ? { reason: detail.reason } : {}),
      ...(detail.state ? { state: detail.state } : {}),
      ...(detail.evidence ? { evidence: detail.evidence } : {}),
    })),
  }
}

// --- Sync attribution (codeburn sync push --attribution) ---

export type CommitAttribution = {
  sha: string
  /** Commit author time, ISO 8601. */
  timestamp: string
  inMain: boolean
  wasReverted: boolean
}

/**
 * Per-session git attribution record — the sync-facing projection of the
 * yield timestamp-window correlation. One record per session that produced
 * server-joinable evidence: attributed commits (requires a normalized remote)
 * and/or PR links.
 */
export type SessionAttributionRecord = {
  sessionId: string
  project: string
  /** Normalized origin remote (`host/org/repo`), the server-side join key. Null when only prLinks are available. */
  repo: string | null
  /** GitHub PR URLs captured for the session (already normalized upstream). */
  prLinks: string[]
  /** Commits attributed to this session. Empty when repo is null (SHAs without a repo identity cannot be joined). */
  commits: CommitAttribution[]
  /** Session window, ISO 8601 — lets the receiver reason about attribution recency. */
  firstTimestamp: string
  lastTimestamp: string
}

/** Max PR links retained per session attribution record. */
export const MAX_PR_LINKS_PER_SESSION = 20

/**
 * Shape-check PR links before they leave the machine. Upstream parsers only
 * verify truthiness, so arbitrary strings can land in `session.prLinks`.
 * Keep only https URLs shaped like a PR (`/org/repo/pull/N` — GitHub and
 * GitHub Enterprise), bounded in length, capped per session, sorted.
 *
 * Links are REBUILT from `origin + pathname`, never passed through verbatim:
 * userinfo (`https://alice:token@…`), query strings (copy-pasted GitHub
 * links routinely carry `?notification_referrer_id=…`), and fragments are
 * all dropped. Rebuilt links that collapse to the same URL dedupe.
 */
export function sanitizePrLinks(links: string[]): string[] {
  const valid = new Set<string>()
  for (const link of links) {
    if (typeof link !== 'string' || link.length === 0 || link.length > 512) continue
    let url: URL
    try {
      url = new URL(link)
    } catch {
      continue
    }
    if (url.protocol !== 'https:') continue
    if (!/^\/[^/]+\/[^/]+\/pull\/\d+$/.test(url.pathname)) continue
    const rebuilt = `${url.origin}${url.pathname}`
    if (rebuilt.length > 256) continue
    valid.add(rebuilt)
  }
  return [...valid].sort().slice(0, MAX_PR_LINKS_PER_SESSION)
}

/**
 * Compute per-session attribution records for sync. Reuses the exact yield
 * repo grouping + tightest-window commit attribution (`methodology:
 * timestamp-window`), then joins in each repo group's normalized origin
 * remote and the session's sanitized PR links.
 *
 * Inclusion rules:
 * - Only sessions whose OWN project path resolved to a repo participate in
 *   commit attribution; other sessions never carry a repo or commits
 *   (privacy gate — see below) but still emit a record when they have PR links.
 * - Commits require a normalized remote; a SHA without a repo identity has
 *   no server-side meaning.
 * - A session with no commits and no PR links is emitted ONLY when it lost a
 *   commit to a tighter-window session in THIS computation (`lostCandidacy`)
 *   — a retraction candidate. A session that merely aged its commits out of
 *   the range lost them to nobody, and emitting an empty record for it would
 *   permanently retract a still-correct server-side count.
 *
 * Takes already-parsed projects (sync push has them in hand) instead of
 * re-parsing like computeYield does.
 */
export function computeAttributionRecords(
  projects: ProjectSummary[],
  range: DateRange,
): SessionAttributionRecord[] {
  const repoGroups = buildRepoGroups(projects, range, 'trusted-session-cwd')
  const records: SessionAttributionRecord[] = []

  for (const group of repoGroups.values()) {
    const remote = group.gitDir ? getRepoRemote(group.gitDir) : null

    // Privacy gate: only sessions whose identity came from their own explicit
    // provider-recorded cwd participate in commit attribution. A session whose cwd no
    // longer resolves (deleted/renamed dir, non-repo session) must never be
    // given whatever repo the user happens to be pushing from, with commits
    // that session never touched. Such sessions get no repo and no commits;
    // they still emit a record when they carry PR links (which are
    // session-native and safe), and never compete for a genuine session's
    // commit.
    const ownSessions = group.sessions.filter((_, i) => group.ownIdentity[i])
    const attributions = attributeCommits(ownSessions, group.commits)
    // Keyed by object reference: session objects are unique per group entry,
    // whereas sessionId strings could collide across projects.
    const attributionBySession = new Map<SessionSummary, CommitInfo[]>()
    const lostCandidacyBySession = new Map<SessionSummary, boolean>()
    for (const [i, session] of ownSessions.entries()) {
      attributionBySession.set(session, attributions[i]?.commits ?? [])
      lostCandidacyBySession.set(session, attributions[i]?.lostCandidacy ?? false)
    }

    for (const [index, session] of group.sessions.entries()) {
      if (!session.firstTimestamp) continue

      const isOwn = group.ownIdentity[index] === true
      const sessionRemote = isOwn ? remote : null
      const attributedCommits = sessionRemote
        ? (attributionBySession.get(session) ?? [])
        : []
      const prLinks = sanitizePrLinks(session.prLinks ?? [])
      // Empty sessions are retraction candidates ONLY when they lost a commit
      // to a tighter-window session in THIS run: that commit's server-side
      // attribution is migrating, so the loser must re-emit commit_count=0.
      // An empty session whose commits merely aged out of the --since range
      // (rolling window, or a narrower window than a previous push) lost them
      // to NOBODY — emitting a retraction for it would permanently zero a
      // still-correct server-side count, because the original state key stays
      // ledgered and is never re-sent.
      const lostToTighterSession = sessionRemote !== null &&
        (lostCandidacyBySession.get(session) ?? false)
      if (attributedCommits.length === 0 && prLinks.length === 0 && !lostToTighterSession) continue

      records.push({
        sessionId: session.sessionId,
        project: group.projectNames[index] ?? session.project,
        repo: sessionRemote,
        prLinks,
        commits: attributedCommits.map(c => ({
          sha: c.sha,
          timestamp: c.timestamp.toISOString(),
          inMain: c.inMain,
          wasReverted: c.wasReverted,
        })),
        firstTimestamp: session.firstTimestamp,
        lastTimestamp: session.lastTimestamp ?? session.firstTimestamp,
      })
    }
  }

  return records
}
