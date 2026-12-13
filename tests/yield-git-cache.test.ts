import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'

import { afterAll, expect, it, vi } from 'vitest'

import type { ProjectSummary, SessionSummary } from '../src/types.js'
import { computeYield } from '../src/yield.js'
import { readRepoFile, writeRepoFile } from '../src/yield-git-cache.js'

// Each test runs yield several times over real git repositories; slow runners need more than the default.
vi.setConfig({ testTimeout: 180_000 })

const { parseAllSessionsMock, gitCalls } = vi.hoisted(() => ({ parseAllSessionsMock: vi.fn(), gitCalls: { counting: false, count: 0, subcommands: [] as string[], largestListing: 0, timeOutListing: false, largestString: 0, timeOutPatch: false } }))

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process')
  return {
    ...actual,
    execFileSync: (file: string, args: string[], options: object) => {
      const subcommand = args.find((arg, i) => !arg.startsWith('-') && args[i - 1] !== '-c') ?? ''
      if (gitCalls.counting && file === 'git') {
        gitCalls.count++
        gitCalls.subcommands.push(subcommand)
      }
      const patch = (subcommand === 'log' && args.includes('-p')) || (subcommand === 'diff' && !args.includes('--name-only'))
      const out = actual.execFileSync(file, args, (gitCalls.timeOutListing && args.includes('--batch-all-objects')) || (gitCalls.timeOutPatch && patch) ? { ...options, timeout: 1 } : options)
      if (file === 'git') gitCalls.largestString = Math.max(gitCalls.largestString, out?.length ?? 0, (options as { input?: string }).input?.length ?? 0)
      if (file === 'git' && (args.includes('--batch-all-objects') || (subcommand === 'rev-list' && args.includes('--reflog')))) gitCalls.largestListing = Math.max(gitCalls.largestListing, out?.length ?? 0)
      return out
    },
  }
})

vi.mock('../src/parser.js', () => ({
  parseAllSessions: parseAllSessionsMock,
  filterProjectsByName: (projects: unknown[]) => projects,
  unmatchedRootedPatterns: () => [],
  isInteractiveScanUI: () => false,
  beatProgressIfDue: () => {},
}))

const at = (iso: string) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso })
function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, ...env } }).trim()
}
function commit(cwd: string, file: string, subject: string, iso: string): string {
  writeFileSync(join(cwd, file), `${subject}\n`)
  git(cwd, ['add', '-A'])
  git(cwd, ['commit', '-q', '-m', subject], at(iso))
  return git(cwd, ['rev-parse', 'HEAD'])
}

function session(id: string, overrides: Partial<SessionSummary>): SessionSummary {
  return {
    sessionId: id, project: 'app', firstTimestamp: '2026-01-01T10:00:00.000Z', lastTimestamp: '2026-01-01T11:00:00.000Z',
    totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
    totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1, turns: [], modelBreakdown: {}, toolBreakdown: {},
    mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {}, subagentBreakdown: {},
    ...overrides,
  }
}
const calls = (list: Array<[string, Array<{ tool: string; file?: string; command?: string; commits?: string[] }>]>): Partial<SessionSummary> => ({
  turns: [{
    userMessage: 'work', timestamp: list[0]![0], sessionId: 's', category: 'coding', retries: 0, hasEdits: true,
    assistantCalls: list.map(([timestamp, tools]) => ({ provider: 'claude', timestamp, toolSequence: tools.map(t => [t]) })),
  }] as unknown as SessionSummary['turns'],
})

const dirs: string[] = []
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
})

const STORE = 'yield-git.v2'
type Store = { cwds: Record<string, { byFull: Record<string, string> }> }
const readStore = (path: string): Store => JSON.parse(gunzipSync(readFileSync(path)).toString('utf-8')) as Store
const writeStore = (path: string, store: Store) => writeFileSync(path, gzipSync(JSON.stringify(store)))

const DAY = { start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-02T00:00:00.000Z') }
const TWO_DAYS = { start: new Date('2026-01-01T00:00:00.000Z'), end: new Date('2026-01-03T00:00:00.000Z') }

it('gives the same verdicts from saved git answers as from an empty cache, as the repository changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-cache-'))
  dirs.push(root)
  const [t, plain, warm] = [join(root, 'T'), join(root, 'plain'), join(root, 'warm-cache')]
  mkdirSync(t)
  git(t, ['init', '-q', '-b', 'main'])
  git(t, ['config', 'user.email', 't@example.com'])
  git(t, ['config', 'user.name', 'T'])
  commit(t, 'base.txt', 'chore: base', '2025-12-01T09:00:00Z')
  commit(t, 'main.txt', 'chore: main moved', '2026-01-01T09:00:00Z')
  for (const [branch, file, subject, iso] of [
    ['feat', 'feat.txt', 'feat: feature', '2026-01-01T10:30:00Z'],
    ['side', 'side.txt', 'feat: side work', '2026-01-01T14:31:00Z'],
    ['pushed', 'pushed.txt', 'feat: pushed work', '2026-01-01T18:30:00Z'],
  ] as const) {
    git(t, ['switch', '-q', '-c', branch, 'main'])
    commit(t, file, subject, iso)
  }
  git(t, ['switch', '-q', 'main'])
  mkdirSync(plain)
  git(plain, ['init', '-q', '-b', 'main'])
  const wt = join(plain, 'wt')

  const child = { isSidechain: true, parentSessionId: 'a', lineage: { parentSessionId: 'a', role: 'child', evidence: 'provider-recorded' } } as Partial<SessionSummary>
  parseAllSessionsMock.mockResolvedValue([
    { project: 'T', projectPath: t, sessions: [
      session('a', {}),
      session('c', { firstTimestamp: '2026-01-01T18:00:00.000Z', lastTimestamp: '2026-01-01T18:45:00.000Z' }),
    ] },
    { project: 'plain', projectPath: plain, sessions: [
      session('b', { firstTimestamp: '2026-01-01T14:00:00.000Z', lastTimestamp: '2026-01-01T14:40:00.000Z', ...calls([['2026-01-01T14:30:30.000Z', [{ tool: 'Bash', command: `git -C ${t} commit -m "feat: side work"` }]]]) }),
      session('d', { ...child, firstTimestamp: '2026-01-01T12:00:00.000Z', lastTimestamp: '2026-01-01T12:40:00.000Z', ...calls([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: `cd ${wt} && git commit -m "feat: worktree work"` }]]]) }),
    ] },
  ] as unknown as ProjectSummary[])

  let fresh = 0
  const judge = async (cacheDir: string, range = DAY) => {
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    const summary = await computeYield(range)
    return JSON.stringify(summary)
  }
  const verdicts = (json: string) => Object.fromEntries((JSON.parse(json) as { details: Array<{ sessionId: string; category: string; state?: string; reason?: string }> }).details
    .map(d => [d.sessionId, [d.category, d.state ?? d.reason].join(' ')]))
  const sameAsEmpty = async (range = DAY) => {
    const saved = await judge(warm, range)
    expect(saved).toBe(await judge(join(root, `empty-${fresh++}`), range))
    return verdicts(saved)
  }

  expect(await sameAsEmpty()).toMatchObject({ a: 'abandoned unmerged', b: 'abandoned unmerged', c: 'abandoned unmerged' })
  expect(await sameAsEmpty()).toMatchObject({ a: 'abandoned unmerged' })

  git(t, ['switch', '-q', 'feat'])
  commit(t, 'feat2.txt', 'feat: more feature', '2026-01-01T10:45:00Z')
  git(t, ['switch', '-q', 'main'])
  await sameAsEmpty()

  git(t, ['switch', '-q', 'pushed'])
  writeFileSync(join(t, 'pushed.txt'), 'amended\n')
  git(t, ['commit', '-q', '-a', '--amend', '--no-edit'], at('2026-01-01T18:31:00Z'))
  const pushed = git(t, ['rev-parse', 'HEAD'])
  git(t, ['switch', '-q', 'main'])
  await sameAsEmpty()

  git(t, ['update-ref', 'refs/remotes/origin/main', pushed])
  git(t, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
  expect(await sameAsEmpty()).toMatchObject({ c: 'productive ' })
  git(t, ['update-ref', 'refs/remotes/origin/main', 'main'])
  expect(await sameAsEmpty()).toMatchObject({ c: 'abandoned unmerged' })

  git(t, ['branch', '-q', '-D', 'side'])
  await sameAsEmpty()

  git(t, ['merge', '-q', '--squash', 'feat'])
  git(t, ['commit', '-q', '-m', 'Ship feat (#1)'], at('2026-01-01T19:00:00Z'))
  expect(await sameAsEmpty()).toMatchObject({ a: 'productive ' })

  git(t, ['worktree', 'add', '-q', '-b', 'wt-branch', wt])
  commit(wt, 'wt.txt', 'feat: worktree work', '2026-01-01T12:31:00Z')
  await sameAsEmpty()
  git(t, ['worktree', 'remove', '--force', wt])
  git(t, ['branch', '-q', '-D', 'wt-branch'])
  expect(await sameAsEmpty()).toMatchObject({ d: 'untracked commit-unreachable' })

  git(t, ['reflog', 'expire', '--expire=now', '--all'])
  expect(await sameAsEmpty()).toMatchObject({ b: 'untracked commit-unreachable' })

  await sameAsEmpty(TWO_DAYS)
  await sameAsEmpty()

  rmSync(t, { recursive: true, force: true })
  mkdirSync(t)
  git(t, ['init', '-q', '-b', 'main'])
  git(t, ['config', 'user.email', 't@example.com'])
  git(t, ['config', 'user.name', 'T'])
  commit(t, 'base.txt', 'chore: base', '2025-12-01T09:00:00Z')
  commit(t, 'feat.txt', 'feat: feature', '2026-01-01T10:30:00Z')
  expect(await sameAsEmpty()).toMatchObject({ a: 'productive ' })

  gitCalls.counting = true
  await judge(warm)
  gitCalls.counting = false
  // Per repository its identity and fingerprint, once the git version, and a
  // failed origin/HEAD lookup in the repository without one.
  expect(gitCalls.count).toBeLessThanOrEqual(13)

  const files = readdirSync(join(warm, STORE))
  expect(files.length).toBeGreaterThan(0)
  for (const file of files) writeFileSync(join(warm, STORE, file), file.length % 2 ? '{"version":1,"repo":' : 'junk')
  await sameAsEmpty()
  for (const file of readdirSync(join(warm, STORE))) expect(() => readStore(join(warm, STORE, file))).not.toThrow()
})

it('gives the same verdict after git attributes change how a patch reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-attributes-'))
  dirs.push(root)
  process.env['XDG_CONFIG_HOME'] = join(root, 'xdg')
  mkdirSync(join(root, 'xdg', 'git'), { recursive: true })
  const attributeFiles = [
    (repo: string) => join(repo, '.git', 'info', 'attributes'),
    (repo: string) => join(repo, '.gitattributes'),
    () => join(root, 'xdg', 'git', 'attributes'),
    (repo: string) => join(repo, 'attributes-file'),
  ]
  for (const [index, attributesOf] of attributeFiles.entries()) {
    const repo = join(root, `repo-${index}`)
    mkdirSync(repo)
    git(repo, ['init', '-q', '-b', 'main'])
    git(repo, ['config', 'user.email', 't@example.com'])
    git(repo, ['config', 'user.name', 'T'])
    if (index === 3) git(repo, ['config', 'core.attributesFile', join(repo, 'attributes-file')])
    commit(repo, 'base.md', 'chore: base', '2025-12-01T09:00:00Z')
    git(repo, ['switch', '-q', '-c', 'feature'])
    commit(repo, 'thing.txt', 'feat: thing', '2026-01-01T10:30:00Z')
    git(repo, ['switch', '-q', 'main'])
    commit(repo, 'other.md', 'chore: main moved', '2026-01-01T13:30:00Z')
    // Re-authored with other whitespace: the same patch as text, another one as binary.
    writeFileSync(join(repo, 'thing.txt'), 'feat:  thing\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'feat: thing'], at('2026-01-01T15:00:00Z'))
    parseAllSessionsMock.mockResolvedValue([{ project: 'R', projectPath: repo, sessions: [session('s', {})] }] as unknown as ProjectSummary[])
    const judge = async (cacheDir: string) => {
      process.env['CODEBURN_CACHE_DIR'] = cacheDir
      return JSON.stringify(await computeYield(DAY))
    }
    const warm = join(root, `warm-${index}`)
    expect(JSON.parse(await judge(warm)).details[0].category).toBe('productive')
    writeFileSync(attributesOf(repo), '*.txt -diff\n')
    const fresh = await judge(join(root, `empty-${index}`))
    expect(JSON.parse(fresh).details[0], `attributes file ${index}`).toMatchObject({ category: 'abandoned', state: 'unmerged' })
    expect(await judge(warm), `attributes file ${index}`).toBe(fresh)
  }
})

it('never passes a saved answer to git as an option', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-forged-'))
  dirs.push(root)
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  commit(repo, 'base.md', 'chore: base', '2025-12-01T09:00:00Z')
  git(repo, ['switch', '-q', '-c', 'steps'])
  commit(repo, 's1.txt', 'feat: step one', '2026-01-01T10:30:00Z')
  commit(repo, 's2.txt', 'feat: step two', '2026-01-01T15:00:00Z')
  git(repo, ['switch', '-q', 'main'])
  commit(repo, 'other.md', 'chore: main moved', '2026-01-01T16:00:00Z')
  git(repo, ['merge', '-q', '--squash', 'steps'])
  git(repo, ['commit', '-q', '-m', 'Steps (#7)'], at('2026-01-01T17:00:00Z'))
  parseAllSessionsMock.mockResolvedValue([{ project: 'R', projectPath: repo, sessions: [session('s', {})] }] as unknown as ProjectSummary[])
  const judge = async (cacheDir: string) => {
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    return JSON.stringify(await computeYield(DAY))
  }
  const warm = join(root, 'warm')
  expect(JSON.parse(await judge(warm)).details[0].category).toBe('productive')

  const pwned = join(root, 'pwned')
  let forged = 0
  for (const name of readdirSync(join(warm, STORE))) {
    const file = readStore(join(warm, STORE, name))
    for (const section of Object.values(file.cwds)) {
      for (const key of Object.keys(section.byFull)) {
        if (key.includes('merge-base')) {
          section.byFull[key] = `--output=${pwned}`
          forged++
        }
      }
    }
    writeStore(join(warm, STORE, name), file)
  }
  expect(forged).toBeGreaterThan(0)
  expect(await judge(warm)).toBe(await judge(join(root, 'empty')))
  expect(existsSync(pwned)).toBe(false)
})

it('saves an answer over 512 KB, so an unchanged repository is not read again', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-large-'))
  dirs.push(root)
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  commit(repo, 'base.md', 'chore: base', '2025-12-01T09:00:00Z')
  // One commit of 12,000 files makes the window's changed-path listing about 900 KB.
  const files = Array.from({ length: 12_000 }, (_, i) => `M 100644 inline generated/a-rather-long-folder-name-for-paths/file-number-${i}.txt\ndata 2\n${i % 10}\n`).join('')
  const stamp = Date.parse('2026-01-01T10:30:00Z') / 1000
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: `commit refs/heads/big\ncommitter T <t@example.com> ${stamp} +0000\ndata 13\nfeat: big one\nfrom refs/heads/main\n${files}\n` })
  const big = git(repo, ['rev-parse', '--short', 'big'])
  parseAllSessionsMock.mockResolvedValue([{ project: 'R', projectPath: repo, sessions: [
    session('s', calls([['2026-01-01T10:29:59.000Z', [{ tool: 'Bash', command: 'git commit -m "feat: big one"', commits: [big] }]]])),
  ] }] as unknown as ProjectSummary[])
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  const first = JSON.stringify(await computeYield(DAY))
  expect(JSON.parse(first).details[0]).toMatchObject({ category: 'abandoned', state: 'unmerged', evidence: 'recorded' })

  gitCalls.counting = true
  gitCalls.subcommands = []
  const second = JSON.stringify(await computeYield(DAY))
  gitCalls.counting = false
  expect(second).toBe(first)
  expect(gitCalls.subcommands.filter(name => ['log', 'rev-list', 'cat-file', 'diff', 'merge-base', 'patch-id'].includes(name))).toEqual([])

  for (const name of readdirSync(join(root, 'cache', STORE))) {
    const store = readStore(join(root, 'cache', STORE, name))
    // Emptied answers would change the verdict if the oversized file were read at all.
    for (const section of Object.values(store.cwds)) {
      for (const key of Object.keys(section.byFull)) section.byFull[key] = ''
      section.byFull['padding'] = 'a'.repeat(50 * 1024 * 1024)
    }
    writeStore(join(root, 'cache', STORE, name), store)
  }
  expect(JSON.stringify(await computeYield(DAY))).toBe(first)
})

it('gives the same verdict after a work tree .gitmodules stops hiding a submodule', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-submodule-'))
  dirs.push(root)
  const [lib, repo] = [join(root, 'lib'), join(root, 'repo')]
  mkdirSync(lib)
  git(lib, ['init', '-q', '-b', 'main'])
  git(lib, ['config', 'user.email', 't@example.com'])
  git(lib, ['config', 'user.name', 'T'])
  const [one, two] = [commit(lib, 'one.txt', 'one', '2025-12-01T09:00:00Z'), commit(lib, 'two.txt', 'two', '2025-12-01T09:00:00Z')]
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  commit(repo, 'base.md', 'chore: base', '2025-12-01T09:00:00Z')
  git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'sub'])
  const pin = (sha: string, subject: string, iso: string) => {
    git(join(repo, 'sub'), ['checkout', '-q', sha])
    git(repo, ['add', 'sub', '.gitmodules'])
    git(repo, ['commit', '-q', '-m', subject], at(iso))
  }
  pin(one, 'chore: add lib', '2025-12-01T09:00:00Z')
  git(repo, ['switch', '-q', '-c', 'feature'])
  pin(two, 'feat: bump lib', '2026-01-01T10:30:00Z')
  git(repo, ['switch', '-q', 'main'])
  git(join(repo, 'sub'), ['checkout', '-q', one])
  commit(repo, 'other.md', 'chore: main moved', '2026-01-01T13:30:00Z')
  pin(two, 'Ship lib bump (#3)', '2026-01-01T15:00:00Z')
  const gitmodules = readFileSync(join(repo, '.gitmodules'), 'utf-8')
  writeFileSync(join(repo, '.gitmodules'), `${gitmodules}\tignore = all\n`)
  parseAllSessionsMock.mockResolvedValue([{ project: 'R', projectPath: repo, sessions: [session('s', {})] }] as unknown as ProjectSummary[])
  const judge = async (cacheDir: string) => {
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    return JSON.stringify(await computeYield(DAY))
  }
  const warm = join(root, 'warm')
  expect(JSON.parse(await judge(warm)).details[0]).toMatchObject({ category: 'abandoned', state: 'unmerged' })
  writeFileSync(join(repo, '.gitmodules'), gitmodules)
  const fresh = await judge(join(root, 'empty'))
  expect(JSON.parse(fresh).details[0].category).toBe('productive')
  expect(await judge(warm)).toBe(fresh)
})

it('gives the same verdict after an object arrives in a store borrowed through another borrowed one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-alternates-'))
  dirs.push(root)
  const [a, b, c, source] = ['a', 'b', 'c', 'source'].map(name => join(root, name)) as [string, string, string, string]
  mkdirSync(a)
  git(a, ['init', '-q', '-b', 'main'])
  git(a, ['config', 'user.email', 't@example.com'])
  git(a, ['config', 'user.name', 'T'])
  commit(a, 'base.md', 'chore: base', '2025-12-01T09:00:00Z')
  git(root, ['clone', '-q', '--shared', a, b])
  git(root, ['clone', '-q', '--shared', b, c])
  git(root, ['clone', '-q', a, source])
  git(source, ['config', 'user.email', 't@example.com'])
  git(source, ['config', 'user.name', 'T'])
  git(source, ['switch', '-q', '-c', 'work'])
  const work = commit(source, 'work.txt', 'feat: work', '2026-01-01T10:30:00Z')
  const elsewhere = join(root, 'elsewhere')
  mkdirSync(elsewhere)
  parseAllSessionsMock.mockResolvedValue([{ project: 'elsewhere', projectPath: elsewhere, sessions: [
    session('s', calls([['2026-01-01T10:29:59.000Z', [{ tool: 'Bash', command: `git -C ${c} commit -m "feat: work"`, commits: [work.slice(0, 12)] }]]])),
  ] }] as unknown as ProjectSummary[])
  const judge = async (cacheDir: string) => {
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    return JSON.stringify(await computeYield(DAY))
  }
  const warm = join(root, 'warm')
  expect(JSON.parse(await judge(warm)).details[0]).toMatchObject({ category: 'untracked', reason: 'commit-not-found' })
  git(a, ['fetch', '-q', source, 'work:work'])
  const fresh = await judge(join(root, 'empty'))
  expect(JSON.parse(fresh).details[0]).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
  expect(await judge(warm)).toBe(fresh)
})

it('drops the largest answers until the saved file is small enough to be read back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-compressed-'))
  dirs.push(root)
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  // Under the 48 MB uncompressed cap, yet about 18 MB compressed.
  const byFull = new Map([['small', 'kept'], ...[0, 1, 2].map(i => [`big-${i}`, randomBytes(6 * 1024 * 1024).toString('base64')] as [string, string])])
  writeRepoFile('/repo', new Map([['/repo', { fingerprint: { stable: 's', full: 'f' }, byStable: new Map(), byFull }]]), false)
  const saved = readRepoFile('/repo')['/repo']
  expect(saved?.byFull['small']).toBe('kept')
  expect(Object.keys(saved!.byFull)).toHaveLength(3)
})

it('saves the search for commits nothing reaches, and searches again when the object store or a reflog changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-unreachable-'))
  dirs.push(root)
  const [repo, plain] = [join(root, 'repo'), join(root, 'plain')]
  mkdirSync(repo)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  commit(repo, 'base.md', 'chore: base', '2025-12-01T09:00:00Z')
  commit(repo, 'undone.txt', 'feat: undone work', '2026-01-01T15:31:00Z')
  git(repo, ['reset', '-q', '--hard', 'HEAD~1'])
  const wt = join(root, 'wt')
  git(repo, ['worktree', 'add', '-q', '-b', 'wt-branch', wt])
  commit(wt, 'wt.txt', 'feat: worktree work', '2026-01-01T12:31:00Z')
  git(repo, ['worktree', 'remove', '--force', wt])
  git(repo, ['branch', '-q', '-D', 'wt-branch'])
  mkdirSync(plain)
  git(plain, ['init', '-q', '-b', 'main'])
  parseAllSessionsMock.mockResolvedValue([
    { project: 'repo', projectPath: repo, sessions: [session('a', { firstTimestamp: '2026-01-01T08:00:00.000Z', lastTimestamp: '2026-01-01T08:30:00.000Z' })] },
    { project: 'plain', projectPath: plain, sessions: [
      session('w', { isSidechain: true, parentSessionId: 'a', lineage: { parentSessionId: 'a', role: 'child', evidence: 'provider-recorded' }, firstTimestamp: '2026-01-01T12:00:00.000Z', lastTimestamp: '2026-01-01T12:40:00.000Z', ...calls([['2026-01-01T12:30:30.000Z', [{ tool: 'Bash', command: `cd ${wt} && git commit -m "feat: worktree work"` }]]]) }),
      session('u', { firstTimestamp: '2026-01-01T15:00:00.000Z', lastTimestamp: '2026-01-01T15:40:00.000Z', ...calls([['2026-01-01T15:30:30.000Z', [{ tool: 'Bash', command: `git -C ${repo} commit -m "feat: undone work"` }]]]) }),
    ] },
  ] as unknown as ProjectSummary[])
  const judge = async (cacheDir: string) => {
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    return JSON.stringify(await computeYield(DAY))
  }
  const verdicts = (json: string) => Object.fromEntries((JSON.parse(json) as { details: Array<{ sessionId: string; category: string; state?: string; reason?: string }> }).details
    .map(d => [d.sessionId, [d.category, d.state ?? d.reason].join(' ')]))
  const warm = join(root, 'warm')
  let fresh = 0
  const sameAsEmpty = async () => {
    const saved = await judge(warm)
    expect(saved).toBe(await judge(join(root, `empty-${fresh++}`)))
    return verdicts(saved)
  }

  expect(await sameAsEmpty()).toMatchObject({ w: 'untracked commit-unreachable' })
  gitCalls.counting = true
  gitCalls.subcommands = []
  expect(verdicts(await judge(warm))).toMatchObject({ w: 'untracked commit-unreachable' })
  gitCalls.counting = false
  expect(gitCalls.subcommands.filter(name => name === 'rev-list' || name === 'cat-file')).toEqual([])

  git(repo, ['reflog', 'expire', '--expire=now', '--all'])
  expect(await sameAsEmpty()).toMatchObject({ u: 'untracked commit-unreachable' })
  git(repo, ['gc', '-q', '--prune=now'])
  expect(await sameAsEmpty()).toMatchObject({ w: 'untracked commit-not-found', u: 'untracked commit-not-found' })
})

it('finds commits nothing reaches among many objects without holding the object listing, and leaves no temporary file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-many-'))
  dirs.push(root)
  const [repo, plain, tmp] = [join(root, 'repo'), join(root, 'plain'), join(root, 'tmp')]
  mkdirSync(repo)
  mkdirSync(tmp)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  commit(repo, 'base.md', 'chore: base', '2025-12-01T09:00:00Z')
  execFileSync('git', ['fast-import', '--quiet'], { cwd: repo, input: Array.from({ length: 20_000 }, (_, i) => `blob\ndata ${`blob-${i}\n`.length}\nblob-${i}\n`).join('') })
  commit(repo, 'undone.txt', 'feat: undone work', '2026-01-01T15:31:00Z')
  commit(repo, 'later.txt', 'feat: later work', '2026-01-01T16:31:00Z')
  // Packed while still reachable and kept loose too: stored twice.
  git(repo, ['repack', '-a', '-q'])
  git(repo, ['reset', '-q', '--hard', 'HEAD~2'])
  git(repo, ['reflog', 'expire', '--expire=now', '--all'])
  mkdirSync(plain)
  git(plain, ['init', '-q', '-b', 'main'])
  parseAllSessionsMock.mockResolvedValue([
    { project: 'repo', projectPath: repo, sessions: [session('a', { firstTimestamp: '2026-01-01T08:00:00.000Z', lastTimestamp: '2026-01-01T08:30:00.000Z' })] },
    { project: 'plain', projectPath: plain, sessions: [
      session('u', { firstTimestamp: '2026-01-01T15:00:00.000Z', lastTimestamp: '2026-01-01T15:40:00.000Z', ...calls([['2026-01-01T15:30:30.000Z', [{ tool: 'Bash', command: `git -C ${repo} commit -m "feat: undone work"` }]]]) }),
    ] },
  ] as unknown as ProjectSummary[])

  const reachable = new Set(git(repo, ['rev-list', '--all', '--reflog']).split('\n'))
  const listing = git(repo, ['cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname)']).split('\n')
  expect(listing.length).toBeGreaterThan(20_000)
  const expected = listing.filter(line => line.startsWith('commit ')).map(line => line.slice('commit '.length)).filter(sha => !reachable.has(sha)).join('\n')
  expect(expected.split('\n')).toHaveLength(2)

  const savedSearch = (cacheDir: string) => (existsSync(join(cacheDir, STORE)) ? readdirSync(join(cacheDir, STORE)) : []).flatMap(name => Object.values(readStore(join(cacheDir, STORE, name)).cwds))
    .map(section => section.byFull['unreachable']).filter(value => value !== undefined)
  const judge = async (cacheDir: string) => {
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    const before = process.env['TMPDIR']
    process.env['TMPDIR'] = tmp
    try {
      return (JSON.parse(JSON.stringify(await computeYield(DAY))) as { details: Array<{ sessionId: string; category: string; reason?: string }> }).details.find(d => d.sessionId === 'u')
    } finally {
      if (before === undefined) delete process.env['TMPDIR']
      else process.env['TMPDIR'] = before
    }
  }

  gitCalls.largestListing = 0
  expect(await judge(join(root, 'cache'))).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
  expect(savedSearch(join(root, 'cache'))).toEqual([expected])
  expect(gitCalls.largestListing).toBe(0)
  expect(readdirSync(tmp)).toEqual([])

  gitCalls.timeOutListing = true
  try {
    expect(await judge(join(root, 'timed-out'))).not.toMatchObject({ reason: 'commit-unreachable' })
  } finally {
    gitCalls.timeOutListing = false
  }
  expect(readdirSync(tmp)).toEqual([])
  expect(savedSearch(join(root, 'timed-out'))).toEqual([])
  expect(await judge(join(root, 'timed-out'))).toMatchObject({ category: 'untracked', reason: 'commit-unreachable' })
})

it('pairs large patches without holding their text, and leaves no temporary file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codeburn-yield-git-patches-'))
  dirs.push(root)
  const [repo, tmp] = [join(root, 'repo'), join(root, 'tmp')]
  mkdirSync(repo)
  mkdirSync(tmp)
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 't@example.com'])
  git(repo, ['config', 'user.name', 'T'])
  commit(repo, 'base.md', 'chore: base', '2025-12-01T09:00:00Z')
  const big = (tag: string) => Array.from({ length: 40_000 }, (_, i) => `${tag} ${i} ${'x'.repeat(30)}\n`).join('')
  const add = (files: Record<string, string>, subject: string, iso: string) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text)
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', subject], at(iso))
  }
  // A cherry-pick of a 1.7 MB patch, and a squash of two such commits, each after main moved.
  git(repo, ['switch', '-q', '-c', 'picked'])
  add({ 'picked.lock': big('picked') }, 'feat: picked', '2026-01-01T10:30:00Z')
  git(repo, ['switch', '-q', '-c', 'squashed', 'main'])
  add({ 'one.lock': big('one') }, 'wip one', '2026-01-01T14:30:00Z')
  add({ 'two.lock': big('two') }, 'wip two', '2026-01-01T14:35:00Z')
  git(repo, ['switch', '-q', 'main'])
  commit(repo, 'other.md', 'chore: main moved', '2026-01-01T15:00:00Z')
  add({ 'picked.lock': big('picked') }, 'feat: picked', '2026-01-01T15:10:00Z')
  add({ 'one.lock': big('one'), 'two.lock': big('two') }, 'Squash work', '2026-01-01T15:20:00Z')
  parseAllSessionsMock.mockResolvedValue([{ project: 'repo', projectPath: repo, sessions: [
    session('pick', { firstTimestamp: '2026-01-01T10:00:00.000Z', lastTimestamp: '2026-01-01T11:00:00.000Z' }),
    session('squash', { firstTimestamp: '2026-01-01T14:00:00.000Z', lastTimestamp: '2026-01-01T14:50:00.000Z' }),
  ] }] as unknown as ProjectSummary[])
  const judge = async (cacheDir: string) => {
    process.env['CODEBURN_CACHE_DIR'] = cacheDir
    const before = process.env['TMPDIR']
    process.env['TMPDIR'] = tmp
    try {
      return (await computeYield(DAY)).details.map(d => [d.sessionId, d.category])
    } finally {
      if (before === undefined) delete process.env['TMPDIR']
      else process.env['TMPDIR'] = before
    }
  }

  gitCalls.largestString = 0
  expect(await judge(join(root, 'cache'))).toEqual([['pick', 'productive'], ['squash', 'productive']])
  expect(gitCalls.largestString).toBeLessThan(big('picked').length / 4)
  expect(readdirSync(tmp)).toEqual([])

  gitCalls.timeOutPatch = true
  try {
    expect(await judge(join(root, 'timed-out'))).toEqual([['pick', 'untracked'], ['squash', 'untracked']])
  } finally {
    gitCalls.timeOutPatch = false
  }
  expect(readdirSync(tmp)).toEqual([])
})
