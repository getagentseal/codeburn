import { describe, it, expect, vi } from 'vitest'

const wslDir = '\\\\wsl$\\Ubuntu\\home\\u\\.claude'

vi.mock('../src/providers/claude.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/providers/claude.js')>(),
  getClaudeConfigDirs: async () => [wslDir],
}))

vi.mock('fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  return {
    ...actual,
    readFile: (async (path: unknown, ...rest: unknown[]) => {
      if (typeof path === 'string' && path.startsWith('\\\\wsl$\\Ubuntu') && path.endsWith('settings.json')) {
        return JSON.stringify({ theme: 'dark' })
      }
      return (actual.readFile as (...a: unknown[]) => unknown)(path, ...rest)
    }) as typeof actual.readFile,
  }
})

import { collectDoctorReport, renderDoctorTable } from '../src/doctor.js'
import { emptyCache } from '../src/session-cache.js'
import type { Provider } from '../src/providers/types.js'

const claude: Provider = {
  name: 'claude',
  displayName: 'claude',
  modelDisplayName: (m: string) => m,
  toolDisplayName: (t: string) => t,
  discoverSessions: async () => [],
  createSessionParser: () => ({ async *parse() {} }),
}

describe('doctor retention advice for a WSL settings file', () => {
  it('gives manual instructions instead of promising set-retention writes the file', async () => {
    const report = await collectDoctorReport('all', { providers: [claude], cache: emptyCache() })
    expect(report.claudeRetention).toMatchObject({ configured: false, actWritesSettings: false })
    const table = renderDoctorTable(report, { color: false })
    expect(table).toContain('by hand')
    expect(table).not.toMatch(/writes "cleanupPeriodDays": 3650 in/)
  }, 30_000)
})
