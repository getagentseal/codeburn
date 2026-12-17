import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

// Antigravity conversation databases in the shape the reader takes without a
// language server: gen_metadata rows with usage, steps with prompts and tools.
type Field = [number, number | string | Buffer | undefined]
type Usage = { input: number; output: number; thinking?: number; response?: number; cacheRead?: number; id: string }
export type AgyStep = { idx: number; type: number; meta: Buffer; payload?: Buffer }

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

export function agyGen(model: string, steps: number[], at: string, u: Usage): Buffer {
  const chat = msg([4, usage(u)], [9, msg([4, time(at)])], [19, model])
  return msg([1, chat], [2, Buffer.from(steps.flatMap(varint))])
}

export const agyPrompt = (idx: number, at: string, text: string): AgyStep =>
  ({ idx, type: 14, meta: msg([1, time(at)]), payload: msg([19, msg([2, text])]) })
export const agyPlain = (idx: number, at: string): AgyStep => ({ idx, type: 15, meta: msg([1, time(at)]) })
export const agyTool = (idx: number, at: string, name: string, args: object): AgyStep =>
  ({ idx, type: 132, meta: msg([1, time(at)], [4, msg([1, `call-${idx}`], [2, name], [3, JSON.stringify(args)])]) })

/// Writes one conversation under the CLI's folder, where no language server is looked for by app.
export function agyConversation(home: string, id: string, workspace: string, gens: Buffer[], steps: AgyStep[]): string {
  const path = join(home, '.gemini', 'antigravity-cli', 'conversations', `${id}.db`)
  mkdirSync(dirname(path), { recursive: true })
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE gen_metadata (idx integer, data blob, size integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))')
    db.exec('CREATE TABLE steps (idx integer, step_type integer, status integer, metadata blob, step_payload blob, PRIMARY KEY (idx))')
    db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))')
    db.exec('CREATE TABLE parent_references (idx integer, data blob, PRIMARY KEY (idx))')
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', msg([1, msg([1, `file://${workspace}`])]))
    gens.forEach((data, idx) => db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(idx, data, data.length))
    for (const step of steps) {
      db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(step.idx, step.type, 3, step.meta, step.payload ?? null)
    }
  } finally {
    db.close()
  }
  return path
}

export function agyStatusline(cacheDir: string, rows: { at: string; conversationId: string; input: number; output: number; cacheRead: number }[]) {
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, 'antigravity-statusline.jsonl'), rows.map(row => JSON.stringify({
    at: row.at, conversationId: row.conversationId, model: 'gemini-2.5-pro',
    usage: { inputTokens: row.input, outputTokens: row.output, cacheCreationInputTokens: 0, cacheReadInputTokens: row.cacheRead },
  }) + '\n').join(''))
}
