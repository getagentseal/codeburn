/// Notes what Optimize and Compare need of a transcript while it is read for its figures, so that neither of them has
/// to read it a second time.

import { correctionNotes, CORRECTIONS } from './compare-stats.js'
import { OPTIMIZE, optimizeNotes } from './optimize.js'
import type { SessionNotes } from './parser.js'
import { type FileVersion, keepFacts } from './scan-facts.js'

/// Of a very long line the reading keeps no text, so an answer in one is parsed whole.
function withText(entry: Record<string, unknown>, line: string | Buffer): Record<string, unknown> {
  if (!Buffer.isBuffer(line) || entry['type'] !== 'assistant') return entry
  try { return JSON.parse(line.toString()) } catch { return {} }
}

export function sessionNotes(filePath: string, project: string): SessionNotes {
  const corrections = correctionNotes(), scan = optimizeNotes(filePath, project)
  let isUsable = true
  return {
    add(entry, line) {
      if (!isUsable) return
      try {
        scan.add(entry)
        corrections.add(withText(entry, line))
      } catch {
        // A broken line must not cost the session its figures. Optimize and Compare read this one themselves.
        isUsable = false
      }
    },
    async keep(version: FileVersion, offset: number) {
      if (!isUsable) return
      await keepFacts(CORRECTIONS, filePath, version, { facts: corrections.hits, offset })
      await keepFacts(OPTIMIZE, filePath, version, scan.pass(offset))
    },
  }
}
