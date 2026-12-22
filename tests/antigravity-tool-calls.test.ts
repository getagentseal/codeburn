import { execFileSync } from 'node:child_process'
import { mkdirSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join, posix, win32 } from 'path'
import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { gitInvocations, gitInvocationsIn, gitSubcommand, type GitInvocation } from '../src/bash-utils.js'
import { clearSessionCache, parseAllSessions, sessionMemoPublicationCount, setParseReuseValidator } from '../src/parser.js'
import { antigravityCacheFileName, antigravityFileUriPath, clearAntigravityCacheStates, antigravityLineageForSource, antigravitySideData, createAntigravityProvider, flushAntigravityCache } from '../src/providers/antigravity.js'
import type { ParsedProviderCall } from '../src/providers/types.js'
import { isSqliteAvailable } from '../src/sqlite.js'
import { BASH_COMMAND_CAP, FILE_PATH_CAP } from '../src/types.js'
import { classifyRootReuse } from '../src/serve.js'
import { computeYield } from '../src/yield.js'

const requireForTest = createRequire(import.meta.url)
type TestDb = { exec(sql: string): void; prepare(sql: string): { run(...params: unknown[]): void }; close(): void }

const varint = (n: number): number[] => {
  const out: number[] = []
  let v = n
  while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128) }
  out.push(v)
  return out
}
const tag = (field: number, wire: number) => varint(field * 8 + wire)
const lenField = (field: number, bytes: number[]) => [...tag(field, 2), ...varint(bytes.length), ...bytes]
const strField = (field: number, str: string) => lenField(field, Array.from(Buffer.from(str, 'utf-8')))
const intField = (field: number, n: number) => [...tag(field, 0), ...(n < 0 ? [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01] : varint(n))]
// The URI the tool writes for a POSIX folder, whatever system runs the test.
const fileUri = (path: string) => `file://${encodeURI(path)}`

type Step = {
  idx: number
  /** steps.step_type; 0 when absent. */
  type?: number
  status?: number
  tool?: string
  args?: Record<string, unknown> | string
  output?: string
  exit?: number
  timedOut?: boolean
  /** Write the older typed run_command payload instead of the generic one. */
  typed?: { stdout?: string; full?: string }
  /** Write the generic step with its result wrapping a typed step (an Any of type Step). */
  wrapped?: boolean
  /** Lines added and removed, as the FileEdit result's diff stats. */
  diff?: [number, number]
  at?: number
  metadata?: Buffer | null
  payload?: Buffer | null
}

function stepMetadata(step: Step): Buffer | null {
  if (step.metadata !== undefined) return step.metadata
  const args = typeof step.args === 'string' ? step.args : JSON.stringify(step.args ?? {})
  const bytes = [
    ...(step.at ? lenField(1, intField(1, step.at)) : []),
    ...(step.tool ? lenField(4, [...strField(1, `call-${step.idx}`), ...strField(2, step.tool), ...strField(3, args)]) : []),
  ]
  return bytes.length ? Buffer.from(bytes) : null
}

function stepPayload(step: Step): Buffer | null {
  if (step.payload !== undefined) return step.payload
  const flags = [...(step.exit !== undefined ? intField(1, step.exit) : []), ...(step.timedOut ? intField(2, 1) : [])]
  if (step.typed) {
    return Buffer.from(lenField(28, [
      ...(step.typed.stdout !== undefined ? strField(4, step.typed.stdout) : []),
      ...(step.typed.full !== undefined ? lenField(21, strField(1, step.typed.full)) : []),
      ...(step.exit !== undefined ? intField(6, step.exit) : []),
      ...(step.timedOut ? intField(37, 1) : []),
    ]))
  }
  if (step.diff) {
    const stats = lenField(4, [...intField(1, step.diff[0]), ...intField(2, step.diff[1])])
    return Buffer.from(lenField(140, lenField(2, lenField(6, [...strField(1, 'type.googleapis.com/exa.cortex.core.tools.FileEdit'), ...lenField(2, stats)]))))
  }
  if (step.wrapped) {
    const run = lenField(28, [...(step.exit !== undefined ? intField(6, step.exit) : []), ...(step.timedOut ? intField(37, 1) : [])])
    return Buffer.from(lenField(140, lenField(2, lenField(6, [...strField(1, 'type.googleapis.com/gemini_coder.Step'), ...lenField(2, run)]))))
  }
  if (step.output === undefined && flags.length === 0) return null
  const runCommand = flags.length ? lenField(6, [...strField(1, 'type.googleapis.com/exa.cortex.core.tools.RunCommand'), ...lenField(2, flags)]) : []
  return Buffer.from(lenField(140, lenField(2, [...(step.output !== undefined ? strField(1, step.output) : []), ...runCommand])))
}

function metadataBlob(opts: { folder?: string; gitRoot?: string; branch?: string; uris?: string[]; parent?: string; spec?: { fork?: boolean }; battle?: boolean }): Buffer {
  const workspace = [
    ...(opts.folder ? strField(1, fileUri(opts.folder)) : []),
    ...(opts.gitRoot ? strField(2, fileUri(opts.gitRoot)) : []),
    ...(opts.branch ? strField(4, opts.branch) : []),
  ]
  return Buffer.from([
    ...(workspace.length ? lenField(1, workspace) : []),
    ...(opts.parent ? strField(5, opts.parent) : []),
    ...(opts.parent ? strField(6, opts.parent) : []),
    ...(opts.uris ?? []).flatMap(uri => strField(7, fileUri(uri))),
    ...(opts.spec ? lenField(8, [...strField(1, 'researcher'), ...(opts.spec.fork ? intField(11, 1) : [])]) : []),
    ...(opts.battle ? intField(16, 1) : []),
  ])
}

let fixtureHex = ''

/** The fixture's one generation, pointing at `indices`, with response id `fixture-response-<n>`. */
function genRow(indices: number[], n: number): Buffer {
  const rest = Buffer.from(fixtureHex, 'hex').subarray(4)
  const packed = indices.flatMap(i => varint(i))
  const data = Buffer.concat([Buffer.from([...tag(2, 2), ...varint(packed.length), ...packed]), rest])
  data[data.indexOf(Buffer.from('fixture-response-1')) + 'fixture-response-'.length] = String(n).charCodeAt(0)
  return data
}

type DbOptions = {
  folder?: string; metadata?: Buffer; gens: number[][]; steps?: Step[]; oldSchema?: boolean; firstResponse?: number
  /** Execution id (#4) of each generation in `gens`. */
  execs?: string[]
  /** gen_metadata rows written as given, after `gens`. */
  rawGens?: Buffer[]
  /** executor_metadata rows: execution id (#9, left out when empty), last step (#3), termination reason (#1). */
  runs?: Array<[string, number, number]>
}

function writeDb(dbPath: string, opts: DbOptions): void {
  const { DatabaseSync: Database } = requireForTest('node:sqlite')
  const db = new Database(dbPath) as TestDb
  try {
    db.exec('CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))')
    db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))')
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)')
      .run('main', opts.metadata ?? Buffer.from(opts.folder ? fileUri(opts.folder) : 'no folder'))
    const exec = (i: number) => (opts.execs?.[i] ? Buffer.from(strField(4, opts.execs[i]!)) : Buffer.alloc(0))
    ;[...opts.gens.map((indices, i) => Buffer.concat([exec(i), genRow(indices, (opts.firstResponse ?? 1) + i)])), ...(opts.rawGens ?? [])].forEach((data, i) => {
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(i, data, data.length)
    })
    if (opts.runs) {
      db.exec('CREATE TABLE executor_metadata (idx integer, data blob, PRIMARY KEY (idx))')
      opts.runs.forEach(([id, last, reason], i) => db.prepare('INSERT INTO executor_metadata (idx, data) VALUES (?, ?)').run(i, Buffer.from([...intField(1, reason), ...intField(3, last), ...(id ? strField(9, id) : [])])))
    }
    if (!opts.steps) return
    if (opts.oldSchema) {
      db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, metadata blob)')
      for (const step of opts.steps) db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(step.idx, 0, stepMetadata(step))
      return
    }
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, metadata blob, step_payload blob, error_details blob)')
    for (const step of opts.steps) {
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
        .run(step.idx, step.type ?? 0, step.status ?? 3, stepMetadata(step), stepPayload(step))
    }
  } finally {
    db.close()
  }
}

function writeStore(path: string, columns: string[], rows: unknown[][]): void {
  const { DatabaseSync: Database } = requireForTest('node:sqlite')
  const db = new Database(path) as TestDb
  try {
    db.exec(`CREATE TABLE conversation_summaries (${columns.join(', ')})`)
    for (const row of rows) db.prepare(`INSERT INTO conversation_summaries VALUES (${row.map(() => '?').join(', ')})`).run(...row)
  } finally {
    db.close()
  }
}

function writeSummaries(path: string, rows: Array<{ id: string; parent?: string; battle?: string; title?: string; raw?: Buffer }>): void {
  const { DatabaseSync: Database } = requireForTest('node:sqlite')
  const db = new Database(path) as TestDb
  try {
    db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text, title text NOT NULL DEFAULT "", parent_conversation_id text NOT NULL DEFAULT "", battle_id text NOT NULL DEFAULT "", raw_summary blob, PRIMARY KEY (conversation_id))')
    for (const row of rows) {
      db.prepare('INSERT OR REPLACE INTO conversation_summaries (conversation_id, title, parent_conversation_id, battle_id, raw_summary) VALUES (?, ?, ?, ?, ?)')
        .run(row.id, row.title ?? '', row.parent ?? '', row.battle ?? '', row.raw ?? null)
    }
  } finally {
    db.close()
  }
}

let home: string
let saved: Record<string, string | undefined>

beforeEach(async () => {
  fixtureHex = (JSON.parse(await readFile(new URL('./fixtures/antigravity-cli-current/gen-metadata.json', import.meta.url), 'utf-8')) as { rows: Array<{ hex: string }> }).rows[0]!.hex
  home = await mkdtemp(join(tmpdir(), 'codeburn-antigravity-tools-'))
  saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'], CODEBURN_CACHE_DIR: process.env['CODEBURN_CACHE_DIR'] }
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['CODEBURN_CACHE_DIR'] = join(home, 'cache')
})

afterEach(async () => {
  clearSessionCache()
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(home, { recursive: true, force: true })
})

let dbCount = 0
async function makeDb(opts: DbOptions, app = 'antigravity-cli', name = `conversation-${++dbCount}`): Promise<string> {
  const dir = join(home, '.gemini', app, 'conversations')
  await mkdir(dir, { recursive: true })
  const dbPath = join(dir, `${name}.db`)
  writeDb(dbPath, opts)
  return dbPath
}

async function parseDb(opts: DbOptions, app = 'antigravity-cli'): Promise<ParsedProviderCall[]> {
  const dbPath = await makeDb(opts, app)
  const parser = createAntigravityProvider().createSessionParser({ path: dbPath, project: app, provider: 'antigravity' }, new Set())
  const calls: ParsedProviderCall[] = []
  for await (const call of parser.parse()) calls.push(call)
  return calls
}

const shell = (idx: number, CommandLine: string, extra: Partial<Step> & { Cwd?: string } = {}): Step => {
  const { Cwd, ...rest } = extra
  return { idx, tool: 'run_command', args: { CommandLine, ...(Cwd ? { Cwd } : {}) }, ...rest }
}

const accounting = (call: ParsedProviderCall) => ({
  model: call.model, inputTokens: call.inputTokens, outputTokens: call.outputTokens, reasoningTokens: call.reasoningTokens,
  cacheCreationInputTokens: call.cacheCreationInputTokens, cacheReadInputTokens: call.cacheReadInputTokens,
  costUSD: call.costUSD, responseId: call.deduplicationKey.split(':').pop(),
})

const optionShapes: Array<[string, { name: string; dirs: string[] }]> = [
  ['git -c http.extraheader="AUTHORIZATION: bearer TOKEN123" commit -m "feat: x"', { name: 'commit', dirs: [] }],
  ['git -c "a.b=c d" -C /r commit -m "feat: fully quoted"', { name: 'commit', dirs: ['/r'] }],
  ["git -c 'a.b=c d' commit -m \"feat: single quoted\"", { name: 'commit', dirs: [] }],
  ['git -c a.b=c=d commit -m "feat: equals"', { name: 'commit', dirs: [] }],
  ['git -c alias.ci="commit -v" -C /r status', { name: 'status', dirs: ['/r'] }],
]

describe('gitSubcommand', () => {
  it('passes over -c values however they are quoted', () => {
    for (const [command, expected] of optionShapes) {
      expect(gitSubcommand(command.slice('git'.length)), command).toMatchObject(expected)
    }
  })
})

describe('git calls of a stored command and its working directory', () => {
  const call = (dir: string | null, name: string, commit?: { subject: string | null; last: boolean; amend?: boolean }): GitInvocation => ({
    dir, folderUnknown: false, name, isCommit: !!commit, subject: commit?.subject ?? null, last: commit?.last ?? false, amend: commit?.amend ?? false,
  })
  const rows: Array<[string, string | undefined, GitInvocation[]]> = [
    ['git status', '/work/repo', [call('/work/repo', 'status')]],
    ['git -C /abs log', '/work/repo', [call('/abs', 'log')]],
    ['cd ../other && git status', '/work/repo', [call('/work/other', 'status')]],
    ['git -C sub status && git -C ../up log', '/work/repo', [call('/work/repo/sub', 'status'), call('/work/up', 'log')]],
    ['git add -A && git commit -m "feat: chained" && npm test', '/work/repo', [call('/work/repo', 'add'), call('/work/repo', 'commit', { subject: 'feat: chained', last: false })]],
    ['git commit -m "feat: quoted \\"inner\\" \\$HOME"', '/work/repo', [call('/work/repo', 'commit', { subject: 'feat: quoted "inner" $HOME', last: true })]],
    ["git commit -m \"$(cat <<'EOF'\nfeat: heredoc subject\n\nbody with \"quotes\"\nEOF\n)\"", '/work/repo', [call('/work/repo', 'commit', { subject: 'feat: heredoc subject', last: true })]],
    ['git commit --amend --no-edit', '/work/repo', [call('/work/repo', 'commit', { subject: null, last: true, amend: true })]],
    ["cd '/r/with space' && git commit -m 'feat: single quoted'", '/work/repo', [call('/r/with space', 'commit', { subject: 'feat: single quoted', last: true })]],
    ['git --git-dir=/r/.git commit -m "feat: elsewhere"', '/work/repo', [{ ...call(null, 'commit', { subject: 'feat: elsewhere', last: true }), folderUnknown: true }]],
    ['GH_TOKEN=s3cret git -c credential.helper=s3cret commit -q -m "feat: flags" && curl --api-key=s3cret x', '/work/repo', [call('/work/repo', 'commit', { subject: 'feat: flags', last: false })]],
    ['cd /r && git commit -m "feat: no step folder"', undefined, [call(join('/r', '.'), 'commit', { subject: 'feat: no step folder', last: true })]],
    ['git commit -m "feat: own folder"', undefined, [call(null, 'commit', { subject: 'feat: own folder', last: true })]],
    ['npm test', '/work/repo', []],
  ]

  // Each row's calls are what yield read from the git-only reduced form Antigravity commands were once stored as.
  it('reads the same folder, subcommand, message and amend flag from the full command as from its reduced form', () => {
    for (const [command, cwd, expected] of rows) expect(gitInvocationsIn(command, cwd), command).toEqual(expected)
  })

  it('resolves folders as POSIX paths under a POSIX working directory on every system, and the host\'s way without one', () => {
    expect(gitInvocationsIn('cd ../other && git status && git -C /abs log', '/work/repo').map(g => g.dir)).toEqual(['/work/other', '/abs'])
    expect(gitInvocationsIn('git -C /r status').map(g => g.dir)).toEqual([join('/r', '.')])
  })

  it('resolves a Windows command\'s folders with Windows paths when asked to', () => {
    const dirs = (command: string, paths: typeof posix) => gitInvocations(command, paths).map(g => g.dir)
    expect(dirs('cd C:\\work\\repo && git -C ..\\other status && git -C "D:\\x y" log', win32)).toEqual(['C:\\work\\other', 'D:\\x y'])
    expect(dirs('cd /work/repo && git -C ../other status', posix)).toEqual(['/work/other'])
    expect(dirs('cd C:\\work\\repo && git status', posix)).toEqual([])
  })
})

describe('Antigravity tool calls', () => {
  it('reads every edit, write, read and shell tool into the shared tool call shape', async () => {
    if (!isSqliteAvailable()) return
    const [call] = await parseDb({ gens: [[1, 2, 3, 4, 5, 6, 7, 8, 9]], steps: [
      { idx: 1, tool: 'edit_file', args: { Path: '/repo/a.ts', Target: 'x', Replacement: 'y' } },
      { idx: 2, tool: 'replace_file_content', args: { TargetFile: '/repo/b.ts' } },
      { idx: 3, tool: 'multi_replace_file_content', args: { TargetFile: '/repo/c.ts' } },
      { idx: 4, tool: 'sed_file', args: { target_file: '/repo/d.ts', expressions: ['s/a/b/'] } },
      { idx: 5, tool: 'write_file', args: { Path: '/repo/e.ts', Content: 'body' } },
      { idx: 6, tool: 'write_to_file', args: { TargetFile: '/repo/f.ts', CodeContent: 'body' } },
      { idx: 7, tool: 'read_file', args: { Path: '/repo/README.md' } },
      { idx: 8, tool: 'view_file', args: { AbsolutePath: '/repo/g.ts' } },
      shell(9, 'npm test && git -C /repo status', { output: 'ok', Cwd: '/repo' }),
    ] })
    expect(call!.toolSequence).toEqual([
      [{ tool: 'Edit', file: '/repo/a.ts' }],
      [{ tool: 'Edit', file: '/repo/b.ts' }],
      [{ tool: 'Edit', file: '/repo/c.ts' }],
      [{ tool: 'Edit', file: '/repo/d.ts' }],
      [{ tool: 'Write', file: '/repo/e.ts' }],
      [{ tool: 'Write', file: '/repo/f.ts' }],
      [{ tool: 'Read', file: '/repo/README.md' }],
      [{ tool: 'Read', file: '/repo/g.ts' }],
      [{ tool: 'Bash', command: 'npm test && git -C /repo status', cwd: '/repo' }],
    ])
    expect(call!.tools).toEqual(['Edit', 'Edit', 'Edit', 'Edit', 'Write', 'Write', 'Read', 'Read', 'Bash'])
    expect(call!.bashCommands).toEqual(['npm', 'git'])
    expect(call!.toolErrors).toBeUndefined()
    expect(call!.interrupted).toBeUndefined()
  })

  it('stores each command line as recorded, with the working directory it ran in, as a Claude Code command is stored', async () => {
    if (!isSqliteAvailable()) return
    const [call] = await parseDb({ gens: [[1, 2, 3]], steps: [
      shell(1, 'GH_TOKEN=secret123 git -c credential.helper=secret123 commit -q -m "feat: widget" && curl --api-key=secret123 x', { Cwd: '/work/repo' }),
      shell(2, 'cd ../other && git status', { Cwd: '/work/repo' }),
      shell(3, 'curl --api-key=secret123 https://example.com'),
    ] })
    expect(call!.toolSequence).toEqual([
      [{ tool: 'Bash', command: 'GH_TOKEN=secret123 git -c credential.helper=secret123 commit -q -m "feat: widget" && curl --api-key=secret123 x', cwd: '/work/repo' }],
      [{ tool: 'Bash', command: 'cd ../other && git status', cwd: '/work/repo' }],
      [{ tool: 'Bash', command: 'curl --api-key=secret123 https://example.com' }],
    ])
    expect(call!.bashCommands).toEqual(['git', 'curl', 'git', 'curl'])
  })

  it('re-reads an unchanged conversation once when v17 results hold shell commands split the old way, leaving calls, tokens and cost as they were', async () => {
    if (!isSqliteAvailable()) return
    const dbPath = await makeDb({ gens: [[1, 2]], steps: [shell(1, 'npm test\ngit status'), shell(2, 'ls')] })
    const parseOnce = async () => {
      const parser = createAntigravityProvider().createSessionParser({ path: dbPath, project: 'antigravity-cli', provider: 'antigravity' }, new Set())
      const out: ParsedProviderCall[] = []
      for await (const call of parser.parse()) out.push(call)
      await flushAntigravityCache()
      return out
    }
    const fresh = await parseOnce()
    expect(fresh.flatMap(c => c.bashCommands)).toEqual(['npm', 'git', 'ls'])

    const cacheDir = join(home, 'cache')
    const file = join(cacheDir, antigravityCacheFileName())
    const written = JSON.parse(await readFile(file, 'utf-8')) as { cascades: Record<string, { calls: ParsedProviderCall[] }> }
    for (const entry of Object.values(written.cascades)) entry.calls = entry.calls.map(c => ({ ...c, bashCommands: c.bashCommands.length ? ['npm', 'ls'] : [] }))
    await rm(file)
    await writeFile(join(cacheDir, 'antigravity-results.v17.json'), JSON.stringify({ ...written, version: 17 }))
    clearAntigravityCacheStates()
    clearSessionCache()

    const reread = await parseOnce()
    expect(reread.flatMap(c => c.bashCommands)).toEqual(['npm', 'git', 'ls'])
    expect(reread.map(({ bashCommands: _, ...rest }) => rest)).toEqual(fresh.map(({ bashCommands: _, ...rest }) => rest))
  })

  it('caps file paths and working directories like file paths, and commands like a Claude Code command', async () => {
    if (!isSqliteAvailable()) return
    const command = 'echo ' + 'c'.repeat(BASH_COMMAND_CAP) + ' && git -C /r status'
    const [call] = await parseDb({ gens: [[1, 2]], steps: [
      { idx: 1, tool: 'read_file', args: { Path: '/' + 'p'.repeat(FILE_PATH_CAP + 1000) } },
      shell(2, command, { Cwd: '/' + 'd'.repeat(FILE_PATH_CAP + 1000) }),
    ] })
    expect(call!.toolSequence![0]![0]!.file).toHaveLength(FILE_PATH_CAP)
    expect(call!.toolSequence![1]).toEqual([{ tool: 'Bash', command: command.slice(0, BASH_COMMAND_CAP), cwd: ('/' + 'd'.repeat(FILE_PATH_CAP)).slice(0, FILE_PATH_CAP) }])
  })

  it('keeps only the commit ids git reported and, for git commit, the short ids it printed', async () => {
    if (!isSqliteAvailable()) return
    const output = '[main 1a2b3c4d] feat: widget\n 1 file changed, SECRET-OUTPUT-MARKER deadbeef99\n'
    const [call] = await parseDb({ gens: [[1, 2, 3, 4]], steps: [
      shell(1, 'git commit -m "feat: widget"', { output }),
      shell(2, 'git -C /r log -1', { output, Cwd: '/r' }),
      shell(3, 'git commit -m "feat: typed"', { typed: { full: '[dev 5e6f7a8b] feat: typed\n', stdout: 'ignored' } }),
      shell(4, 'git commit -m "feat: typed stdout"', { typed: { stdout: '[dev 9c8d7e6f] feat: typed stdout\n' } }),
    ] })
    expect(call!.toolSequence).toEqual([
      [{ tool: 'Bash', command: 'git commit -m "feat: widget"', commits: ['1a2b3c4d'], printed: ['1a2b3c4d', 'deadbeef99'] }],
      [{ tool: 'Bash', command: 'git -C /r log -1', cwd: '/r', commits: ['1a2b3c4d'] }],
      [{ tool: 'Bash', command: 'git commit -m "feat: typed"', commits: ['5e6f7a8b'], printed: ['5e6f7a8b'] }],
      [{ tool: 'Bash', command: 'git commit -m "feat: typed stdout"', commits: ['9c8d7e6f'], printed: ['9c8d7e6f'] }],
    ])
    await flushAntigravityCache(undefined, join(home, 'cache'))
    const cacheFiles = await readdir(join(home, 'cache'))
    expect(cacheFiles.some(f => f.startsWith('antigravity-results'))).toBe(true)
    for (const file of cacheFiles) {
      expect(await readFile(join(home, 'cache', file), 'utf-8').catch(() => '')).not.toContain('SECRET-OUTPUT-MARKER')
    }
    expect(JSON.stringify(call)).not.toContain('SECRET-OUTPUT-MARKER')
  })

  it('reads failed and interrupted calls from step status, exit code and timeout', async () => {
    if (!isSqliteAvailable()) return
    const commit = 'git commit -m "x"'
    const cases: Array<Partial<Step>> = [
      { status: 3 }, { status: 7 }, { status: 6 }, { status: 12 }, { status: 9 },
      { exit: 0, output: 'done' }, { exit: 1 }, { exit: -1 }, { timedOut: true },
      { typed: { stdout: '' }, exit: 128 }, { typed: { stdout: '' }, timedOut: true }, { typed: { stdout: 'ok' }, exit: 0 },
      { wrapped: true, exit: 2 }, { wrapped: true, exit: -1 }, { wrapped: true, timedOut: true }, { wrapped: true, exit: 0 },
    ]
    // One generation per case; a database holds at most nine (single-digit response ids).
    const calls = [
      ...await parseDb({ gens: cases.slice(0, 6).map((_, i) => [i + 1]), steps: cases.slice(0, 6).map((c, i) => shell(i + 1, commit, c)) }),
      ...await parseDb({ gens: cases.slice(6, 12).map((_, i) => [i + 1]), steps: cases.slice(6, 12).map((c, i) => shell(i + 1, commit, c)) }),
      ...await parseDb({ gens: cases.slice(12).map((_, i) => [i + 1]), steps: cases.slice(12).map((c, i) => shell(i + 1, commit, c)) }),
    ]
    expect(calls.map(c => [c.toolErrors ?? 0, c.interrupted ?? false])).toEqual([
      [0, false], [1, false], [0, true], [0, true], [0, false],
      [0, false], [1, false], [1, false], [1, false],
      [1, false], [1, false], [0, false],
      [1, false], [1, false], [1, false], [0, false],
    ])
  })

  it('counts the lines an edit or write added and removed from its diff stats', async () => {
    if (!isSqliteAvailable()) return
    const [edited, none] = await parseDb({ gens: [[1, 2, 3, 4], [5]], steps: [
      { idx: 1, tool: 'edit_file', args: { Path: '/r/a.ts' }, diff: [3, 1] },
      { idx: 2, tool: 'write_to_file', args: { TargetFile: '/r/b.ts' }, diff: [10, 0] },
      { idx: 3, tool: 'multi_replace_file_content', args: { TargetFile: '/r/c.ts' }, diff: [0, 4] },
      { idx: 4, tool: 'edit_file', args: { Path: '/r/d.ts' } },
      { idx: 5, tool: 'view_file', args: { AbsolutePath: '/r/a.ts' } },
    ] })
    expect([edited!.locAdded, edited!.locRemoved]).toEqual([13, 5])
    expect([none!.locAdded, none!.locRemoved]).toEqual([undefined, undefined])
  })

  it('counts a failed step of any tool, not only edit, write, read and shell', async () => {
    if (!isSqliteAvailable()) return
    const [call] = await parseDb({ gens: [[1, 2, 3, 4]], steps: [
      { idx: 1, tool: 'grep_search', args: { Query: 'x' }, status: 7 },
      { idx: 2, tool: 'search_web', args: { query: 'x' }, status: 7 },
      { idx: 3, tool: 'generate_image', args: { Prompt: 'x' }, status: 7 },
      { idx: 4, tool: 'list_dir', args: { DirectoryPath: '/r' } },
    ] })
    expect(call!.toolErrors).toBe(3)
    expect(call!.toolSequence).toBeUndefined()
  })

  it('skips malformed steps without throwing and keeps the rest', async () => {
    if (!isSqliteAvailable()) return
    const [call] = await parseDb({ gens: [[1, 2, 3, 4, 5, 6, 7, 8, 9]], steps: [
      { idx: 1, tool: 'edit_file', args: '{not json' },
      { idx: 2, tool: 'edit_file', args: { File: '/repo/a.ts' } },
      { idx: 3, tool: 'run_command', args: { Cmd: 'ls' }, status: 7 },
      { idx: 4, tool: 'mystery_tool', args: { Path: '/repo/a.ts' }, status: 7 },
      shell(5, 'git commit -m x'),
      { idx: 6, metadata: Buffer.from([0xff, 0xff, 0xff]) },
      { idx: 7, metadata: null },
      shell(8, 'git -C /r status', { payload: Buffer.from([0xff, 0x01]), Cwd: '/r' }),
      { idx: 9, tool: 'read_file', args: { Path: 42 } },
    ] })
    expect(call!.toolSequence).toEqual([
      [{ tool: 'Bash', command: 'git commit -m x' }],
      [{ tool: 'Bash', command: 'git -C /r status', cwd: '/r' }],
    ])
    expect(call!.toolErrors).toBe(2)
  })

  it('reads steps tables without status or payload columns as before', async () => {
    if (!isSqliteAvailable()) return
    const [call] = await parseDb({ gens: [[1]], oldSchema: true, steps: [shell(1, 'git commit -m x')] })
    expect(call!.tools).toEqual(['Bash'])
    expect(call!.toolSequence).toEqual([[{ tool: 'Bash', command: 'git commit -m x' }]])
  })

  it('leaves cost, tokens, model and session unchanged', async () => {
    if (!isSqliteAvailable()) return
    const bare = await parseDb({ gens: [[1], [2]] })
    const withTools = await parseDb({ metadata: metadataBlob({ folder: '/work/repo', branch: 'feat/x', parent: 'p', spec: {} }), gens: [[1], [2]], steps: [
      shell(1, 'git commit -m x', { output: '[main abc1234] x', status: 7, exit: 1 }),
      { idx: 2, tool: 'edit_file', args: { Path: '/repo/a.ts' }, status: 12 },
    ] })
    expect(withTools.map(accounting)).toEqual(bare.map(accounting))
    expect(withTools).toHaveLength(2)
  })
})

describe('Antigravity conversation metadata', () => {
  it('never makes a root, a drive root, the home folder or a folder above it a project, falling back to the next folder', async () => {
    if (!isSqliteAvailable()) return
    const place = async (steps: Step[]) => (await parseDb({ metadata: metadataBlob({}), gens: [steps.map(s => s.idx)], steps }))[0]!.projectPath
    const cmds = (...cwds: string[]) => cwds.map((Cwd, i) => shell(i + 1, 'ls', { Cwd }))
    const edits = (...paths: string[]) => paths.map((Path, i): Step => ({ idx: i + 1, tool: 'edit_file', args: { Path } }))
    for (const none of [cmds('/', '/'), cmds('C:\\'), cmds('\\\\server\\share'), cmds(home), cmds(dirname(home)), edits(join(home, 'a', 'x.ts'), join(home, 'b', 'y.ts')), edits('C:\\a\\x.ts', 'C:\\b\\y.ts')]) {
      expect(await place(none), JSON.stringify(none.map(s => s.args))).toBeUndefined()
    }
    expect(await place(cmds('/', '/', home, '/work/next'))).toBe('/work/next')
    expect(await place(cmds('C:\\', 'C:\\', 'D:\\work'))).toBe('D:\\work')
    expect(await place([...cmds('/'), ...edits('/work/f/a.ts', '/work/f/b/c.ts').map(s => ({ ...s, idx: s.idx + 1 }))])).toBe('/work/f')
    expect(await place(edits(join(home, 'proj', 'a.ts'), join(home, 'proj', 'b', 'c.ts')))).toBe(join(home, 'proj'))
    expect(await place(edits('\\\\srv\\sh\\p\\a.ts', '\\\\srv\\sh\\p\\q\\b.ts'))).toBe('\\\\srv\\sh\\p')
  })

  it('places a conversation with no recorded folder by its command folders, else the files it edited or wrote, else read', async () => {
    if (!isSqliteAvailable()) return
    const own = join(home, '.gemini', 'antigravity', 'brain', 'c1', 'plan.md')
    const place = async (steps: Step[], metadata = metadataBlob({})) => (await parseDb({ metadata, gens: [steps.map(s => s.idx)], steps }))[0]!
    const byCommand = await place([shell(1, 'ls', { Cwd: '/work/a' }), shell(2, 'ls', { Cwd: '/work/b' }), shell(3, 'ls', { Cwd: '/work/a' }), { idx: 4, tool: 'edit_file', args: { Path: '/other/x.ts' } }])
    expect([byCommand.projectPath, byCommand.project, byCommand.workingDirectory]).toEqual(['/work/a', 'a', undefined])
    const byEdits = await place([
      { idx: 1, tool: 'edit_file', args: { Path: '/work/x/src/a.ts' } }, { idx: 2, tool: 'write_to_file', args: { TargetFile: '/work/x/lib/deep/b.ts' } },
      { idx: 3, tool: 'view_file', args: { AbsolutePath: '/elsewhere/r.ts' } }, { idx: 4, tool: 'write_to_file', args: { TargetFile: own } },
    ])
    expect(byEdits.projectPath).toBe('/work/x')
    const byReads = await place([{ idx: 1, tool: 'read_file', args: { Path: '/work/r/a/one.ts' } }, { idx: 2, tool: 'view_file', args: { AbsolutePath: '/work/r/b/two.ts' } }])
    expect(byReads.projectPath).toBe('/work/r')
    const windows = await place([{ idx: 1, tool: 'edit_file', args: { Path: 'C:\\w\\x\\a.ts' } }, { idx: 2, tool: 'edit_file', args: { Path: 'C:\\w\\x\\y\\b.ts' } }])
    expect(windows.projectPath).toBe('C:\\w\\x')
    const recorded = await place([shell(1, 'ls', { Cwd: '/work/a' })], metadataBlob({ folder: '/work/recorded' }))
    expect(recorded.projectPath).toBe('/work/recorded')
    for (const steps of [[{ idx: 1, tool: 'write_to_file', args: { TargetFile: own } }], [{ idx: 1, tool: 'edit_file', args: { Path: 'relative/a.ts' } }], [{ idx: 1, tool: 'edit_file', args: { Path: '/a.ts' } }, { idx: 2, tool: 'edit_file', args: { Path: '/b/c.ts' } }]] as Step[][]) {
      const none = await place(steps)
      expect([none.projectPath, none.project], JSON.stringify(steps)).toEqual([undefined, 'antigravity-cli'])
    }
  })

  it('reads the folder and branch from the workspace, then the git root, then the URI list, then any file URI', async () => {
    if (!isSqliteAvailable()) return
    const [byFolder] = await parseDb({ metadata: metadataBlob({ folder: '/work/app', gitRoot: '/work', branch: 'feat/login', uris: ['/elsewhere'] }), gens: [[]] })
    expect([byFolder!.projectPath, byFolder!.gitBranch]).toEqual(['/work/app', 'feat/login'])
    const [byRoot] = await parseDb({ metadata: metadataBlob({ gitRoot: '/work', branch: 'main' }), gens: [[]] })
    expect([byRoot!.projectPath, byRoot!.gitBranch]).toEqual(['/work', 'main'])
    const [byList] = await parseDb({ metadata: metadataBlob({ uris: ['/listed'] }), gens: [[]] })
    expect([byList!.projectPath, byList!.gitBranch]).toEqual(['/listed', undefined])
    const [byText] = await parseDb({ folder: '/plain/text', gens: [[]] })
    expect([byText!.projectPath, byText!.gitBranch]).toEqual(['/plain/text', undefined])
  })

  it('reads a file URI in the form of the system it is read on, keeping a drive and never adding one', async () => {
    const cases: Array<[string, string | undefined, string | undefined]> = [
      ['file:///c:/work/app', 'c:\\work\\app', '/c:/work/app'],
      ['file:///c%3A/work/app', 'c:\\work\\app', '/c:/work/app'],
      ['file:///work/app', '/work/app', '/work/app'],
      ['file:///work/my%20app', '/work/my app', '/work/my app'],
      ['file://server/share/app', '\\\\server\\share\\app', undefined],
      ['https://example.com/app', undefined, undefined],
    ]
    for (const [uri, windows, other] of cases) expect([antigravityFileUriPath(uri, true), antigravityFileUriPath(uri, false)], uri).toEqual([windows, other])
    if (!isSqliteAvailable()) return
    const [drive] = await parseDb({ metadata: Buffer.from(lenField(1, strField(1, 'file:///c%3A/work/app'))), gens: [[]] })
    expect(drive!.projectPath).toBe(antigravityFileUriPath('file:///c%3A/work/app'))
  })

  it('gives the session the recorded workspace as its working directory, but not a path guessed from text', async () => {
    if (!isSqliteAvailable()) return
    const [byFolder] = await parseDb({ metadata: metadataBlob({ folder: '/work/app', gitRoot: '/work' }), gens: [[]] })
    expect(byFolder!.workingDirectory).toBe('/work/app')
    const [byList] = await parseDb({ metadata: metadataBlob({ uris: ['/listed'] }), gens: [[]] })
    expect(byList!.workingDirectory).toBe('/listed')
    const [byText] = await parseDb({ folder: '/plain/text', gens: [[]] })
    expect(byText!.workingDirectory).toBeUndefined()
    await makeDb({ metadata: metadataBlob({ folder: '/work/app' }), gens: [[]], firstResponse: 5 }, 'antigravity-cli', 'cwd-session')
    const projects = await parseAllSessions({ start: new Date('2000-01-01T00:00:00Z'), end: new Date('2100-01-01T00:00:00Z') }, 'antigravity')
    const session = projects.flatMap(p => p.sessions).find(s => s.sessionId === 'cwd-session')!
    expect([session.workingDirectory, session.turns[0]!.assistantCalls.length]).toEqual(['/work/app', 1])
  })

  it('links a helper to its parent, but not a fork or a battle-mode copy', async () => {
    if (!isSqliteAvailable()) return
    const helper = await makeDb({ metadata: metadataBlob({ folder: '/w', parent: 'parent-1', spec: {} }), gens: [[]] })
    const fork = await makeDb({ metadata: metadataBlob({ folder: '/w', parent: 'parent-1', spec: { fork: true } }), gens: [[]] })
    const battle = await makeDb({ metadata: metadataBlob({ folder: '/w', parent: 'parent-1', spec: {}, battle: true }), gens: [[]] })
    const noSpec = await makeDb({ metadata: metadataBlob({ folder: '/w', parent: 'parent-1' }), gens: [[]] })
    const plain = await makeDb({ folder: '/w', gens: [[]] })
    expect(antigravityLineageForSource(helper)).toEqual({ parentSessionId: 'parent-1', role: 'child', evidence: 'provider-recorded' })
    for (const path of [fork, battle, noSpec, plain]) expect(antigravityLineageForSource(path)).toBeUndefined()
  })

  it('links a helper whose conversation it cannot read from the summary store or the helper list of its parent', async () => {
    if (!isSqliteAvailable()) return
    const app = join(home, '.gemini', 'antigravity')
    await mkdir(join(app, 'conversations'), { recursive: true })
    for (const id of ['stored-helper', 'listed-helper', 'battle-arm', 'unknown', 'self']) await writeFile(join(app, 'conversations', `${id}.pb`), 'opaque')
    writeSummaries(join(app, 'conversation_summaries.db'), [
      { id: 'stored-helper', parent: 'parent-a' },
      { id: 'battle-arm', parent: 'parent-a', battle: 'b1' },
      { id: 'self', parent: 'self' },
      { id: 'unknown' },
    ])
    for (const [parent, child, spawn] of [['parent-b', 'listed-helper', undefined], ['parent-b', 'other', 4]] as const) {
      const dir = join(app, 'brain', parent, '.system_generated', 'subagents')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, `${child}.json`), JSON.stringify({ conversationId: child, state: 'done', subagentDescriptor: {}, ...(spawn !== undefined ? { spawnStepIndex: spawn } : {}) }))
    }
    const link = (id: string) => antigravityLineageForSource(join(app, 'conversations', `${id}.pb`))
    expect(link('stored-helper')).toEqual({ parentSessionId: 'parent-a', role: 'child', evidence: 'provider-recorded' })
    expect(link('listed-helper')).toEqual({ parentSessionId: 'parent-b', role: 'child', evidence: 'provider-recorded' })
    for (const id of ['battle-arm', 'unknown', 'self']) expect(link(id)).toBeUndefined()
    const readable = await makeDb({ folder: '/w', gens: [[]] }, 'antigravity', 'stored-helper-db')
    writeSummaries(join(app, 'conversation_summaries.db'), [{ id: 'stored-helper-db', parent: 'parent-a' }])
    expect(antigravityLineageForSource(readable)).toBeUndefined()
  })

  it('reads the title and the parent link from a summary store that has only some of the columns', async () => {
    if (!isSqliteAvailable()) return
    const title = createAntigravityProvider().sessionTitle!
    const cases: Array<[string, string, unknown]> = [
      ['title', 'title text', 'Named here'],
      ['parent', 'parent_conversation_id text', 'parent-c'],
      ['raw', 'raw_summary blob', Buffer.from(strField(1, 'Summarized here'))],
    ]
    for (const [id, column, value] of cases) {
      const app = join(home, '.gemini', `antigravity-${id}`)
      await mkdir(join(app, 'conversations'), { recursive: true })
      const conversation = join(app, 'conversations', `${id}.pb`)
      await writeFile(conversation, 'opaque')
      writeStore(join(app, 'conversation_summaries.db'), ['conversation_id text PRIMARY KEY', column], [[id, value]])
      expect([title(conversation), antigravityLineageForSource(conversation)?.parentSessionId], id).toEqual({
        title: ['Named here', undefined], parent: [undefined, 'parent-c'], raw: ['Summarized here', undefined],
      }[id])
    }
    const bare = join(home, '.gemini', 'antigravity', 'conversations', 'bare.pb')
    await mkdir(dirname(bare), { recursive: true })
    await writeFile(bare, 'opaque')
    await writeFile(join(home, '.gemini', 'antigravity', 'conversation_summaries.db'), 'not a database')
    expect([title(bare), antigravityLineageForSource(bare)]).toEqual([undefined, undefined])
    expect(await readdir(home)).not.toContain('cache')
  })

  it('finds the title and the parent link in the summary store or helper list of another app folder', async () => {
    if (!isSqliteAvailable()) return
    const title = createAntigravityProvider().sessionTitle!
    const gemini = join(home, '.gemini')
    for (const app of ['antigravity', 'antigravity-cli', 'antigravity-acp']) await mkdir(join(gemini, app, 'conversations'), { recursive: true })
    const cli = join(gemini, 'antigravity-cli', 'conversations', 'cli-helper.pb')
    const acp = join(gemini, 'antigravity-acp', 'conversations', 'acp-helper.db')
    await writeFile(cli, 'opaque')
    await writeFile(acp, 'not a database')
    writeSummaries(join(gemini, 'antigravity', 'conversation_summaries.db'), [{ id: 'cli-helper', parent: 'parent-d', title: 'From the app store' }])
    const listed = join(gemini, 'antigravity', 'brain', 'parent-e', '.system_generated', 'subagents')
    await mkdir(listed, { recursive: true })
    await writeFile(join(listed, 'acp-helper.json'), JSON.stringify({ conversationId: 'acp-helper', spawnStepIndex: 2, state: 'done', subagentDescriptor: {} }))
    expect([title(cli), antigravityLineageForSource(cli)?.parentSessionId]).toEqual(['From the app store', 'parent-d'])
    expect(antigravityLineageForSource(acp)?.parentSessionId).toBe('parent-e')
  })

  it('hands the branch to the turns and the parent link to the session', async () => {
    if (!isSqliteAvailable()) return
    await makeDb({ metadata: metadataBlob({ folder: '/w', branch: 'feat/helper', parent: 'parent-1', spec: {} }), gens: [[]] }, 'antigravity-cli', 'helper-1')
    const projects = await parseAllSessions({ start: new Date('2000-01-01T00:00:00Z'), end: new Date('2100-01-01T00:00:00Z') }, 'antigravity')
    const session = projects.flatMap(p => p.sessions).find(s => s.sessionId === 'helper-1')!
    expect(session.turns.map(t => t.gitBranch)).toEqual(['feat/helper'])
    expect(session.lineage).toEqual({ parentSessionId: 'parent-1', role: 'child', evidence: 'provider-recorded' })
  })

  it('groups the calls of a helper and of a fork into turns', async () => {
    if (!isSqliteAvailable()) return
    await makeDb({ metadata: metadataBlob({ folder: '/w', parent: 'parent-1', spec: {} }), gens: [[1], [2]] }, 'antigravity-cli', 'helper-2')
    await makeDb({ metadata: metadataBlob({ folder: '/w', parent: 'parent-1', spec: { fork: true } }), gens: [[1], [2]], firstResponse: 3 }, 'antigravity-cli', 'fork-2')
    const projects = await parseAllSessions({ start: new Date('2000-01-01T00:00:00Z'), end: new Date('2100-01-01T00:00:00Z') }, 'antigravity')
    const turns = (id: string) => projects.flatMap(p => p.sessions).find(s => s.sessionId === id)!.turns.map(t => t.assistantCalls.length)
    expect(turns('helper-2')).toEqual([2])
    expect(turns('fork-2')).toEqual([2])
  })
})

describe('Antigravity side data', () => {
  const all = { start: new Date('2000-01-01T00:00:00Z'), end: new Date('2100-01-01T00:00:00Z') }
  const T = Math.floor(Date.parse('2026-11-20T10:00:00Z') / 1000)
  // A tool step's metadata with its call and times: #1 created, #32 started, #8 completed (seconds).
  const meta = (idx: number, tool: string, args: object, times: Array<[number, number]>) => Buffer.from([
    ...lenField(1, intField(1, T)), ...lenField(4, [...strField(1, `call-${idx}`), ...strField(2, tool), ...strField(3, JSON.stringify(args))]),
    ...times.flatMap(([field, seconds]) => lenField(field, intField(1, seconds))),
  ])
  let responses = 0
  // Each conversation gets response ids of its own, so none is a copy of another.
  const conversation = (times: Array<[number, number]> = [[32, T + 1], [8, T + 2]]): DbOptions => ({ metadata: metadataBlob({ folder: '/w' }), gens: [[1, 2, 3], [4]], firstResponse: 1 + (responses++ % 4) * 2, steps: [
    { idx: 1, metadata: meta(1, 'edit_file', { Path: '/w/a.ts' }, times), diff: [3, 1] },
    { ...shell(2, 'git status', { Cwd: '/w', exit: 2 }), metadata: meta(2, 'run_command', { CommandLine: 'git status', Cwd: '/w' }, times) },
    { idx: 3, metadata: meta(3, 'grep_search', { Query: 'x' }, times), status: 7 },
    { idx: 4, tool: 'read_file', args: { Path: '/w/b.ts' }, at: T + 60 },
  ] })
  const served = async (id: string) => {
    clearSessionCache()
    const session = (await parseAllSessions(all, 'antigravity')).flatMap(p => p.sessions).find(s => s.sessionId === id)
    return session ? { calls: session.apiCalls, cost: session.totalCostUSD, input: session.totalInputTokens, output: session.totalOutputTokens, title: session.title } : undefined
  }

  it('keeps every call, token and dollar when each side-data reader throws, losing only that side data', async () => {
    if (!isSqliteAvailable()) return
    responses = 0
    const before = await parseDb(conversation())
    responses = 1
    const app = join(home, '.gemini', 'antigravity-cli')
    writeSummaries(join(app, 'conversation_summaries.db'), [{ id: 'sided', title: 'Side title' }])
    await makeDb(conversation(), 'antigravity-cli', 'sided')
    expect((await served('sided'))?.title).toBe('Side title')
    for (const key of Object.keys(antigravitySideData) as Array<keyof typeof antigravitySideData>) {
      vi.spyOn(antigravitySideData, key).mockImplementation(() => { throw new Error('side data') })
    }
    try {
      responses = 0
      const after = await parseDb(conversation())
      expect(after.map(accounting)).toEqual(before.map(accounting))
      expect(after.map(c => c.timestamp)).toEqual(before.map(c => c.timestamp))
      expect(after.map(c => [c.toolSteps, c.generationMs, c.locAdded])).toEqual([[[{}, {}, {}], undefined, undefined], [[{}], undefined, undefined]])
      await rm(join(home, 'cache'), { recursive: true, force: true })
      const sided = await served('sided')
      expect(sided).toMatchObject({ calls: 2, title: undefined })
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('keeps every call with a locked summary store, a title that is not text, or a step time no date can hold', async () => {
    if (!isSqliteAvailable()) return
    const app = join(home, '.gemini', 'antigravity-cli')
    await makeDb(conversation([[32, 8_700_000_000_000], [8, 8_700_000_000_001]]), 'antigravity-cli', 'far')
    expect((await served('far'))?.calls).toBe(2)
    await makeDb(conversation(), 'antigravity-cli', 'blob', )
    writeStore(join(app, 'conversation_summaries.db'), ['conversation_id text PRIMARY KEY', 'title blob'], [['blob', Buffer.from('bytes')], ['locked', 'Locked']])
    expect(await served('blob')).toMatchObject({ calls: 2, title: undefined })
    await makeDb(conversation(), 'antigravity-cli', 'locked')
    const { DatabaseSync: Database } = requireForTest('node:sqlite')
    const holder = new Database(join(app, 'conversation_summaries.db')) as TestDb
    holder.exec('BEGIN EXCLUSIVE')
    try {
      expect((await served('locked'))?.calls).toBe(2)
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
  }, 30_000)

  it('takes a parent id from the summary store only in the shape of a conversation id', async () => {
    if (!isSqliteAvailable()) return
    const app = join(home, '.gemini', 'antigravity')
    await mkdir(join(app, 'conversations'), { recursive: true })
    for (const id of ['long', 'spaced', 'fine']) await writeFile(join(app, 'conversations', `${id}.pb`), 'opaque')
    writeStore(join(app, 'conversation_summaries.db'), ['conversation_id text PRIMARY KEY', 'parent_conversation_id text'], [['long', 'p'.repeat(1000)], ['spaced', 'not an id'], ['fine', '0c4f6c1e-5a7b-4e43-9d0e-2b1f7a6c9e10']])
    const parent = (id: string) => antigravityLineageForSource(join(app, 'conversations', `${id}.pb`))?.parentSessionId
    expect([parent('long'), parent('spaced'), parent('fine')]).toEqual([undefined, undefined, '0c4f6c1e-5a7b-4e43-9d0e-2b1f7a6c9e10'])
  })

  it('picks up a title the summary store gains after the conversation was read, without reading the conversation again', async () => {
    if (!isSqliteAvailable()) return
    const path = await makeDb(conversation(), 'antigravity-cli', 'later')
    expect(await served('later')).toMatchObject({ calls: 2, title: undefined })
    writeSummaries(join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'), [{ id: 'later', title: 'Named later' }])
    expect(await served('later')).toMatchObject({ calls: 2, title: 'Named later' })
    expect(await readFile(path)).toBeTruthy()
  })
})

describe('Antigravity summary store in a long-lived process', () => {
  it('shows a changed title on the next refresh, and an idle store causes no refresh and no cache write', async () => {
    if (!isSqliteAvailable()) return
    const app = join(home, '.gemini', 'antigravity-cli')
    await makeDb({ gens: [[]], firstResponse: 7 }, 'antigravity-cli', 'renamed')
    const { DatabaseSync: Database } = requireForTest('node:sqlite')
    // The app keeps its store open and writes titles through the WAL.
    const writer = new Database(join(app, 'conversation_summaries.db')) as TestDb
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
    writer.exec('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text)')
    writer.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('renamed', 'First')
    // Watch the provider's probe roots the way serve does, and validate reuse with serve's rule.
    const startedAt = Date.now()
    let lastEventAt = 0
    const watchers: FSWatcher[] = []
    for (const { path } of await createAntigravityProvider().probeRoots!()) {
      try {
        watchers.push(watch(path, { recursive: !/\.db(-wal)?$/.test(path) }, (_event, name) => { if (!String(name).endsWith('-shm')) lastEventAt = Date.now() }))
      } catch { /* absent root */ }
    }
    setParseReuseValidator(since => classifyRootReuse(since, { startedAt, lastEventAt, healthy: true }))
    const settle = () => new Promise(resolve => setTimeout(resolve, 150))
    const all = { start: new Date('2000-01-01T00:00:00Z'), end: new Date('2100-01-01T00:00:00Z') }
    const title = async () => (await parseAllSessions(all, 'antigravity')).flatMap(p => p.sessions).find(s => s.sessionId === 'renamed')?.title
    const cacheFiles = async () => Object.fromEntries(await Promise.all((await readdir(join(home, 'cache'), { recursive: true })).map(async f => [f, await readFile(join(home, 'cache', f)).then(b => b.toString('base64'), () => '')])))
    try {
      await settle()
      expect(await title()).toBe('First')
      await settle()
      const published = sessionMemoPublicationCount()
      const files = await cacheFiles()
      for (let i = 0; i < 2; i++) {
        await settle()
        expect(await title()).toBe('First')
      }
      expect(sessionMemoPublicationCount()).toBe(published)
      expect(await cacheFiles()).toEqual(files)
      writer.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?').run('Second', 'renamed')
      await settle()
      expect(await title()).toBe('Second')
    } finally {
      setParseReuseValidator(null)
      for (const watcher of watchers) watcher.close()
      writer.close()
    }
  }, 30_000)
})

describe('Antigravity prompts whose model call failed', () => {
  const all = { start: new Date('2000-01-01T00:00:00Z'), end: new Date('2100-01-01T00:00:00Z') }
  const T = Math.floor(Date.parse('2026-11-20T10:00:00Z') / 1000)
  const prompt = (idx: number, text: string): Step => ({ idx, type: 14, at: T + idx, payload: Buffer.from(lenField(19, strField(2, text))) })
  // An error-message step (type 17): payload #24, its error details #3 with #2 the error's name, #7 its code, #1 its message.
  const failure = (idx: number, name: string, code?: number): Step => ({ idx, type: 17, at: T + idx, payload: Buffer.from(lenField(24, lenField(3, [
    ...strField(1, `SECRET-ERROR-TEXT quota rate limit ${idx}`), ...(name ? strField(2, name) : []), ...(code !== undefined ? intField(7, code) : []),
  ]))) })
  // A failed attempt's generation: no steps, an execution id, the model's display name, no tokens.
  const attempt = (exec: string, display: string) => Buffer.from([...lenField(1, strField(21, display)), ...strField(4, exec), ...lenField(5, strField(1, 'x'))])
  const steps: Step[] = [
    prompt(0, 'first'), { idx: 1, tool: 'list_dir', args: {}, at: T + 1 },
    prompt(2, 'over quota'), failure(3, 'RESOURCE_EXHAUSTED', 429),
    prompt(4, 'retried'), failure(5, 'UNAVAILABLE'), { idx: 6, tool: 'list_dir', args: {}, at: T + 6 },
    prompt(7, 'down'), { idx: 8, type: 101, at: T + 8 }, failure(9, 'UNAVAILABLE', 503),
    prompt(10, 'broken'), failure(11, 'INTERNAL'),
    prompt(12, 'by code'), failure(13, '', 429),
  ]
  const key = (c: ParsedProviderCall) => c.deduplicationKey.split(':').slice(2).join(':')

  it('gives a prompt whose only model call failed a turn of its own with one call of no tokens and a fixed cause', async () => {
    if (!isSqliteAvailable()) return
    const path = await makeDb({ metadata: metadataBlob({ folder: '/w' }), gens: [[1], [6]], execs: ['run-1', 'run-3'], rawGens: [attempt('run-2', 'Gemini 3 Flash')], runs: [['run-1', 1, 4], ['run-2', 3, 1], ['run-3', 6, 4]], steps }, 'antigravity-cli', 'failing')
    const calls: ParsedProviderCall[] = []
    for await (const call of createAntigravityProvider().createSessionParser({ path, project: 'antigravity-cli', provider: 'antigravity' }, new Set()).parse()) calls.push(call)
    expect(calls.map(c => [key(c), c.turnId, c.userMessage, c.failure ?? null, c.timestamp])).toEqual([
      ['fixture-response-1', 'step:0', 'first', null, calls[0]!.timestamp],
      ['failed:3', 'step:2', 'over quota', 'quota', new Date((T + 3) * 1000).toISOString()],
      ['fixture-response-2', 'step:4', 'retried', null, calls[2]!.timestamp],
      ['failed:9', 'step:7', 'down', 'unavailable', new Date((T + 9) * 1000).toISOString()],
      ['failed:11', 'step:10', 'broken', 'API error', new Date((T + 11) * 1000).toISOString()],
      ['failed:13', 'step:12', 'by code', 'quota', new Date((T + 13) * 1000).toISOString()],
    ])
    const failed = calls.filter(c => c.failure)
    for (const call of failed) expect([call.inputTokens, call.outputTokens, call.reasoningTokens, call.cacheReadInputTokens, call.cacheCreationInputTokens, call.costUSD]).toEqual([0, 0, 0, 0, 0, 0])
    // The nearest earlier call's model, whatever the failed attempt's generation names.
    expect(failed.map(c => c.model)).toEqual([calls[0]!.model, calls[2]!.model, calls[2]!.model, calls[2]!.model])
    expect(failed.map(c => c.model)).not.toContain('gemini-3-flash')
    expect(JSON.stringify(calls)).not.toContain('SECRET-ERROR-TEXT')
    clearSessionCache()
    const session = (await parseAllSessions(all, 'antigravity')).flatMap(p => p.sessions).find(s => s.sessionId === 'failing')!
    expect(session.turns.map(t => [t.userMessage, t.assistantCalls.length])).toEqual([['first', 1], ['over quota', 1], ['retried', 1], ['down', 1], ['broken', 1], ['by code', 1]])
    expect(session.apiCalls).toBe(6)
    for (const file of await readdir(join(home, 'cache'), { recursive: true })) {
      expect(await readFile(join(home, 'cache', file), 'utf-8').catch(() => ''), file).not.toContain('SECRET-ERROR-TEXT')
    }
  })

  it('counts a failed prompt a fork copied from its parent once, in the parent, and one of an unrelated conversation in its own', async () => {
    if (!isSqliteAvailable()) return
    const failing = (parent?: string): DbOptions => ({ metadata: metadataBlob({ folder: '/w', ...(parent ? { parent, spec: { fork: true } } : {}) }), gens: [[1]], steps: [prompt(0, 'first'), { idx: 1, tool: 'list_dir', args: {}, at: T + 1 }, prompt(2, 'over quota'), failure(3, 'RESOURCE_EXHAUSTED')] })
    await makeDb(failing(), 'antigravity-cli', 'parent-f')
    await makeDb(failing('parent-f'), 'antigravity-cli', 'fork-f')
    await makeDb({ ...failing(), firstResponse: 5 }, 'antigravity-cli', 'other-f')
    clearSessionCache()
    const sessions = (await parseAllSessions(all, 'antigravity')).flatMap(p => p.sessions)
    const failedKeys = sessions.flatMap(s => s.turns.flatMap(t => t.assistantCalls.map(c => c.deduplicationKey))).filter(k => k.includes(':failed:'))
    expect(failedKeys.sort()).toEqual(['antigravity:other-f:failed:3', 'antigravity:parent-f:failed:3'])
  })

  it('gives a failed first prompt the first call\'s model, at the start of the conversation', async () => {
    if (!isSqliteAvailable()) return
    const calls = await parseDb({ metadata: metadataBlob({ folder: '/w' }), gens: [[3]], rawGens: [attempt('run-1', 'Gemini 3 Flash')], steps: [prompt(0, 'too early'), failure(1, 'UNAVAILABLE'), prompt(2, 'works'), { idx: 3, tool: 'list_dir', args: {}, at: T + 3 }] })
    expect(calls.map(c => [key(c), c.userMessage, c.model])).toEqual([['failed:1', 'too early', calls[1]!.model], ['fixture-response-1', 'works', calls[1]!.model]])
  })

  it('gives a conversation whose every prompt failed no session', async () => {
    if (!isSqliteAvailable()) return
    await makeDb({ metadata: metadataBlob({ folder: '/w' }), gens: [], rawGens: [attempt('run-1', 'Gemini 3 Flash')], steps: [prompt(0, 'p'), failure(1, 'RESOURCE_EXHAUSTED')] }, 'antigravity-cli', 'all-failed')
    clearSessionCache()
    expect((await parseAllSessions(all, 'antigravity')).flatMap(p => p.sessions).map(s => s.sessionId)).not.toContain('all-failed')
  })
})

describe('Antigravity command result sizes', () => {
  it('gives a command step the size in bytes of the result text its step holds, as a file read gets its recorded size', async () => {
    if (!isSqliteAvailable()) return
    const [call] = await parseDb({ gens: [[1, 2, 3]], steps: [
      shell(1, 'ls', { output: 'héllo ✓\n' }),
      shell(2, 'true'),
      { idx: 3, tool: 'read_file', args: { Path: '/r/a.ts' }, payload: Buffer.from(lenField(140, lenField(2, lenField(6, [...strField(1, 'type.googleapis.com/exa.cortex.core.tools.ReadFile'), ...lenField(2, intField(2, 42))])))) },
    ] })
    expect(call!.toolSteps!.map(s => s.chars)).toEqual([Buffer.byteLength('héllo ✓\n'), undefined, 42])
    expect(JSON.stringify(call)).not.toContain('héllo')
  })
})

describe('Antigravity runs the user cancelled', () => {
  it('marks the last call of a cancelled run interrupted, by its execution id, else the run\'s last step, and a call the client cancelled', async () => {
    if (!isSqliteAvailable()) return
    const step = (idx: number, stop?: number): Step => ({ idx, type: 15, ...(stop !== undefined ? { payload: Buffer.from(lenField(20, intField(12, stop))) } : {}) })
    const calls = await parseDb({
      metadata: metadataBlob({ folder: '/w' }),
      gens: [[1], [2], [3], [4], [5], [6]],
      execs: ['run-1', 'run-1', 'run-2', 'run-4', 'run-5', 'run-6'],
      runs: [['run-1', 2, 2], ['run-2', 3, 4], ['run-3', 4, 2], ['run-5', 5, 1], ['run-6', 6, 4]],
      steps: [step(1), step(2), step(3, 2), step(4), step(5, 18), step(6, 16)],
    })
    expect(calls.map(c => c.interrupted ?? false)).toEqual([false, true, false, true, false, true])
  })

  it('marks a cancelled call only when its last tool step did not complete, or it ran no tool', async () => {
    if (!isSqliteAvailable()) return
    const calls = await parseDb({
      metadata: metadataBlob({ folder: '/w' }),
      gens: [[1], [2], [3], [4], [5]],
      execs: ['done', 'failed', 'cut', 'answer', 'ran-on'],
      runs: [['done', 1, 2], ['failed', 2, 2], ['cut', 3, 2], ['answer', 4, 2], ['ran-on', 5, 2]],
      steps: [
        shell(1, 'git commit -m "feat: x"', { exit: 0, output: '[main abc1234] feat: x' }),
        shell(2, 'npm test', { status: 7 }),
        shell(3, 'npm run build', { status: 2 }),
        { idx: 4, type: 15 },
        shell(5, 'sleep 100', { status: 2, exit: 130 }),
      ],
    })
    expect(calls.map(c => c.interrupted ?? false)).toEqual([false, false, true, true, false])
  })

  it('marks the call holding the last step of a cancelled run that records no execution id', async () => {
    if (!isSqliteAvailable()) return
    const calls = await parseDb({ metadata: metadataBlob({ folder: '/w' }), gens: [[1], [2], [3], [4, 5], [6]], runs: [['', 5, 2]], steps: [1, 2, 3, 4, 5, 6].map(idx => ({ idx, type: 15 })) })
    expect(calls.map(c => c.interrupted ?? false)).toEqual([false, false, false, true, false])
  })
})

describe('Antigravity ACP conversations', () => {
  const all = { start: new Date('2000-01-01T00:00:00Z'), end: new Date('2100-01-01T00:00:00Z') }
  const callsOf = async (id: string) => {
    clearSessionCache()
    const sessions = (await parseAllSessions(all, 'antigravity')).flatMap(p => p.sessions).filter(s => s.sessionId === id)
    return sessions.reduce((n, s) => n + s.apiCalls, 0)
  }

  it('reads a conversation of the ACP folder with the working directory its .meta records', async () => {
    if (!isSqliteAvailable()) return
    const path = await makeDb({ folder: '/guessed', gens: [[]] }, 'antigravity-acp', 'acp-1')
    await writeFile(path.replace(/\.db$/, '.meta'), JSON.stringify({ cwd: '/work/acp' }))
    const sources = await createAntigravityProvider().discoverSessions()
    expect(sources.filter(s => s.path.includes('antigravity-acp')).map(s => s.path)).toEqual([path])
    const projects = await parseAllSessions(all, 'antigravity')
    const session = projects.flatMap(p => p.sessions).find(s => s.sessionId === 'acp-1')!
    expect([session.workingDirectory, session.apiCalls]).toEqual(['/work/acp', 1])
    expect(projects.find(p => p.sessions.includes(session))!.projectPath).toBe('/work/acp')
  })

  it('counts a conversation found in two folders once, also after one copy changes', async () => {
    if (!isSqliteAvailable()) return
    const opts = { metadata: metadataBlob({ folder: '/w' }), gens: [[1], [2]], steps: [shell(1, 'git status'), shell(2, 'git log')] }
    const app = await makeDb(opts, 'antigravity', 'twice')
    const acp = await makeDb(opts, 'antigravity-acp', 'twice')
    expect(await callsOf('twice')).toBe(2)
    for (const path of [acp, app]) {
      const later = new Date(Date.now() + 60_000)
      await utimes(path, later, later)
      expect(await callsOf('twice')).toBe(2)
    }
  })
})

describe('Antigravity sessions in yield', () => {
  const T = Date.parse('2026-11-20T10:00:00Z') / 1000
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString()

  function git(cwd: string, args: string[], at?: number): void {
    const dates = at ? { GIT_AUTHOR_DATE: iso(at), GIT_COMMITTER_DATE: iso(at) } : {}
    execFileSync('git', args, { cwd, env: { ...process.env, ...dates }, stdio: 'pipe' })
  }
  function repo(dir: string): void {
    mkdirSync(join(dir, 'src'), { recursive: true })
    git(dir, ['init', '-q', '-b', 'main'])
    git(dir, ['config', 'user.email', 't@example.com'])
    git(dir, ['config', 'user.name', 'T'])
    writeFileSync(join(dir, 'base.txt'), 'base\n')
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-q', '-m', 'chore: base'], T - 86_400 * 3)
  }
  function commit(dir: string, file: string, subject: string, at: number): void {
    writeFileSync(join(dir, file), `${subject}\n`)
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-q', '-m', subject], at)
  }

  it('credits a commit the last command of a cancelled run made by its commit call, as main does', async () => {
    if (!isSqliteAvailable()) return
    const work = join(home, 'cancel-repo')
    repo(work)
    commit(work, 'src/c.ts', 'feat: cancelled commit', T + 60)
    const session = (id: string, runs?: Array<[string, number, number]>) => makeDb({ metadata: metadataBlob({ folder: work, branch: 'main' }), gens: [[1]], execs: ['run-1'], runs, steps: [
      { ...shell(1, 'git commit -m "feat: cancelled commit"', { Cwd: work, exit: 0, output: '[main 1234567] feat: cancelled commit' }), at: T },
    ] }, 'antigravity-cli', id)
    await session('cancelled', [['run-1', 1, 2]])
    const result = await computeYield({ start: new Date((T - 86_400) * 1000), end: new Date((T + 86_400) * 1000) }, 'antigravity')
    const row = (id: string) => {
      const d = result.details.find(x => x.sessionId === id)!
      return { category: d.category, reason: d.reason, evidence: d.evidence, commitCount: d.commitCount }
    }
    expect(row('cancelled')).toEqual({ category: 'productive', reason: undefined, evidence: 'commit-call', commitCount: 1 })
  })

  it('judges a session placed by the folders its steps name as it judges one with no folder', async () => {
    if (!isSqliteAvailable()) return
    const work = join(home, 'work-repo')
    repo(work)
    const edit = (idx: number, status = 3): Step => ({ idx, at: T, status, tool: 'edit_file', args: { Path: join(work, 'src', 'a.ts') } })
    await makeDb({ metadata: metadataBlob({}), gens: [[1]], steps: [edit(1)] }, 'antigravity', 'edited')
    await makeDb({ metadata: metadataBlob({}), gens: [[1]], firstResponse: 2, steps: [edit(1, 7)] }, 'antigravity', 'edit-failed')
    await makeDb({ metadata: metadataBlob({}), gens: [[1]], firstResponse: 3, steps: [{ idx: 1, at: T, tool: 'view_file', args: { AbsolutePath: join(work, 'base.txt') } }] }, 'antigravity', 'read-only')

    const result = await computeYield({ start: new Date((T - 86_400) * 1000), end: new Date((T + 86_400) * 1000) }, 'antigravity')
    const row = (id: string) => {
      const d = result.details.find(x => x.sessionId === id)!
      return { category: d.category, reason: d.reason, evidence: d.evidence, commitCount: d.commitCount }
    }
    expect(row('edited')).toEqual({ category: 'untracked', reason: 'not-committed', evidence: undefined, commitCount: 0 })
    expect(row('edit-failed')).toEqual({ category: 'untracked', reason: 'not-committed', evidence: undefined, commitCount: 0 })
    expect(row('read-only')).toEqual({ category: 'untracked', reason: 'no-edits', evidence: undefined, commitCount: 0 })
    const sessions = (await parseAllSessions({ start: new Date((T - 86_400) * 1000), end: new Date((T + 86_400) * 1000) }, 'antigravity')).flatMap(p => p.sessions.map(s => [s.sessionId, p.projectPath]))
    expect(Object.fromEntries(sessions)['edited']).toBe(join(work, 'src'))
  })

  it('credits a command-line session by its git commit call and places an app session where it edited', async () => {
    if (!isSqliteAvailable()) return
    const cliRepo = join(home, 'cli-repo')
    const appRepo = join(home, 'app-repo')
    repo(cliRepo)
    repo(appRepo)
    commit(cliRepo, 'src/widget.ts', 'feat: add widget', T + 60)
    commit(appRepo, 'src/a.ts', 'fix: tidy a', T + 120)

    await makeDb({ metadata: metadataBlob({ folder: cliRepo, branch: 'main' }), gens: [[1]], steps: [
      { ...shell(1, 'git add -A && git -c http.extraheader="AUTHORIZATION: bearer TOKEN123" commit -m "feat: add widget"', { Cwd: cliRepo }), at: T },
    ] }, 'antigravity-cli', 'cli-session')
    // Two conversations holding one response id are copies of each other.
    await makeDb({ gens: [[1]], firstResponse: 2, steps: [
      { idx: 1, at: T, tool: 'edit_file', args: { Path: join(appRepo, 'src', 'a.ts') } },
    ] }, 'antigravity', 'app-session')

    const result = await computeYield({ start: new Date((T - 86_400) * 1000), end: new Date((T + 86_400) * 1000) }, 'antigravity')
    const bySession = new Map(result.details.map(d => [d.sessionId, d]))
    expect(bySession.get('cli-session')).toMatchObject({ category: 'productive', evidence: 'commit-call' })
    expect(bySession.get('app-session')).toMatchObject({ category: 'productive', evidence: 'edited-files' })
  })
})
