import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { runAction } from '../src/act/apply.js'
import { undoAction } from '../src/act/undo.js'
import {
  buildClaudeRetentionPlan,
  resolveClaudeRetentionTarget,
  validateRetentionDays,
  type ClaudeRetentionTarget,
} from '../src/act/claude-retention.js'

async function setup(settings: string | null) {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-retention-'))
  const actionsDir = join(dir, '.codeburn-actions')
  const settingsPath = join(dir, 'claude', 'settings.json')
  if (settings !== null) {
    await mkdir(dirname(settingsPath), { recursive: true })
    await writeFile(settingsPath, settings, { encoding: 'utf-8' })
  }
  const target: ClaudeRetentionTarget = { settingsPath, skippedPaths: [] }
  return { dir, actionsDir, settingsPath, target }
}

describe('validateRetentionDays', () => {
  it('accepts whole days in range and rejects everything else', () => {
    expect(validateRetentionDays(1)).toBe(1)
    expect(validateRetentionDays(3650)).toBe(3650)
    expect(validateRetentionDays(36500)).toBe(36500)
    for (const bad of [0, -1, 1.5, 36501, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateRetentionDays(bad)).toThrow(/whole number of days/)
    }
    expect(() => validateRetentionDays('3650')).toThrow(/whole number of days/)
    expect(() => validateRetentionDays(undefined)).toThrow(/whole number of days/)
  })
})

describe('claude retention plan', () => {
  it('sets cleanupPeriodDays while preserving every other key, and undo restores byte-identical', async () => {
    const original = '{\n  "theme": "dark",\n  "model": "claude-sonnet-4-20250514"\n}\n'
    const { dir, actionsDir, settingsPath, target } = await setup(original)
    try {
      const record = await runAction(await buildClaudeRetentionPlan(3650, target), actionsDir)
      expect(JSON.parse(await readFile(settingsPath, 'utf-8'))).toEqual({
        theme: 'dark',
        model: 'claude-sonnet-4-20250514',
        cleanupPeriodDays: 3650,
      })
      expect(record.kind).toBe('claude-retention')

      await undoAction({ id: record.id }, { actionsDir })
      expect(await readFile(settingsPath, 'utf-8')).toBe(original)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('clear removes only cleanupPeriodDays and keeps the file', async () => {
    const { dir, actionsDir, settingsPath, target } = await setup('{"cleanupPeriodDays": 90, "theme": "dark"}\n')
    try {
      await runAction(await buildClaudeRetentionPlan(null, target), actionsDir)
      expect(JSON.parse(await readFile(settingsPath, 'utf-8'))).toEqual({ theme: 'dark' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('creates the settings file when none exists, and undo removes it', async () => {
    const { dir, actionsDir, settingsPath, target } = await setup(null)
    try {
      const record = await runAction(await buildClaudeRetentionPlan(365, target), actionsDir)
      expect(JSON.parse(await readFile(settingsPath, 'utf-8'))).toEqual({ cleanupPeriodDays: 365 })

      await undoAction({ id: record.id }, { actionsDir })
      await expect(readFile(settingsPath, 'utf-8')).rejects.toThrow()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses to overwrite an unparseable or non-object settings file', async () => {
    for (const bad of ['{not json', '[1, 2]', '"text"', '42']) {
      const { dir, settingsPath, target } = await setup(bad)
      try {
        await expect(buildClaudeRetentionPlan(3650, target)).rejects.toThrow(/refusing to overwrite/)
        expect(await readFile(settingsPath, 'utf-8')).toBe(bad)
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('refuses to apply over a file changed since the plan was built', async () => {
    const { dir, actionsDir, settingsPath, target } = await setup('{"theme": "dark"}\n')
    try {
      const plan = await buildClaudeRetentionPlan(3650, target)
      await writeFile(settingsPath, '{"theme": "light"}\n', { encoding: 'utf-8' })
      await expect(runAction(plan, actionsDir)).rejects.toThrow(/changed since the plan was built/)
      expect(await readFile(settingsPath, 'utf-8')).toBe('{"theme": "light"}\n')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses undo over a drifted file without --force', async () => {
    const { dir, actionsDir, settingsPath, target } = await setup('{"theme": "dark"}\n')
    try {
      const record = await runAction(await buildClaudeRetentionPlan(3650, target), actionsDir)
      await writeFile(settingsPath, '{"theme": "light", "cleanupPeriodDays": 3650}\n', { encoding: 'utf-8' })
      await expect(undoAction({ id: record.id }, { actionsDir })).rejects.toThrow(/changed since/)
      await undoAction({ id: record.id }, { actionsDir, force: true })
      expect(await readFile(settingsPath, 'utf-8')).toBe('{"theme": "dark"}\n')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('resolveClaudeRetentionTarget', () => {
  it('targets the first dir holding a settings file and reports later ones as skipped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-retention-target-'))
    try {
      const first = join(dir, 'a')
      const second = join(dir, 'b')
      const third = join(dir, 'c')
      for (const d of [first, second, third]) await mkdir(d, { recursive: true })
      await writeFile(join(second, 'settings.json'), '{}\n', { encoding: 'utf-8' })
      await writeFile(join(third, 'settings.json'), '{}\n', { encoding: 'utf-8' })

      const target = await resolveClaudeRetentionTarget([first, second, third])
      expect(target?.settingsPath).toBe(join(second, 'settings.json'))
      expect(target?.skippedPaths).toEqual([join(third, 'settings.json')])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to the first dir when no settings file exists yet', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codeburn-retention-target-'))
    try {
      const first = join(dir, 'a')
      await mkdir(first, { recursive: true })
      const target = await resolveClaudeRetentionTarget([first])
      expect(target).toEqual({ settingsPath: join(first, 'settings.json'), skippedPaths: [] })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('never targets a WSL UNC dir', async () => {
    const target = await resolveClaudeRetentionTarget(['\\\\wsl$\\Ubuntu\\home\\u\\.claude'])
    expect(target).toBeNull()
  })
})
