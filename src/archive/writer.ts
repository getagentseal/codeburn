import { FrameReader, frameGeneration, FrameWriter, removeStaleFrameFiles } from './frame-file.js'
import { hash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { currentTzKey } from '../daily-cache.js'
import {
  getFlatRateModelsConfigHash, getLocalModelSavingsConfigHash, getModelAliasesConfigHash,
  getPriceOverridesConfigHash, getPricingContentKey, getProxyPathsConfigHash,
} from '../models.js'
import { commitWriter, openWriter, rows } from './database.js'
import './day-sums.js'
import { defaultAdapter, type ArchiveAdapter, type ArchiveTranslator, type Change } from './adapter.js'
import { changedStatusSql, deriveStatus } from './status-derive.js'
import { markMemory, timeAsync, timeSync } from './timings.js'
import { trace } from './trace.js'
import { deriveToolStatus } from './tool-status.js'
import { derive, DiscoveryClaims, trackChanges, updateDays } from './derive.js'
import { derivedTables, factTables, tables, type FrameInput, type FrameRow, type KnownSource, type SourceRow } from './schema.js'
import { InsertLog, prepareSql } from './commit-sql.js'
import { Indexer } from './indexer.js'
import { olderFormat } from './queries.js'
import { replayFrames } from './replay.js'
import { dateOf, readRanges, type Coverage } from './coverage.js'
import { existsSync } from 'node:fs'
import { computeEnvFingerprint } from '../session-cache.js'
import { repriceCalls, repriceStatus, unpriceableCalls, writtenCalls } from './reprice.js'

/** What a derivation depends on. Index 4 is the price data; every other part changes facts. */
export function derivationParts(adapter: ArchiveAdapter = defaultAdapter, pricing = getPricingContentKey()) {
  return [
    adapter.provider, adapter.filterVersion, adapter.translatorVersion,
    currentTzKey(), pricing, getPriceOverridesConfigHash(), getModelAliasesConfigHash(),
    getLocalModelSavingsConfigHash(), getFlatRateModelsConfigHash(), getProxyPathsConfigHash(),
    // A tool's stored sessions are parsed under its own environment (a home folder, a parse version): a change
    // derives them again. Claude's parse does not depend on it.
    ...adapter.provider === 'claude' ? [] : [computeEnvFingerprint(adapter.provider)],
  ]
}
const PRICES = 4

/** The coverage reason of the days whose status sums still hold the prices before a price change. */
export const REPRICING = 'repricing'

export function derivationKey(adapter: ArchiveAdapter = defaultAdapter, pricing = getPricingContentKey()) {
  return hash('sha256', JSON.stringify(derivationParts(adapter, pricing)))
}

/** True when only the price data differs from the parts a derivation was made with. */
function pricesOnly(stored: unknown, current: unknown[]) {
  let parts: unknown
  try { parts = JSON.parse(String(stored)) } catch { return false }
  return Array.isArray(parts) && parts.length === current.length && parts[PRICES] !== current[PRICES]
    && parts.every((part, index) => index === PRICES || part === current[index])
}

// Frames are visited first so the partial version index finds the few older ones.
export const olderSourcesSql = `SELECT DISTINCT s.path FROM frames f CROSS JOIN sources s ON s.id=f.source_id
  WHERE s.provider=$provider AND f.superseded=0 AND f.filter_version<$version`

// The unary plus keeps SQLite from checking each id against the status rows themselves.
export const missingStatusSql = `SELECT 1 FROM sources
  WHERE provider=$provider AND id NOT IN (SELECT +source_id FROM status_sources) LIMIT 1`

// Translator states are large and a step needs only those of the logs it reads; the rest of a row comes from an index.
export const sourcesSql = 'SELECT id, provider, path, ordinal, cursor FROM sources WHERE provider=$provider'
export const statelessSql = 'SELECT 1 FROM sources WHERE provider=$provider AND translator_state IS NULL LIMIT 1'

function withLazyState(row: SourceRow, load: () => string | null): SourceRow {
  let state: string | null | undefined
  Object.defineProperty(row, 'translator_state', {
    enumerable: true, configurable: true,
    get: () => state === undefined ? (state = load() ?? null) : state,
    set: (value: string | null) => { state = value },
  })
  return row
}

// Each account's first and last call through the account index: a few pages, where grouping read every call.
export const accountsSql = `
  WITH RECURSIVE seen(account) AS (
    SELECT min(account) FROM calls WHERE account IS NOT NULL
    UNION ALL
    SELECT (SELECT min(account) FROM calls WHERE account > seen.account) FROM seen WHERE seen.account IS NOT NULL
  )
  INSERT INTO accounts (account, email, first_seen, last_seen)
  SELECT account, (SELECT value FROM json_each($emails) WHERE key=account),
    (SELECT min(timestamp) FROM calls c WHERE c.account=seen.account),
    (SELECT max(timestamp) FROM calls c WHERE c.account=seen.account)
  FROM seen WHERE account IS NOT NULL
  ON CONFLICT(account) DO UPDATE SET email=coalesce(excluded.email, accounts.email),
    first_seen=excluded.first_seen, last_seen=excluded.last_seen`

/** An email learned once is kept after the account signs out. */
export function updateAccounts(db: DatabaseSync, emails: Map<string, string>) {
  db.prepare(accountsSql).run({ emails: JSON.stringify(Object.fromEntries(emails)) })
}

export class ArchiveWriter {
  private readonly stepStartedAt = new Date().toISOString()
  readonly sources = new Map<string, KnownSource>()
  readonly rowsWritten = Object.fromEntries(tables.map(table => [table, 0]))
  private readonly file: FrameWriter
  private readonly db: DatabaseSync
  readonly adapter: ArchiveAdapter
  private readonly key: string
  private readonly parts: unknown[]
  private readonly replay: boolean
  /** Only prices changed: costs are recomputed from stored token counts instead of every fact. */
  readonly repricing: boolean
  /** The newest day whose status sums are still at the old prices; null: every day; undefined: none. */
  private readonly repriceThrough: string | null | undefined
  /** After finish: the newest day left at the old prices for a later step, and how many sources this step checked. */
  repriceLeft: string | undefined
  repricedSources = 0
  private readonly indexer: Indexer
  private readonly fresh: boolean
  private readonly sql: ReturnType<typeof prepareSql>
  private readonly log: InsertLog
  private readonly path: string
  private superseded = 0
  /** Ranks of the sources stored before this step, by source id. */
  private readonly ranked = new Map<number, number>()

  constructor(path: string, adapter: ArchiveAdapter = defaultAdapter) {
    this.adapter = adapter
    this.path = path
    const { db, created } = openWriter(path)
    this.db = db
    try {
      this.parts = derivationParts(adapter)
      this.key = derivationKey(adapter)
      this.rowsWritten.state = Number(created)
      this.rowsWritten.frame_file = Number(created)
      const state = db.prepare('SELECT derivation_key, derivation_parts, unpriceable_calls FROM state WHERE provider=$provider').get({ provider: adapter.provider })
      const stateOf = db.prepare('SELECT translator_state FROM sources WHERE id=$id')
      for (const row of rows(this.db.prepare(sourcesSql), { provider: adapter.provider })) {
        this.sources.set(String(row.path), withLazyState(row as SourceRow, () => stateOf.get({ id: row.id })?.translator_state as string | null))
        this.ranked.set(Number(row.id), Number(row.ordinal))
      }
      const missingState = !!db.prepare(statelessSql).get({ provider: adapter.provider })
      const older = db.prepare(olderSourcesSql)
      for (const row of rows(older, { provider: adapter.provider, version: adapter.filterVersion })) this.sources.get(String(row.path))!.older = true
      const stale = this.sources.size > 0 && state?.derivation_key !== this.key
      // Only Claude calls are priced from columns the archive stores, and only once every stored call was shown to price back.
      // A cleared key (compaction rewrote frames in use) asks for every fact again, whatever else changed.
      this.repricing = stale && !missingState && adapter.provider === 'claude' && state?.unpriceable_calls === 0
        && state.derivation_key != null
        && pricesOnly(state.derivation_parts, this.parts)
      this.replay = missingState || stale && !this.repricing
      this.fresh = this.replay || !this.sources.size
      // A price change is redone over several steps; a full derivation redoes it with everything else.
      const fence = db.prepare('SELECT affected_through FROM source_coverage WHERE provider=$provider AND reason=$reason')
        .get({ provider: adapter.provider, reason: REPRICING })
      this.repriceThrough = this.fresh ? undefined : this.repricing ? null
        : fence ? String(fence.affected_through) : undefined
      if (!this.fresh) trackChanges(this.db, false)
      this.log = new InsertLog(db, !this.fresh, adapter.provider === 'claude')
      this.sql = prepareSql(this.db, this.rowsWritten, this.log)
      // Out-of-order reads need SQL to resolve duplicates by discovery rank.
      const claims = this.sources.size || adapter.newestFirst ? undefined : new DiscoveryClaims()
      this.indexer = new Indexer(this.sql, this.rowsWritten, adapter.translatorVersion, this.replay ? 0 : undefined, claims)
      this.file = new FrameWriter(path, db)
      removeStaleFrameFiles(path, frameGeneration(db))
      if (adapter.provider === 'claude') {
        // Every call written or repriced here is checked once against the columns a price change reads.
        // Inserts are recorded by the insert log.
        db.exec(`CREATE TEMP TABLE IF NOT EXISTS priced_calls (id INTEGER PRIMARY KEY);
          DELETE FROM priced_calls;
          CREATE TEMP TRIGGER IF NOT EXISTS priced_update AFTER UPDATE ON main.calls WHEN NEW.provider='claude'
            BEGIN INSERT OR IGNORE INTO priced_calls VALUES (NEW.rowid); END;`)
      }
    } catch (error) {
      db.close()
      throw error
    }
    if (this.replay) {
      const reader = new FrameReader(path, frameGeneration(this.db))
      try {
        this.reindex(reader)
      } catch (error) {
        this.close()
        throw error
      } finally {
        reader.close()
      }
    }
  }

  beginSource(path: string, translator: ArchiveTranslator) {
    const previous = this.sources.get(path)
    const end = this.file.end
    const counts = { ...this.rowsWritten }
    this.log.flush()
    this.db.exec('SAVEPOINT source')
    return (ok: boolean) => {
      if (!ok) {
        this.db.exec('ROLLBACK TO source')
        this.log.clear()
        this.indexer.claims = undefined
        this.file.truncate(end)
        if (previous) this.sources.set(path, previous)
        else this.sources.delete(path)
        Object.assign(this.rowsWritten, counts)
      }
      if (ok) this.checkpoint(this.sources.get(path)!, translator)
      this.db.exec('RELEASE source')
    }
  }

  /** A reread of the same file for a newer filter marks the old frames 3: its new frames hold the same logged lines. */
  private supersede(source_id: number, mark: 1 | 3) {
    this.db.prepare('DELETE FROM status_sources WHERE source_id=$source_id').run({ source_id })
    for (const table of [...factTables, 'sessions']) {
      const removed = this.db.prepare(`DELETE FROM ${table} WHERE source_id=$source_id`).run({ source_id })
      if (this.replay) this.rowsWritten[table] -= Number(removed.changes)
    }
    const ranges = this.db.prepare(`
      DELETE FROM line_ranges WHERE provider=$provider AND frame_id IN (
        SELECT id FROM frames WHERE source_id=$source_id AND superseded=0
      )
    `).run({ source_id, provider: this.adapter.provider })
    if (this.replay) {
      this.rowsWritten.line_ranges -= Number(ranges.changes)
      this.db.prepare('DELETE FROM written_sessions WHERE source_id=$source_id').run({ source_id })
    }
    // A superseded frame's status projection is never read again; it may hold text the current filter removes.
    const marked = this.db.prepare('UPDATE frames SET superseded=$mark, status=NULL WHERE source_id=$source_id AND superseded=0').run({ source_id, mark })
    this.superseded += Number(marked.changes)
  }

  /**
   * Drops blobs that no frame still in use (0, or 2 for kept lines) references, so text an older filter kept leaves
   * the database once every source with a log has been read again. Each frame lists its blob
   * references in its metrics; a frame written before that is read once to list them.
   */
  private dropUnreferencedBlobs() {
    if (!this.superseded || olderFormat(this.db, this.adapter, 'main', existsSync).sources) return
    const unlisted = `superseded IN (0, 2) AND json_type(metrics, '$.blobs') IS NULL`
    const shared = `json_type(metrics, '$.rules."share-boilerplate"') IS NOT NULL`
    this.db.exec(`UPDATE frames SET metrics=json_set(metrics, '$.blobs', json('[]')) WHERE ${unlisted} AND NOT ${shared}`)
    const list = this.db.prepare(`UPDATE frames SET metrics=json_set(metrics, '$.blobs', json($blobs)) WHERE id=$id`)
    const reader = new FrameReader(this.path, frameGeneration(this.db))
    try {
      for (const frame of this.db.prepare(`SELECT id, file_offset, file_bytes, compression FROM frames WHERE ${unlisted}`).all()) {
        const refs = new Set<string>()
        for (const line of reader.lines(frame as unknown as FrameRow)) blobRefs(JSON.parse(line), refs)
        list.run({ id: frame.id as number, blobs: JSON.stringify([...refs]) })
      }
    } finally {
      reader.close()
    }
    this.rowsWritten.blobs -= Number(this.db.prepare(`DELETE FROM blobs WHERE hash NOT IN (
      SELECT j.value FROM frames f, json_each(f.metrics, '$.blobs') j WHERE f.superseded IN (0, 2))`).run().changes)
  }

  commit(input: Exclude<Change, { error: string }>) {
    const { path, ordinal, cursor, frame, reset, translator } = input
    const previous = this.sources.get(path)
    if (input.first) this.indexer.claims?.startSource()
    if (previous && reset) this.supersede(previous.id, (input.older && input.sameFile) || input.whole ? 3 : 1)
    if (frame && !reset && previous && !this.adapter.validCursor(previous.cursor, frame.start)) {
      throw new Error(`Non-contiguous frame for ${path}`)
    }
    const source = this.sql.source.get({ provider: this.adapter.provider, path, ordinal, cursor,
      translator_state: null }) as SourceRow
    if (!previous) this.indexer.startNewSource(source.id)
    this.sources.set(path, source)
    this.rowsWritten.sources += Number(this.sql.writtenSource.run({ source_id: source.id }).changes)
    if (frame) timeSync('main.commitFrame', () => this.append(source, frame, translator))
    if (input.first && input.last) this.checkpoint(source, translator)
  }

  private checkpoint(source: SourceRow, translator: ArchiveTranslator) {
    source.translator_state = translator.serialize()
    this.sql.checkpoint.run({ id: source.id, state: source.translator_state })
  }

  private append(source: SourceRow, frame: FrameInput, translator: ArchiveTranslator) {
    for (const [hash, data] of frame.blobs) {
      this.rowsWritten.blobs += Number(this.sql.blob.run({ hash, data }).changes)
    }
    const result = this.sql.frame.run({
      source_id: source.id, start: frame.start, end: frame.end, filter_version: this.adapter.filterVersion,
      status: frame.status ?? null, line_count: frame.lines.length, compression: frame.compression,
      metrics: JSON.stringify({ ...frame.metrics, blobs: [...frame.blobs.keys()] }), ...this.file.append(frame.data),
    })
    this.rowsWritten.frames++
    timeSync('main.indexing', () => this.indexer.write(source, Number(result.lastInsertRowid), this.adapter.filterVersion, translator, frame.lines))
  }

  private reindex(reader: FrameReader) {
    for (const table of derivedTables) {
      this.db.prepare(`DELETE FROM ${table} WHERE provider=$provider`).run({ provider: this.adapter.provider })
      this.rowsWritten[table] = 0
    }
    const sources = new Map(Array.from(this.sources.values(), source => [source.id, source]))
    // Every fact was just deleted: each source starts empty, as a new one does.
    for (const id of sources.keys()) this.indexer.startNewSource(id)
    this.indexer.lastFrames = new Map(Array.from(rows(this.db.prepare(`SELECT f.source_id, max(f.id) AS last FROM frames f
      JOIN sources s ON s.id=f.source_id WHERE s.provider=$provider AND f.superseded=0 GROUP BY f.source_id`), { provider: this.adapter.provider }),
      row => [Number(row.source_id), Number(row.last)]))
    timeSync(`replay.frames.${this.adapter.provider}`, () => replayFrames(this.db, this.indexer, sources, this.adapter, reader))
    this.indexer.lastFrames = undefined
    for (const source of sources.values()) {
      this.sql.checkpoint.run({ id: source.id, state: source.translator_state })
    }
  }

  async finish(complete: boolean, discoveryOrder?: string[], pending = new Map<string, Coverage>(), emails = new Map<string, string>(),
    expired?: () => boolean) {
    this.log.flush()
    let reordered = false
    const rank = this.db.prepare('UPDATE sources SET ordinal=$ordinal WHERE id=$id')
    const paths = new Set(discoveryOrder)
    const reserved = new Set<number>()
    let gone = 0
    for (const source of this.sources.values()) {
      if (paths.has(source.path)) continue
      reserved.add(source.ordinal)
      gone++
    }
    const present = [...paths].flatMap(path => this.sources.get(path) ?? [])
    // A new log that keeps the order of the stored logs takes a rank between its neighbours', so no stored rank
    // and no stored row changes; its own copies are ranked through changed_events.
    let placed = this.between(present)
    if (!placed) {
      let ordinal = 0
      const dense = placed = new Map<number, number>()
      for (const source of present) {
        while (reserved.has(ordinal)) ordinal++
        dense.set(source.id, ordinal++)
      }
      reordered = orderChanged(this.ranked, new Map([...this.ranked].map(([id, rank]) => [id, dense.get(id) ?? rank])))
    }
    for (const source of present) {
      const value = placed.get(source.id)!
      if (source.ordinal !== value) rank.run({ ordinal: value, id: source.id })
    }
    const backfill = (this.adapter.provider === 'claude' || !!this.adapter.cachedFiles)
      && this.db.prepare(missingStatusSql).get({ provider: this.adapter.provider })
    const compact = new Map<string, Coverage>()
    for (const value of pending.values()) {
      const direction = value.affectedFrom ? 'from' : value.affectedThrough ? 'through' : 'unknown'
      const key = `${value.reason}:${direction}`
      const previous = compact.get(key)
      if (!previous) compact.set(key, { ...value })
      else if (direction === 'from') previous.affectedFrom = [previous.affectedFrom!, value.affectedFrom!].sort()[0]!
      else if (direction === 'through') previous.affectedThrough = [previous.affectedThrough!, value.affectedThrough!].sort().at(-1)!
    }
    // A call that no longer prices leaves the key unset, so the next step derives everything again.
    const unpriced = this.repricing ? timeSync(`finish.reprice.${this.adapter.provider}`, () => repriceCalls(this.db, this.adapter.provider, frame => this.file.lines(frame))) : 0
    if (this.repricing) trace('reprice', { kind: 'calls', provider: this.adapter.provider, unpriced })
    const changed = this.replay || this.repricing || this.rowsWritten.frames || this.rowsWritten.sources || reordered || backfill
    const repriceStatusSums = this.repriceThrough !== undefined && !unpriced && this.adapter.provider === 'claude' && !!discoveryOrder
    if (changed || repriceStatusSums) {
      if (changed) {
        this.rowsWritten.days = this.indexer.claims && !reordered
          ? timeSync(`finish.days.${this.adapter.provider}`, () => updateDays(this.db, true, this.adapter.provider))
          : timeSync(`finish.ownershipAndDays.${this.adapter.provider}`, () => derive(this.db, this.fresh, reordered, this.adapter.provider))
        markMemory(`after-ownership.${this.adapter.provider}`)
      }
      if (this.repricing) {
        this.db.prepare('DELETE FROM days WHERE provider=$provider').run({ provider: this.adapter.provider })
        this.rowsWritten.days = updateDays(this.db, true, this.adapter.provider)
      }
      if (repriceStatusSums) {
        // Status sums hold prices: their stored turns are priced again, newest first, and a log this step projects
        // further is priced first, so no source holds both prices.
        const now = new Set(this.db.prepare(changedStatusSql).all().map(row => Number(row.id)))
        const repriced = await repriceStatus(this.db, this.rowsWritten, this.repriceThrough!, now, expired)
        this.repriceLeft = repriced.left
        this.repricedSources = repriced.checked
        trace('reprice', { kind: 'status', provider: this.adapter.provider, checked: repriced.checked, done: repriced.left === undefined })
        if (repriced.left !== undefined) compact.set(REPRICING, { reason: REPRICING, affectedFrom: null, affectedThrough: repriced.left })
      }
      if (this.adapter.provider === 'claude' && discoveryOrder) await timeAsync('finish.statusProjection.claude', () => deriveStatus(this.db, this.rowsWritten, this.fresh, frame => this.file.lines(frame),
        this.path === ':memory:' ? undefined : { path: this.path, generation: frameGeneration(this.db) }))
      else if (this.adapter.cachedFiles && discoveryOrder) await timeAsync(`finish.statusProjection.${this.adapter.provider}`, () => deriveToolStatus(this.db, this.adapter, this.rowsWritten, this.fresh, frame => this.file.lines(frame)))
      markMemory(`after-status.${this.adapter.provider}`)
      if (changed) timeSync(`finish.dropBlobs.${this.adapter.provider}`, () => this.dropUnreferencedBlobs())
    } else if (this.adapter.newestFirst || this.adapter.background) {
      // A background poll within the same moving day must not invalidate resident answers.
      const provider = this.adapter.provider
      const state = this.db.prepare('SELECT * FROM state WHERE provider=$provider').get({ provider })
      const ranges = (list: Coverage[]) => JSON.stringify(list.map(range => [range.reason, range.affectedFrom, range.affectedThrough]).sort())
      if (state && Number(state.complete) === +complete && state.derivation_key === this.key
        && dateOf(String(state.step_started_at)) === dateOf(this.stepStartedAt)
        && ranges(readRanges(this.db, provider)) === ranges([...compact.values()])) {
        commitWriter(this.db)
        return gone
      }
    }
    const unpriceable = this.unpriceable()
    const result = this.db.prepare(`
      INSERT INTO state (provider, complete, derivation_key, derivation_parts, unpriceable_calls)
      VALUES ($provider, $value, $key, $parts, $unpriceable)
      ON CONFLICT(provider) DO UPDATE SET complete=$value, derivation_key=$key, derivation_parts=$parts, unpriceable_calls=$unpriceable
      WHERE complete<>$value OR derivation_key IS NOT $key OR derivation_parts IS NOT $parts OR unpriceable_calls IS NOT $unpriceable
    `).run({ provider: this.adapter.provider, value: +complete, key: unpriced ? null : this.key, parts: JSON.stringify(this.parts), unpriceable })
    this.db.prepare('DELETE FROM source_coverage WHERE provider=$provider').run({ provider: this.adapter.provider })
    const coverage = this.db.prepare(`INSERT INTO source_coverage
      (provider, affected_from, affected_through, reason)
      VALUES ($provider, $from, $through, $reason)`)
    for (const value of compact.values()) coverage.run({ provider: this.adapter.provider,
      from: value.affectedFrom, through: value.affectedThrough, reason: value.reason })
    this.rowsWritten.source_coverage = compact.size
    this.rowsWritten.state = Number(result.changes)
    updateAccounts(this.db, emails)
    timeSync(`finish.flush.${this.adapter.provider}`, () => this.file.flush())
    // Even an unchanged scan advances the shadow boundary without changing logical row counts. A complete copy keeps
    // what it read with the step it made, in this commit; any other step clears the note.
    const note = complete && this.adapter.copyNote !== undefined ? JSON.stringify([this.adapter.copyNote, this.stepStartedAt]) : null
    this.db.prepare(`UPDATE state SET step_started_at=$started, step_completed_at=$completed, copy_note=$note
      WHERE provider=$provider`).run({
      provider: this.adapter.provider, started: this.stepStartedAt, completed: new Date().toISOString(), note,
    })
    timeSync(`finish.commit.${this.adapter.provider}`, () => commitWriter(this.db))
    markMemory(`after-commit.${this.adapter.provider}`)
    return gone
  }

  /**
   * The stored ranks, and ranks for logs new in this step between their neighbours'; undefined when the
   * stored logs changed order or a new one does not fit.
   */
  private between(present: SourceRow[]) {
    const placed = new Map<number, number>()
    let next: number | undefined
    const after: (number | undefined)[] = []
    for (let index = present.length - 1; index >= 0; index--) {
      after[index] = next
      const rank = this.ranked.get(present[index]!.id)
      if (rank !== undefined) next = rank
    }
    let previous: number | undefined
    for (const [index, source] of present.entries()) {
      let rank = this.ranked.get(source.id)
      const high = rank === undefined ? after[index] : undefined
      if (rank === undefined) {
        rank = previous === undefined ? (high === undefined ? 0 : high - 1)
          : high === undefined ? Math.floor(previous) + 1 : (previous + high) / 2
      }
      if ((previous !== undefined && rank <= previous) || (high !== undefined && rank >= high)) return undefined
      placed.set(source.id, previous = rank)
    }
    return placed
  }

  /**
   * Calls whose cost the stored columns do not give back. A full derivation checks every
   * call; a later step adds the calls it wrote. An archive never checked is checked once.
   */
  private unpriceable(): number | null {
    if (this.adapter.provider !== 'claude') return null
    const provider = this.adapter.provider
    const previous = this.db.prepare('SELECT unpriceable_calls AS n FROM state WHERE provider=$provider').get({ provider })?.n
    const read = (frame: FrameRow) => this.file.lines(frame)
    if (this.replay || previous === null || previous === undefined) return unpriceableCalls(this.db, provider, read)
    return Number(previous) + unpriceableCalls(this.db, provider, read, writtenCalls)
  }

  olderFormat() {
    return olderFormat(this.db, this.adapter)
  }

  close() {
    this.file.close()
    this.db.close()
  }
}

/** Whether two rankings of the same sources order any pair differently; ties fall back to the id as ownership does. */
export function orderChanged(before: ReadonlyMap<number, number>, after: ReadonlyMap<number, number>) {
  const ids = [...before.keys()].sort((a, b) => before.get(a)! - before.get(b)! || a - b)
  for (let index = 1; index < ids.length; index++) {
    const previous = ids[index - 1]!
    const id = ids[index]!
    const order = after.get(previous)! - after.get(id)! || previous - id
    if (order > 0) return true
  }
  return false
}

function blobRefs(node: unknown, refs: Set<string>) {
  if (!node || typeof node !== 'object') return
  if ('type' in node && node.type === 'archive_blob' && 'sha256' in node) refs.add(String(node.sha256))
  else for (const child of Object.values(node)) blobRefs(child, refs)
}
