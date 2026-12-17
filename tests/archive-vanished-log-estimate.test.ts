// A subagent message written before Claude Code 2.1.307 has placeholder usage: its output is
// estimated from the characters of its text and tool inputs. When its log is gone and an older
// filter stored its frames, the build stores them again under the current redactor. The
// estimate must stay the one taken from the logged line, or the stored call's cost moves.
import { rmSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { defaultAdapter, type JsonlAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite, readSnapshot } from '../src/archive/database.js'
import { FILTER_VERSION, filterLine } from '../src/archive/filter.js'
import { StatusProjection } from '../src/archive/projection.js'
import type { ClaudeTranslator } from '../src/archive/translate.js'
import { loadPricing } from '../src/models.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const marker = '[redacted:flag-credentials]'

/// Stores a line that holds a command-line credential exactly as logged, as the filter before
/// command-line flags were redacted stored it: unchanged, so with no pinned estimate.
const asLoggedBefore: JsonlAdapter = {
  ...defaultAdapter,
  createFilter(translator) {
    const reads = new Map((translator as ClaudeTranslator | undefined)?.reads)
    const dependencies: string[] = []
    const projection = new StatusProjection()
    return {
      dependencies,
      status: dropped => projection.finish(dropped),
      filter(raw) {
        let line = filterLine(raw, reads)
        if (line.serialized?.includes(marker)) {
          const logged = raw.toString('utf8')
          line = { ...line, parsed: JSON.parse(logged), serialized: logged, blobs: [], ruleDeltas: {}, redactions: {} }
        }
        projection.add(raw, line)
        for (const [id, value] of line.reads) reads.set(id, value)
        if (line.unresolved) dependencies.push(...line.unresolved)
        return line
      },
    }
  },
}

const cost = () => readSnapshot(archivePath(), db => ({
  call: db.prepare("SELECT output_tokens, cost FROM calls WHERE event_id='est'").get(),
  day: db.prepare('SELECT calls, cost FROM days').get(),
}))

it('keeps a placeholder call at its logged estimate when a vanished log\'s frames are stored again under a newer redactor', async () => {
  await loadPricing()
  const secret = 'FlagFixture0Secret77xK9mQ2vL8pR4tW6yB1nC3dF5gH7jZ0'.repeat(2)
  const command = `cli deploy --token ${secret} && curl -u admin:${secret} https://api.example.test`
  const now = '2026-04-10T09:01:00Z'
  const placeholder = {
    ...reply('est', 1, now, [{ type: 'text', text: `running ${command}` }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command } }]),
    isSidechain: true, version: '2.1.100',
  }
  ;(placeholder.message as Record<string, unknown>).stop_reason = null
  writeFileSync(file(), jsonl({ ...prompt('p1', now), version: '2.1.100' }, placeholder))

  expect((await buildArchive(Infinity, asLoggedBefore)).complete).toBe(true)
  const db = openSqlite(archivePath(), false)
  try { db.exec(`UPDATE frames SET filter_version=${FILTER_VERSION - 1}; UPDATE state SET derivation_key=NULL`) } finally { db.close() }
  const before = cost()
  // Priced on the estimate, not on the single output token the log recorded.
  expect(Number(before.call!.output_tokens)).toBeGreaterThan(100)

  rmSync(file())
  expect(await buildArchive()).toMatchObject({ complete: true, redaction: { framesRedacted: 1 } })
  expect(cost()).toEqual(before)
}, 120_000)
