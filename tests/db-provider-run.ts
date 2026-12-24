// Worker for db-provider-writer.test.ts. Its parent constructs an isolated
// environment, including a test-only API key for the Vercel fixture.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { VERCEL_ROWS } from './db-provider-samples.js'
import { verify } from './db-provider-verify.js'

const [tool, mode] = process.argv.slice(2)
assert(tool && ['off', 'on', 'repeat', 'publish'].includes(mode))
assert(process.env.CODEBURN_ARCHIVE === 'off' && process.env.CODEBURN_CACHE_DIR)
assert.equal(Boolean(process.env.CODEBURN_DB_PATH), mode !== 'off')

// Only the holder of the worker lock takes the results into the database.
const { acquireWorkerLock } = await import('../src/db/worker-lock.js')
if (mode !== 'off') assert(acquireWorkerLock(process.env.CODEBURN_DB_PATH!))

globalThis.fetch = async url => {
  if (tool === 'vercel-gateway' && String(url).includes('vercel')) return Response.json({ results: VERCEL_ROWS })
  throw new Error('Unexpected network request during provider test')
}

if (tool === 'cursor' && mode !== 'repeat') {
  const { importCursorCsvText, CURSOR_CSV_HEADER } = await import('../src/cursor-import.js')
  const row = ['2026-04-20T12:00:00.000Z', '', '', 'Included', 'auto', 'No', 10, 100, 5000, 50, 5160, 'Included']
  const csv = [CURSOR_CSV_HEADER.join(','), row.map(field => `"${field}"`).join(',')].join('\n')
  await importCursorCsvText(csv + '\n', Date.parse('2026-12-01T00:00:00Z'))
}
const { parseAllSessions } = await import('../src/parser.js')
const { getDateRange } = await import('../src/cli-date.js')
const projects = await parseAllSessions(getDateRange('lifetime').range, tool, { includeAggregateOnly: true })
assert(
  projects.some(p => p.sessions.length > 0),
  'Provider sample produced no sessions',
)
const outputHash = createHash('sha256').update(JSON.stringify(projects)).digest('hex')

if (mode === 'off') {
  console.log(JSON.stringify({ outputHash, tables: {}, fields: 0 }))
} else {
  const { hydrateDailyCacheFromNormalizedProjects } = await import('../src/usage-aggregator.js')
  const cache = await hydrateDailyCacheFromNormalizedProjects(projects)
  const { closeDbWriter } = await import('../src/db-writer.js')
  closeDbWriter()
  const db = new DatabaseSync(process.env.CODEBURN_DB_PATH!, { readOnly: true })
  try {
    const { tables, fields } = await verify(db, tool, projects)
    if (mode === 'repeat' || mode === 'publish') {
      const { roundtrip } = await import('./db-provider-roundtrip.js')
      await roundtrip(tool, projects, cache)
    }
    console.log(JSON.stringify({ outputHash, tables, fields, ...(mode === 'publish' && { projects }) }))
  } finally {
    db.close()
  }
}
