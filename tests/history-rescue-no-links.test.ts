import { mkdtemp, readdir, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// A file system without hard links (exFAT, many network shares).
vi.mock('fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('fs/promises')>()
  return { ...fs, link: async () => { throw Object.assign(new Error('link not supported'), { code: 'ENOTSUP' }) } }
})

const { rescueEntries, rescueRoot } = await import('../src/history-rescue.js')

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
