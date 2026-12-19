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

it('keys day facts by tool and refills a schema 18 archive from its stored frames', async () => {
  writeFileSync(file(), jsonl(prompt('a'), reply('a'), prompt('b'), reply('b')))
  await buildArchive()
  const expected = await status()
  const tools = () => {
    const db = openSqlite(archivePath(), true)
    try { return db.prepare('SELECT DISTINCT provider FROM status_days').all().map(row => row.provider) } finally { db.close() }
  }
  expect(tools()).toEqual(['claude'])
  alter('ALTER TABLE status_days DROP COLUMN provider; DELETE FROM status_days; PRAGMA user_version=18')
  expect(await openArchiveStatus([file()])).toEqual({ reason: 'archive-unavailable' })
  expect(await buildArchive(Infinity, helper)).toMatchObject({
    complete: true, filesRead: 0, bytesRead: 0, rowsWritten: { calls: 0, days: 0, status_sources: 1, status_turns: 2 },
  })
  expect(await status()).toEqual(expected)
  expect(tools()).toEqual(['claude'])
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

it('appends prompts and continues the open turn without reading old frames or touching earlier days', async () => {
  const historical = '2026-03-16T17:00:00Z'
  const later = '2026-04-04T17:00:00Z'
  const cwd = process.env.HOME!
  writeFileSync(file(), jsonl(
    { ...prompt('a', historical), cwd, gitBranch: 'feature' }, reply('a', 2, historical),
    prompt('b', historical), reply('b', 4, historical),
  ))
  await buildArchive()
  alter(`
    UPDATE frames SET status='unreadable';
    CREATE TRIGGER protect_days BEFORE DELETE ON status_days WHEN OLD.first_turn < 2
      BEGIN SELECT RAISE(FAIL, 'deleted history'); END;
    CREATE TRIGGER protect_updates BEFORE UPDATE ON status_days WHEN OLD.first_turn < 2
      BEGIN SELECT RAISE(FAIL, 'updated history'); END;
    CREATE TRIGGER protect_details BEFORE DELETE ON status_turns WHEN OLD.ordinal < 2
      BEGIN SELECT RAISE(FAIL, 'deleted detail'); END;
  `)
  const tool = { type: 'tool_use', name: 'Edit', id: 'tool', input: { file_path: 'file.ts' } }
  appendFileSync(file(), jsonl(
    { type: 'api-request', cwd }, { type: 'ai-title', aiTitle: 'next' },
    prompt('c', later), reply('c', 5, later, [tool]),
  ))
  expect((await buildArchive()).rowsWritten.status_turns).toBe(1)
  alter("UPDATE frames SET status='unreadable'")
  appendFileSync(file(), jsonl(
    { ...prompt('result', later), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool' }] },
      toolUseResult: { structuredPatch: [{ lines: ['+line'] }] } },
    reply('d', 8, later),
  ))
  expect((await buildArchive(Infinity, helper)).rowsWritten.status_turns).toBe(1)
  appendFileSync(file(), jsonl(reply('d', 10, later)))
  expect((await buildArchive()).rowsWritten.status_turns).toBe(1)
  const incremental = await status()
  expect(incremental.days).toMatchObject([{ calls: 2, sessions: 1 }, { calls: 2, sessions: 0, outputTokens: 15 }])
  process.env.CODEBURN_CACHE_DIR += '-fresh'
  await buildArchive()
  expect(incremental).toEqual(await status())
})

it('carries a pending prompt into a reply and a cross-midnight continuation', async () => {
  const end = new Date()
  const then = new Date(end)
  then.setHours(0, 0, 0, 0)
  const before = new Date(then.getTime() - 60_000).toISOString()
  const after = end.toISOString()
  writeFileSync(file(), jsonl({ ...prompt('a', before), gitBranch: 'feature' }))
  await buildArchive()
  appendFileSync(file(), jsonl(reply('a', 8, before)))
  await buildArchive()
  appendFileSync(file(), jsonl(reply('b', 9, after)))
  const live = await status()
  await buildArchive(Infinity, helper)
  const incremental = await status()
  expect(incremental.days).toMatchObject([{ calls: 1, outputTokens: 8 }, { calls: 1, outputTokens: 9 }])
  expect(incremental).toEqual(live)
  process.env.CODEBURN_CACHE_DIR += '-fresh'
  await buildArchive()
  expect(incremental).toEqual(await status())
})

it('replays a streaming correction to a closed turn and supersedes a replaced source', async () => {
  writeFileSync(file(), jsonl(reply('a', 6), reply('b', 7)))
  await buildArchive()
  appendFileSync(file(), jsonl(prompt('c'), reply('c', 8)))
  await buildArchive()
  appendFileSync(file(), jsonl(reply('a', 9)))
  await buildArchive()
  expect((await status()).days).toMatchObject([{ calls: 3, outputTokens: 24 }])
  writeFileSync(file(), jsonl(reply('replacement', 14)))
  await buildArchive(Infinity, helper)
  expect((await status()).days).toMatchObject([{ calls: 1, outputTokens: 14 }])
})

it('retains the first timestamp of a stream repeated across prompts on different days', async () => {
  const prior = '2026-03-16T17:00:00Z'
  const later = '2026-04-04T17:00:00Z'
  writeFileSync(file(), jsonl(prompt('a', prior), reply('a', 2, prior), prompt('b', later), reply('a', 3, later)))
  await buildArchive()
  appendFileSync(file(), jsonl(reply('b', 8, later)))
  await buildArchive()
  const incremental = await status()
  expect(incremental.days).toMatchObject([{ calls: 1, outputTokens: 3 }, { calls: 1, outputTokens: 8 }])
  process.env.CODEBURN_CACHE_DIR += '-fresh'
  await buildArchive()
  expect(incremental).toEqual(await status())
})

it('advances past discarded requests and title changes without rewriting historical facts', async () => {
  writeFileSync(file(), jsonl(prompt('a'), reply('a')))
  await buildArchive()
  appendFileSync(file(), jsonl({ type: 'api-request' }, { type: 'ai-title', aiTitle: 'updated' }))
  expect((await buildArchive()).rowsWritten).toMatchObject({ status_turns: 0, status_days: 0 })
  appendFileSync(file(), jsonl(reply('b')))
  await buildArchive()
  expect(await status()).toMatchObject({ days: [{ calls: 2 }], file: { title: 'updated' } })
})

it('updates every resumed copy when a replacement changes the owner of a call', async () => {
  const paths = [file('a'), file('b'), file('c')]
  const adapter = { ...defaultAdapter, discover: async () => paths }
  for (const path of paths) writeFileSync(path, jsonl(prompt('same'), reply('same')))
  await buildArchive(Infinity, adapter)
  writeFileSync(paths[0], jsonl(reply('new')))
  await buildArchive(Infinity, adapter)
  const remaining = await openArchiveStatus(paths.slice(1))
  if ('reason' in remaining) throw new Error(remaining.reason)
  try {
    expect(remaining.days()).toMatchObject([{ calls: 1, outputTokens: 80 }])
  } finally { remaining.close() }
})
