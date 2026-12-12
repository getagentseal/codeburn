import { mkdtemp, readdir, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const held = vi.hoisted(() => new Map<string, number>())

// A file system without hard links (exFAT, many network shares) that, like
// Windows, refuses to replace a file another handle still holds open.
vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  return {
    ...fs,
    link: async () => { throw Object.assign(new Error('link not supported'), { code: 'ENOTSUP' }) },
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args)
      const path = String(args[0])
      held.set(path, (held.get(path) ?? 0) + 1)
      const close = handle.close.bind(handle)
      let closed = false
      handle.close = async () => {
        if (!closed) { closed = true; held.set(path, held.get(path)! - 1) }
        return close()
      }
      return handle
    },
    rename: async (from: string, to: string) => {
      if ((held.get(to) ?? 0) > 0) throw Object.assign(new Error('operation not permitted, rename'), { code: 'EPERM' })
      return fs.rename(from, to)
    },
  }
})

const { rescueEntries, rescueRoot, stripRescuedText } = await import('../src/history-rescue.js')

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'cb-rescue-nolink-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

it('keeps entries where hard links are refused, once each', async () => {
  const entry = (i: number) => ({ tool: 't', family: 'f', version: 1, path: `/p${i}`, reason: 'r', read: () => `{"i":${i}}` })
  await Promise.all([rescueEntries(dir, [entry(1), entry(2)]), rescueEntries(dir, [entry(1), entry(2)])])
  await rescueEntries(dir, [entry(2), entry(3)])
  const entries = join(rescueRoot(dir), 'entries')
  const lines = (await Promise.all((await readdir(entries)).map(n => readFile(join(entries, n), 'utf-8')))).join('').trim().split('\n')
  expect(lines.map(l => JSON.parse(l).path).sort()).toEqual(['/p1', '/p2', '/p3'])
})

it('strips a batch where an open file cannot be replaced', async () => {
  await rescueEntries(dir, [{ tool: 't', family: 'f', version: 1, path: '/p', reason: 'r', read: () => '{"turns":[{"userMessage":"SECRET-PROMPT"}]}' }])
  await stripRescuedText(dir)
  const entries = join(rescueRoot(dir), 'entries')
  const text = (await Promise.all((await readdir(entries)).map(n => readFile(join(entries, n), 'utf-8')))).join('')
  expect(text).toContain('"userMessage":""')
  expect(text).not.toContain('SECRET-PROMPT')
})
