import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  collectToolResultMeta,
  compactEntry,
  dedupeStreamingMessageIds,
  emptySessionMeta,
  groupIntoTurns,
  parseClaudeFileFull,
  parsedTurnsToCachedTurns,
  parseJsonlLine,
  type ToolResultMeta,
} from '../src/parser.js'
import type { JournalEntry } from '../src/types.js'
import * as main from './fixtures/claude-line-main.js'

const THRESHOLD = 32 * 1024

function same(actual: unknown, expected: unknown): void {
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
  expect(actual).toStrictEqual(expected)
}

function metaOf(entry: Parameters<typeof collectToolResultMeta>[0], collect: typeof collectToolResultMeta): [string, ToolResultMeta][] {
  const map = new Map<string, ToolResultMeta>()
  collect(entry, map)
  return [...map]
}

function expectLineParity(line: string | Buffer): void {
  const oldEntry = main.parseJsonlLine(line)
  const large: { entry?: JournalEntry } = {}
  const newEntry = parseJsonlLine(line, large)
  same(newEntry, oldEntry)
  same(parseJsonlLine(line), oldEntry)
  if (!oldEntry || !newEntry) return
  const oldResult = main.largeToolResultEntry(line, oldEntry)
  const newResult = large.entry ?? newEntry
  same(newResult, oldResult)
  same(metaOf(newResult, collectToolResultMeta), metaOf(oldResult, main.collectToolResultMeta))
  same(compactEntry(newEntry), compactEntry(oldEntry))
}

function bothForms(line: string): Array<string | Buffer> {
  return [line, Buffer.from(line)]
}

type Result = { id: string; content?: unknown; isError?: boolean }

function userLine(results: Result[], opts: { size?: number; stdout?: string; tur?: Record<string, unknown>; extra?: unknown[] } = {}): string {
  const build = (pad: string) => JSON.stringify({
    parentUuid: 'p', type: 'user', sessionId: 's1', timestamp: '2026-05-01T00:00:02Z', cwd: '/repo',
    message: {
      role: 'user',
      content: [
        ...(opts.extra ?? []),
        ...results.map(r => ({ tool_use_id: r.id, type: 'tool_result', content: r.content ?? pad, ...(r.isError !== undefined ? { is_error: r.isError } : {}) })),
      ],
    },
    toolUseResult: opts.tur ?? { stdout: (opts.stdout ?? '') + pad, stderr: '', interrupted: false },
  })
  if (opts.size === undefined) return build('')
  const base = build('').length
  // The pad lands twice (result content and stdout) unless the result content is fixed.
  const copies = results.filter(r => r.content === undefined).length + (opts.tur ? 0 : 1)
  return build('x'.repeat(Math.max(0, Math.floor((opts.size - base) / Math.max(1, copies)))))
}

function assistantLine(id: string, tools: Array<{ id: string; command: string }>, pad = ''): string {
  return JSON.stringify({
    type: 'assistant', sessionId: 's1', timestamp: '2026-05-01T00:00:01Z', cwd: '/repo',
    message: {
      id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [
        ...(pad ? [{ type: 'text', text: pad }] : []),
        ...tools.map(t => ({ type: 'tool_use', id: t.id, name: 'Bash', input: { command: t.command } })),
      ],
      usage: { input_tokens: 100, output_tokens: 20 },
    },
  })
}

const IDS = 'commit done\n[main 0f1e2d3] feat: x\n deadbeef1 and cafe123 and 1234567 and abcdefabcdefab\n'
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'

const table: Array<[string, string]> = [
  ['small result', userLine([{ id: 'b1' }], { stdout: IDS })],
  ['just under the threshold', userLine([{ id: 'b1' }], { stdout: IDS, size: THRESHOLD - 10 })],
  ['at the threshold', userLine([{ id: 'b1' }], { stdout: IDS, size: THRESHOLD })],
  ['just over the threshold', userLine([{ id: 'b1' }], { stdout: IDS, size: THRESHOLD + 10 })],
  ['far over the threshold', userLine([{ id: 'b1' }], { stdout: IDS, size: 400_000 })],
  ['several results', userLine([{ id: 'b1' }, { id: 'b2', isError: true }, { id: 'b3' }], { stdout: IDS, size: 60_000 })],
  ['an error and an interrupt', userLine([{ id: 'b1', isError: true }], { size: 50_000, tur: { stdout: IDS, interrupted: true, gitOperation: { commit: { sha: SHA } } } })],
  ['nested result content', userLine([{ id: 'b1', content: [{ type: 'text', text: '{"a":[1,{"b":"}"}]} ' + 'y'.repeat(50_000) }, { type: 'image', source: { data: 'z'.repeat(9_000) } }] }], { stdout: IDS })],
  ['ids in the output', userLine([{ id: 'b1' }], { stdout: IDS.repeat(400), size: 70_000 })],
  ['ids only in an unrelated result', userLine([{ id: 'b1', content: IDS.repeat(2_000) }, { id: 'b2', content: 'plain' }], { tur: { stdout: 'no ids here' } })],
  ['text before the results', userLine([{ id: 'b1' }], { stdout: IDS, size: 50_000, extra: [{ type: 'text', text: 'see [main 1a2b3c4] here' }] })],
  ['no tool result at all', JSON.stringify({ type: 'user', sessionId: 's1', message: { role: 'user', content: [{ type: 'text', text: 'q'.repeat(50_000) }] }, toolUseResult: { stdout: IDS } })],
  ['string content', JSON.stringify({ type: 'user', sessionId: 's1', message: { role: 'user', content: 'q'.repeat(50_000) }, toolUseResult: { stdout: IDS } })],
  ['toolUseResult before message', JSON.stringify({ type: 'user', toolUseResult: { stdout: IDS + 'w'.repeat(40_000) }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'c' }] } })],
  ['toolUseResult not an object', JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'c'.repeat(40_000) }] }, toolUseResult: 'Error: ' + IDS })],
  ['duplicate keys', `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"b1","tool_use_id":"b9","content":"${'d'.repeat(40_000)}"}]},"toolUseResult":{"stdout":"[main 0f1e2d3] x"},"toolUseResult":{"stdout":"[main 9a8b7c6] y"}}`],
  ['escaped keys', `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool\\u005fuse_id":"b1","tool_use_id":"b2","content":"${'d'.repeat(40_000)}"}]},"toolUse\\u0052esult":{"stdout":"[main 0f1e2d3] x"}}`],
  ['all twelve root fields first', JSON.stringify({ type: 'user', timestamp: 't', sessionId: 's', cwd: '/r', gitBranch: 'b', attachment: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'e'.repeat(40_000) }] }, isSidechain: true, promptSource: 'x', version: '2.1.0', effort: 'high', perTurnEffort: null, toolUseResult: { stdout: IDS } })],
  ['assistant line over the threshold', assistantLine('m1', [{ id: 'b1', command: 'git commit -m x' }], 'p'.repeat(40_000))],
]

const malformed: Array<[string, string]> = [
  ['truncated in the result', userLine([{ id: 'b1' }], { stdout: IDS, size: 50_000 }).slice(0, 20_000 + THRESHOLD)],
  ['truncated in toolUseResult', (() => { const l = userLine([{ id: 'b1', content: 'c'.repeat(40_000) }], { stdout: IDS.repeat(50) }); return l.slice(0, l.length - 200) })()],
  ['unterminated result block', `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"b1","content":"${'d'.repeat(40_000)}"`],
  ['stray bytes between members', `{"type":"user", x "message":{"role":"user","content":[ 7, {"type":"tool_result","tool_use_id":"b1","content":"${'d'.repeat(40_000)}"} ,, ]}, "toolUseResult" {"stdout":"[main 0f1e2d3] x"}, "toolUseResult":{"stdout":"[main 0f1e2d3] x"}}`],
  ['bad value', `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"b1","content":"${'d'.repeat(40_000)}"}]},"oops":,"toolUseResult":{"stdout":"[main 0f1e2d3] x"}}`],
  ['no type', JSON.stringify({ message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'c'.repeat(40_000) }] }, toolUseResult: { stdout: IDS } })],
  ['leading whitespace', '  \t' + userLine([{ id: 'b1' }], { stdout: IDS, size: 50_000 })],
  ['not an object', '[' + 'x'.repeat(40_000) + ']'],
]

describe('a large user line is scanned once for its tool results', () => {
  for (const [name, line] of [...table, ...malformed]) {
    it(`gives the same entry, result and metadata as main: ${name}`, () => {
      for (const form of bothForms(line)) expectLineParity(form)
    })
  }

  it('gives the same answer as main for invalid UTF-8 in a large line', () => {
    const line = Buffer.from(userLine([{ id: 'b1' }], { stdout: IDS + '[main 0f1e2d3] é ', size: 60_000 }))
    for (const at of [line.indexOf('é'), line.indexOf('b1'), 100, line.length - 50]) {
      const broken = Buffer.from(line)
      broken[at] = 0xc3
      broken[at + 1] = 0x28
      expectLineParity(broken)
      expectLineParity(Buffer.concat([broken.subarray(0, at), Buffer.from([0xff, 0xfe, 0xe2, 0x82]), broken.subarray(at)]))
    }
  })

  it('stays the same as main on a few thousand random lines', () => {
    const rnd = random(20261213)
    for (let n = 0; n < 3_000; n++) expectLineParity(randomLine(rnd, n))
  })
})

describe('commit ids are searched only for results whose call may use them', () => {
  let dir: string
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'codeburn-printed-')) })
  afterAll(async () => { await rm(dir, { recursive: true, force: true }) })

  async function expectFileParity(name: string, lines: Array<string | Buffer>): Promise<void> {
    const file = join(dir, `${name}.jsonl`)
    await writeFile(file, Buffer.concat(lines.flatMap(l => [Buffer.from(l), Buffer.from('\n')])))
    const tracker = { lastCompleteLineOffset: 0 }
    const toolResultMeta = new Map<string, ToolResultMeta>()
    const sessionMeta = emptySessionMeta()
    const entries = await main.parseClaudeEntries(file, tracker, undefined, { toolResultMeta, sessionMeta })
    const parsed = await parseClaudeFileFull(file, new Set())
    if (!entries) {
      expect(parsed).toBeNull()
      return
    }
    expect(parsed!.lastCompleteLineOffset).toBe(tracker.lastCompleteLineOffset)
    same(parsed!.turns, parsedTurnsToCachedTurns(groupIntoTurns(dedupeStreamingMessageIds(entries), new Set(), toolResultMeta)))
    same([parsed!.title, parsed!.prLinks, parsed!.agentSpawnLinks], [sessionMeta.title, sessionMeta.prLinks.length ? sessionMeta.prLinks : undefined, Object.keys(sessionMeta.agentSpawnLinks).length ? sessionMeta.agentSpawnLinks : undefined])
  }

  const printedOf = async (name: string, lines: string[]) => {
    await expectFileParity(name, lines)
    return (await parseClaudeFileFull(join(dir, `${name}.jsonl`), new Set()))!.turns.flatMap(t => t.calls.flatMap(c => (c.toolSequence ?? []).flat().map(tool => tool.printed ?? null)))
  }

  it('keeps the printed ids of a git commit, large or small', async () => {
    expect(await printedOf('commit-small', [
      assistantLine('m1', [{ id: 'b1', command: 'git add . && git commit -m x' }]),
      userLine([{ id: 'b1' }], { stdout: IDS }),
    ])).toEqual([['0f1e2d3', 'deadbeef1', 'cafe123']])
    expect(await printedOf('commit-large', [
      assistantLine('m1', [{ id: 'b1', command: 'git -C /repo commit -m x' }]),
      userLine([{ id: 'b1' }], { stdout: IDS, size: 80_000 }),
    ])).toEqual([['0f1e2d3', 'deadbeef1', 'cafe123']])
  })

  it('gives no printed ids to other calls, whatever their output', async () => {
    expect(await printedOf('other', [
      assistantLine('m1', [{ id: 'b1', command: 'git log --oneline' }]),
      userLine([{ id: 'b1' }], { stdout: IDS }),
      assistantLine('m2', [{ id: 'b2', command: 'ls' }]),
      userLine([{ id: 'b2' }], { stdout: IDS, size: 50_000 }),
    ])).toEqual([null, null])
  })

  it('searches a result that comes before its call', async () => {
    expect(await printedOf('result-first', [
      userLine([{ id: 'b1' }], { stdout: IDS }),
      assistantLine('m1', [{ id: 'b1', command: 'git commit -m x' }]),
    ])).toEqual([['0f1e2d3', 'deadbeef1', 'cafe123']])
  })

  it('reads the file again when a call id seen before as another command comes back as a git commit', async () => {
    expect(await printedOf('reused-id', [
      assistantLine('m1', [{ id: 'b1', command: 'ls' }]),
      userLine([{ id: 'b1' }], { stdout: IDS }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'kept once' }),
      JSON.stringify({ type: 'pr-link', prUrl: 'https://github.com/o/r/pull/1' }),
      assistantLine('m2', [{ id: 'b1', command: 'git commit -m x' }]),
    ])).toEqual([null, ['0f1e2d3', 'deadbeef1', 'cafe123']])
  })

  it('matches main on files of random lines', async () => {
    const rnd = random(4242)
    for (let f = 0; f < 40; f++) {
      const lines: Array<string | Buffer> = []
      for (let n = 0; n < 60; n++) lines.push(randomLine(rnd, n))
      await expectFileParity(`random-${f}`, lines)
    }
  })
})

describe('scan facts read every line as main did', () => {
  let dir: string
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'codeburn-scan-facts-')) })
  afterAll(async () => {
    vi.doUnmock('../src/parser.js')
    vi.resetModules()
    await rm(dir, { recursive: true, force: true })
  })

  it('gives the same optimize scan facts with main\'s line parse and the new one', async () => {
    const files: string[] = []
    const write = async (name: string, lines: Array<string | Buffer>) => {
      const file = join(dir, `${name}.jsonl`)
      await writeFile(file, Buffer.concat(lines.flatMap(l => [Buffer.from(l), Buffer.from('\n')])))
      files.push(file)
    }
    for (const [i, [, line]] of [...table, ...malformed].entries()) await write(`table-${i}`, [line])
    const rnd = random(99)
    for (let f = 0; f < 50; f++) await write(`random-${f}`, Array.from({ length: 60 }, (_, n) => randomLine(rnd, n)))
    const forked = (line: string) => line.replace('{', '{"forkedFrom":{"sessionId":"s0","messageUuid":"u0"},')
    await write('forked', [
      forked(assistantLine('m1', [{ id: 'b1', command: 'git commit -m x' }], 'p'.repeat(40_000))),
      forked(userLine([{ id: 'b1' }], { stdout: IDS, size: 50_000 })),
      forked(assistantLine('m2', [{ id: 'b2', command: 'cat a.txt' }])),
      forked(userLine([{ id: 'b2' }], { stdout: 'ok' })),
    ])

    const facts = async () => {
      const { scanJsonlFile } = await import('../src/optimize.js')
      return Promise.all(files.map(f => scanJsonlFile(f, 'p', undefined, 0)))
    }
    vi.resetModules()
    const current = await facts()
    vi.resetModules()
    vi.doMock('../src/parser.js', async (importOriginal) => ({ ...await importOriginal<typeof import('../src/parser.js')>(), parseJsonlLine: main.parseJsonlLine }))
    const before = await facts()

    expect(current.reduce((n, r) => n + r.calls.length, 0)).toBeGreaterThan(1_000)
    same(current, before)
  })
})

function random(seed: number): () => number {
  let s = seed
  return () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0
    return s / 2 ** 32
  }
}

function randomLine(rnd: () => number, n: number): string | Buffer {
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]!
  const id = () => `t${Math.floor(rnd() * 12)}`
  const words = ['ok', 'deadbeef', 'cafe123', '1234567', '[main 0f1e2d3] x', '\n[dev a1b2c3d4] y\n', 'ABCDEF1', 'abc', '"q"', '\\', 'é', '{', ']']
  const stdout = () => Array.from({ length: Math.floor(rnd() * 30) }, () => pick(words)).join(pick([' ', '\n', '']))
  const size = pick([undefined, undefined, THRESHOLD - 5, THRESHOLD + 5, 33_000 + Math.floor(rnd() * 60_000)])
  const kind = rnd()
  let line: string
  if (kind < 0.35) {
    line = assistantLine(`m${n}`, Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => ({ id: id(), command: pick(['git commit -m x', 'git status', 'ls -la', 'cd a && git commit -am y', 'echo git commit']) })), size ? 'p'.repeat(size) : '')
  } else if (kind < 0.9) {
    const results = Array.from({ length: rnd() < 0.8 ? 1 : 2 + Math.floor(rnd() * 3) }, () => ({ id: id(), ...(rnd() < 0.2 ? { isError: rnd() < 0.5 } : {}), ...(rnd() < 0.3 ? { content: stdout() } : {}) }))
    const tur = rnd() < 0.2 ? { stdout: stdout(), interrupted: rnd() < 0.5, ...(rnd() < 0.3 ? { gitOperation: { commit: { sha: SHA } } } : {}) } : undefined
    line = userLine(results, { stdout: stdout(), ...(size ? { size } : {}), ...(tur ? { tur } : {}) })
  } else {
    line = JSON.stringify({ type: pick(['ai-title', 'pr-link', 'system', 'user']), aiTitle: 'title ' + n, prUrl: `https://github.com/o/r/pull/${n}`, message: { role: 'user', content: 'r'.repeat(size ?? 10) } })
  }
  const cut = rnd()
  if (cut < 0.05) line = line.slice(0, Math.floor(line.length * rnd()))
  if (cut > 0.97) {
    const buf = Buffer.from(line)
    buf[Math.floor(rnd() * buf.length)] = 0xff
    return buf
  }
  return rnd() < 0.5 ? Buffer.from(line) : line
}
