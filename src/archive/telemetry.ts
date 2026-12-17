import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getCodeburnCacheDir } from '../cache-dir.js'
import { getConfigFilePath, type CodeburnConfig } from '../config.js'
import { toDateString } from '../daily-cache.js'
import { shadowSettings } from '../shadow/capture.js'
import { readShadowStatus } from '../shadow/stats.js'
import { archiveSizeBucket, buildBucket, notebookDeclined, notebookReason, type NotebookCounts, type NotebookTelemetry } from '../telemetry-snapshot.js'
import { archiveBytes } from './setting.js'

/// How the archive answered serve requests, per local day, for the usage
/// snapshot the client sends under its own telemetry consent. serve learns that
/// consent from each request (`telemetry: true`); without it, or with the
/// notebook off, nothing is counted and the file is deleted. The CLI never sees a send, so a day's counts go out
/// in the next day's snapshots (clients send one a day) and are then dropped.

type Store = { version: 1; day: string; on: boolean; current: NotebookCounts; closed?: NotebookCounts }

let consented = false

function storePath(): string {
  return join(getCodeburnCacheDir(), 'notebook-telemetry.json')
}

function today(): string {
  return toDateString(new Date())
}

function empty(): NotebookCounts {
  return { answered: 0, declined: {}, sampled: 0, mismatches: 0 }
}

function counts(raw: unknown): NotebookCounts {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const count = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0
  return { answered: count(value.answered), declined: notebookDeclined(value.declined), sampled: count(value.sampled), mismatches: count(value.mismatches) }
}

function load(): Store | undefined {
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8')) as Record<string, unknown>
    if (raw?.version !== 1 || typeof raw.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.day)) return undefined
    return { version: 1, day: raw.day, on: raw.on === true, current: counts(raw.current), ...(raw.closed ? { closed: counts(raw.closed) } : {}) }
  } catch {
    return undefined
  }
}

function update(change: (store: Store) => void): void {
  const day = today()
  const held = load()
  const store: Store = !held ? { version: 1, day, on: false, current: empty() }
    : held.day === day ? held
    : { version: 1, day, on: held.on, current: empty(), ...(held.day < day ? { closed: held.current } : {}) }
  change(store)
  const path = storePath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(store), { mode: 0o600 })
    renameSync(temp, path)
  } catch { /* a lost count is not worth a failed request */ }
}

/// Called by serve for every request a client sent.
export function noteServeRequest(consent: boolean, on: boolean): void {
  consented = consent && on
  if (!consented) {
    try { unlinkSync(storePath()) } catch { /* nothing kept */ }
    return
  }
  const held = load()
  if (held?.day !== today() || !held.on) update(store => { store.on = true })
}

export function noteRead(read: object): void {
  if (!consented) return
  update(store => {
    if ('reason' in read && typeof read.reason === 'string') {
      const reason = notebookReason(read.reason)
      store.current.declined[reason] = (store.current.declined[reason] ?? 0) + 1
    } else store.current.answered++
  })
}

export function noteSample(mismatch: boolean): void {
  if (!consented) return
  update(store => {
    store.current.sampled++
    if (mismatch) store.current.mismatches++
  })
}

/// The config file read synchronously: payloads are built in sync code.
function notebookOn(): boolean {
  let config: CodeburnConfig = {}
  try { config = JSON.parse(readFileSync(getConfigFilePath(), 'utf8')) as CodeburnConfig } catch { /* defaults: off */ }
  return shadowSettings(config).readEnabled
}

/// The snapshot's input: undefined unless the notebook is on and a consenting client's serve kept the file.
/// With the notebook off nothing here is read, so the payload is the one it was before the notebook existed.
export function readNotebookTelemetry(): NotebookTelemetry | undefined {
  if (!notebookOn()) return undefined
  const store = load()
  if (!store) return undefined
  const day = today()
  const window = store.day < day ? store.current : store.day === day ? store.closed : undefined
  let build: ReturnType<typeof readShadowStatus>['lastBuild'] = null
  try { build = readShadowStatus().lastBuild } catch { /* unreadable reads as no build */ }
  return { on: true, sizeBucket: archiveSizeBucket(archiveBytes()), buildBucket: buildBucket(build), ...(window ? { counts: window } : {}) }
}
