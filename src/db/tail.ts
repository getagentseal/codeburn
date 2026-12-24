/** A long log is read from its last turn on. What its earlier turns say is kept with that turn (LogStart), so a new line in
 * a session with thousands of calls reads, builds and compares what it touches and nothing else. The rows of the earlier
 * turns are not looked at again: the fingerprint of the session, which the tail names, says that they are those of the
 * turns left out. Where a line needs more than that, StartNeeded says so before the update is published, and it is made
 * again from the whole log. */
import type { DatabaseSync } from 'node:sqlite'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { computeEnvFingerprint, type CachedCall, type CachedFile, type LastMessage, type LogStart } from '../session-cache.js'

/** From this many calls on the tail of a log is stored, so that the first line after a pause is as cheap as the next. */
export const longLog = { calls: 2000 }

/** What each log says before its last turn, noted while the database is written. */
export const logStarts = new WeakMap<CachedFile, LogStart>()

/** The end of each log that a line to come can still add to, noted while the log is read. */
export const lastMessages = new WeakMap<CachedFile, LastMessage>()

/** The log as it was before its last message, to read on from there. Undefined when that is not certain. */
export function beforeLastMessage(file: CachedFile): CachedFile | undefined {
  const again = file.start?.again
  const turn = file.turns.at(-1)
  if (!again || !turn || file.turns.length > 1 || file.openTurn) return
  const ids = new Map(again.ids)
  // Whose such a message is was settled between logs.
  for (const list of [file.copied, file.yielded, file.suppressedClaudeIds]) if (list?.some(id => ids.has(id))) return
  const idOf = (call: CachedCall) => call.deduplicationKey.replace(/:advisor:\d+$/, '')
  const from = turn.calls.findIndex(call => ids.has(idOf(call)))
  if (from < 0 || turn.calls.slice(from).some(call => !ids.has(idOf(call)) || ids.get(idOf(call)) !== call.timestamp)) return
  const calls = turn.calls.slice(0, from)
  const before = { ...file, lastCompleteLineOffset: again.offset }
  if (calls.length) return { ...before, turns: [{ ...turn, calls }] }
  if (!turn.userMessage) return
  const { calls: _calls, spawnToolUseIds: _spawns, gitBranch = file.start!.branch, ...open } = turn
  return { ...before, turns: [], openTurn: { ...open, ...(gitBranch ? { gitBranch } : {}) } }
}

/** The moments at which a call says the session was compacted. */
export function compactionsOf({ initiator, timestamp, compactions }: CachedCall): number[] {
  // Read as dayOf reads it: a log can hold its times as numbers.
  return (initiator === 'compaction' ? [timestamp] : compactions ?? []).map(at => at ? new Date(at).getTime() : NaN).filter(Number.isFinite)
}

/** What is kept of a log that was read: its last turn, if the rows it goes on from are named, or all of it. */
export function tailOf(file: CachedFile): CachedFile {
  const start = logStarts.get(file)
  const again = lastMessages.get(file)
  return start?.digest ? { ...file, turns: file.turns.slice(-1), start: { ...start, ...(again ? { again } : {}) } } : file
}

/** Names the rows a log goes on from. */
export function nameRows(file: CachedFile | undefined, parts: number, digest: string): void {
  const start = file && logStarts.get(file)
  // Of a session that is read from several logs one log is not all.
  if (start?.parts.length === parts) start.digest = digest
}

/** Keeps the tail of a long log. Also when its rows are as they were: a log that was cut and is longer again would look to
 * an older tail as if it had only grown. */
export function saveTail(db: DatabaseSync, sessionId: number, file: CachedFile | undefined): void {
  const start = file && logStarts.get(file)
  if (!file || !start?.digest || start.calls + file.turns.at(-1)!.calls.length < longLog.calls) return
  db.prepare(`INSERT INTO log_tails(session_id, digest, reader, tail) VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET digest = excluded.digest, reader = excluded.reader, tail = excluded.tail
    WHERE (digest, reader, tail) IS NOT (excluded.digest, excluded.reader, excluded.tail)`)
    .run(sessionId, start.digest, computeEnvFingerprint('claude'), deflateRawSync(JSON.stringify(tailOf(file))))
}

/** The stored tail of a log, if the rows of its session are still those it goes on from. */
export function storedTail(db: DatabaseSync, provider: number, nativeId: string, path: string): CachedFile | undefined {
  const tail = db.prepare(`SELECT l.tail FROM sessions s JOIN log_tails l ON l.session_id = s.id JOIN sources f ON f.id = s.source_id JOIN state k ON k.key = ?
    WHERE s.provider_id = ? AND s.native_id = ? AND f.path = ? AND l.digest = k.value AND l.reader = ?`).get(`session:claude\0${nativeId}`, provider, nativeId, path, computeEnvFingerprint('claude'))?.['tail']
  return tail ? JSON.parse(inflateRawSync(tail as Uint8Array).toString('utf8')) as CachedFile : undefined
}
