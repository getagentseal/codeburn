import { createHash } from 'node:crypto'
import { unwatchFile, watch, watchFile, type Dirent, type FSWatcher, type Stats } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { getCodeburnCacheDir } from '../cache-dir.js'
import { identityLogPath, observeClaudeIdentities } from '../claude-identity.js'
import { getConfigFilePath } from '../config.js'
import { cursorImportPath } from '../cursor-import.js'
import { mapWithConcurrency } from '../fs-utils.js'
import { collectJsonlFiles } from '../parser.js'
import { antigravitySummaryDigest } from '../providers/antigravity.js'
import { hermesStoreDigest } from '../providers/hermes.js'
import { getAllProviders } from '../providers/index.js'
import type { Provider } from '../providers/types.js'
import { computeEnvFingerprint, fingerprintParts } from '../session-cache.js'
import { isBlockedDatabaseError, isPathBlocked, pathBlocked } from '../sqlite.js'
import { databasePath } from './home.js'
import { inputStamp, NOT_SEEN } from './input-check.js'
import { inputsOf, type Inputs, type ToolInputs } from './inputs.js'

export type InputChange = { providers: string[]; paths: string[]; full: boolean }
export type WatchOptions = {
  debounceMs?: number
  safetyMs?: number
  onError?: (error: unknown) => void
}

type Input = { provider?: Provider; roots: string[]; files: string[] }
/** `about`: what discovery said of everything but single files. `said`: what it said of each of those. */
type Scan = { signature: string; about: string[]; said: Map<string, string>; files: Map<string, string>; digests: Map<string, string> }
const MAX_PATHS = 512
/** Claude opens its log for every line and closes it, so a write is told at once, and thousands of its logs are never
 * written again. The regular look asks for those a day old only once in this many times. New ones and ones that are gone
 * show in the list of a folder every time. */
const TURNS = 10
/** While the system tells of nothing: how long to wait for the next look, and the share of its time the looks may take. A log that is
 * written to at the moment is asked for every second (`pollRecent`). */
const DEAF_MS = 20_000
const DEAF_SHARE = 60

// Ignore the SQL writer, its sidecars and lock, and provider shared-memory
// indexes. A read can change -shm. Only the main database and WAL hold data.
function ignored(path: string, base = resolve(databasePath())) {
  return path.endsWith('-shm') || path.startsWith(base) && ['', '-wal', '-journal', '.worker.lock'].includes(path.slice(base.length))
}

/** One by one, so that the others can be looked at while one waits for macOS to say whether its folder may be opened. */
async function eachInput(onError?: WatchOptions['onError']): Promise<Array<Promise<Input>>> {
  const providers = (await getAllProviders()).filter(p => !p.network)
  const list = providers.map(async (provider): Promise<Input> => {
    const probes = await provider.probeRoots?.().catch(error => {
      // A broken root probe must not disarm every other provider.
      if (!onError) throw error
      onError(error)
      return []
    }) ?? []
    const paths = probes.map(root => resolve(root.path))
    const blocked = await Promise.all(paths.map(path => pathBlocked(path)))
    const roots = paths.filter((_, i) => !blocked[i])
    const files: string[] = []
    if (provider.name === 'codex') {
      for (const root of roots) files.push(join(dirname(root), 'session_index.jsonl'))
    }
    if (provider.name === 'claude') {
      files.push(identityLogPath())
      for (const root of probes.filter(p => p.label === 'projects')) {
        const home = dirname(root.path)
        files.push(join(home, '.claude.json'))
        if (home === join(homedir(), '.claude')) files.push(join(homedir(), '.claude.json'))
      }
    }
    if (provider.name === 'cursor') files.push(cursorImportPath())
    return { provider, roots, files }
  })
  // The caller hears of an error when it comes to that tool.
  for (const input of list) input.catch(() => {})
  return [...list, Promise.resolve({ roots: [], files: [getConfigFilePath(), join(getCodeburnCacheDir(), 'litellm-pricing.json')] })]
}
const inputs = async (onError?: WatchOptions['onError']): Promise<Input[]> => Promise.all(await eachInput(onError))

async function info(path: string) {
  try {
    return await stat(path, { bigint: true })
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  }
}

const SHORTAGES = new Set(['EMFILE', 'ENFILE', 'ENOMEM', 'EAGAIN'])
/** Stands for the stamp of a file or folder that cannot be looked at, such as a link to itself or one below a folder that
 * may not be entered, or of a tool that cannot say which logs it has. It stays the same for as long as the reason does, so
 * it is one change and then none, and holds up nothing else. Where the system itself is short of something, nothing is
 * known of any file. */
function notSeen(error: unknown): string {
  const { code, name } = error as NodeJS.ErrnoException
  if (SHORTAGES.has(code!)) throw error
  return NOT_SEEN + (code ?? name)
}

/** Nobody here may read the logs of this tool, a report from the logs neither. So nothing of it is missed, and it holds up no other tool.
 * On a Mac that is every Warp until the user lets CodeBurn read the data of other apps. */
const isShut = (error: unknown) => isBlockedDatabaseError(error) || ['EACCES', 'EPERM', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')

// Include ctime to catch a same-size in-place rewrite with restored mtime.
// A failed stat is never treated as evidence that the file disappeared.
async function stamp(path: string) {
  try { return inputStamp(await info(path), path) } catch (error) { return notSeen(error) }
}

/** The files below a folder. `unseen` is told of a folder that cannot be listed, and those beside it are listed all the same. */
async function filesBelow(folder: string, unseen: (path: string, error: unknown) => void): Promise<string[]> {
  const files = (entries: Dirent[]) => entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
  try { return files(await readdir(folder, { recursive: true, withFileTypes: true })) } catch (error) { notSeen(error) }
  try {
    const entries = await readdir(folder, { withFileTypes: true })
    const below = await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => filesBelow(join(folder, entry.name), unseen)))
    return files(entries).concat(...below)
  } catch (error) {
    unseen(folder, error)
    return []
  }
}

/** Hashing all that is read of a store takes 2 ms for each MB. */
const HERMES_READ_BYTES = 64 * 1024 * 1024
const HERMES_WAL_BYTES = 8 * 1024 * 1024

// SQLite may touch the metadata of a WAL even during read-only traffic.
// Accept a comparison only after checking both file stamps again. Missing,
// large, busy or changing inputs retain the ordinary invalidation path.
// `whole`: it tells of both files, otherwise of the bytes of the WAL alone.
async function digestStore(name: string, main: string, files: Map<string, string>): Promise<{ digest: string; whole: boolean } | undefined> {
  const wal = main + '-wal'
  const size = (file: string) => Number(files.get(file)?.split(':')[4]) || 0
  const still = async () => files.get(main) === await stamp(main) && files.get(wal) === await stamp(wal)
  if (files.get(main) !== undefined && files.get(main) !== '-' && (name === 'antigravity' || size(main) + size(wal) <= HERMES_READ_BYTES)) try {
    const digest = name === 'antigravity' ? antigravitySummaryDigest(main) : hermesStoreDigest(main)
    if (digest) return await still() ? { digest, whole: true } : undefined
  } catch { /* Not to be read at the moment. */ }
  if (name !== 'hermes' || !(size(wal) > 0 && size(wal) <= HERMES_WAL_BYTES)) return undefined
  try {
    const handle = await open(wal, 'r')
    try {
      const bytes = Buffer.allocUnsafe(size(wal))
      if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return undefined
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (await still()) return { digest, whole: false }
    } finally { await handle.close() }
  } catch { /* Retry through the normal reader. */ }
  return undefined
}

const COMPARED: Record<string, string> = { antigravity: 'conversation_summaries.db', hermes: 'state.db' }

async function updateDigests(name: string, scan: Scan, paths: Iterable<string>) {
  const store = Object.hasOwn(COMPARED, name) ? COMPARED[name] : undefined
  if (!store) return
  const mains = new Set([...paths].map(path => path.replace(/-wal$/, '')).filter(path => basename(path) === store))
  for (const main of mains) {
    const value = await digestStore(name, main, scan.files)
    // A checkpoint can alternate writes to the main file and WAL. They
    // represent a single summary, so both baselines must advance together.
    for (const key of [main, main + '-wal']) {
      if (value && (value.whole || key !== main)) scan.digests.set(key, value.digest)
      else scan.digests.delete(key)
    }
  }
}

/** `held`: the stamp of a log that is not asked for this time. */
async function scan(input: Input, held?: (log: string) => string | undefined): Promise<Scan> {
  const { provider, files, roots } = input
  const paths = new Set(files.map(path => resolve(path)))
  const logs = new Set<string>()
  const base = resolve(databasePath())
  const about = provider ? [computeEnvFingerprint(provider.name)] : []
  const said = new Map<string, string>()
  const unseen = (path: string, error: unknown) => { about.push(`${notSeen(error)} ${path}`) }
  const look = (path: string) => info(path).catch(error => unseen(path, error))
  for (const root of roots) {
    // Some providers explicitly list the WAL beside their database.
    // Track it even while absent and never invent a second "-wal" suffix.
    if (root.endsWith('-wal')) paths.add(root)
    else if ((await look(root))?.isFile()) {
      paths.add(root)
      paths.add(root + '-wal')
    }
  }
  // Directory-shaped sources need leaf fingerprints. A directory's mtime
  // alone misses an append. The parser owns Claude's subagent layout.
  const sources = await provider?.discoverSessions() ?? []
  await mapWithConcurrency(sources, 16, async source => {
    const path = resolve(source.path)
    if (ignored(path, base) || isPathBlocked(path)) return
    // The version of a session in a shared database (OpenCode, KiloCode) moves with every message. The stamp of
    // the database says that already; here it would look like another set of sessions and ask for a full parse.
    const record = JSON.stringify({ ...source, sourceVersion: undefined })
    const file = source.provider === 'claude' && source.sourceKind !== 'claude-desktop-ledger' ? undefined : await look(path)
    if (file?.isFile() && !said.has(path)) said.set(path, record)
    else about.push(record)
    if (source.provider === 'claude' && source.sourceKind !== 'claude-desktop-ledger') {
      for (const file of await collectJsonlFiles(path)) {
        logs.add(file)
        if (basename(file).startsWith('agent-')) logs.add(file.replace(/\.jsonl$/, '.meta.json'))
      }
    } else if (file?.isDirectory()) {
      for (const file of await filesBelow(path, unseen)) paths.add(file)
    } else {
      // The cache already knows about virtual SQLite sources, WALs, recovery
      // journals and multi-file providers such as Cline.
      for (const part of fingerprintParts(path)) paths.add(part)
    }
  })
  for (const path of logs) paths.add(path)
  const entries = await mapWithConcurrency([...paths].filter(path => !ignored(path, base)).sort(), 32,
    async path => [path, logs.has(path) && held?.(path) || await stamp(path)] as const)
  const result = { signature: JSON.stringify([...about, ...said.values()].sort()), about: about.sort(), said, files: new Map(entries), digests: new Map<string, string>() }
  await updateDigests(provider?.name ?? '', result, result.files.keys())
  return result
}

// A running app writes to these all day beside what is read from them. So what is read counts here, as it does for a wake,
// and not the times of the file. Antigravity's two files are one list.
function compared({ files, digests }: Scan): Map<string, string> {
  const stamps = new Map(files)
  for (const [path, digest] of digests) stamps.set(path, path.endsWith('-wal') && digests.has(path.slice(0, -4)) ? '-' : digest)
  return stamps
}

// The settings and prices count through what they set. Claude's account file changes all day and only tells the
// identity log, which is read from here and is an input itself, that another account is in use.
function readBy({ provider }: Input, scan: Scan): [string, ToolInputs] | undefined {
  if (!provider) return
  const { about, said } = scan
  const files = compared(scan)
  return inputsOf(provider.name, about, said, provider.name === 'claude' ? [...files].filter(([path]) => basename(path) !== '.claude.json') : files)
}

/** A tool that cannot say which logs it has. */
const unlisted = (name: string, error: unknown): [string, ToolInputs] => [name, { about: notSeen(error), files: new Map() }]

/** Every file an update could read, with its stamp of this moment. Opens no log. A file or a tool that cannot be looked
 * at has a stamp that says so. */
export async function scanInputs(): Promise<Inputs> {
  await observeClaudeIdentities().catch(() => {})
  // The roots only add files that no source names. A tool that cannot name them is asked for its sources all the same.
  const scans = await mapWithConcurrency(await eachInput(() => {}), 4, async one => {
    const input = await one
    return scan(input).then(found => readBy(input, found), error => unlisted(input.provider?.name ?? '', error))
  })
  return new Map(scans.filter(entry => entry !== undefined))
}

/** Content-free restart fence. Paths and account labels never leave the digest. */
export async function inputFingerprint(): Promise<string> {
  const hash = createHash('sha256')
  for (const input of await inputs()) {
    const { signature, files } = await scan(input)
    hash.update(JSON.stringify([input.provider?.name, signature, [...files]]))
  }
  return hash.digest('hex')
}

/** Arm before the initial import. Native events are hints, never authorization
 * to delete data. The normal reader still owns discovery and reconciliation. */
export async function watchInputs(onChange: (event: InputChange) => void, options: WatchOptions = {}) {
  const known = new Map<string, Scan>()
  /** Why the last look at a tool failed. What was known of it stays for the next one that does not. */
  const broken = new Map<string, unknown>()
  /** By what is watched. A look keeps those that still hold: on a busy Mac each one opened or closed blocks for up to half a second. */
  let watchers = new Map<string, FSWatcher>()
  let current: Input[] = []
  let pending = new Map<string, Set<string>>()
  let safety = false
  // The next look asks for every file: one may have changed without a word, or it is not known which.
  let whole = true
  let looks = 0
  let lookedAt = 0
  let closed = false
  let scanning = true
  let incomplete = false
  // Incomplete for more than single tools (`broken`) or their roots.
  let lost = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let safetyTimer: ReturnType<typeof setTimeout> | undefined
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let safetyDue = 0
  let retryWatchAt = 0
  let degraded = false
  // The system tells of nothing, without an error. When it tells again that is believed after one more look at every file.
  let deaf = false
  let hears = false
  // The beginning of the last look at every file, and how long it took.
  let seen = 0
  let took = 0
  const polling = new Map<string, () => void>()
  const activeTranscripts = new Map<string, Set<string>>()

  // Some sandboxes cannot deliver native notifications at all. In that case
  // libuv polls roots, metadata and a bounded set of recent files. Their parent
  // directories catch new sessions. Older paths retain the normal safety sweep.
  function pollRecent() {
    const keep = new Set<string>()
    activeTranscripts.clear()
    const active = (degraded || deaf) && !closed && (options.safetyMs ?? 60_000) > 1000
    for (const { provider, roots, files } of active ? current : []) {
      const name = provider?.name ?? ''
      const hot = [...(known.get(name)?.files ?? [])]
        .map(([path, value]) => ({ path, mtime: parseInt(value, 10) || 0 }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 8)
      // Keep faster fallback polling bounded to active local transcripts.
      // Other providers, inactive logs and directory checks stay at 1 Hz.
      const recent = Date.now() - 5 * 60_000
      const fast = new Set(hot.filter(f => (name === 'claude' || name === 'codex') &&
        f.path.endsWith('.jsonl') && f.mtime / 1e6 > recent).map(f => f.path))
      if (fast.size) activeTranscripts.set(name, fast)
      const targets = new Set([...roots, ...files, ...hot.flatMap(({ path }) => [path, dirname(path)])])
      for (const path of targets) {
        const interval = fast.has(path) && !deaf ? 150 : 1000
        const key = name + '\0' + path + '\0' + interval
        keep.add(key)
        if (polling.has(key)) continue
        const listener = (now: Stats, before: Stats) => {
          // watchFile reports initial absence with two empty stat objects.
          if (now.nlink || before.nlink) note(name, path)
        }
        try {
          watchFile(path, { interval, persistent: false }, listener)
          polling.set(key, () => unwatchFile(path, listener))
        } catch (error) {
          options.onError?.(error)
        }
      }
    }
    for (const [key, stop] of polling) {
      if (keep.has(key)) continue
      stop()
      polling.delete(key)
    }
  }

  function unavailable(error: unknown) {
    if (closed || degraded) return
    degraded = true
    retryWatchAt = performance.now() + 60_000
    options.onError?.(error)
    if (!scanning) pollRecent()
  }

  // A fixed delay from the first event also bounds latency on continuous
  // writes. Events arriving during a sweep go to the following batch.
  function schedule() {
    if (closed || scanning || timer || (!safety && !pending.size)) return
    // Fallback polling already coalesces writes between samples.
    timer = setTimeout(() => {
      timer = undefined
      void sweep(false)
    }, options.debounceMs ?? (degraded ? 60 : 150))
  }
  function note(name: string, path?: string) {
    // Also while a regular look is about to begin: it asks an old log only when an event named it.
    if (closed || (path && ignored(path))) return
    const paths = pending.get(name) ?? new Set<string>()
    if (!path || paths.size >= MAX_PATHS) safety = whole = true
    else pending.set(name, paths.add(path))
    schedule()
  }

  async function arm(list: Input[]) {
    if (performance.now() < retryWatchAt) return
    degraded = false
    const next = new Map<string, FSWatcher>()
    for (const { provider, roots, files } of list) {
      const name = provider?.name ?? ''
      for (const path of new Set([...roots, ...files])) {
        if (closed) break
        try {
          const there = await info(path)
          const directory = there?.isDirectory()
          // Watch the containing directory for file roots. Atomic rename and
          // creation of a new WAL must survive replacement of the old inode.
          const root = directory ? path : dirname(path)
          const folder = directory ? there : await info(root)
          if (!folder?.isDirectory() || closed) continue
          // Another folder at the same place has another number.
          const key = [name, path, folder.dev, folder.ino].join('\0')
          const held = watchers.get(key)
          if (held) next.set(key, held)
          if (held || degraded) continue
          const watcher = watch(root, { recursive: !!directory }, (_, file) => {
            if (!file) return note(name)
            const changed = resolve(root, file)
            if (directory || changed === path || changed === path + '-wal') note(name, changed)
          })
          watcher.on('error', error => {
            watcher.close()
            for (const all of [watchers, next]) if (all.get(key) === watcher) all.delete(key)
            unavailable(error)
          })
          next.set(key, watcher)
        } catch (error) {
          unavailable(error)
        }
      }
    }
    for (const [key, watcher] of watchers) if (closed || !next.has(key)) watcher.close()
    if (closed) for (const watcher of next.values()) watcher.close()
    watchers = next
  }

  /** The stamps that stand in this look: those of old logs that no event named, but for the ones whose turn it is. */
  function old(name: string, turn: number, hints: Set<string> = new Set()) {
    const files = known.get(name)?.files
    const before = (Date.now() - 86_400_000) * 1e6
    // A folder was named. Another one can have come in its place, with files of the same names.
    const folders = [...hints].filter(path => !/\.jsonl?$/.test(path)).map(path => path + sep)
    return (log: string) => {
      const value = files?.get(log)
      if (!value || !(parseInt(value, 10) < before) || hints.has(log) || folders.some(folder => log.startsWith(folder))) return undefined
      return Number(value.split(':')[3]) % TURNS === turn ? undefined : value
    }
  }

  async function sweep(initial: boolean) {
    scanning = true
    const all = initial || safety
    const every = whole || degraded || deaf || incomplete || all && Date.now() - lookedAt > 3 * (options.safetyMs ?? 60_000)
    if (all) {
      whole = false
      lookedAt = Date.now()
    }
    const began = { at: Date.now(), from: performance.now() }
    const turn = all ? ++looks % TURNS : -1
    const batch = pending
    pending = new Map()
    safety = false
    let dirty = false
    let failed = false
    const scanFailed = (error: unknown) => {
      failed = true
      options.onError?.(error)
    }
    // A safety sweep checks every provider, but can still identify one
    // precise change. Only ambiguous or global changes force a full parse.
    const changes: InputChange = { providers: [], paths: [], full: false }
    try {
      if (all) {
        current = await inputs(scanFailed)
        await arm(current)
      }
      // Overlap independent provider discovery only on boot. Later
      // sweeps retain their original change notification order.
      if (initial) {
        await mapWithConcurrency(current, 4, async input => {
          if (closed) return
          const name = input.provider?.name ?? ''
          try { known.set(name, await scan(input)) }
          catch (error) {
            broken.set(name, error)
            if (!isShut(error)) scanFailed(error)
          }
        })
        return
      }
      async function inspect(input: Input, hints: Set<string> | undefined, rediscover: boolean) {
        if (closed) return
        const name = input.provider?.name ?? ''
        if (!rediscover && !hints) return
        try {
          const prior = known.get(name)
          const before = prior?.digests.size ? new Map(prior.digests) : undefined
          let changed: string[] = []
          let sameSources = true
          // Appending to or rewriting known files needs only a stat per
          // changed path. Rediscover on additions, deletions and safety ticks.
          if (prior && !rediscover && hints && [...hints].every(path => prior.files.has(path))) {
            // The two files of a compared database change together and are not always told together.
            const main = (path: string) => path.replace(/-wal$/, '')
            const beside = [...prior.digests.keys()].filter(path => !hints.has(path) && prior.files.has(path) && [...hints].some(hint => main(hint) === main(path)))
            const updates = await Promise.all([...hints, ...beside].map(async path => [path, await stamp(path)] as const))
            if (updates.every(([, value]) => value !== '-')) {
              for (const [path, value] of updates) {
                if (prior.files.get(path) !== value) changed.push(path)
                prior.files.set(path, value)
              }
              if (!changed.length) return
              await updateDigests(name, prior, changed)
            }
          }
          if (!changed.length) {
            const next = await scan(input, every ? undefined : old(name, turn, hints))
            known.set(name, next)
            const back = broken.delete(name)
            for (const [path, value] of next.files) if (prior?.files.get(path) !== value) changed.push(path)
            if (prior) for (const path of prior.files.keys()) if (!next.files.has(path)) changed.push(path)
            sameSources = prior?.signature === next.signature
            if (!changed.length && sameSources && !back) return
          }
          if (before && sameSources && changed.length) {
            const after = known.get(name)!.digests
            changed = changed.filter(path => !before.has(path) || before.get(path) !== after.get(path))
            if (!changed.length) return
          }
          dirty = true
          if (name) changes.providers.push(name)
          if (!name) changes.full = true
          if (!changed.length || changed.length + changes.paths.length > MAX_PATHS) changes.full = true
          else changes.paths.push(...changed)
        } catch (error) {
          const before = broken.get(name)
          broken.set(name, error)
          if (!isShut(error)) return scanFailed(error)
          if (before) return
          dirty = changes.full = true
          changes.providers.push(name)
        }
      }
      for (const input of current) await inspect(input, batch.get(input.provider?.name ?? ''), all)
      // Independent poll callbacks can straddle the debounce. A safety scan
      // can also pass one provider just before both transcripts are written.
      if (degraded && changes.providers.some(name => activeTranscripts.has(name))) {
        for (const input of current) {
          const name = input.provider?.name
          if (!name) continue
          const paths = activeTranscripts.get(name)
          if (!paths) continue
          const siblings = new Set([...paths].filter(path => !changes.paths.includes(path) && known.get(name)?.files.has(path)))
          if (siblings.size) await inspect(input, siblings, false)
        }
        changes.providers = current.flatMap(({ provider }) =>
          provider && changes.providers.includes(provider.name) ? [provider.name] : [])
      }
      if (all) lost = false
    } catch (error) {
      lost = true
      scanFailed(error)
    } finally {
      // A partial scan cannot establish that the last publication is current.
      // Invalidate once per outage and again after a complete recovery even
      // when the remaining files still have the same stamps.
      const wasIncomplete = incomplete
      incomplete = failed || (incomplete && !all)
      if (incomplete || wasIncomplete) changes.full = true
      scanning = false
      if (all || (degraded && (dirty || !polling.size))) pollRecent()
      if (all && !closed) {
        clearTimeout(idleTimer)
        clearTimeout(safetyTimer)
        if (every && !failed) {
          seen = began.at
          took = performance.now() - began.from
        }
        const pause = options.safetyMs ?? 60_000
        const waits = deaf && !hears ? Math.min(pause, Math.max(DEAF_MS, DEAF_SHARE * took)) : pause
        safetyDue = performance.now() + waits
        safetyTimer = setTimeout(() => {
          safety = true
          schedule()
        }, waits)
      }
      schedule()
      if (!closed && (dirty || wasIncomplete !== incomplete)) onChange(changes)
      // After what this look found was told.
      if (hears && all && !failed) {
        deaf = hears = false
        pollRecent()
      }
    }
  }

  await sweep(true)
  return {
    // Successful discovery is independent of native notification support.
    // Callers still need to validate changes since this scan.
    scanComplete() {
      return !closed && !scanning && !incomplete && !safety && pending.size === 0
    },
    /** Every change up to now was told. Not while the system's own notices fail: what was written last is found by looking then. */
    allTold() {
      return this.scanComplete() && !degraded && !deaf
    },
    /** The system stopped telling of changes, or tells of them again (hearing.ts). */
    setDeaf(is: boolean) {
      if (is) deaf = true
      hears = !is
      safety = whole = true
      schedule()
    },
    /** While it tells of nothing, up to when every change is known all the same. */
    seenUpTo() {
      return deaf ? seen : undefined
    },
    setIdle(idle: boolean) {
      // Use a quiet gap near the next periodic sweep. A new request cancels
      // only this early start, never the existing safety deadline.
      clearTimeout(idleTimer)
      if (!idle || !this.scanComplete() || safetyDue - performance.now() > 5000) return
      idleTimer = setTimeout(() => {
        if (!this.scanComplete()) return
        clearTimeout(safetyTimer)
        safety = true
        void sweep(false)
      }, 500)
    },
    async settleForRead() {
      // A foreground request need not wait for the notification debounce.
      // Keep the normal sweep and dirty notification, including on errors.
      const until = performance.now() + 55
      while (!closed && !incomplete && performance.now() < until) {
        if (!scanning) {
          if (!safety && !pending.size) return
          clearTimeout(timer)
          timer = undefined
          void sweep(false)
        }
        await new Promise(resolve => setTimeout(resolve, 3))
      }
    },
    fingerprint() {
      if (!this.scanComplete()) return
      const hash = createHash('sha256')
      for (const { provider, roots } of current) {
        const name = provider?.name ?? ''
        const scan = known.get(name)
        if (!scan) return
        hash.update(JSON.stringify([name, roots, scan.signature, [...scan.files]]))
      }
      return hash.digest('hex')
    },
    /** The inputs as last seen, for a pass that starts now. Undefined while something is still to be looked at. A tool
     * that could not say which logs it has does not hold up the others. */
    inputs(): Inputs | undefined {
      if (closed || lost) return
      const seen: Inputs = new Map()
      for (const input of current) {
        const name = input.provider?.name ?? ''
        const scan = known.get(name)
        if (!scan && !broken.has(name)) return
        try {
          const entry = broken.has(name) ? unlisted(name, broken.get(name)) : readBy(input, scan!)
          if (entry) seen.set(...entry)
        } catch { return }
      }
      return seen
    },
    rescan() {
      if (closed) return
      // An independent stat check found a change. Rediscover before
      // accepting another baseline, including newly created paths.
      incomplete = lost = true
      safety = whole = true
      schedule()
    },
    roots() {
      return current.flatMap(input => input.roots)
    },
    trackedInputs() {
      const paths = new Map<string, string | undefined>()
      for (const { roots, files } of current) {
        for (const path of roots) paths.set(path, undefined)
        for (const path of files) paths.set(resolve(path), undefined)
      }
      for (const scan of known.values()) {
        for (const [path, value] of scan.files) paths.set(path, value)
      }
      return paths
    },
    close() {
      if (closed) return
      closed = true
      clearTimeout(idleTimer)
      for (const stop of polling.values()) stop()
      polling.clear()
      clearTimeout(safetyTimer)
      clearTimeout(timer)
      for (const watcher of watchers.values()) watcher.close()
    },
  }
}
