import { execFileSync } from 'node:child_process'
import { mkdirSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join, posix, win32 } from 'path'
import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { gitInvocations, gitInvocationsIn, gitSubcommand, reducedGitCommand, type GitInvocation } from '../src/bash-utils.js'
import { clearSessionCache, parseAllSessions, sessionMemoPublicationCount, setParseReuseValidator } from '../src/parser.js'
import { antigravityFileUriPath, antigravityLineageForSource, antigravitySideData, createAntigravityProvider, flushAntigravityCache } from '../src/providers/antigravity.js'
import type { ParsedProviderCall } from '../src/providers/types.js'
import { isSqliteAvailable } from '../src/sqlite.js'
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

type DbOptions = { folder?: string; metadata?: Buffer; gens: number[][]; steps?: Step[]; oldSchema?: boolean; firstResponse?: number }

function writeDb(dbPath: string, opts: DbOptions): void {
  const { DatabaseSync: Database } = requireForTest('node:sqlite')
  const db = new Database(dbPath) as TestDb
  try {
    db.exec('CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))')
    db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))')
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)')
      .run('main', opts.metadata ?? Buffer.from(opts.folder ? fileUri(opts.folder) : 'no folder'))
    opts.gens.forEach((indices, i) => {
      const data = genRow(indices, (opts.firstResponse ?? 1) + i)
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(i, data, data.length)
    })
    if (!opts.steps) return
    if (opts.oldSchema) {
      db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, metadata blob)')
      for (const step of opts.steps) db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(step.idx, 0, stepMetadata(step))
      return
    }
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, status integer, metadata blob, step_payload blob, error_details blob)')
    for (const step of opts.steps) {
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
        .run(step.idx, 0, step.status ?? 3, stepMetadata(step), stepPayload(step))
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

  it('reads the same folder, subcommand, message and amend flag from the full command as from its reduced form', () => {
    for (const [command, cwd, expected] of rows) {
      // Yield read the reduced form; a POSIX folder reads the POSIX way on every host.
      expect(gitInvocations(reducedGitCommand(command, cwd) ?? '', cwd?.startsWith('/') ? posix : undefined), command).toEqual(expected)
      expect(gitInvocationsIn(command, cwd), command).toEqual(expected)
    }
  })
})

describe('reducedGitCommand', () => {
  const shapes = [
    'git add -A && git commit -m "feat: own call"',
    'git commit -F msg.txt',
    'cd /r/a && git commit -m "feat: in both clones"',
    'cd /r/target\n  # don\'t cd /r/other\ngit commit -m "feat: commented"',
    'git --git-dir=/r/target/.git commit -m "feat: never made"',
    'git --no-pager -C /r -C target commit -m "feat: chained dirs"',
    'git -C /r/target -c commit.gpgsign=false commit -m "feat: with config"',
    'git -C /r/target add -A && git -C /r/target commit --amend --no-edit',
    'git -C /r/target commit --amend --no-edit && git -C /r/target tag -a v1 -m "Release v1"',
    'git -C /r/target commit --amend -m "feat: old work"',
    'git -C /r/target commit -F msg.txt && git -C /r/target tag -a v2 -m "Release v2"',
    'git -C /r/target commit -m "fix" && git -C /r/target log --oneline -1 other',
    'git -C /r/target status',
    'git commit -m "$(cat <<\'EOF\'\nfeat: heredoc subject\n\nbody with "quotes" and $vars\nEOF\n)"',
    'git commit -m "feat: quoted \\"inner\\" \\$HOME"',
    'git commit -m "feat: failed then tested" && npm test',
    'git commit -m "feat: redirected" > /dev/null 2>&1',
    'git commit -m "feat: piped" | tail -1',
    'cd sub && git commit -m "feat: relative cd" && cd .. && git -C other status',
    "cd '/r/with space' && git commit -m 'feat: single quoted'",
    ...optionShapes.map(([command]) => command),
  ]

  for (const cwd of [undefined, '/work/repo']) {
    it(`reads back the same git calls as the original${cwd ? ' with a working directory' : ''}`, () => {
      for (const command of shapes) {
        const original = gitInvocations(cwd ? `cd '${cwd}'\n${command}` : command)
        const reduced = reducedGitCommand(command, cwd)
        if (original.length === 0) {
          expect(reduced, command).toBeUndefined()
          continue
        }
        expect(gitInvocations(reduced!), `${command}\n=> ${reduced}`).toEqual(original)
      }
    })
  }

  it('keeps folders, subcommands and commit messages only', () => {
    expect(reducedGitCommand('API_TOKEN=s3cret git -c credential.helper=s3cret -C /r push --force https://u:s3cret@host/x main && curl --api-key=s3cret x && git -C /r commit -q -m "feat: x" --author "A <a@b>"', '/work'))
      .toBe("git -C '/r' push && git -C '/r' commit -m \"feat: x\"")
    expect(reducedGitCommand('git status', '/work/repo')).toBe("git -C '/work/repo' status")
    expect(reducedGitCommand('git -c http.extraheader="AUTHORIZATION: bearer TOKEN123" commit -m "feat: x"', '/work/repo'))
      .toBe("git -C '/work/repo' commit -m \"feat: x\"")
    expect(reducedGitCommand('cd sub && git -C ../other commit --amend --no-edit', '/work/repo')).toBe("git -C '/work/repo/other' commit --amend --no-edit")
    expect(reducedGitCommand('git commit -m "feat: then tests" && npm test')).toBe('git commit -m "feat: then tests" && :')
  })

  it('resolves folders as POSIX paths under a POSIX working directory on every system, and the host\'s way without one', () => {
    expect(reducedGitCommand('cd ../other && git status && git -C /abs log', '/work/repo')).toBe("git -C '/work/other' status && git -C '/abs' log")
    expect(reducedGitCommand('git -C /r status')).toBe(`git -C '${join('/r', '.')}' status`)
  })

  it('resolves a Windows command\'s folders with Windows paths when asked to', () => {
    const dirs = (command: string, paths: typeof posix) => gitInvocations(command, paths).map(g => g.dir)
    expect(dirs('cd C:\\work\\repo && git -C ..\\other status && git -C "D:\\x y" log', win32)).toEqual(['C:\\work\\other', 'D:\\x y'])
    expect(dirs('cd /work/repo && git -C ../other status', posix)).toEqual(['/work/other'])
    expect(dirs('cd C:\\work\\repo && git status', posix)).toEqual([])
  })

  it('stores nothing for a command with no git call', () => {
    expect(reducedGitCommand('curl --api-key=secret123 https://example.com', '/work')).toBeUndefined()
    expect(reducedGitCommand('echo "git commit -m x"')).toBeUndefined()
    expect(reducedGitCommand('git status')).toBeUndefined()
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
      [{ tool: 'Bash', command: "git -C '/repo' status" }],
    ])
    expect(call!.tools).toEqual(['Edit', 'Edit', 'Edit', 'Edit', 'Write', 'Write', 'Read', 'Read', 'Bash'])
    expect(call!.bashCommands).toEqual(['npm', 'git'])
    expect(call!.toolErrors).toBeUndefined()
    expect(call!.interrupted).toBeUndefined()
  })

  it('stores only the git calls of a command, resolved against its working directory', async () => {
    if (!isSqliteAvailable()) return
    const [call] = await parseDb({ gens: [[1, 2, 3]], steps: [
      shell(1, 'GH_TOKEN=secret123 git -c credential.helper=secret123 commit -q -m "feat: widget" && curl --api-key=secret123 x', { Cwd: '/work/repo' }),
      shell(2, 'cd ../other && git status', { Cwd: '/work/repo' }),
      shell(3, 'curl --api-key=secret123 https://example.com', { Cwd: '/work/repo' }),
    ] })
    expect(call!.toolSequence).toEqual([
      [{ tool: 'Bash', command: "git -C '/work/repo' commit -m \"feat: widget\" && :" }],
      [{ tool: 'Bash', command: "git -C '/work/other' status" }],
      [{ tool: 'Bash' }],
    ])
    expect(JSON.stringify(call)).not.toContain('secret123')
  })

  it('caps file paths at 2,000 and reads commands only within 16,000 characters', async () => {
    if (!isSqliteAvailable()) return
    const [call] = await parseDb({ gens: [[1, 2]], steps: [
      { idx: 1, tool: 'read_file', args: { Path: '/' + 'p'.repeat(3000) } },
      shell(2, 'echo ' + 'c'.repeat(20_000) + ' && git -C /r status'),
    ] })
    expect(call!.toolSequence![0]![0]!.file).toHaveLength(2000)
    expect(call!.toolSequence![1]).toEqual([{ tool: 'Bash' }])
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
      [{ tool: 'Bash', command: "git -C '/r' log", commits: ['1a2b3c4d'] }],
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
      [{ tool: 'Bash', command: 'git commit -m "x"' }],
      [{ tool: 'Bash', command: "git -C '/r' status" }],
    ])
    expect(call!.toolErrors).toBe(2)
  })

  it('reads steps tables without status or payload columns as before', async () => {
    if (!isSqliteAvailable()) return
    const [call] = await parseDb({ gens: [[1]], oldSchema: true, steps: [shell(1, 'git commit -m x')] })
    expect(call!.tools).toEqual(['Bash'])
    expect(call!.toolSequence).toEqual([[{ tool: 'Bash', command: 'git commit -m "x"' }]])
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
    for (const file of await readdir(join(home, 'cache'), { recursive: true })) {
      expect(await readFile(join(home, 'cache', file), 'utf-8').catch(() => ''), file).not.toContain('TOKEN123')
    }
  })
})
