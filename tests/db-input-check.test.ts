import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { captureInputs, inputStamp } from '../src/db/input-check.js'

it('rejects edits, new nested sources and newly created metadata without any file events', () => {
  const root = mkdtempSync(join(tmpdir(), 'db-check-'))
  try {
    const dir = join(root, 'empty')
    mkdirSync(dir)
    const source = join(root, 'session.jsonl')
    const metadata = join(root, 'index.json')
    writeFileSync(source, 'old')
    const capture = () => captureInputs(new Map([[source, undefined], [metadata, undefined]]), [root])
    const check = capture()
    expect(check?.()).toBe(true)
    const discovered = new Map([[source, inputStamp(statSync(source, { bigint: true }))]])
    expect(captureInputs(discovered, [root])?.()).toBe(true)
    const before = statSync(source)
    writeFileSync(source, 'new')
    utimesSync(source, before.atime, before.mtime)
    expect(check?.()).toBe(false)
    expect(captureInputs(discovered, [root])?.()).toBe(false)
    const nested = capture()
    writeFileSync(join(dir, 'new.jsonl'), 'session')
    expect(nested?.()).toBe(false)
    const missing = captureInputs(new Map([[metadata, undefined]]), [])
    writeFileSync(metadata, '{}')
    expect(missing?.()).toBe(false)
    const removed = capture()
    rmSync(source)
    expect(removed?.()).toBe(false)
    if (process.platform !== 'win32') {
      symlinkSync(root, join(dir, 'cycle'))
      expect(capture()).toBeUndefined()
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('keeps a verified session current through a temporary SQLite sidecar but detects new data', () => {
  const root = mkdtempSync(join(tmpdir(), 'db-sidecar-'))
  try {
    const db = join(root, 'state.db')
    const wal = db + '-wal'
    writeFileSync(db, 'main')
    const check = captureInputs(new Map([[root, undefined], [db, undefined], [wal, '-']]), [root])
    writeFileSync(wal, '')
    writeFileSync(db + '-shm', 'reader')
    rmSync(db + '-shm')
    expect(check?.()).toBe(true)
    rmSync(wal)
    expect(check?.()).toBe(true)
    writeFileSync(wal, 'committed')
    expect(check?.()).toBe(false)
    rmSync(wal)
    writeFileSync(join(root, 'another.jsonl'), 'new session')
    expect(check?.()).toBe(false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
