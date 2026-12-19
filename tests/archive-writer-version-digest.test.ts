import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { adapters } from '../src/archive/adapter.js'
import { WRITER_VERSION } from '../src/archive/database.js'
import { SCHEMA_VERSION } from '../src/archive/schema.js'

// The code whose output the notebook stores: frame bytes, the filter and its redactor, the translator and the facts
// it indexes, the status projection, the served tools' records, coverage cursors and what a derivation depends on.
// An older CodeBurn reads and writes a notebook only while WRITER_VERSION is not above its own, so a change here that
// an older one would store or read differently must add one to WRITER_VERSION (src/archive/database.ts). A change
// that stores the same bytes (a speed or comment change, shown by the notebook equality tests) may add its digest to
// the current version's list instead.
const STORED = [
  'src/archive/schema.ts', 'src/archive/frame-file.ts', 'src/archive/codec.ts', 'src/archive/filter.ts', 'src/archive/secrets.ts',
  'src/archive/translate.ts', 'src/archive/indexer.ts', 'src/archive/commit-sql.ts', 'src/archive/derive.ts',
  'src/archive/projection.ts', 'src/archive/status-derive.ts', 'src/archive/tool-status.ts', 'src/archive/served.ts',
  'src/archive/coverage.ts', 'src/archive/day-sums.ts', 'src/archive/status-facts.ts', 'src/archive/status-days.ts',
]
// From writer.ts only what a derivation is keyed on: the rest of it is how a step runs.
const DECLARATIONS = [{ file: 'src/archive/writer.ts', names: ['export function derivationParts'] }]

/// Per writer version: the schema, each filter and translator version (`filter/translator`, Claude's and the served
/// tools'), and the digests of the stored-shape code that version stores under.
const PINNED: Record<number, { schema: number; versions: Record<string, string[]>; digests: string[] }> = {
  1: {
    schema: 22,
    versions: { claude: ['12/7'], served: ['5/2'] },
    digests: [
      '0df839ad2ee957af8700ca3a1a38a1310f26d8423befd416b87b4e02a8e235be',
      // Indexing without insert triggers and status inputs read by workers: every stored table equal to the build before.
      'deb9910774cea884607230310439d66491a7b54a6789e506409a5cebab333c56',
    ],
  },
  2: {
    schema: 22,
    versions: { claude: ['13/7'], served: ['6/2'] },
    digests: [
      // An image file name with a scale suffix (icon@2x.png) stays as logged instead of being read as an address.
      'e2729a704a62c3290837a9ac609bb22923b3cb7afe68101519043876bfa7f11a',
    ],
  },
  3: {
    schema: 22,
    versions: { claude: ['13/7'], served: ['6/2'] },
    digests: [
      // A tool's state keeps a note of the stored-sessions section its last copy read (state.copy_note).
      '9f9c2274025e5c304d5ac2f54e1159fa7badb24d5dee67b4bbc928db9b2d87e3',
    ],
  },
  4: {
    schema: 22,
    versions: { claude: ['13/7'], served: ['6/2'] },
    digests: [
      // Claude's status days summed per day (status_day_sums), marked by triggers and summed again in each commit.
      '18d71e0a1ffd4239cb0d816b10077fe48a0c5d0b7c8c9be6f3e8647faceb8971',
      // A change marks its source's days from the changed one on and its first day with calls, as day-only marks (source
      // 0) that a version-4 writer sums as it sums any mark; the idle writer sums what commits left.
      'edae1a8a67d042d80fd4535bda2818fd4a7f213a7097e7dcc9f9d07c81fdd366',
      // The writer is told whether a commit left days marked, so it looks for them only then: the same sums stored.
      '3927eaaecad4f42082f9751c08a1d48f1995b972c5e83902b8c2b50e7f93af6f',
    ],
  },
}

function declaration(source: string, name: string): string {
  const start = source.indexOf(name)
  if (start === -1) throw new Error(`${name} not found`)
  const end = source.indexOf('\n}', start)
  return source.slice(start, end + 2)
}

function digest() {
  const hash = createHash('sha256')
  const read = (file: string) => readFileSync(join(__dirname, '..', file), 'utf-8').replace(/\r\n/g, '\n')
  for (const file of STORED) hash.update(file).update('\0').update(read(file)).update('\0')
  for (const { file, names } of DECLARATIONS) for (const name of names) hash.update(declaration(read(file), name)).update('\0')
  return hash.digest('hex')
}

describe('WRITER_VERSION', () => {
  it('is raised whenever the stored shape changes', () => {
    const pinned = PINNED[WRITER_VERSION]
    const of = (claude: boolean) => [...new Set(adapters.filter(adapter => (adapter.provider === 'claude') === claude)
      .map(adapter => `${adapter.filterVersion}/${adapter.translatorVersion}`))].sort()
    const versions = { claude: of(true), served: of(false) }
    const why = 'the notebook\'s stored shape changed: raise WRITER_VERSION in src/archive/database.ts and record it here (see the comment above STORED)'
    expect({ schema: SCHEMA_VERSION, versions }, why).toEqual({ schema: pinned?.schema, versions: pinned?.versions })
    const now = digest()
    expect(pinned?.digests, `${why}; digest ${now}`).toContain(now)
  })
})
