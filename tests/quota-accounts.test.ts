import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, relative, sep } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'

import { getClaudeConfigDirs } from '../src/providers/claude.js'
import { accountName, addClaudeAccount, claudeAccounts, claudeAccountsListing, removeClaudeAccount, renameClaudeAccount } from '../src/quota/accounts.js'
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

describe('claude-accounts with folders written with ~', () => {
  const configFile = () => join(home, '.config', 'codeburn', 'config.json')
  const writeConfig = (config: unknown) => {
    mkdirSync(join(home, '.config', 'codeburn'), { recursive: true })
    writeFileSync(configFile(), JSON.stringify(config))
  }
  const listed = () => JSON.parse(readFileSync(configFile(), 'utf8')).claudeConfigDirs

  beforeEach(() => {
    delete process.env.CLAUDE_CONFIG_DIRS
    delete process.env.CLAUDE_CONFIG_DIR
  })

  it('add keeps a ~ entry as written and the usage reports still read it', async () => {
    const work = folder('.claude-work')
    const third = folder('third')
    writeConfig({ claudeConfigDirs: ['~/.claude-work'] })
    await addClaudeAccount(third)
    expect(listed()).toEqual(['~/.claude-work', third])
    expect(await getClaudeConfigDirs()).toEqual([work, third])
  })

  it('add takes ~ and a bare ~ as the home folder', async () => {
    const work = folder('.claude-work')
    writeConfig({ claudeConfigDirs: ['~'] })
    await addClaudeAccount('~/.claude-work')
    expect(listed()).toEqual(['~', work])
    expect(await getClaudeConfigDirs()).toEqual([home, work])
  })

  it('add of a folder already listed in another spelling changes nothing', async () => {
    const work = folder('.claude-work')
    writeConfig({ claudeConfigDirs: ['~/.claude-work/', join(home, '.claude')] })
    folder('.claude')
    for (const spelling of [work, work + sep, '~/.claude-work', relative(process.cwd(), work)]) {
      await addClaudeAccount(spelling)
      expect(listed()).toEqual(['~/.claude-work/', join(home, '.claude')])
    }
  })

  it('add resolves a relative folder against the current folder', async () => {
    folder('.claude')
    const work = folder('.claude-work')
    await addClaudeAccount(relative(process.cwd(), work))
    expect(listed()).toEqual([join(home, '.claude'), work])
  })

  it('remove finds a ~ entry by any spelling and keeps the others as written', async () => {
    const work = folder('.claude-work')
    const side = folder('side')
    for (const spelling of [work, work + sep, '~/.claude-work']) {
      writeConfig({ claudeConfigDirs: ['~/.claude-work', '~/side/', join(home, '.claude')] })
      expect(await removeClaudeAccount(spelling)).toBe(`Removed ${join('~', '.claude-work')}. The usage reports no longer read it either.`)
      expect(listed()).toEqual(['~/side/', join(home, '.claude')])
    }
    expect(await getClaudeConfigDirs()).toEqual([side, join(home, '.claude')])
  })
})

describe('claude-accounts says it changes the usage reports too', () => {
  const configFile = () => join(home, '.config', 'codeburn', 'config.json')
  const listed = () => JSON.parse(readFileSync(configFile(), 'utf8')).claudeConfigDirs
  function session(dir: string, project: string, id: string): void {
    mkdirSync(join(dir, 'projects', project), { recursive: true })
    writeFileSync(join(dir, 'projects', project, `${id}.jsonl`), '')
  }

  beforeEach(() => {
    delete process.env.CLAUDE_CONFIG_DIRS
    delete process.env.CLAUDE_CONFIG_DIR
  })

  it('add says the usage reports read the folder too', async () => {
    folder('.claude')
    const work = folder('.claude-work')
    expect(await addClaudeAccount(work)).toBe(`Added ${join('~', '.claude-work')}. The usage reports read this folder too.`)
  })

  it('remove counts the sessions the usage reports stop counting', async () => {
    const main = folder('.claude')
    const work = folder('.claude-work')
    session(work, 'p1', 'a'); session(work, 'p1', 'b'); session(work, 'p2', 'c')
    writeFileSync(join(work, 'projects', 'p1', 'notes.txt'), '')
    await addClaudeAccount(work)
    expect(await removeClaudeAccount(work)).toBe(`Removed ${join('~', '.claude-work')}. The usage reports no longer read it either: 3 sessions in it are no longer counted.`)
    expect(listed()).toEqual([main])
  })

  it('remove of the default folder needs --yes', async () => {
    const main = folder('.claude')
    const work = folder('.claude-work')
    session(main, 'p1', 'a')
    await addClaudeAccount(work)
    await expect(removeClaudeAccount(main)).rejects.toThrow(`${join('~', '.claude')} is the default Claude folder, and the usage reports read it too (1 session). Run this again with --yes to remove it.`)
    expect(listed()).toEqual([main, work])
    expect(await removeClaudeAccount('~/.claude', { yes: true })).toBe(`Removed ${join('~', '.claude')}. The usage reports no longer read it either: 1 session in it is no longer counted.`)
    expect(listed()).toEqual([work])
  })

  it('remove of the last listed folder needs --yes', async () => {
    folder('.claude')
    const work = folder('.claude-work')
    mkdirSync(join(home, '.config', 'codeburn'), { recursive: true })
    writeFileSync(configFile(), JSON.stringify({ claudeConfigDirs: [work] }))
    await expect(removeClaudeAccount(work)).rejects.toThrow(`${join('~', '.claude-work')} is the last listed folder, and the usage reports read it too; without it they read ~/.claude alone. Run this again with --yes to remove it.`)
    expect(listed()).toEqual([work])
    expect(await removeClaudeAccount(work, { yes: true })).toBe(`Removed ${join('~', '.claude-work')}. The usage reports no longer read it either. With no folder listed, they read ~/.claude alone.`)
    expect(listed()).toBeUndefined()
  })
})

describe('labels that are not text', () => {
  it('count as no label in the listing and in quota', async () => {
    delete process.env.CLAUDE_CONFIG_DIRS
    delete process.env.CLAUDE_CONFIG_DIR
    const main = folder('.claude')
    const work = folder('.claude-work')
    mkdirSync(join(home, '.config', 'codeburn'), { recursive: true })
    writeFileSync(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify({
      claudeConfigDirs: [main, work], claudeConfigLabels: { [main]: 5, [work]: { name: 'x' }, abc123: null },
    }))
    expect((await claudeAccounts()).map(source => source.label)).toEqual(['Default Claude', 'claude-work'])
    expect(await claudeAccountsListing()).toContain('claude-work')
    const report = await collectQuota({ readers: [{ id: 'claude', name: 'Claude', read: async () => connected('Pro', 0.4) }] })
    expect(report.claudeProfiles?.map(profile => profile.label)).toEqual(['Default Claude', 'claude-work'])
    expect(accountName({ abc123: 7 } as never, { version: 1, entries: [], labels: { abc123: [] } } as never, 'abc123')).toBeUndefined()
  })
})

describe('claude-accounts with folders reached through a link', () => {
  const configFile = () => join(home, '.config', 'codeburn', 'config.json')
  const writeConfig = (config: unknown) => {
    mkdirSync(join(home, '.config', 'codeburn'), { recursive: true })
    writeFileSync(configFile(), JSON.stringify(config))
  }
  const listed = () => JSON.parse(readFileSync(configFile(), 'utf8')).claudeConfigDirs
  /** A directory link; on Windows a junction, which needs no admin rights. Skips where none can be made. */
  function link(target: string, name: string, skip: () => void): string {
    const path = join(home, name)
    try { symlinkSync(target, path, 'junction') } catch { skip() }
    return path
  }

  beforeEach(() => {
    delete process.env.CLAUDE_CONFIG_DIRS
    delete process.env.CLAUDE_CONFIG_DIR
  })

  it('remove of a link to the default folder needs --yes', async ctx => {
    const main = folder('.claude')
    folder('a')
    link(main, 'dlink', () => ctx.skip())
    writeConfig({ claudeConfigDirs: ['~/dlink', '~/a'] })
    await expect(removeClaudeAccount('~/dlink')).rejects.toThrow(/is the default Claude folder.*--yes/)
    expect(listed()).toEqual(['~/dlink', '~/a'])
    await removeClaudeAccount('~/dlink', { yes: true })
    expect(listed()).toEqual(['~/a'])
  })

  it('add of a link to a listed folder changes nothing', async ctx => {
    folder('.claude')
    const a = folder('a')
    link(a, 'alink', () => ctx.skip())
    writeConfig({ claudeConfigDirs: ['~/.claude', '~/a/'] })
    await addClaudeAccount('~/alink')
    await addClaudeAccount(join(home, 'alink'))
    expect(listed()).toEqual(['~/.claude', '~/a/'])
  })

  it('remove takes out every entry that reaches the named folder, and the last one needs --yes', async ctx => {
    const a = folder('a')
    link(a, 'alink', () => ctx.skip())
    writeConfig({ claudeConfigDirs: ['~/a', '~/alink'] })
    await expect(removeClaudeAccount('~/a')).rejects.toThrow(/is the last listed folder.*--yes/)
    await removeClaudeAccount(join(home, 'alink'), { yes: true })
    expect(listed()).toBeUndefined()
  })
})
