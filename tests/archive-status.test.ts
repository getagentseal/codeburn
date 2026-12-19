import { appendFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { defaultAdapter } from '../src/archive/adapter.js'
import { buildArchive } from '../src/archive/build.js'
import { decompress } from '../src/archive/codec.js'
import { archivePath, openSqlite, openWriter, readSnapshot } from '../src/archive/database.js'
import { openArchiveStatus, readArchiveStatus } from '../src/archive/status.js'
import { scanTranscript, TAIL_BYTES } from '../src/live-sessions.js'
import { CACHE_SCHEMA_VERSION, getPricingContentKey, getPricingGenerationKey, loadPricing } from '../src/models.js'
import { currentArchiveDays, parseAllSessions, parseClaudeFileFull, withArchiveRead } from '../src/parser.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

const file = archiveFixture()

function alter(sql: string) {
  const db = openSqlite(archivePath(), false)
  try { db.exec(sql) } finally { db.close() }
}

it('assembles rich turns across frames and a streaming update from today while a writer holds its lock', async () => {
  const now = new Date().toISOString()
  const tool = { type: 'tool_use', name: 'Edit', id: 'tool', input: { file_path: '/demo.ts' } }
  writeFileSync(file(), jsonl(
    { type: 'ai-title', aiTitle: 'first' },
    prompt('a', now), reply('a', 1, now, [tool]),
    { ...prompt('b', now), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'ok' }] },
      toolUseResult: { structuredPatch: [{ lines: ['+yes', '-no'] }] } },
  ))
  await buildArchive()
  appendFileSync(file(), jsonl(
    { type: 'ai-title', aiTitle: 'final' },
    { type: 'pr-link', prUrl: 'https://github.com/example/demo/pull/42' },
    { ...prompt('c', now), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'other', content: 'x'.repeat(90_000) }] } },
    ...Array.from({ length: 10 }, (_, i) => reply('b' + i, 3, now)),
  ))
  await buildArchive()
  appendFileSync(file(), jsonl(reply('b9', 90, now)))
  const { db } = openWriter(archivePath())
  try {
    const result = await readArchiveStatus([file()])
    if ('reason' in result) throw new Error(result.reason)
    const { fingerprint, ...actual } = result.files.get(file())!
    expect(fingerprint.sizeBytes).toBeGreaterThan(0)
    expect(actual).toEqual(await parseClaudeFileFull(file(), new Set()))
    const retained = await readArchiveStatus([])
    if ('reason' in retained) throw new Error(retained.reason)
    expect([...retained.files.keys()]).toEqual([file()])
  } finally { db.close() }
})

it('answers redacted parser inputs from the redacted text without storing the original', async () => {
  const text = 'password=secret-example-1234'
  writeFileSync(file(), jsonl(prompt('a'), reply('a', 10, undefined, [{ type: 'text', text }])))
  await buildArchive()
  expect(await readArchiveStatus([file()])).toHaveProperty('version')
  appendFileSync(file(), jsonl({ ...prompt('b'), message: { role: 'user', content: text } }, reply('b')))
  await buildArchive()
  const result = await readArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  expect(result.files.get(file())!.turns.map(turn => turn.userMessage)).toEqual(['check this', expect.not.stringContaining('secret-example')])
  const status = readSnapshot(archivePath(), db => db.prepare('SELECT status FROM frames ORDER BY id DESC').get()?.status)
  expect(status).toEqual(expect.any(String))
  expect(status).not.toContain('secret-example')
})

it('classifies a turn from the prompt before redaction without storing it', async () => {
  const text = 'secret: error in prod'
  writeFileSync(file(), jsonl({ ...prompt('a'), message: { role: 'user', content: text } }, reply('a')))
  await buildArchive()
  const expected = await parseAllSessions(undefined, 'claude')
  expect(expected[0]!.sessions[0]!.turns[0]!.category).toBe('debugging')
  const result = await withArchiveRead(() => parseAllSessions(undefined, 'claude'))
  if ('reason' in result) throw new Error(result.reason)
  const turn = result.value[0]!.sessions[0]!.turns[0]!
  expect(turn.category).toBe('debugging')
  expect(turn.userMessage).not.toContain('error')
})

it('counts a retry from a command as it read before redaction without storing the command', async () => {
  // Redacted, the key swallows the `rm`, and the command would read as a lookup instead of a check of the edit.
  const command = 'grep -----BEGIN PRIVATE KEY----- k.pem; rm k.pem; grep -----END PRIVATE KEY----- x'
  const edit = (id: string) => ({ type: 'tool_use', id, name: 'Edit', input: { file_path: '/notes.md' } })
  writeFileSync(file(), jsonl(prompt('a'), reply('a', 10, undefined, [edit('e1')]),
    reply('b', 10, undefined, [{ type: 'tool_use', id: 'bash', name: 'Bash', input: { command } }]), reply('c', 10, undefined, [edit('e2')])))
  await buildArchive()
  const expected = await parseAllSessions(undefined, 'claude')
  expect(expected[0]!.sessions[0]!.turns[0]!.retries).toBe(1)
  const result = await withArchiveRead(() => parseAllSessions(undefined, 'claude'))
  if ('reason' in result) throw new Error(result.reason)
  const turn = result.value[0]!.sessions[0]!.turns[0]!
  expect(turn.retries).toBe(1)
  expect(JSON.stringify(turn)).not.toContain('PRIVATE KEY')
})

it('answers bash commands with redacted secrets and long trimmed command output like a full parse', async () => {
  const now = new Date().toISOString()
  const secret = 'sk-ant-api03-' + 'x'.repeat(90)
  const command = `curl -H "Authorization: Bearer ${secret}" https://example.com && git commit -m demo`
  const stdout = 'line\n'.repeat(5000) + '[main 1a2b3c4d] demo\n' + 'cafe123 ' + 'end\n'.repeat(5000)
  const call = { type: 'tool_use', id: 'bash', name: 'Bash', input: { command } }
  writeFileSync(file(), jsonl(
    prompt('a', now), reply('a', 10, now, [call]),
    { ...prompt('b', now), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'bash', content: stdout }] },
      toolUseResult: { stdout, stderr: '', interrupted: false } },
    reply('b', 12, now),
  ))
  await buildArchive()
  const result = await readArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  const { fingerprint, ...actual } = result.files.get(file())!
  const expected = await parseClaudeFileFull(file(), new Set())
  expect(expected.turns[0]!.calls[0]!.bashCommands).toContain('git')
  expect(expected.turns[0]!.calls[0]!.toolSequence![0]![0]).toMatchObject({ commits: ['1a2b3c4d'] })
  expect(actual).toEqual(JSON.parse(JSON.stringify(expected).replace(secret, '[redacted:bearer]')))
  const status = readSnapshot(archivePath(), db => db.prepare('SELECT status, compression FROM frames').all())
  for (const { status: data, compression } of status) {
    const text = typeof data === 'string' ? data : decompress(data as Uint8Array, compression as 'zstd' | 'gzip').toString()
    expect(text).not.toContain('x'.repeat(90))
  }
})

it('answers a large subagent reply priced on its logged output estimate', async () => {
  const now = new Date().toISOString()
  const placeholder = reply('a', 1, now, [
    { type: 'thinking', thinking: 'plan '.repeat(4000), signature: 'c2ln'.repeat(5000) },
    { type: 'text', text: 'done '.repeat(4000) },
    { type: 'tool_use', id: 'write', name: 'Write', input: { file_path: '/demo.md', content: 'résumé '.repeat(2000) } },
  ])
  writeFileSync(file(), jsonl(
    { ...prompt('a', now), isSidechain: true },
    { ...placeholder, isSidechain: true, version: '2.1.0', message: { ...placeholder.message, stop_reason: null } },
  ))
  await buildArchive()
  const result = await readArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  const { fingerprint, ...actual } = result.files.get(file())!
  expect(actual).toEqual(await parseClaudeFileFull(file(), new Set()))
})

it('answers a current-day tail that holds records without a timestamp', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 8, now)))
  await buildArchive()
  appendFileSync(file(), jsonl({ type: 'data-flow-records', records: [{ kind: 'example' }] }, prompt('b', now), reply('b', 9, now)))
  const result = await readArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  const { fingerprint, ...actual } = result.files.get(file())!
  expect(actual).toEqual(await parseClaudeFileFull(file(), new Set()))
  appendFileSync(file(), jsonl({ ...reply('c', 5), timestamp: undefined }))
  expect(await readArchiveStatus([file()])).toEqual({ reason: 'undated-tail' })
})

it('completes a build while a live session appends and answers its tail', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl(prompt('a', now), reply('a', 8, now)))
  let grown = false
  const adapter = { ...defaultAdapter, createTranslator(path: string, state?: string | null) {
    if (!grown) appendFileSync(path, jsonl(prompt('b', now), reply('b', 9, now)))
    grown = true
    return defaultAdapter.createTranslator(path, state)
  } }
  expect(await buildArchive(Infinity, adapter)).toMatchObject({ complete: true })
  const result = await readArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  const { fingerprint, ...actual } = result.files.get(file())!
  expect(actual).toEqual(await parseClaudeFileFull(file(), new Set()))
})

it('answers an earlier-day tail and a half-written last line, and rejects replacements, stale derivations and a moving prior day', async () => {
  const path = file()
  expect(await readArchiveStatus([path])).toEqual({ reason: 'archive-missing' })
  writeFileSync(path, jsonl(prompt('a'), reply('a')))
  await buildArchive()
  appendFileSync(path, jsonl(reply('b', 5, '2000-01-01T00:00:00Z')))
  expect(await readArchiveStatus([path])).toHaveProperty('version')
  await buildArchive()
  appendFileSync(path, '{')
  // A last line still being written answers from the whole lines before it.
  expect(await readArchiveStatus([path])).toHaveProperty('version')
  await buildArchive()
  expect(await readArchiveStatus([path])).toEqual({ reason: 'archive-incomplete' })
  renameSync(path, path + '.old')
  writeFileSync(path, jsonl(reply('new')))
  await buildArchive()
  renameSync(path, path + '.new')
  writeFileSync(path, jsonl(reply('replacement')))
  expect(await readArchiveStatus([path])).toEqual({ reason: 'source-changed' })
  alter("UPDATE state SET derivation_key='stale'")
  expect(await readArchiveStatus([path])).toEqual({ reason: 'stale-derivation' })
  alter("UPDATE state SET step_started_at='2000-01-01T00:00:00Z'")
  expect(await readArchiveStatus([path])).toEqual({ reason: 'moving-day' })
})

it('reimports old filtered frames when upgrading a v7 archive', async () => {
  writeFileSync(file(), jsonl(prompt('a'), reply('a')))
  await buildArchive()
  alter('ALTER TABLE frames DROP COLUMN status; UPDATE frames SET filter_version=5; PRAGMA user_version=7')
  expect(await readArchiveStatus([file()])).toEqual({ reason: 'archive-unavailable' })
  expect((await buildArchive()).sourcesReread).toBe(1)
  expect(await readArchiveStatus([file()])).toHaveProperty('version')
})

it('answers a current-day log as the old way parses it while its last line is half written, and once it is whole', async () => {
  const now = new Date().toISOString()
  const tail = jsonl(reply('a', 10, now))
  writeFileSync(file(), jsonl(prompt('a', now)) + tail.slice(0, 20))
  await buildArchive()
  const parsed = async () => {
    const result = await readArchiveStatus([file()])
    if ('reason' in result) throw new Error(result.reason)
    const { fingerprint, ...actual } = result.files.get(file())!
    return actual
  }
  expect(await parsed()).toEqual(await parseClaudeFileFull(file(), new Set()))
  // Whole lines after the stored ones and a half-written last line.
  appendFileSync(file(), tail.slice(20) + jsonl(prompt('b', now)) + tail.slice(0, 20))
  expect(await parsed()).toEqual(await parseClaudeFileFull(file(), new Set()))
  appendFileSync(file(), tail.slice(20))
  expect(await parsed()).toEqual(await parseClaudeFileFull(file(), new Set()))
})

it('reprices a bundled-price archive with a locally cached price list that changed a price', async () => {
  writeFileSync(file(), jsonl(prompt('a'), reply('a')))
  await buildArchive()
  const path = join(process.env.CODEBURN_CACHE_DIR!, 'litellm-pricing.json')
  // The same prices fetched again leave the archive answering.
  writeFileSync(path, JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: {} }))
  await loadPricing()
  expect(getPricingGenerationKey()).not.toBe(getPricingGenerationKey('bundled'))
  const same = await openArchiveStatus([file()])
  if ('reason' in same) throw new Error(same.reason)
  same.close()
  writeFileSync(path, JSON.stringify({
    version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: { 'claude-sonnet-4-5': { inputCostPerToken: 6e-6, outputCostPerToken: 3e-5,
      cacheWriteCostPerToken: 7.5e-6, cacheReadCostPerToken: 6e-7, webSearchCostPerRequest: 0.01, fastMultiplier: 1, cacheWriteCostIsExplicit: true } },
  }))
  try {
    await loadPricing()
    expect(getPricingContentKey()).not.toBe(getPricingContentKey('bundled'))
    expect(await readArchiveStatus([file()])).toHaveProperty('version')
    expect(await openArchiveStatus([file()])).toEqual({ reason: 'stale-derivation' })
    expect((await buildArchive()).bytesRead).toBe(0)
    const result = await openArchiveStatus([file()])
    if ('reason' in result) throw new Error(result.reason)
    result.close()
  } finally {
    rmSync(path)
    await loadPricing()
  }
})

it('retains shared tool inventory and declines a discarded record that could set the project', async () => {
  const names = Array.from({ length: 300 }, (_, i) => 'mcp__tools__fetch_' + i)
  const dump = { type: 'api-request', cwd: '/synthetic' }
  writeFileSync(file(), jsonl({ ...prompt('a'), cwd: '/synthetic' }, dump,
    { type: 'attachment', attachment: { type: 'deferred_tools_delta', addedNames: names } }, reply('a')))
  await buildArchive()
  const result = await readArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  expect(result.files.get(file())?.mcpInventory).toEqual(names.sort())
  writeFileSync(file(), jsonl(dump, reply('a')))
  await buildArchive()
  expect(await readArchiveStatus([file()])).toEqual({ reason: 'source-without-status' })
})

it('backfills v8 status facts from archived inputs without reopening logs', async () => {
  writeFileSync(file(), jsonl(prompt('first'), reply('first')))
  await buildArchive()
  alter('DROP TABLE status_sources; DROP TABLE status_days; DROP TABLE status_turns; PRAGMA user_version=8')
  expect(await readArchiveStatus([file()])).toEqual({ reason: 'archive-unavailable' })
  expect(await buildArchive()).toMatchObject({
    filesRead: 0, bytesRead: 0, rowsWritten: { status_sources: 1, status_turns: 1 },
  })
  const result = await openArchiveStatus([file()])
  if ('reason' in result) throw new Error(result.reason)
  try {
    expect(result.days()).toMatchObject([{ calls: 1, outputTokens: 80 }])
  } finally { result.close() }
})

it('answers today from a new prompt without decoding historical turns, day facts or frame inputs', async () => {
  const end = new Date()
  const now = end.toISOString()
  const old = new Date(end.getTime() - 3 * 86400_000).toISOString()
  const older = new Date(end.getTime() - 9 * 86400_000).toISOString()
  const start = new Date(end)
  start.setHours(0, 0, 0, 0)
  writeFileSync(file(), jsonl(prompt('a', older), reply('a', 8, older), prompt('b', old), reply('b', 9, old)))
  await buildArchive()
  alter("UPDATE status_turns SET data='unreadable'; UPDATE status_days SET facts='unreadable'; UPDATE frames SET status=NULL")
  appendFileSync(file(), jsonl(prompt('c', now), reply('c', 35, now)))
  const today = { start, end }
  const expected = await parseAllSessions(today, 'claude')
  const result = await withArchiveRead(async () => ({
    projects: await parseAllSessions(today, 'claude'), days: currentArchiveDays(today),
  }))
  if ('reason' in result) throw new Error(result.reason)
  expect(result.value.projects).toEqual(expected)
  expect(result.value.days).toMatchObject([{ sessions: 1, calls: 1, outputTokens: 35 }])
})

it('keeps the live session byte window exact when an append displaces earlier identity and usage', async () => {
  const now = new Date().toISOString()
  writeFileSync(file(), jsonl({ ...prompt('a', now), cwd: process.env.HOME, gitBranch: 'feature' }, reply('a', 8, now)))
  await buildArchive()
  for (const suffix of ['', jsonl(reply('b', 42, now)), jsonl({ ...prompt('c', now), padding: 'é'.repeat(TAIL_BYTES / 2) })]) {
    if (suffix) appendFileSync(file(), suffix)
    const result = await openArchiveStatus([file()])
    if ('reason' in result) throw new Error(result.reason)
    try {
      const live = result.live.transcripts.get(file())
      expect(live).toBeDefined()
      expect(await scanTranscript(file(), live)).toEqual(await scanTranscript(file()))
    } finally { result.close() }
  }
})

it('carries branch, project and pull request context into a date slice and its tail', async () => {
  const end = new Date()
  const start = new Date(end)
  start.setHours(0, 0, 0, 0)
  const now = end.toISOString()
  const old = new Date(start.getTime() - 10_000).toISOString()
  const prUrl = 'https://github.com/example/demo/pull/42'
  const first = join(process.env.HOME!, 'first')
  const second = join(process.env.HOME!, 'second')
  writeFileSync(file(), jsonl(
    { ...prompt('a', old), cwd: first, gitBranch: 'feature' },
    { ...reply('a', 8, old), cwd: second }, { type: 'pr-link', prUrl },
    prompt('b', now), reply('b', 9, now),
  ))
  await buildArchive()
  appendFileSync(file(), jsonl(prompt('c', now), reply('c', 35, now)))
  const expected = await parseAllSessions({ start, end }, 'claude')
  const result = await withArchiveRead(() => parseAllSessions({ start, end }, 'claude'))
  if ('reason' in result) throw new Error(result.reason)
  expect(result.value).toEqual(expected)
  expect(result.value[0]?.sessions[0]).toMatchObject({
    apiCalls: 2, prRefsAtRangeStart: [prUrl], turns: [{ gitBranch: 'feature' }, { gitBranch: 'feature' }],
  })
})

it('declines a resumed source when its earlier owner is no longer present', async () => {
  const content = jsonl(prompt('first'), reply('first'))
  writeFileSync(file('a'), content)
  writeFileSync(file('b'), content)
  await buildArchive()
  const owner = readSnapshot(archivePath(), db =>
    db.prepare('SELECT path FROM sources JOIN calls ON sources.id=calls.source_id WHERE counted=1').get()!.path)
  const survivor = owner === file('a') ? file('b') : file('a')
  expect(await readArchiveStatus([survivor])).toEqual({ reason: 'resumed-owner' })
})

it('declines a corrupt lazy query without swallowing renderer failures', async () => {
  writeFileSync(file(), jsonl(prompt('first'), reply('first')))
  await buildArchive()
  alter("UPDATE status_turns SET data='unreadable'; UPDATE status_days SET facts='unreadable'")
  expect(await withArchiveRead(async () => currentArchiveDays())).toEqual({ reason: 'archive-unavailable' })
  expect(await withArchiveRead(() => parseAllSessions(undefined, 'claude'))).toEqual({ reason: 'archive-unavailable' })
  await expect(withArchiveRead(async () => { throw new Error('renderer') })).rejects.toThrow('renderer')
})
