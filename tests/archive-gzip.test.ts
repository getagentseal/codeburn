import { writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath } from '../src/archive/database.js'
import { show, stats } from '../src/archive/queries.js'
import { verify } from '../src/archive/verify.js'
import { archiveFixture, jsonl, prompt, reply } from './fixtures/archive.js'

vi.mock('node:zlib', async importOriginal => {
  const zlib = await importOriginal<typeof import('node:zlib') & { default: typeof import('node:zlib') }>()
  return { ...zlib, zstdCompressSync: undefined, default: { ...zlib.default, zstdCompressSync: undefined } }
})

const file = archiveFixture()

it('builds, shows and verifies gzip frames when zstd compression is unavailable', async () => {
  const lines = [prompt('p'), reply('m')]
  writeFileSync(file(), jsonl(...lines))
  expect(await buildArchive()).toMatchObject({ complete: true, compression: 'gzip' })
  writeFileSync(file(), jsonl(...lines, reply('n')))
  expect(await buildArchive()).toMatchObject({ complete: true, compression: 'gzip' })
  const path = archivePath()
  expect([...show(path, 'session')]).toEqual([...lines, reply('n')])
  expect(stats(path).compression).toBe('gzip')
  expect(Object.values(verify(path)).every(n => n === 0)).toBe(true)
})
