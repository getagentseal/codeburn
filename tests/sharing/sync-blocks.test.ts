import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect, vi } from 'vitest'
import { syncBlocks, readBlocks, blockFor, type Cursor } from '../../src/sharing/sync-blocks.js'
import { sources } from '../../src/sharing/sync-text.js'
import type { Category } from '../../src/sharing/sync-types.js'

vi.mock('../../src/sharing/sync-text.js', async (original) => ({
  ...(await original<typeof import('../../src/sharing/sync-text.js')>()),
  sources: vi.fn(),
}))
it('resumes an interrupted multi-block message, reuses the saved prefix and validates the tail', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sync3-')),
    path = join(root, 'log'),
    folder = join(root, 'blocks'),
    key = 'a'.repeat(64)
  const keys: Category[] = ['sessions', 'prompts']
  const log = (text: string) =>
    JSON.stringify({ type: 'user', timestamp: '2026-04-04T10:00:00Z', message: { role: 'user', content: text } }) + '\n'
  const big = 'Essai 🧪 en français. '.repeat(130000)
  vi.mocked(sources).mockResolvedValue(new Map([[key, { provider: 'claude', path }]]))
  let count = 0,
    sent = 0,
    broken = false
  const offsets: number[] = []
  const fetch = async ([cursor]: Cursor[]) => {
    offsets.push(cursor.offset)
    if (++count === 2) throw Error('offline')
    const block = await blockFor(cursor, keys)
    if (broken) block.chain = 'b'.repeat(64)
    sent += block.messages.length
    return { blocks: [block], bytes: 100 }
  }
  const pull = () => syncBlocks(folder, keys, 'rev', new Set([key]), fetch, async () => {})
  const read = () => readBlocks(folder, key, 'rev', keys)
  try {
    await writeFile(path, log(big))
    await expect(pull()).rejects.toThrow('offline')
    expect(await read()).toBeUndefined()
    await pull()
    expect(offsets[2]).toBeGreaterThan(0)
    expect((await read())?.messages[0].text === big).toBe(true)
    const index = JSON.parse(await readFile(join(folder, key, 'index'), 'utf8'))
    const part = join(folder, key, index.parts[0])
    expect((await stat(part)).size).toBeLessThan(20000)
    expect((await stat(part)).mode & 0o777).toBe(0o600)
    sent = 0
    await pull()
    expect(sent).toBe(0)
    await writeFile(path, log(big) + log('tail'))
    broken = true
    await expect(pull()).rejects.toThrow('integrity')
    expect((await read())?.messages.length).toBe(1)
    broken = false
    sent = 0
    await pull()
    expect(sent).toBe(1)
    expect((await read())?.messages[1].text).toBe('tail')
    await writeFile(path, log('rewritten'))
    await pull()
    expect((await read())?.messages.map((m) => m.text)).toEqual(['rewritten'])
  } finally {
    await rm(root, { force: true, recursive: true })
  }
}, 30000)
