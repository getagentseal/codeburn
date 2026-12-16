import type { DatabaseSync } from 'node:sqlite'
import type { FrameReader } from './frame-file.js'
import type { ArchiveAdapter, ArchiveTranslator } from './adapter.js'
import type { Indexer } from './indexer.js'
import type { FrameRow, SourceRow } from './schema.js'
import { rows } from './database.js'

export type ReplayDiagnostics = { invalidFrames: number; invalidJson: number; invalidOffsets: number; invalidStates: number; missingBlobs?: number; hashes?: Set<string> }

export function replayFrames(db: DatabaseSync, indexer: Indexer, sources: Map<number, SourceRow>,
  adapter: ArchiveAdapter, file: FrameReader, diagnostics?: ReplayDiagnostics) {
  const schema = diagnostics ? 'stored' : 'main'
  const translators = new Map<number, ArchiveTranslator>()
  const active = diagnostics ? '' : ' AND f.superseded=0'
  const frames = rows(db.prepare(`SELECT f.* FROM ${schema}.frames f JOIN ${schema}.sources s ON s.id=f.source_id
    WHERE s.provider=$provider${active} ORDER BY f.id`), { provider: adapter.provider })
  const offsets = new Map<number, number>()
  for (const value of frames) {
    const frame = value as FrameRow
    let raw: string[]
    try {
      raw = file.lines(frame)
    } catch (error) {
      if (diagnostics) {
        diagnostics.invalidFrames++
        continue
      }
      throw error
    }
    if (raw.length !== frame.line_count) {
      if (diagnostics) diagnostics.invalidFrames++
      else throw new Error(`Invalid line count in frame ${frame.id}`)
    }
    const lines = []
    for (const text of raw) {
      let parsed: unknown
      try { parsed = JSON.parse(text) }
      catch (error) {
        if (diagnostics) {
          diagnostics.invalidJson++
          continue
        }
        throw error
      }
      if (diagnostics?.hashes && (frame.superseded === 0 || frame.superseded === 2)) diagnostics.missingBlobs = (diagnostics.missingBlobs ?? 0) + checkLinks(parsed, diagnostics.hashes)
      if (!frame.superseded) lines.push(adapter.extract(parsed))
    }
    if (frame.superseded) continue
    const source = sources.get(frame.source_id)
    if (!source) continue
    if (diagnostics && (frame.start !== (offsets.get(source.id) ?? 0) || frame.end <= frame.start)) diagnostics.invalidOffsets = (diagnostics.invalidOffsets ?? 0) + 1
    offsets.set(source.id, frame.end)
    let translator = translators.get(source.id)
    if (!translator) {
      translator = adapter.createTranslator(source.path)
      translators.set(source.id, translator)
    }
    indexer.write(source, frame.id, frame.filter_version, translator, lines)
  }
  for (const source of sources.values()) {
    const state = (translators.get(source.id) ?? adapter.createTranslator(source.path)).serialize()
    if (diagnostics) {
      if (!adapter.validCursor(source.cursor, offsets.get(source.id) ?? 0)) diagnostics.invalidOffsets++
      if (state !== source.translator_state) diagnostics.invalidStates++
    } else {
      source.translator_state = state
    }
  }
}

function checkLinks(node: unknown, hashes: Set<string>): number {
  if (!node || typeof node !== 'object') return 0
  if ('type' in node && node.type === 'archive_blob') return 'sha256' in node && hashes.has(String(node.sha256)) ? 0 : 1
  return Object.values(node).reduce((count, child) => count + checkLinks(child, hashes), 0)
}
