import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { sources, fragments, mayRead } from './sync-text.js'
import type { Category, Message, Conversation } from './sync-types.js'

const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const initial = digest('')
const advance = (prev: string, m: Message) => digest(prev + JSON.stringify([m.role, m.at, m.text, !!m.continued]))
const hex = /^[a-f0-9]{64}$/
export type Cursor = { key: string; offset: number; chain: string; version?: string }
export type Block = { offset: number; chain: string; version: string; messages: Message[]; more: boolean }
type Index = Cursor & { revision: string; parts: string[]; done: boolean }
type Stream = AsyncGenerator<Message>
const streams = new Map<string, { iter: Stream; timer: ReturnType<typeof setTimeout> }>()
function discard(key: string) {
  const entry = streams.get(key)
  if (entry) {
    clearTimeout(entry.timer)
    streams.delete(key)
    void entry.iter.return(undefined).catch(() => {})
  }
}
export async function blockFor(c: Cursor, keys: Category[]): Promise<Block> {
  if (!hex.test(c.key) || !hex.test(c.chain) || !Number.isSafeInteger(c.offset) || c.offset < 0 || !mayRead(keys))
    throw Error('Invalid sync cursor')
  const ref = (await sources()).get(c.key)
  const info = ref
    ? await stat(ref.path).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
    : undefined
  const version = digest(JSON.stringify([keys, info?.size, info?.mtimeMs, info?.ctimeMs, c.key]))
  if (!ref || !info) return { offset: 0, chain: initial, version, messages: [], more: false }
  if (version === c.version) return { offset: c.offset, chain: c.chain, version, messages: [], more: false }
  const k = version + c.chain + ':' + c.offset
  const held = streams.get(k)
  if (held) {
    clearTimeout(held.timer)
    streams.delete(k)
  }
  let iter = held?.iter ?? fragments(ref, keys)
  let offset = held ? c.offset : 0,
    chain = held ? c.chain : initial
  let cached = false
  try {
    while (offset < c.offset) {
      const next = await iter.next()
      if (next.done) break
      chain = advance(chain, next.value)
      offset++
    }
    if (offset !== c.offset || chain !== c.chain) {
      await iter.return(undefined)
      iter = fragments(ref, keys)
      offset = 0
      chain = initial
    }
    const messages: Message[] = []
    let bytes = 0
    while (bytes < 384000 && messages.length < 1024) {
      const next = await iter.next()
      if (next.done) return { offset, chain, version, messages, more: false }
      messages.push(next.value)
      bytes += Buffer.byteLength(JSON.stringify(next.value))
      chain = advance(chain, next.value)
    }
    const id = version + chain + ':' + (offset + messages.length)
    discard(id)
    if (streams.size >= 16) discard(streams.keys().next().value!)
    streams.set(id, { iter, timer: setTimeout(() => discard(id), 30000).unref() })
    cached = true
    return { offset, chain, version, messages, more: true }
  } finally {
    if (!cached) await iter.return(undefined)
  }
}
async function atomic(path: string, buf: Buffer | string) {
  const temp = path + '.' + randomUUID()
  try {
    await writeFile(temp, buf, { mode: 0o600, flag: 'wx' })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}
async function indexAt(folder: string, key: string, revision: string, partial = false): Promise<Index | undefined> {
  if (!hex.test(key)) throw Error('Invalid session')
  try {
    const item: Index = JSON.parse(await readFile(join(folder, key, partial ? 'partial' : 'index'), 'utf8'))
    if (item.revision === revision && item.key === key && item.parts.every((k) => hex.test(k))) return item
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
}
function checked(messages: Message[], keys: Category[]) {
  return messages.map((m) => {
    if (
      typeof m.text !== 'string' ||
      !((m.role === 'user' && keys.includes('prompts')) || (m.role === 'assistant' && keys.includes('replies')))
    )
      throw Error('Unexpected shared role')
    return { role: m.role, at: new Date(m.at).toISOString(), text: m.text, ...(m.continued ? { continued: true } : {}) }
  })
}
export async function syncBlocks(
  folder: string,
  keys: Category[],
  revision: string,
  ids: Set<string>,
  fetch: (c: Cursor[]) => Promise<{ blocks: Block[]; bytes: number }>,
  guard: () => Promise<void>,
) {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const todo = [...ids]
  let bytes = 0,
    done = 0
  for (let i = 0; i < todo.length; i += 8) {
    let queue: Index[] = []
    for (const key of todo.slice(i, i + 8)) {
      const prior = (await indexAt(folder, key, revision, true)) ?? (await indexAt(folder, key, revision))
      queue.push(prior ?? { key, revision, parts: [], offset: 0, chain: initial, done: false })
    }
    while (queue.length) {
      const result = await fetch(
        queue.map(({ key, offset, chain, version, done }) => ({ key, offset, chain, version: done ? version : undefined })),
      )
      bytes += result.bytes
      if (result.blocks.length !== queue.length) throw Error('Incomplete batch')
      await guard()
      const pending: Index[] = []
      for (const [j, block] of result.blocks.entries()) {
        const old = queue[j]
        if (
          !hex.test(block.version) ||
          ![0, old.offset].includes(block.offset) ||
          typeof block.more !== 'boolean' ||
          (block.more && !block.messages.length)
        )
          throw Error('Invalid block')
        const messages = checked(block.messages, keys)
        const chain = messages.reduce(advance, block.offset ? old.chain : initial)
        if (chain !== block.chain) throw Error('Conversation integrity check failed')
        if (old.done && old.version === block.version && old.offset === block.offset && !messages.length && !block.more) {
          done++
          continue
        }
        const path = join(folder, old.key)
        await mkdir(path, { mode: 0o700, recursive: true })
        const parts = block.offset ? [...old.parts] : []
        if (messages.length) {
          const body = JSON.stringify(messages),
            name = digest(body)
          await atomic(join(path, name), gzipSync(body, { level: 3 }))
          parts.push(name)
        }
        const state = {
          key: old.key,
          revision,
          offset: block.offset + messages.length,
          chain,
          version: block.version,
          parts,
          done: !block.more,
        }
        await atomic(join(path, block.more ? 'partial' : 'index'), JSON.stringify(state))
        if (block.more) pending.push(state)
        else {
          done++
          const keep = new Set(parts)
          for (const name of await readdir(path))
            if (name === 'partial' || (hex.test(name) && !keep.has(name))) await rm(join(path, name), { force: true })
          await rm(path + '.json', { force: true })
        }
      }
      queue = pending
      process.stderr.write(
        'CODEBURN_PROGRESS ' + JSON.stringify({ kind: 'tick', provider: 'device-sync', done, total: todo.length, bytes }) + '\n',
      )
    }
  }
  for (const name of await readdir(folder))
    if ((hex.test(name) && !ids.has(name)) || /^[a-f0-9]{64}\.json$/.test(name))
      await rm(join(folder, name), { force: true, recursive: true })
}
export async function readBlocks(
  folder: string,
  key: string,
  revision: string,
  keys: Category[],
  page?: number,
): Promise<Conversation | undefined> {
  const index = await indexAt(folder, key, revision)
  if (!index) return
  const messages: Message[] = []
  if (page !== undefined && (!Number.isSafeInteger(page) || page < 0)) throw Error('Invalid page')
  let size = 0
  for (let i = page ?? 0; i < index.parts.length; i++) {
    const name = index.parts[i]
    const body = gunzipSync(await readFile(join(folder, key, name)), { maxOutputLength: 1024 * 1024 }).toString()
    if (digest(body) !== name) throw Error('Damaged conversation block')
    for (const m of checked(JSON.parse(body), keys)) {
      const prev = messages.at(-1)
      if (m.continued && prev) prev.text += m.text
      else messages.push(m)
    }
    size += Buffer.byteLength(body)
    if (page !== undefined && size >= 2000000 && i + 1 < index.parts.length) return { messages, next: i + 1 }
  }
  return { messages }
}
