import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

import { addClaudeAccount, claudeAccounts, removeClaudeAccount, renameClaudeAccount } from '../src/quota/accounts.js'
import { collectQuota, renderQuotaTable } from '../src/quota/index.js'
import type { QuotaProvider } from '../src/quota/types.js'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-accounts-home-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.CODEBURN_CACHE_DIR = mkdtempSync(join(tmpdir(), 'codeburn-accounts-cache-'))
})

function folder(name: string): string {
  const dir = join(home, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

function connected(plan: string, percent: number): QuotaProvider {
  return {
    provider: 'claude', connection: 'connected', planLabel: plan, footerLines: [], primary: null,
    details: [
      { label: '5-hour', percent: percent / 2, resetsAt: null },
      { label: 'Weekly', percent, resetsAt: null },
    ],
  }
}

/** What `codeburn quota` (table) asks for. */
async function tableFor(readings: Record<string, QuotaProvider>): Promise<string> {
  const first = (await claudeAccounts())[0]!
  const report = await collectQuota({
    readers: [{ id: 'claude', name: 'Claude', read: async () => readings[first.path]! }],
    claudeProfileDetail: 'full',
    claudeProfileReader: async source => readings[source.path]!,
    claudeToday: async () => new Map(),
  })
  return renderQuotaTable(report, { color: false })
}

describe('quota table with several Claude accounts', () => {
  it('shows one block per account for two folders', async () => {
    const [main, work] = [folder('.claude'), folder('.claude-work')]
    process.env.CLAUDE_CONFIG_DIRS = [main, work].join(delimiter)
    const table = await tableFor({ [main]: connected('Pro', 0.4), [work]: connected('Max 5x', 0.8) })
    expect(table).toContain('Claude · Default Claude (Pro)')
    expect(table).toContain('Claude · claude-work (Max 5x)')
    expect(table).toMatch(/Weekly\s+│\s+80%/)
    expect(table).not.toMatch(/^\s*Claude \(/m)
  })

  it('shows all three folders, each with its own windows', async () => {
    const dirs = [folder('.claude'), folder('.claude-work'), folder('.claude-side')]
    process.env.CLAUDE_CONFIG_DIRS = dirs.join(delimiter)
    const table = await tableFor({
      [dirs[0]!]: connected('Pro', 0.1),
      [dirs[1]!]: connected('Max 5x', 0.2),
      [dirs[2]!]: connected('Max 20x', 0.3),
    })
    for (const title of ['Claude · Default Claude (Pro)', 'Claude · claude-work (Max 5x)', 'Claude · claude-side (Max 20x)']) {
      expect(table).toContain(title)
    }
    expect(table.match(/Weekly/g)).toHaveLength(3)
  })

  it('uses the label the person set', async () => {
    const work = folder('.claude-work')
    folder('.claude')
    await addClaudeAccount(work)
    await renameClaudeAccount(work, 'Acme job')
    const config = JSON.parse(readFileSync(join(home, '.config', 'codeburn', 'config.json'), 'utf8'))
    expect(config.claudeConfigDirs).toEqual([join(home, '.claude'), work])
    const table = await tableFor({ [join(home, '.claude')]: connected('Pro', 0.4), [work]: connected('Max 5x', 0.8) })
    expect(table).toContain('Claude · Acme job (Max 5x)')
    expect(table).not.toContain('claude-work')
  })

  it('adds, renames, lists and removes account folders in the config', async () => {
    folder('.claude')
    const work = folder('.claude-work')
    await addClaudeAccount(work, 'Work')
    expect((await claudeAccounts()).map(source => source.label)).toEqual(['Default Claude', 'Work'])
    await renameClaudeAccount(work, 'Day job')
    expect((await claudeAccounts()).map(source => source.label)).toEqual(['Default Claude', 'Day job'])
    await removeClaudeAccount(work)
    expect((await claudeAccounts()).map(source => source.path)).toEqual([join(home, '.claude')])
    await expect(removeClaudeAccount(work)).rejects.toThrow('No listed folder or remembered account matches')
    await expect(addClaudeAccount(join(home, 'missing'))).rejects.toThrow('No such folder')
    await expect(renameClaudeAccount(join(home, 'missing'), 'x')).rejects.toThrow('No listed folder or remembered account matches')
  })

  it('keeps a hand-written ~ entry byte for byte through an add and a remove of another folder', async () => {
    folder('.claude-x')
    const other = folder('other')
    const path = join(home, '.config', 'codeburn', 'config.json')
    mkdirSync(join(home, '.config', 'codeburn'), { recursive: true })
    writeFileSync(path, JSON.stringify({ claudeConfigDirs: ['~/.claude-x'] }))
    await addClaudeAccount(other)
    expect(JSON.parse(readFileSync(path, 'utf-8')).claudeConfigDirs).toEqual(['~/.claude-x', other])
    await removeClaudeAccount(other)
    expect(JSON.parse(readFileSync(path, 'utf-8')).claudeConfigDirs).toEqual(['~/.claude-x'])
  })

  it.runIf(process.platform === 'win32')('takes a folder typed in other letter case as the same folder on Windows', async () => {
    folder('.claude')
    const work = folder('claude-work')
    const path = join(home, '.config', 'codeburn', 'config.json')
    await addClaudeAccount(work, 'Work')
    await addClaudeAccount(work.toUpperCase())
    expect(JSON.parse(readFileSync(path, 'utf-8')).claudeConfigDirs).toEqual([join(home, '.claude'), work])
    await renameClaudeAccount(work.toUpperCase(), 'Day job')
    expect(JSON.parse(readFileSync(path, 'utf-8')).claudeConfigLabels).toEqual({ [work]: 'Day job' })
    await removeClaudeAccount(work.toUpperCase())
    const saved = JSON.parse(readFileSync(path, 'utf-8'))
    expect(saved.claudeConfigDirs).toEqual([join(home, '.claude')])
    expect(saved.claudeConfigLabels).toBeUndefined()
  })

  it('leaves the table and the JSON byte for byte as before with one folder', async () => {
    folder('.claude')
    const readers = [
      { id: 'claude' as const, name: 'Claude', read: async () => connected('Pro', 0.4) },
      { id: 'codex' as const, name: 'Codex', read: async (): Promise<QuotaProvider> => ({ ...connected('Plus', 0.5), provider: 'codex', planLabel: 'Plus' }) },
    ]
    const table = renderQuotaTable(await collectQuota({ readers, claudeProfileDetail: 'full', claudeToday: async () => new Map() }), { color: false })
    const json = JSON.stringify(await collectQuota({ readers, claudeProfileDetail: 'list' }), null, 2)
    expect(json).toBe(`{
  "providers": [
    {
      "id": "claude",
      "name": "Claude",
      "available": true,
      "plan": "Pro",
      "windows": [
        {
          "label": "5-hour",
          "usedPct": 20
        },
        {
          "label": "Weekly",
          "usedPct": 40
        }
      ]
    },
    {
      "id": "codex",
      "name": "Codex",
      "available": true,
      "plan": "Plus",
      "windows": [
        {
          "label": "5-hour",
          "usedPct": 25
        },
        {
          "label": "Weekly",
          "usedPct": 50
        }
      ]
    }
  ]
}`)
    expect(table).toBe([
      '┌────────────────┬──────────┬────────┬──────────┐',
      '│  Provider      │  Window  │  Used  │  Resets  │',
      '├────────────────┼──────────┼────────┼──────────┤',
      '│  Claude (Pro)  │  5-hour  │   20%  │          │',
      '│                │  Weekly  │   40%  │          │',
      '│  Codex (Plus)  │  5-hour  │   25%  │          │',
      '│                │  Weekly  │   50%  │          │',
      '└────────────────┴──────────┴────────┴──────────┘',
    ].join('\n'))
  })
})
