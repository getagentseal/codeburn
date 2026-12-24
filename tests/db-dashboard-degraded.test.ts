import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sampleServeInputs } from '../src/serve-inputs.js'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'serve-inputs-'))
  vi.spyOn(Date, 'now').mockReturnValue(10)
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { force: true, recursive: true })
})

it('validates a stable tree, then invalidates a rewrite, creation, and deletion', () => {
  const file = join(root, 'session.jsonl')
  writeFileSync(file, 'a')
  const sampled = sampleServeInputs(new Set([root]))
  expect(sampled(10)).toBe(false)
  expect(sampled(11)).toBe(true)
  vi.mocked(Date.now).mockReturnValue(20)
  writeFileSync(file, 'b')
  expect(sampled(11)).toBe(false)
  expect(sampled(11)).toBe(false)
  expect(sampled(21)).toBe(true)
  mkdirSync(join(root, 'added'))
  expect(sampled(21)).toBe(false)
  expect(sampled(22)).toBe(true)
  unlinkSync(file)
  expect(sampled(22)).toBe(false)
})

it('invalidates a file root on WAL creation and declines a linked input', () => {
  const db = join(root, 'usage.sqlite')
  writeFileSync(db, '')
  const checkDb = sampleServeInputs(new Set([db]))
  expect(checkDb(10)).toBe(false)
  expect(checkDb(11)).toBe(true)
  writeFileSync(db + '-wal', 'changed')
  expect(checkDb(11)).toBe(false)
  mkdirSync(join(root, 'nested'))
  symlinkSync(join(root, 'nested'), join(root, 'linked-directory'), 'junction')
  const checkDir = sampleServeInputs(new Set([root]))
  expect(checkDir(10)).toBe(false)
  expect(checkDir(11)).toBe(false)
})

it('declines reuse beyond the sampled path budget', () => {
  const paths = new Set(Array.from({ length: 1025 }, (_, i) => join(root, String(i))))
  const check = sampleServeInputs(paths)
  expect(check(10)).toBe(false)
  expect(check(11)).toBe(false)
})
