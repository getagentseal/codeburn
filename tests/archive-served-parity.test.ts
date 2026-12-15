import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { allProviderNames } from '../src/providers/index.js'
import { isolated, run, type ServedFixture } from './fixtures/served/index.js'

const modules = import.meta.glob<ServedFixture>('./fixtures/served/*.ts', { eager: true, import: 'default' })
const fixtures: Record<string, ServedFixture> = Object.fromEntries(Object.entries(modules)
  .map(([file, fixture]) => [file.slice(file.lastIndexOf('/') + 1, -3), fixture]))
const only = process.env.SERVED_ONLY?.split(',')
const range = ['--from', '2000-01-01', '--to', '2030-12-31']

for (const provider of allProviderNames().filter(name => name !== 'claude' && (!only || only.includes(name)))) {
  it.skipIf(!fixtures[provider])(`${provider}: archive days equal the report day by day`, () => {
    const home = mkdtempSync(join(tmpdir(), `codeburn-served-${provider}-`))
    try {
      const env = isolated(home, fixtures[provider]!(home) ?? {})
      const report = run(env, 'report', '--provider', provider, ...range, '--format', 'json')
      const daily = (report.daily as { date: string; calls: number; cost: number }[]).filter(day => day.calls > 0 || day.cost > 0)
      expect(daily.length, 'fixture produced no calls').toBeGreaterThan(0)
      const build = run(env, 'archive', 'build', '--provider', provider, '--format', 'json')
      expect(build.complete, JSON.stringify(build.errors)).toBe(true)
      const { days } = run(env, 'archive', 'days', '--provider', provider, ...range, '--format', 'json')
      expect(days.map((day: { date: string }) => day.date)).toEqual(daily.map(day => day.date))
      for (const [i, day] of days.entries()) {
        expect(day.calls, day.date).toBe(daily[i]!.calls)
        expect(Math.abs(day.cost - daily[i]!.cost), day.date).toBeLessThan(1e-9)
      }
      expect(Object.values(run(env, 'archive', 'verify', '--format', 'json')).every(n => n === 0)).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 240_000)
}
