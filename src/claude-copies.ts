import { basename, sep } from 'path'

import type { JournalEntry } from './types.js'

// Claude Code copies a session's old messages into the new log when the session
// is resumed or forked, so one message can sit in several logs. It is counted
// once, under one log. Which log must not depend on the order they were read
// in, so the owner is the log that ranks first by:
//   1. the most tokens recorded for the message: a copy whose usage was zeroed,
//      or cut off while the reply was still streaming, loses;
//   2. being the log the line itself names: its `sessionId` is the log's own
//      and it carries no `forkedFrom` mark;
//   3. the earliest first dated line: a copy that renames every line still
//      starts with a line written at the moment of the copy;
//   4. the smaller path.

export type MessageClaim = { tokens: number; copied: boolean; startedAt: string | undefined; path: string }

const startMs = (startedAt: string | undefined): number => {
  const ms = Date.parse(startedAt ?? '')
  return Number.isNaN(ms) ? Infinity : ms
}

export function outranks(a: MessageClaim, b: MessageClaim): boolean {
  if (a.tokens !== b.tokens) return a.tokens > b.tokens
  if (a.copied !== b.copied) return b.copied
  const aStart = startMs(a.startedAt)
  const bStart = startMs(b.startedAt)
  if (aStart !== bStart) return aStart < bStart
  return a.path < b.path
}

type TokenUsage = { inputTokens: number; outputTokens: number; cacheCreationInputTokens: number; cacheReadInputTokens: number }

export function claimTokens(usage: TokenUsage | undefined): number {
  return usage ? usage.inputTokens + usage.outputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens : 0
}

/// The session a Claude log is named after: its file name, or for a subagent
/// transcript the session folder it sits in.
export function claudeLogSessionId(filePath: string): string {
  const at = filePath.lastIndexOf(`${sep}subagents${sep}`)
  return basename(at < 0 ? filePath : filePath.slice(0, at), '.jsonl')
}

export function isCopiedLine(entry: JournalEntry, logSessionId: string): boolean {
  return entry.forked === true || (typeof entry.sessionId === 'string' && entry.sessionId !== '' && entry.sessionId !== logSessionId)
}

export function firstDatedLine(entries: JournalEntry[]): string | undefined {
  for (const entry of entries) if (typeof entry.timestamp === 'string' && entry.timestamp) return entry.timestamp
  return undefined
}

/// What one log brings to the grouping of its lines into turns. `takes` is
/// asked when another log already holds a message; without it the log that was
/// read first keeps the message. `copied` and `yielded` are filled in.
export type LogClaims = {
  sessionId: string
  takes?: (id: string, tokens: number, copied: boolean) => boolean
  copied: string[]
  yielded: string[]
}

/// Settles a message a log being read shares with a log already cached.
export type CopyArbiter = {
  /// Loads what `takes` needs to know about the logs that hold `ids`.
  prepare(ids: string[]): Promise<void>
  takes(id: string, claim: MessageClaim): boolean
}

/// Which log holds each message. The index is built on the first question, so
/// a run in which no log repeats another's message never pays for it.
export class MessageOwners {
  private byId: Map<string, string> | null = null
  private pending = new Map<string, () => Iterable<string>>()

  hold(path: string, ids: () => Iterable<string>): void {
    if (this.byId) for (const id of ids()) this.byId.set(id, path)
    else this.pending.set(path, ids)
  }

  ownerOf(id: string): string | undefined {
    return this.index().get(id)
  }

  move(id: string, path: string): void {
    this.index().set(id, path)
  }

  /// Forgets which of `ids` `path` holds and returns them. `ids` is everything
  /// the log was noted with.
  release(path: string, ids: Iterable<string>): string[] {
    if (!this.byId) return this.pending.delete(path) ? [...ids] : []
    const released: string[] = []
    for (const id of ids) {
      if (this.byId.get(id) !== path) continue
      this.byId.delete(id)
      released.push(id)
    }
    return released
  }

  private index(): Map<string, string> {
    if (this.byId) return this.byId
    const byId = new Map<string, string>()
    for (const [path, ids] of this.pending) for (const id of ids()) byId.set(id, path)
    this.pending.clear()
    this.byId = byId
    return byId
  }
}
