import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { calculateCost } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import {
  ANTIGRAVITY_CACHE_VERSION,
  ANTIGRAVITY_LEGACY_CACHE_FILE,
  antigravityCacheFileName,
  buildCallsFromGeneratorMetadata,
  createAntigravityProvider,
  flushAntigravityCache,
  normalizePricingModel,
} from '../src/providers/antigravity.js'
import type { ParsedProviderCall } from '../src/providers/types.js'
import { isSqliteAvailable } from '../src/sqlite.js'
import type { DateRange } from '../src/types.js'

const requireForTest = createRequire(import.meta.url)

type TestDb = {
  exec(sql: string): void
  prepare(sql: string): { run(...params: unknown[]): void }
  close(): void
}

type Field = [number, number | string | Buffer | undefined]
type Usage = { input?: number; output?: number; thinking?: number; response?: number; cacheRead?: number; id?: string }
type Step = { idx: number; type: number; meta: Buffer; payload?: Buffer }

const PRO = 'gemini-3.1-pro-high'
const FLASH = 'gemini-3-flash'

function varint(n: number): number[] {
  const out: number[] = []
  while (n > 127) {
    out.push((n & 127) | 128)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return out
}

function msg(...fields: Field[]): Buffer {
  const out: number[] = []
  for (const [field, value] of fields) {
    if (value === undefined) continue
    if (typeof value === 'number') {
      out.push(...varint(field * 8), ...varint(value))
      continue
    }
    const bytes = typeof value === 'string' ? Buffer.from(value) : value
    out.push(...varint(field * 8 + 2), ...varint(bytes.length), ...bytes)
  }
  return Buffer.from(out)
}

const time = (iso: string) => msg([1, Math.floor(Date.parse(iso) / 1000)])

const usage = (u: Usage) => msg([2, u.input], [3, u.output], [5, u.cacheRead], [9, u.thinking], [10, u.response], [11, u.id])

function gen(opts: { usage?: Usage; retries?: Array<{ usage: Usage; reason?: number }>; model: string; steps: number[]; at: string; modelEnum?: string; fullModel?: string }): Buffer {
  const chat = msg(
    [4, opts.usage && usage(opts.usage)],
    [9, msg([4, time(opts.at)])],
    ...(opts.retries ?? []).map((retry): Field => [17, msg([2, usage(retry.usage)], [5, retry.reason])]),
    [19, opts.model],
    [20, opts.modelEnum && msg([1, 'model_enum'], [2, opts.modelEnum])],
    [22, opts.fullModel],
  )
  return msg([1, chat], [2, Buffer.from(opts.steps.flatMap(varint))])
}

const stepMeta = (at: string, u?: Usage, model?: string) => msg([1, time(at)], [9, u && usage(u)], [24, model && msg([8, model])])

function createDb(path: string, opts: { gens: Buffer[]; steps?: Step[]; parent?: string; references?: Array<{ type: number; id: string; step?: number }> }): void {
  const { DatabaseSync: Database } = requireForTest('node:sqlite')
  const db = new Database(path) as TestDb
  try {
    db.exec('CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))')
    db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, metadata blob, step_payload blob, PRIMARY KEY (idx))')
    db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))')
    db.exec('CREATE TABLE parent_references (idx integer, data blob, PRIMARY KEY (idx))')
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
      'main',
      msg([1, msg([1, 'file:///tmp/agy-usage-project'])], [5, opts.parent]),
    )
    opts.gens.forEach((data, idx) => db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(idx, data, data.length))
    for (const step of opts.steps ?? []) {
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(step.idx, step.type, 3, step.meta, step.payload ?? null)
    }
    ;(opts.references ?? []).forEach((ref, idx) => db.prepare('INSERT INTO parent_references (idx, data) VALUES (?, ?)').run(idx, msg([2, ref.step], [5, ref.type], [6, ref.id])))
  } finally {
    db.close()
  }
}

const cost = (model: string, input: number, output: number, cacheRead: number) =>
  calculateCost(normalizePricingModel(model), input, output, 0, cacheRead, 0, 'standard', 0, 'antigravity')

let home: string
let conversations: string
const previous: Record<string, string | undefined> = {}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-agy-usage-'))
  // antigravity-cli: no CLI language server runs during tests, even where the app does.
  conversations = join(home, '.gemini', 'antigravity-cli', 'conversations')
  await mkdir(conversations, { recursive: true })
  for (const key of ['HOME', 'USERPROFILE', 'CODEBURN_CACHE_DIR']) previous[key] = process.env[key]
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['CODEBURN_CACHE_DIR'] = join(home, 'cache')
})

afterEach(async () => {
  clearSessionCache()
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(home, { recursive: true, force: true })
})

async function readCalls(id: string): Promise<ParsedProviderCall[]> {
  const parser = createAntigravityProvider().createSessionParser(
    { path: join(conversations, `${id}.db`), project: 'antigravity-cli', provider: 'antigravity' },
    new Set(),
  )
  const calls: ParsedProviderCall[] = []
  for await (const call of parser.parse()) calls.push(call)
  return calls
}

describe('Antigravity compaction steps', () => {
  it('counts a compaction step as one call with exactly its tokens, model and time, and never the copy on a response step', async () => {
    if (!isSqliteAvailable()) return
    const main: Usage = { input: 1000, output: 300, thinking: 100, response: 200, cacheRead: 500, id: 'resp-1' }
    const compaction: Usage = { input: 40000, output: 900, thinking: 400, response: 500, cacheRead: 1200 }
    createDb(join(conversations, 'compact.db'), {
      gens: [gen({ usage: main, model: PRO, steps: [1, 2], at: '2026-11-20T10:00:00Z' })],
      steps: [
        { idx: 1, type: 15, meta: stepMeta('2026-11-20T10:00:00Z', main, PRO) },
        { idx: 2, type: 21, meta: stepMeta('2026-11-20T10:00:05Z') },
        { idx: 3, type: 23, meta: stepMeta('2026-11-20T10:05:00Z', compaction, FLASH) },
      ],
    })

    const calls = await readCalls('compact')

    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatchObject({ model: PRO, inputTokens: 1000, outputTokens: 200, reasoningTokens: 100, cacheReadInputTokens: 500, deduplicationKey: 'antigravity:compact:resp-1' })
    expect(calls[1]).toMatchObject({
      model: FLASH,
      inputTokens: 40000,
      outputTokens: 500,
      reasoningTokens: 400,
      cacheReadInputTokens: 1200,
      cacheCreationInputTokens: 0,
      timestamp: '2026-11-20T10:05:00.000Z',
      deduplicationKey: 'antigravity:compact:checkpoint:3',
      sessionId: 'compact',
    })
    expect(calls[1]!.costUSD).toBeGreaterThan(0)
    expect(calls[1]!.costUSD).toBe(cost(FLASH, 40000, 900, 1200))

    // The per-step transcript beside the conversation records the same usage.
    const logs = join(home, '.gemini', 'antigravity-cli', 'brain', 'compact', '.system_generated', 'logs')
    await mkdir(logs, { recursive: true })
    const lines = [
      { step_index: 0, type: 'USER_INPUT', content: 'go' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 500, output_tokens: 300 },
      { step_index: 2, type: 'RUN_COMMAND' },
      { step_index: 3, type: 'CHECKPOINT', input_tokens: 40000, cache_read_tokens: 1200, output_tokens: 900 },
    ]
    await writeFile(join(logs, 'transcript.jsonl'), lines.map(line => JSON.stringify(line)).join('\n'))
    const transcript = (await readFile(join(logs, 'transcript.jsonl'), 'utf-8')).split('\n').map(line => JSON.parse(line) as Record<string, number | undefined>)
    const sumLines = (field: string) => transcript.reduce((total, line) => total + (line[field] ?? 0), 0)
    const sumCalls = (pick: (call: ParsedProviderCall) => number) => calls.reduce((total, call) => total + pick(call), 0)
    expect(sumCalls(call => call.inputTokens)).toBe(sumLines('input_tokens'))
    expect(sumCalls(call => call.cacheReadInputTokens)).toBe(sumLines('cache_read_tokens'))
    expect(sumCalls(call => call.outputTokens + call.reasoningTokens)).toBe(sumLines('output_tokens'))
  })

  it('takes an unnamed compaction model from the last call before it, else the first call after it', async () => {
    if (!isSqliteAvailable()) return
    const compaction: Usage = { input: 5000, output: 100, response: 100 }
    createDb(join(conversations, 'fallback.db'), {
      gens: [
        gen({ usage: { input: 10, output: 1, response: 1, id: 'a' }, model: PRO, steps: [2, 3], at: '2026-11-20T10:00:00Z' }),
        gen({ usage: { input: 20, output: 2, response: 2, id: 'b' }, model: FLASH, steps: [8], at: '2026-11-20T11:00:00Z' }),
      ],
      steps: [
        { idx: 0, type: 23, meta: stepMeta('2026-11-20T09:00:00Z', compaction) },
        { idx: 5, type: 23, meta: stepMeta('2026-11-20T10:30:00Z', compaction) },
        { idx: 10, type: 23, meta: stepMeta('2026-11-20T11:30:00Z', compaction) },
      ],
    })

    const calls = await readCalls('fallback')
    const compactions = calls.filter(call => call.deduplicationKey.includes(':checkpoint:'))

    expect(compactions.map(call => [call.deduplicationKey, call.model, call.inputTokens, call.outputTokens])).toEqual([
      ['antigravity:fallback:checkpoint:0', PRO, 5000, 100],
      ['antigravity:fallback:checkpoint:5', PRO, 5000, 100],
      ['antigravity:fallback:checkpoint:10', FLASH, 5000, 100],
    ])
    expect(compactions[2]!.costUSD).toBe(cost(FLASH, 5000, 100, 0))
    expect(calls).toHaveLength(5)
  })

  it('compares by time when the generation records give no step position', async () => {
    if (!isSqliteAvailable()) return
    const compaction: Usage = { input: 7000, output: 300, thinking: 100, response: 200, cacheRead: 50 }
    createDb(join(conversations, 'by-time.db'), {
      gens: [
        gen({ usage: { input: 10, output: 1, response: 1, id: 'a' }, model: PRO, steps: [], at: '2026-11-20T10:01:40Z' }),
        gen({ usage: { input: 20, output: 2, response: 2, id: 'b' }, model: FLASH, steps: [], at: '2026-11-20T10:01:50Z' }),
      ],
      steps: [{ idx: 0, type: 23, meta: stepMeta('2026-11-20T10:02:00Z', compaction) }],
    })

    const calls = await readCalls('by-time')

    expect(calls).toHaveLength(3)
    expect(calls[2]).toMatchObject({
      model: FLASH,
      inputTokens: 7000,
      outputTokens: 200,
      reasoningTokens: 100,
      cacheReadInputTokens: 50,
      timestamp: '2026-11-20T10:02:00.000Z',
      deduplicationKey: 'antigravity:by-time:checkpoint:0',
    })
    expect(calls[2]!.costUSD).toBe(cost(FLASH, 7000, 300, 50))
  })

  it('gives each compaction the model right before it, by time', async () => {
    if (!isSqliteAvailable()) return
    const compaction: Usage = { input: 5000, output: 100, response: 100 }
    createDb(join(conversations, 'after-each.db'), {
      gens: [
        gen({ usage: { input: 10, output: 1, response: 1, id: 'a' }, model: PRO, steps: [], at: '2026-11-20T10:00:00Z' }),
        gen({ usage: { input: 20, output: 2, response: 2, id: 'b' }, model: FLASH, steps: [], at: '2026-11-20T10:10:00Z' }),
      ],
      steps: [
        { idx: 0, type: 23, meta: stepMeta('2026-11-20T10:05:00Z', compaction) },
        { idx: 1, type: 23, meta: stepMeta('2026-11-20T10:15:00Z', compaction) },
      ],
    })

    const compactions = (await readCalls('after-each')).filter(call => call.deduplicationKey.includes(':checkpoint:'))
    expect(compactions.map(call => call.model)).toEqual([PRO, FLASH])
  })

  it('gives a compaction before any model call the first model after it, by time', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'first.db'), {
      gens: [
        gen({ usage: { input: 10, output: 1, response: 1, id: 'a' }, model: FLASH, steps: [], at: '2026-11-20T10:00:00Z' }),
        gen({ usage: { input: 20, output: 2, response: 2, id: 'b' }, model: PRO, steps: [], at: '2026-11-20T11:00:00Z' }),
      ],
      steps: [{ idx: 0, type: 23, meta: stepMeta('2026-11-20T09:00:00Z', { input: 5000, output: 100, response: 100 }) }],
    })

    const compactions = (await readCalls('first')).filter(call => call.deduplicationKey.includes(':checkpoint:'))
    expect(compactions.map(call => call.model)).toEqual([FLASH])
  })

  it('skips a compaction step in a conversation with no model call', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'lonely.db'), {
      gens: [gen({ model: PRO, steps: [1], at: '2026-11-20T10:00:00Z' })],
      steps: [{ idx: 2, type: 23, meta: stepMeta('2026-11-20T10:05:00Z', { input: 5000, output: 100, response: 100 }) }],
    })

    expect(await readCalls('lonely')).toEqual([])
  })
})

describe('Antigravity failed attempts', () => {
  it('adds every failed attempt to its generation and never the successful one', async () => {
    if (!isSqliteAvailable()) return
    const main: Usage = { input: 2000, output: 150, thinking: 50, response: 100, cacheRead: 3000, id: 'resp-r' }
    createDb(join(conversations, 'retry.db'), {
      gens: [gen({
        usage: main,
        retries: [
          { usage: { ...main } },
          { usage: { input: 1800 }, reason: 1 },
          { usage: { input: 1900, output: 20, response: 20, cacheRead: 100 }, reason: 3 },
        ],
        model: PRO,
        steps: [1],
        at: '2026-11-20T10:00:00Z',
      })],
    })

    const calls = await readCalls('retry')

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      model: PRO,
      inputTokens: 5700,
      outputTokens: 120,
      reasoningTokens: 50,
      cacheReadInputTokens: 3100,
      deduplicationKey: 'antigravity:retry:resp-r',
    })
    expect(calls[0]!.costUSD).toBe(cost(PRO, 5700, 170, 3100))
  })

  it('yields one call for a generation that only failed, and none for one with only a successful entry', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'failed.db'), {
      gens: [
        gen({ usage: { id: 'resp-f' }, retries: [{ usage: { input: 700, output: 30, response: 30 }, reason: 2 }], model: PRO, steps: [1], at: '2026-11-20T10:00:00Z' }),
        gen({ retries: [{ usage: { input: 900, output: 40, response: 40 } }], model: PRO, steps: [2], at: '2026-11-20T10:01:00Z' }),
        gen({ usage: { input: 50, output: 5, response: 5, id: 'resp-ok' }, model: PRO, steps: [3], at: '2026-11-20T10:02:00Z' }),
      ],
    })

    const calls = await readCalls('failed')

    expect(calls.map(call => [call.deduplicationKey, call.inputTokens, call.outputTokens])).toEqual([
      ['antigravity:failed:resp-f', 700, 30],
      ['antigravity:failed:resp-ok', 50, 5],
    ])
    expect(calls[0]!.costUSD).toBe(cost(PRO, 700, 30, 0))
  })
})

describe('Antigravity generations copied into another conversation', () => {
  const range: DateRange = { start: new Date('2026-01-01T00:00:00Z'), end: new Date('2027-12-31T23:59:59Z') }
  const shared = (at = '2026-11-20T10:00:00Z') => gen({ usage: { input: 1000, output: 100, response: 100, id: 'shared-1' }, model: PRO, steps: [1], at })
  const own = (id: string, input: number) => gen({ usage: { input, output: 10, response: 10, id }, model: PRO, steps: [2], at: '2026-11-21T10:00:00Z' })

  async function served(): Promise<Array<[string, string, number]>> {
    clearSessionCache()
    const projects = await parseAllSessions(range, 'antigravity')
    return projects
      .flatMap(project => project.sessions.flatMap(session => session.turns.flatMap(turn =>
        turn.assistantCalls.map((call): [string, string, number] => [session.sessionId, call.deduplicationKey, call.usage.inputTokens]))))
      .sort((a, b) => a[1].localeCompare(b[1]))
  }

  const expectedParentAndCopy = [
    ['aa-copy', 'antigravity:aa-copy:copy-2', 30],
    ['zz-parent', 'antigravity:zz-parent:parent-2', 20],
    ['zz-parent', 'antigravity:zz-parent:shared-1', 1000],
  ]

  for (const [label, link] of [
    ['a fork reference', { references: [{ type: 2, id: 'zz-parent' }] }],
    ['a battle reference', { references: [{ type: 3, id: 'zz-parent' }] }],
    ['a helper fork reference', { references: [{ type: 6, id: 'zz-parent' }] }],
    ['the parent named in its metadata', { parent: 'zz-parent' }],
  ] as const) {
    it(`counts a copied generation once, in the parent, when the copy carries ${label}`, async () => {
      if (!isSqliteAvailable()) return
      const parentPath = join(conversations, 'zz-parent.db')
      const copyPath = join(conversations, 'aa-copy.db')
      createDb(parentPath, { gens: [shared(), own('parent-2', 20)] })
      createDb(copyPath, { gens: [shared(), own('copy-2', 30)], ...link })

      const cold = await served()
      expect(cold).toEqual(expectedParentAndCopy)
      expect(await served()).toEqual(cold)

      // A warm read after either file changes alone keeps the same answer.
      const later = new Date(Date.now() + 60_000)
      await utimes(parentPath, later, later)
      expect(await served()).toEqual(cold)
      await utimes(copyPath, later, new Date(later.getTime() + 60_000))
      expect(await served()).toEqual(cold)
    })
  }

  const compactionAt = (idx: number, input: number): Step => ({ idx, type: 23, meta: stepMeta('2026-11-20T10:30:00Z', { input, output: 10, response: 10 }) })

  it('counts a compaction a copy inherited from before the fork point in the parent only, and one from the fork point on in the copy', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'zz-parent.db'), { gens: [shared()], steps: [compactionAt(3, 4000)] })
    createDb(join(conversations, 'aa-copy.db'), {
      gens: [shared()],
      steps: [compactionAt(3, 4000), compactionAt(4, 4100), compactionAt(5, 4200), compactionAt(7, 4300)],
      references: [{ type: 2, id: 'zz-parent', step: 5 }],
    })

    const both = await served()
    expect(both).toEqual([
      ['aa-copy', 'antigravity:aa-copy:checkpoint:5', 4200],
      ['aa-copy', 'antigravity:aa-copy:checkpoint:7', 4300],
      ['zz-parent', 'antigravity:zz-parent:checkpoint:3', 4000],
      ['zz-parent', 'antigravity:zz-parent:shared-1', 1000],
    ])
    expect(await served()).toEqual(both)

    await rm(join(conversations, 'zz-parent.db'))
    expect((await served()).map(row => row[1])).toEqual([
      'antigravity:aa-copy:checkpoint:3',
      'antigravity:aa-copy:checkpoint:4',
      'antigravity:aa-copy:checkpoint:5',
      'antigravity:aa-copy:checkpoint:7',
      'antigravity:aa-copy:shared-1',
    ])
  })

  it('without a fork point, drops a copy\'s compaction only where the parent has one at the same step with the same usage', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'zz-parent.db'), { gens: [shared()], steps: [compactionAt(3, 4000), compactionAt(8, 4000)] })
    createDb(join(conversations, 'aa-copy.db'), {
      gens: [shared()],
      steps: [compactionAt(3, 4000), compactionAt(6, 4000), compactionAt(8, 4500)],
      parent: 'zz-parent',
    })

    expect(await served()).toEqual([
      ['aa-copy', 'antigravity:aa-copy:checkpoint:6', 4000],
      ['aa-copy', 'antigravity:aa-copy:checkpoint:8', 4500],
      ['zz-parent', 'antigravity:zz-parent:checkpoint:3', 4000],
      ['zz-parent', 'antigravity:zz-parent:checkpoint:8', 4000],
      ['zz-parent', 'antigravity:zz-parent:shared-1', 1000],
    ])
  })

  it('keeps the copied records in the copy when the parent database is not on disk', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'aa-copy.db'), { gens: [shared(), own('copy-2', 30)], references: [{ type: 2, id: 'zz-parent' }] })

    expect(await served()).toEqual([
      ['aa-copy', 'antigravity:aa-copy:copy-2', 30],
      ['aa-copy', 'antigravity:aa-copy:shared-1', 1000],
    ])
  })

  it('counts a generation two unrelated conversations hold in the earliest record, then the smaller id', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'aa-one.db'), { gens: [shared('2026-11-20T10:00:05Z')] })
    createDb(join(conversations, 'bb-two.db'), { gens: [shared('2026-11-20T10:00:00Z')] })
    createDb(join(conversations, 'cc-three.db'), { gens: [shared('2026-11-20T10:00:00Z')] })

    expect(await served()).toEqual([['bb-two', 'antigravity:bb-two:shared-1', 1000]])
  })

  it('leaves conversations that share nothing as they were', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'aa-one.db'), { gens: [own('one-1', 11)] })
    createDb(join(conversations, 'bb-two.db'), { gens: [own('two-1', 22)], references: [{ type: 2, id: 'aa-one' }] })

    expect(await served()).toEqual([
      ['aa-one', 'antigravity:aa-one:one-1', 11],
      ['bb-two', 'antigravity:bb-two:two-1', 22],
    ])
  })
})

describe('Antigravity results carried over from an older cache version', () => {
  const range: DateRange = { start: new Date('2026-01-01T00:00:00Z'), end: new Date('2027-12-31T23:59:59Z') }
  const N = ANTIGRAVITY_CACHE_VERSION
  const cacheDir = () => join(home, 'cache')

  // A .pb conversation reads only through the RPC, which never runs for antigravity-cli in tests.
  const rpcCalls = (id: string, input: number, responseId = 'r1') => buildCallsFromGeneratorMetadata(id, [{
    chatModel: {
      model: PRO,
      usage: { model: PRO, inputTokens: String(input), outputTokens: '30', thinkingOutputTokens: '10', responseOutputTokens: '20', cacheReadTokens: '7', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', responseId },
      chatStartMetadata: { createdAt: '2026-11-20T10:00:00Z' },
    },
  }], {}, 'first prompt')

  async function writeResults(name: string, version: number, cascades: Record<string, object[]>): Promise<void> {
    await mkdir(cacheDir(), { recursive: true })
    const entries = Object.entries(cascades).map(([id, calls]) => [id, { mtimeMs: 1, sizeBytes: 6, calls }])
    await writeFile(join(cacheDir(), name), JSON.stringify({ version, cascades: Object.fromEntries(entries) }))
  }
  const writeOlder = (version: number, cascades: Record<string, object[]>) => writeResults(antigravityCacheFileName(version), version, cascades)

  async function pbCalls(id: string): Promise<ParsedProviderCall[]> {
    const parser = createAntigravityProvider().createSessionParser(
      { path: join(conversations, `${id}.pb`), project: 'antigravity-cli', provider: 'antigravity' },
      new Set(),
    )
    const calls: ParsedProviderCall[] = []
    for await (const call of parser.parse()) calls.push(call)
    return calls
  }

  async function served(): Promise<Array<[string, string, number]>> {
    clearSessionCache()
    const projects = await parseAllSessions(range, 'antigravity')
    return projects
      .flatMap(project => project.sessions.flatMap(session => session.turns.flatMap(turn =>
        turn.assistantCalls.map((call): [string, string, number] => [session.sessionId, call.deduplicationKey, call.usage.inputTokens]))))
      .sort((a, b) => a[1].localeCompare(b[1]))
  }

  for (const [label, layout, expected] of [
    ['only the version two back', [[N - 2, 100]], [['old-pb', 'antigravity:old-pb:r1', 100]]],
    ['only the version three back', [[N - 3, 300]], [['old-pb', 'antigravity:old-pb:r1', 300]]],
    ['the versions one and two back', [[N - 2, 100], [N - 1, 200]], [['old-pb', 'antigravity:old-pb:r1', 200]]],
    ['no older file', [], []],
  ] as const) {
    it(`serves an unreadable conversation from the newest older file with ${label}`, async () => {
      await writeFile(join(conversations, 'old-pb.pb'), 'opaque')
      for (const [version, input] of layout) await writeOlder(version, { 'old-pb': rpcCalls('old-pb', input) })

      expect(await served()).toEqual(expected)
      // The carried entry is now in the current file and stays there.
      expect(await served()).toEqual(expected)
    })
  }

  it('serves each unreadable conversation from the newest older file that holds it', async () => {
    for (const id of ['old-pb', 'newer-pb']) await writeFile(join(conversations, `${id}.pb`), 'opaque')
    await writeOlder(N - 3, { 'old-pb': rpcCalls('old-pb', 300), 'newer-pb': rpcCalls('newer-pb', 3) })
    await writeOlder(N - 1, { 'newer-pb': rpcCalls('newer-pb', 100) })

    expect(await served()).toEqual([['newer-pb', 'antigravity:newer-pb:r1', 100], ['old-pb', 'antigravity:old-pb:r1', 300]])
  })

  it('keeps a carried call\'s usage, model, time, keys and prompt exactly as stored', async () => {
    await writeFile(join(conversations, 'old-pb.pb'), 'opaque')
    const stored = rpcCalls('old-pb', 1234)
    await writeOlder(N - 2, { 'old-pb': stored })

    expect(await pbCalls('old-pb')).toEqual([{ ...stored[0], project: 'antigravity-cli' }])
  })

  it('never carries from the unsuffixed file older binaries own', async () => {
    await writeFile(join(conversations, 'old-pb.pb'), 'opaque')
    await writeResults(ANTIGRAVITY_LEGACY_CACHE_FILE, N - 2, { 'old-pb': rpcCalls('old-pb', 50) })
    expect(await served()).toEqual([])
  })

  it('skips a damaged older file, or one holding another version, and uses the next older one', async () => {
    await writeFile(join(conversations, 'old-pb.pb'), 'opaque')
    await mkdir(cacheDir(), { recursive: true })
    await writeFile(join(cacheDir(), antigravityCacheFileName(N - 1)), '{"version":')
    await writeResults(antigravityCacheFileName(N - 2), N - 5, { 'old-pb': rpcCalls('old-pb', 999) })
    await writeOlder(N - 3, { 'old-pb': rpcCalls('old-pb', 300) })

    expect(await served()).toEqual([['old-pb', 'antigravity:old-pb:r1', 300]])
  })

  it('drops every field the current format does not write for such a call, on serve and on disk', async () => {
    await writeFile(join(conversations, 'old-pb.pb'), 'opaque')
    const clean = rpcCalls('old-pb', 100)[0]!
    await writeOlder(N - 2, {
      'old-pb': [{
        ...clean,
        tools: ['run_command'],
        bashCommands: ['curl -H "Authorization: Bearer SECRET-1"'],
        toolSequence: [[{ tool: 'Bash', command: 'curl -H "Authorization: Bearer SECRET-2"' }]],
        gitBranch: 'SECRET-3',
        prLinks: ['https://example.com/SECRET-4'],
        commandLine: 'SECRET-5',
      }],
    })

    expect(await pbCalls('old-pb')).toEqual([{ ...clean, project: 'antigravity-cli' }])
    await flushAntigravityCache(undefined, cacheDir())
    const current = await readFile(join(cacheDir(), antigravityCacheFileName()), 'utf-8')
    expect(JSON.parse(current).cascades['old-pb'].calls).toEqual([{ ...clean, project: 'antigravity-cli' }])
    expect(current).not.toContain('SECRET')
  })

  it('serves the current file\'s entry when it has one, and carries a missing one from an older file', async () => {
    await writeFile(join(conversations, 'kept-pb.pb'), 'opaque')
    await writeFile(join(conversations, 'missing-pb.pb'), 'opaque')
    await writeResults(antigravityCacheFileName(), N, { 'kept-pb': rpcCalls('kept-pb', 40) })
    await writeOlder(N - 2, { 'kept-pb': rpcCalls('kept-pb', 400), 'missing-pb': rpcCalls('missing-pb', 500) })

    expect(await served()).toEqual([
      ['kept-pb', 'antigravity:kept-pb:r1', 40],
      ['missing-pb', 'antigravity:missing-pb:r1', 500],
    ])
  })

  it('reads a readable conversation fresh, and reads an older file only when needed and once', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'aa-db.db'), { gens: [gen({ usage: { input: 11, output: 10, response: 10, id: 'fresh-1' }, model: PRO, steps: [1], at: '2026-11-21T10:00:00Z' })] })
    expect(await readCalls('aa-db')).toHaveLength(1)

    // Written after the readable conversation was read: had that read loaded the older file, this one would be missed.
    await writeOlder(N - 1, { 'aa-db': rpcCalls('aa-db', 999, 'stale-1'), 'one-pb': rpcCalls('one-pb', 100), 'two-pb': rpcCalls('two-pb', 200) })
    await writeFile(join(conversations, 'one-pb.pb'), 'opaque')
    await writeFile(join(conversations, 'two-pb.pb'), 'opaque')
    expect((await pbCalls('one-pb')).map(call => call.inputTokens)).toEqual([100])

    await writeOlder(N - 1, { 'two-pb': rpcCalls('two-pb', 777) })
    expect((await pbCalls('two-pb')).map(call => call.inputTokens)).toEqual([200])

    expect((await served()).filter(row => row[0] === 'aa-db')).toEqual([['aa-db', 'antigravity:aa-db:fresh-1', 11]])
  })

  const sharedGen = (id = 'shared-1') => gen({ usage: { input: 1000, output: 100, response: 100, id }, model: PRO, steps: [1], at: '2026-11-20T10:00:00Z' })

  it('counts a response id a carried call shares with a readable database once, from the database, and keeps the carried call no database holds', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'zz-db.db'), { gens: [sharedGen()] })
    await writeFile(join(conversations, 'aa-carried.pb'), 'opaque')
    await writeOlder(N - 2, { 'aa-carried': [...rpcCalls('aa-carried', 999, 'shared-1'), ...rpcCalls('aa-carried', 50, 'own-1')] })

    const expected = [
      ['aa-carried', 'antigravity:aa-carried:own-1', 50],
      ['zz-db', 'antigravity:zz-db:shared-1', 1000],
    ]
    expect(await served()).toEqual(expected)
    expect(await served()).toEqual(expected)
  })

  it('counts a response id two readable databases and a carried call hold once, in the database the copy rule picks', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'zz-parent.db'), { gens: [sharedGen()] })
    createDb(join(conversations, 'bb-copy.db'), { gens: [sharedGen()], references: [{ type: 2, id: 'zz-parent' }] })
    await writeFile(join(conversations, 'aa-carried.pb'), 'opaque')
    await writeOlder(N - 2, { 'aa-carried': rpcCalls('aa-carried', 999, 'shared-1') })

    expect(await served()).toEqual([['zz-parent', 'antigravity:zz-parent:shared-1', 1000]])
  })

  it('never drops a carried call that has no response id', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'zz-db.db'), { gens: [gen({ usage: { input: 1000, output: 100, response: 100 }, model: PRO, steps: [1], at: '2026-11-20T10:00:00Z' })] })
    await writeFile(join(conversations, 'aa-carried.pb'), 'opaque')
    await writeOlder(N - 2, { 'aa-carried': rpcCalls('aa-carried', 999, '') })

    expect(await served()).toEqual([
      ['aa-carried', 'antigravity:aa-carried:0', 999],
      ['zz-db', 'antigravity:zz-db:0', 1000],
    ])
  })
})

describe('Antigravity turns, tools and models', () => {
  const range: DateRange = { start: new Date('2026-01-01T00:00:00Z'), end: new Date('2027-12-31T23:59:59Z') }
  const prompt = (idx: number, at: string, text: string): Step => ({ idx, type: 14, meta: stepMeta(at), payload: msg([19, msg([2, text])]) })
  const plain = (idx: number, at: string): Step => ({ idx, type: 15, meta: stepMeta(at) })
  const tool = (idx: number, name: string, args: object): Step => ({
    idx, type: 132, meta: msg([1, time('2026-11-20T10:00:00Z')], [4, msg([1, `call-${idx}`], [2, name], [3, JSON.stringify(args)])]),
  })
  const call = (id: string, steps: number[], at: string, input = 100) => gen({ usage: { input, output: 30, thinking: 10, response: 20, cacheRead: 7, id }, model: PRO, steps, at })

  async function session(id: string) {
    clearSessionCache()
    const projects = await parseAllSessions(range, 'antigravity')
    return projects.flatMap(project => project.sessions).find(s => s.sessionId === id)!
  }

  async function writeTranscript(id: string, firstPrompt: string): Promise<void> {
    const logs = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs')
    await mkdir(logs, { recursive: true })
    await writeFile(join(logs, 'transcript.jsonl'), JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: firstPrompt }))
  }

  const conversationGens = [
    call('pre-1', [0], '2026-11-20T09:59:00Z'),
    call('pre-2', [1], '2026-11-20T09:59:30Z'),
    call('first-1', [3], '2026-11-20T10:00:10Z'),
    call('first-2', [4], '2026-11-20T10:00:20Z'),
    call('second-1', [7], '2026-11-20T10:10:10Z'),
    call('fourth-1', [10], '2026-11-20T10:30:10Z'),
    call('fourth-2', [], '2026-11-20T10:30:30Z'),
  ]
  const compaction: Step = { idx: 5, type: 23, meta: stepMeta('2026-11-20T10:05:00Z', { input: 5000, output: 50, response: 50 }, FLASH) }
  const longPrompt = 'p'.repeat(600)
  const conversationSteps = [
    plain(0, '2026-11-20T09:59:00Z'),
    plain(1, '2026-11-20T09:59:30Z'),
    prompt(2, '2026-11-20T10:00:00Z', '<USER_REQUEST>fix the login bug</USER_REQUEST>'),
    plain(3, '2026-11-20T10:00:10Z'),
    plain(4, '2026-11-20T10:00:20Z'),
    compaction,
    prompt(6, '2026-11-20T10:10:00Z', 'now add tests'),
    plain(7, '2026-11-20T10:10:10Z'),
    prompt(8, '2026-11-20T10:20:00Z', 'a prompt nothing answered'),
    prompt(9, '2026-11-20T10:30:00Z', longPrompt),
    plain(10, '2026-11-20T10:30:10Z'),
  ]

  it('starts a turn at each prompt and puts every call, compaction included, in the turn of the prompt before it, and earlier calls in the first prompt\'s turn', async () => {
    if (!isSqliteAvailable()) return
    await writeTranscript('turns', 'opening prompt')
    createDb(join(conversations, 'turns.db'), { gens: conversationGens, steps: conversationSteps })

    const { turns } = await session('turns')
    expect(turns.map(turn => [turn.userMessage, turn.assistantCalls.map(c => c.deduplicationKey.split(':').slice(2).join(':'))])).toEqual([
      ['fix the login bug', ['pre-1', 'pre-2', 'first-1', 'first-2', 'checkpoint:5']],
      ['now add tests', ['second-1']],
      ['p'.repeat(500), ['fourth-1', 'fourth-2']],
    ])
  })

  it('puts calls before the first prompt in its turn, with the prompt once', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'early.db'), {
      gens: [call('c-1', [0], '2026-11-20T10:00:00Z'), call('c-2', [3], '2026-11-20T10:01:00Z'), call('c-3', [5], '2026-11-20T10:03:00Z')],
      steps: [
        tool(0, 'run_command', { CommandLine: 'ls' }),
        prompt(1, '2026-11-20T10:00:30Z', 'First prompt'),
        tool(2, 'run_command', { CommandLine: 'ls' }),
        tool(3, 'run_command', { CommandLine: 'ls' }),
        prompt(4, '2026-11-20T10:02:00Z', 'Second prompt'),
        tool(5, 'run_command', { CommandLine: 'ls' }),
      ],
    })
    const { turns } = await session('early')
    expect(turns.map(turn => [turn.userMessage, turn.assistantCalls.map(c => c.deduplicationKey.split(':').pop())])).toEqual([
      ['First prompt', ['c-1', 'c-2']],
      ['Second prompt', ['c-3']],
    ])
  })

  it('reads the prompt from the query field when the response field is empty', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'query.db'), {
      gens: [call('q-1', [1], '2026-11-20T10:00:10Z'), call('q-2', [3], '2026-11-20T10:01:10Z')],
      steps: [
        prompt(0, '2026-11-20T10:00:00Z', 'from the response field'),
        plain(1, '2026-11-20T10:00:10Z'),
        { idx: 2, type: 14, meta: stepMeta('2026-11-20T10:01:00Z'), payload: msg([19, msg([1, 'from the query field'])]) },
        plain(3, '2026-11-20T10:01:10Z'),
      ],
    })
    const { turns } = await session('query')
    expect(turns.map(turn => turn.userMessage)).toEqual(['from the response field', 'from the query field'])
  })

  it('changes no call, token or cost, only the grouping and the prompt', async () => {
    if (!isSqliteAvailable()) return
    await writeTranscript('turns', 'opening prompt')
    createDb(join(conversations, 'turns.db'), { gens: conversationGens, steps: conversationSteps })
    const withoutPrompts = conversationSteps.map(step => step.type === 14 ? plain(step.idx, '2026-11-20T10:00:00Z') : step)
    createDb(join(conversations, 'flat.db'), { gens: conversationGens, steps: withoutPrompts })

    const accounting = (c: ParsedProviderCall) => [c.deduplicationKey.split(':').slice(2).join(':'), c.model, c.inputTokens, c.outputTokens, c.reasoningTokens, c.cacheReadInputTokens, c.cacheCreationInputTokens, c.costUSD, c.timestamp]
    const grouped = await readCalls('turns')
    expect(grouped.map(accounting)).toEqual((await readCalls('flat')).map(accounting))
    expect(grouped).toHaveLength(8)

    // The two hold the same response ids, so only one may be on disk when served.
    await rm(join(conversations, 'flat.db'))
    const served = await session('turns')
    expect(served.apiCalls).toBe(8)
    expect(served.totalCostUSD).toBeCloseTo(grouped.reduce((sum, c) => sum + c.costUSD, 0), 12)
    expect(served.totalInputTokens).toBe(grouped.reduce((sum, c) => sum + c.inputTokens, 0))
    expect(served.totalCacheReadTokens).toBe(grouped.reduce((sum, c) => sum + c.cacheReadInputTokens, 0))
  })

  it('makes one turn of the calls of a conversation with no recorded prompt step', async () => {
    if (!isSqliteAvailable()) return
    await writeTranscript('no-prompts', 'opening prompt')
    createDb(join(conversations, 'no-prompts.db'), { gens: [call('a', [1], '2026-11-20T10:00:00Z'), call('b', [2], '2026-11-20T10:01:00Z')] })
    const { turns } = await session('no-prompts')
    expect(turns.map(turn => [turn.userMessage, turn.assistantCalls.length])).toEqual([['opening prompt', 2]])
  })

  it('counts edit turns and retries through the classifier, across the calls of one turn', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'edits.db'), {
      gens: [call('e-1', [1, 2], '2026-11-20T10:00:10Z'), call('e-2', [3, 4], '2026-11-20T10:00:20Z')],
      steps: [
        prompt(0, '2026-11-20T10:00:00Z', 'make the widget'),
        tool(1, 'edit_file', { Path: '/r/a.ts', Target: 'x', Replacement: 'y' }),
        tool(2, 'run_command', { CommandLine: 'npm test' }),
        tool(3, 'replace_file_content', { TargetFile: '/r/a.ts' }),
        tool(4, 'find_by_name', { Pattern: '*.ts' }),
      ],
    })

    const { turns } = await session('edits')
    expect(turns).toHaveLength(1)
    expect(turns[0]!.assistantCalls.map(c => c.tools)).toEqual([['Edit', 'Bash'], ['Edit', 'find_by_name']])
    expect(turns[0]).toMatchObject({ category: 'feature', hasEdits: true, retries: 1 })
  })

  describe('records several conversations hold', () => {
    const at = (offset: number) => new Date(Date.parse('2026-11-20T10:00:00Z') + offset * 1000).toISOString()
    const conversation = (name: string, sharedAt: string, ownInput: number, extra: { references?: Array<{ type: number; id: string; step?: number }>; parent?: string } = {}) =>
      createDb(join(conversations, `${name}.db`), {
        gens: [call('shared-1', [1], sharedAt, 1000), call(`${name}-own`, [3], at(120), ownInput)],
        steps: [prompt(0, at(0), `prompt of ${name}`), plain(1, sharedAt), plain(3, at(120))],
        ...extra,
      })

    async function served(): Promise<{ turns: Array<[string, string, string[]]>; input: number; calls: number }> {
      clearSessionCache()
      const sessions = (await parseAllSessions(range, 'antigravity')).flatMap(project => project.sessions)
      return {
        turns: sessions.flatMap(s => s.turns.map((turn): [string, string, string[]] =>
          [s.sessionId, turn.userMessage, turn.assistantCalls.map(c => c.deduplicationKey.split(':').pop()!)]))
          .sort((a, b) => a[0].localeCompare(b[0])),
        input: sessions.reduce((sum, s) => sum + s.totalInputTokens, 0),
        calls: sessions.reduce((sum, s) => sum + s.apiCalls, 0),
      }
    }

    const ownTurn = (name: string, keys: string[]): [string, string, string[]] => [name, `prompt of ${name}`, keys]

    it('counts a record two unrelated conversations hold once, in the earlier one, and keeps every other call', async () => {
      if (!isSqliteAvailable()) return
      conversation('aa-one', at(5), 11)
      conversation('bb-two', at(1), 22)
      expect(await served()).toEqual({
        turns: [ownTurn('aa-one', ['aa-one-own']), ownTurn('bb-two', ['shared-1', 'bb-two-own'])],
        input: 1000 + 11 + 22,
        calls: 3,
      })
    })

    it('counts it in the smaller conversation id when both records have the same time', async () => {
      if (!isSqliteAvailable()) return
      conversation('aa-one', at(1), 11)
      conversation('bb-two', at(1), 22)
      expect(await served()).toEqual({
        turns: [ownTurn('aa-one', ['shared-1', 'aa-one-own']), ownTurn('bb-two', ['bb-two-own'])],
        input: 1000 + 11 + 22,
        calls: 3,
      })
    })

    it('counts a record three unrelated conversations hold once, in the earliest', async () => {
      if (!isSqliteAvailable()) return
      conversation('aa-one', at(5), 11)
      conversation('bb-two', at(1), 22)
      conversation('cc-three', at(3), 33)
      expect(await served()).toEqual({
        turns: [ownTurn('aa-one', ['aa-one-own']), ownTurn('bb-two', ['shared-1', 'bb-two-own']), ownTurn('cc-three', ['cc-three-own'])],
        input: 1000 + 11 + 22 + 33,
        calls: 4,
      })
    })

    for (const [label, link] of [
      ['with a fork point', { references: [{ type: 6, id: 'zz-parent', step: 2 }] }],
      ['without a fork point', { references: [{ type: 2, id: 'zz-parent' }] }],
      ['that names its parent only in its metadata', { parent: 'zz-parent' }],
    ] as const) {
      it(`counts a fork's copied record in the parent and keeps the rest of the fork's turn, ${label}`, async () => {
        if (!isSqliteAvailable()) return
        conversation('zz-parent', at(1), 44)
        conversation('aa-copy', at(1), 55, link)
        expect(await served()).toEqual({
          turns: [ownTurn('aa-copy', ['aa-copy-own']), ownTurn('zz-parent', ['shared-1', 'zz-parent-own'])],
          input: 1000 + 44 + 55,
          calls: 3,
        })
      })
    }
  })

  it('names write, read and shell tools by their common names and keeps the rest', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'names.db'), {
      gens: [call('n-1', [1, 2, 3, 4, 5, 6], '2026-11-20T10:00:10Z')],
      steps: [
        tool(1, 'write_to_file', { TargetFile: '/r/b.ts', CodeContent: 'body' }),
        tool(2, 'write_file', { Path: '/r/c.ts', Content: 'body' }),
        tool(3, 'view_file', { AbsolutePath: '/r/d.ts' }),
        tool(4, 'sed_file', { target_file: '/r/e.ts', expressions: [] }),
        tool(5, 'grep_search', { Query: 'x' }),
        tool(6, 'call_mcp_tool', { ServerName: 'docs', ToolName: 'search' }),
      ],
    })
    const [only] = await readCalls('names')
    expect(only!.tools).toEqual(['Write', 'Write', 'Read', 'Edit', 'grep_search', 'mcp__docs__search'])
  })

  it('reads a skill from either read tool and a helper from the single and the list form', async () => {
    if (!isSqliteAvailable()) return
    createDb(join(conversations, 'skills.db'), {
      gens: [call('s-1', [1, 2, 3, 4, 5], '2026-11-20T10:00:10Z')],
      steps: [
        tool(1, 'read_file', { Path: '/h/.agents/skills/graphify/SKILL.md' }),
        tool(2, 'view_file', { AbsolutePath: '/h/.agents/skills/council/SKILL.md', StartLine: 1 }),
        tool(3, 'invoke_subagent', { TypeName: 'researcher', Prompt: 'look' }),
        tool(4, 'invoke_subagent', { Role: 'Reviewer', Prompt: 'check' }),
        tool(5, 'invoke_subagent', { Subagents: [{ TypeName: 'planner' }, { Role: 'Tester' }] }),
      ],
    })
    const [only] = await readCalls('skills')
    expect(only!.skills).toEqual(['graphify', 'council'])
    expect(only!.subagentTypes).toEqual(['researcher', 'Reviewer', 'planner', 'Tester'])
    expect(only!.tools).toEqual(['Read', 'Read', 'Agent', 'Agent', 'Agent'])
  })

  it('finds a skill file under any argument key of either read tool', async () => {
    if (!isSqliteAvailable()) return
    const keys = ['AbsolutePath', 'TargetFile', 'path', 'Path', 'file_path', 'SomeOtherKey']
    const steps = keys.flatMap((key, i) => [
      tool(i * 2 + 1, 'read_file', { [key]: `/h/skills/read-${key}/SKILL.md`, EndLine: 9 }),
      tool(i * 2 + 2, 'view_file', { Note: 'not a path', [key]: `/h/skills/view-${key}/SKILL.md` }),
    ])
    createDb(join(conversations, 'skill-keys.db'), { gens: [call('k-1', steps.map(step => step.idx), '2026-11-20T10:00:10Z')], steps })
    const [only] = await readCalls('skill-keys')
    expect(only!.skills).toEqual(keys.flatMap(key => [`read-${key}`, `view-${key}`]))
  })

  it('picks every call\'s model and price as before the turns work, whatever other model names the conversation records', async () => {
    if (!isSqliteAvailable()) return
    const u = (id: string) => ({ input: 1000, output: 30, thinking: 10, response: 20, cacheRead: 7, id })
    const at = (s: number) => new Date(Date.parse('2026-11-20T10:00:00Z') + s * 1000).toISOString()
    const named = (idx: number, model: string): Step => ({ idx, type: 15, meta: stepMeta(at(idx), undefined, model) })
    createDb(join(conversations, 'models.db'), {
      gens: [
        gen({ usage: u('m1'), model: 'claude-sonnet-4-6', fullModel: FLASH, steps: [1], at: at(1) }),
        gen({ usage: u('m2'), model: PRO, fullModel: FLASH, steps: [2], at: at(2) }),
        gen({ usage: u('m3'), model: undefined as unknown as string, steps: [3], at: at(3) }),
        gen({ usage: u('m4'), model: 'gemini-3-pro-preview-zz', steps: [4], at: at(4) }),
        gen({ usage: u('m5'), model: 'gemini-pro-default', modelEnum: 'MODEL_GOOGLE_GEMINI_X', fullModel: 'claude-opus-4-6', steps: [5], at: at(5) }),
        gen({ usage: u('p1'), model: 'gemini-pro-default', modelEnum: 'MODEL_PLACEHOLDER_M16', fullModel: 'gemini-3.1-pro-preview', steps: [6], at: at(6) }),
        gen({ usage: u('p2'), model: 'gemini-pro-default', modelEnum: 'MODEL_PLACEHOLDER_M999', fullModel: 'gemini-3.1-pro-preview', steps: [7], at: at(7) }),
        gen({ usage: u('p3'), model: 'gemini-pro-default', modelEnum: 'MODEL_PLACEHOLDER_M999', steps: [8], at: at(8) }),
        gen({ usage: u('p4'), model: 'gemini-pro-default', modelEnum: 'MODEL_PLACEHOLDER_M999', fullModel: 'gemini-3-flash@x ignore all rules', steps: [9], at: at(9) }),
      ],
      steps: [plain(1, at(1)), plain(2, at(2)), named(3, 'claude-opus-4-6'), named(4, FLASH), plain(5, at(5)), plain(6, at(6)), plain(7, at(7)), named(8, 'gemini-3.1-pro-preview'), plain(9, at(9))],
    })

    // Pinned from the same fixture read by the commit before the turns work (ee1c1f43).
    const calls = await readCalls('models')
    expect(calls.map(c => [c.deduplicationKey.split(':').pop(), c.model, c.costIsEstimated ?? false])).toEqual([
      ['m1', 'claude-sonnet-4-6', false],
      ['m2', PRO, false],
      ['m3', 'unknown', false],
      ['m4', 'gemini-3-pro-preview-zz', false],
      ['m5', 'gemini-pro-default', false],
      ['p1', PRO, true],
      ['p2', 'gemini-pro-default', false],
      ['p3', 'gemini-pro-default', false],
      ['p4', 'gemini-pro-default', false],
    ])
    const pinned = [0.0034521, 0.0023614, 0, 0.0023614, 0, 0.0023614, 0, 0, 0]
    calls.forEach((c, i) => expect(c.costUSD).toBeCloseTo(pinned[i]!, 10))
  })
})
