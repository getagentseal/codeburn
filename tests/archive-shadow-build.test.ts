import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { beforeEach, expect, it, vi } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openWriter, readSnapshot } from '../src/archive/database.js'
import { verify } from '../src/archive/verify.js'
import { getConfigDir } from '../src/config.js'
import { stopBuild } from '../src/shadow/build.js'
import { readShadowStatus, recordBuild } from '../src/shadow/stats.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()
// A build runs in a child through tsx, which a loaded Windows runner takes many seconds to start.
vi.setConfig({ testTimeout: 60_000 })
beforeEach(() => {
  mkdirSync(getConfigDir(), { recursive: true })
  writeFileSync(join(getConfigDir(), 'config.json'), JSON.stringify({ experimentalArchiveShadow: true }))
  return stopBuild
})

function step(...args: string[]) {
  return promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/shadow/build-child.ts', ...args])
}

it('groups calls by the configured timezone before the first status request', async () => {
  vi.stubEnv('TZ', 'UTC')
  vi.stubEnv('CODEBURN_TZ', 'America/Los_Angeles')
  writeFileSync(file(), jsonl(reply('late', 20, '2026-04-10T01:00:00Z')))
  await step()
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT date FROM days').get()))
    .toEqual({ date: '2026-04-09' })
})

it('reads recent logs first on a cold start but credits copied messages to the first discovery', async () => {
  writeFileSync(file('a'), jsonl(prompt('same'), reply('same', 20)))
  writeFileSync(file('b'), jsonl(prompt('same'), reply('same', 100)))
  const [first, second] = await defaultAdapter.discover()
  utimesSync(first, 1, 1)
  utimesSync(second, 2, 2)
  // The child a helper starts, run to its end; a Windows runner never finished one launched from a test worker.
  await step()
  expect(readShadowStatus().lastBuild).toMatchObject({ complete: true, filesRead: 2 })
  expect(readShadowStatus().lastBuild?.progress).toMatchObject({
    mode: 'keeping-up', filesRead: 2, filesRemaining: 0, bytesRemaining: 0,
  })
  const ownership = () => readSnapshot(archivePath(), db => db.prepare(`
    SELECT path, ordinal, counted FROM calls JOIN sources ON sources.id=calls.source_id ORDER BY frame_id
  `).all())
  const original = [
    { path: second, ordinal: 1, counted: 0 },
    { path: first, ordinal: 0, counted: 1 },
  ]
  expect(ownership()).toEqual(original)
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT outputTokens FROM days').get()))
    .toEqual({ outputTokens: first === file('a') ? 20 : 100 })
  appendFileSync(second, jsonl(reply('new')))
  const result = await buildArchive(2, { ...defaultAdapter, newestFirst: true })
  expect(ownership()).toEqual([...original, { path: second, ordinal: 1, counted: 1 }])
  expect(result).toMatchObject({ complete: true, filesRead: 1 })
  expect(Object.values(verify(archivePath())).every(count => count === 0)).toBe(true)
})

it('skips a busy writer and shares the cooldown across helpers', async () => {
  writeFileSync(file(), jsonl(reply('one')))
  const { db } = openWriter(archivePath())
  try {
    await step()
    expect(readShadowStatus().lastBuild).toBeNull()
  } finally {
    db.close()
  }
  await Promise.all([step(), step()])
  const build = readShadowStatus().lastBuild
  expect(build).toMatchObject({ complete: true, filesRead: 1 })
  appendFileSync(file(), jsonl(reply('two')))
  await step()
  expect(readShadowStatus().lastBuild).toEqual(build)
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT event_id FROM calls').all())).toEqual([{ event_id: 'one' }])
})

it('records a failed source without leaking its contents or its path', async () => {
  writeFileSync(file('private'), 'invalid\n')
  await step()
  expect(readShadowStatus().lastBuild).toMatchObject({
    complete: false, error: 'archive build incomplete', filesRead: 0,
  })
})

it('keeps a same-size rewrite pending when the build expires before reading it', async () => {
  const original = jsonl(reply('old'))
  const rewritten = jsonl(reply('new'))
  expect(rewritten.length).toBe(original.length)
  writeFileSync(file(), original)
  utimesSync(file(), 1, 1)
  await buildArchive()
  writeFileSync(file(), rewritten)
  const expired = await buildArchive(0, defaultAdapter, (progress, remained) => {
    expect(remained).toBe(true)
    expect(progress).toMatchObject({ filesRemaining: 1, bytesRemaining: Buffer.byteLength(rewritten) })
  })
  expect(expired).toMatchObject({ complete: false, filesRead: 0 })
  const next = await buildArchive(Infinity, defaultAdapter, (progress, remained) => {
    expect(remained).toBe(false)
    expect(progress.filesRemaining).toBe(0)
  })
  expect(next).toMatchObject({ complete: true, filesRead: 1 })
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT event_id FROM calls').all())).toEqual([{ event_id: 'new' }])
})

it('keeps catch-up mode when an error leaves healthy work pending', async () => {
  let workRemained: boolean | undefined
  const adapter = {
    ...defaultAdapter,
    plan: async () => ({
      paths: ['bad', 'good'], skipped: 0, errors: ['bad source'], sources: [],
      pending: new Map([
        ['bad', { affectedFrom: null, affectedThrough: null, reason: 'failed' }],
        ['good', { affectedFrom: null, affectedThrough: null, reason: 'unread' }],
      ]),
      changes: (async function* () {})(),
    }),
  }
  await buildArchive(0, adapter, (_progress, remained) => { workRemained = remained })
  expect(workRemained).toBe(true)
})

it('waits the step interval unless a declined read asks for a prompt step', async () => {
  writeFileSync(file(), jsonl(reply('one')))
  await step()
  const built = readShadowStatus().lastBuild!
  // The last build finished two minutes ago, inside the default five-minute interval.
  recordBuild({ ...built, time: new Date(Date.now() - 120_000).toISOString() })
  const waiting = readShadowStatus().lastBuild
  appendFileSync(file(), jsonl(reply('two')))
  await step()
  expect(readShadowStatus().lastBuild).toEqual(waiting)
  await step('--prompt')
  expect(readShadowStatus().lastBuild).toMatchObject({ complete: true, filesRead: 1 })
  expect(readSnapshot(archivePath(), db => db.prepare('SELECT event_id FROM calls ORDER BY event_id').all()))
    .toEqual([{ event_id: 'one' }, { event_id: 'two' }])
})
