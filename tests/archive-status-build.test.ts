import { appendFileSync, writeFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openSqlite } from '../src/archive/database.js'
import { openArchiveStatus } from '../src/archive/status.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
const helper = { ...defaultAdapter, newestFirst: true }

function alter(sql: string) {
  const db = openSqlite(archivePath(), false)
  try { db.exec(sql) } finally { db.close() }
}

async function status() {
  const result = await openArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  try {
    return { days: result.days(), file: result.details().files.get(file()) }
  } finally { result.close() }
}

it('upgrades old day facts during the next helper step without translating the archive again', async () => {
  writeFileSync(file(), jsonl(prompt('a'), reply('a'), prompt('b'), reply('b')))
  await buildArchive()
  const expected = await status()
  alter(`
    ALTER TABLE status_sources DROP COLUMN resume;
    ALTER TABLE status_days RENAME COLUMN first_turn TO open;
    UPDATE status_days SET facts='obsolete';
    PRAGMA user_version=9;
  `)
  expect(await openArchiveStatus([file()])).toEqual({ reason: 'archive-unavailable' })
  expect(await buildArchive(Infinity, helper)).toMatchObject({
    complete: true, filesRead: 0, bytesRead: 0, rowsWritten: { calls: 0, days: 0, status_sources: 1, status_turns: 2 },
  })
  expect(await status()).toEqual(expected)
  expect((await buildArchive()).rowsWritten.status_days).toBe(0)
})

it('repairs a stale pricing or translator key even on a build without changed logs', async () => {
  writeFileSync(file(), jsonl(prompt('a'), reply('a')))
  await buildArchive()
  const expected = await status()
  alter("UPDATE state SET derivation_key='stale'; UPDATE status_days SET facts='obsolete'")
  expect(await openArchiveStatus([file()])).toEqual({ reason: 'stale-derivation' })
  expect(await buildArchive()).toMatchObject({ complete: true, filesRead: 0, rowsWritten: { status_turns: 1 } })
  expect(await status()).toEqual(expected)
})
