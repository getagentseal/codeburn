import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as cli from '../src/quota/antigravity.js'
import * as electron from '../app/electron/quota/antigravity.js'
import { collectQuota, renderQuotaTable, toCommandProvider } from '../src/quota/index.js'
import { generateIdentity } from '../src/sharing/identity.js'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/antigravity-quota-216/${name}.json`, import.meta.url), 'utf8'))
const summary = fixture('summary')
const status = fixture('status')
const appLine = '1234 /Applications/Antigravity.app/Contents/Resources/antigravity/language_server --app_data_dir antigravity --csrf_token fixture-token'
const execFile: cli.ExecFileFn = async file => ({
  stdout: /(^|\/)ps$/.test(file) ? appLine : 'server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:54321 (LISTEN)\n',
})

// Both shipped copies must understand the same live protocol. Importing the
// Electron adapter here needs only Node built-ins, not an Electron/jsdom runtime.
// The desktop reader also says whose limits these are.
const desktop = { ...electron, fetchAntigravityQuota: async (deps: Parameters<typeof electron.fetchAntigravityQuota>[0]) => (await electron.fetchAntigravityQuota(deps)).quota }

describe.each([['CLI', cli], ['Electron', desktop]] as const)('%s Antigravity 2.16 quota', (_name, reader) => {
  // The desktop reader looks for agy in these folders, and must not start the one on this machine.
  beforeEach(() => { vi.stubEnv('CODEBURN_PATH_DIRS', '') })
  afterEach(() => { vi.unstubAllEnvs() })

  it('decodes the captured response envelope, direct fractions, and reset times', () => {
    const windows = reader.decodeAntigravitySummary(summary)
    expect(windows.map(window => window.label)).toEqual([
      'Gemini Models · Weekly Limit Remaining',
      'Gemini Models · Five Hour Limit Remaining',
      'Claude and GPT models · Weekly Limit Remaining',
      'Claude and GPT models · Five Hour Limit Remaining',
    ])
    expect(windows.map(window => window.resetsAt)).toEqual([
      '2026-10-08T11:42:20.000Z', '2026-10-07T03:08:15.000Z',
      '2026-10-13T22:08:15.000Z', '2026-10-07T03:08:15.000Z',
    ])
    expect(windows[0]!.percent).toBeCloseTo(0.0001467, 7)
    expect(windows.slice(1).every(window => window.percent === 0)).toBe(true)
  })

  it.each([false, true])('retains legacy nested fractions and reset times (wrapped: %s)', wrapped => {
    const payload = { groups: [{ displayName: 'Gemini Models', buckets: [
      { bucketId: 'weekly', remaining: { remainingFraction: 0.25, resetTime: 1_800_000_000 } },
    ] }] }
    expect(reader.decodeAntigravitySummary(wrapped ? { response: payload } : payload)).toEqual([
      { label: 'Gemini Models · weekly', percent: 0.75, resetsAt: new Date(1_800_000_000_000).toISOString() },
    ])
  })

  it('accepts unwrapped direct buckets and prefers their explicit zero over legacy fields', () => {
    expect(reader.decodeAntigravitySummary({ groups: [{ displayName: 'Gemini Models', buckets: [
      { bucketId: 'weekly', remainingFraction: 0, resetTime: '2026-10-08T12:00:00Z', remaining: { remainingFraction: 1, resetTime: '2026-10-09T12:00:00Z' } },
      { bucketId: '5h', remainingFraction: 1 },
    ] }] })).toEqual([
      { label: 'Gemini Models · weekly', percent: 1, resetsAt: '2026-10-08T12:00:00.000Z' },
      { label: 'Gemini Models · 5h', percent: 0, resetsAt: null },
    ])
  })

  it('decodes the captured GetUserStatus label rows', () => {
    expect(reader.decodeAntigravityStatus(status)).toEqual([
      { label: 'Claude Opus 5.5 (Medium)', percent: 0, resetsAt: '2026-10-07T03:04:50.000Z' },
      { label: 'GPT-OSS 120B (Medium)', percent: 0, resetsAt: '2026-10-07T03:04:50.000Z' },
    ])
  })

  it('prefers the current label and falls back to legacy modelName for absent or blank labels', () => {
    const configs = [
      { label: 'Current name', modelName: 'legacy-id', quotaInfo: { remainingFraction: 0 } },
      { label: ' ', modelName: 'Legacy name', quotaInfo: { remainingFraction: 0.5 } },
      { modelName: 'Old model', quotaInfo: { remainingFraction: 1 } },
    ]
    expect(reader.decodeAntigravityStatus({ userStatus: { cascadeModelConfigData: { clientModelConfigs: configs } } })).toEqual([
      { label: 'Current name', percent: 1, resetsAt: null },
      { label: 'Legacy name', percent: 0.5, resetsAt: null },
      { label: 'Old model', percent: 0, resetsAt: null },
    ])
  })

  it('ignores malformed buckets and invalid fractions without losing valid quota', () => {
    expect(reader.decodeAntigravitySummary({ response: { groups: [null, { displayName: 'Gemini', buckets: [
      null, {}, { bucketId: 'missing' }, { bucketId: 'string', remainingFraction: '0.5' },
      { bucketId: 'nan', remainingFraction: NaN }, { bucketId: 'infinite', remainingFraction: Infinity },
      { bucketId: 'valid', remainingFraction: 0.5, resetTime: 'invalid' },
    ] }] } })).toEqual([{ label: 'Gemini · valid', percent: 0.5, resetsAt: null }])
  })

  it('keeps a valid window when its numeric reset time is outside the Date range', () => {
    expect(reader.decodeAntigravitySummary({ response: { groups: [{ buckets: [
      { bucketId: 'weekly', remainingFraction: 0.5, resetTime: Number.MAX_VALUE },
    ] }] } })).toEqual([{ label: 'weekly', percent: 0.5, resetsAt: null }])
  })

  it('returns no windows for malformed response envelopes', () => {
    for (const body of [null, undefined, 'invalid', { response: null }, { response: { groups: {} } }]) {
      expect(reader.decodeAntigravitySummary(body)).toEqual([])
      expect(reader.decodeAntigravityStatus(body)).toEqual([])
    }
  })

  it('reports a discovered 2.16 server as available with all four quota windows', async () => {
    const request = vi.fn<cli.LocalRequestFn>(async () => ({ status: 200, text: JSON.stringify(summary) }))
    const report = await collectQuota({ readers: [{
      id: 'antigravity', name: 'Antigravity',
      read: () => reader.fetchAntigravityQuota({ execFile, request, platform: 'darwin', findAgy: () => null }),
    }] })
    const provider = report.providers[0]!
    expect(provider.available).toBe(true)
    expect(provider.windows).toHaveLength(4)
    expect(provider.windows[0]).toMatchObject({
      label: 'Gemini Models · Weekly Limit Remaining', resetsAt: '2026-10-08T11:42:20.000Z',
    })
    // The command rounds percentages to one decimal; the decoder test above
    // separately pins the unrounded provider fraction.
    expect(provider.windows[0]!.usedPct).toBe(0)
    expect(request.mock.calls.map(call => call.slice(0, 3))).toEqual([
      [54321, true, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary'],
      [54321, true, '/exa.language_server_pb.LanguageServerService/GetUserStatus'],
    ])
  })

  it.each([
    ['the Google tier', { name: 'Google AI Ultra' }, 'Google AI Ultra'],
    ['the free tier, not the planInfo name', { id: 'free-tier', name: 'Antigravity Starter Quota' }, 'Antigravity Starter Quota'],
    ['nothing for a blank tier', { name: ' ' }, null],
  ])('labels the summary windows with %s', async (_case, userTier, label) => {
    const request = vi.fn<cli.LocalRequestFn>(async (_port, _tls, pathName) => ({
      status: 200,
      text: JSON.stringify(pathName.endsWith('/GetUserStatus')
        ? { userStatus: { userTier, planStatus: { planInfo: { planName: 'Pro' } } } }
        : summary),
    }))
    const quota = await reader.fetchAntigravityQuota({ execFile, request, platform: 'darwin', findAgy: () => null })
    expect(quota.details).toHaveLength(4)
    expect(quota.planLabel).toBe(label)
  })

  it.each([['a TLS port that refuses', true], ['a plain HTTP port', false]])('sends no plain HTTP to a TLS port: %s', async (_case, secure) => {
    const { key, cert } = await generateIdentity('agy')
    let plainRequests = 0
    const refuse: http.RequestListener = (_req, res) => { res.writeHead(401).end('{}') }
    const answer: http.RequestListener = (_req, res) => { res.end(JSON.stringify(summary)) }
    const server = secure
      ? https.createServer({ key, cert }, refuse).on('tlsClientError', () => { plainRequests++ })
      : http.createServer(answer)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const listing: cli.ExecFileFn = async file => ({
        stdout: /(^|\/)ps$/.test(file) ? appLine : `server 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:${(server.address() as AddressInfo).port} (LISTEN)\n`,
      })
      const quota = await reader.fetchAntigravityQuota({ execFile: listing, platform: 'darwin', findAgy: () => null })
      expect(quota.connection).toBe(secure ? 'disconnected' : 'connected')
      expect(plainRequests).toBe(0)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('falls back to the captured label-based status when the summary has no quota', async () => {
    const request = vi.fn<cli.LocalRequestFn>(async (_port, _tls, pathName) => ({
      status: 200, text: JSON.stringify(pathName.endsWith('/GetUserStatus') ? status : {}),
    }))
    const quota = await reader.fetchAntigravityQuota({ execFile, request, platform: 'darwin', findAgy: () => null })
    expect(quota.connection).toBe('connected')
    expect(quota.details).toEqual(reader.decodeAntigravityStatus(status))
    expect(request).toHaveBeenCalledTimes(2)
  })
})

// Process line as Antigravity 2.34 starts it: no --csrf_token on the command line.
const hubLine = '4321 /Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone'
  + ' --override_ide_name antigravity --subclient_type hub --override_ide_version 2.34.0'
  + ' --override_user_agent_name antigravity --https_server_port 0 --app_data_dir antigravity'
  + ' --api_server_url https://generativelanguage.googleapis.com --cloud_code_endpoint https://daily-cloudcode-pa.googleapis.com'
  + ' --enable_sidecars --host_bridge_url=http://127.0.0.1:50000 --read_host_bridge_token_from_stdin'
const hubToken = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'

describe.each([['CLI', cli], ['Electron', desktop]] as const)('%s Antigravity daemon file', (_name, reader) => {
  let home: string
  let dir: string
  const writeHub = (name: string, body: string, mtimeSeconds = 2_000_000_000) => {
    writeFileSync(join(dir, name), body, { mode: 0o600 })
    utimesSync(join(dir, name), mtimeSeconds, mtimeSeconds)
  }
  const hub = (pid: number, csrfToken = hubToken) => JSON.stringify({ pid, httpsPort: 54321, httpPort: 54322, lsVersion: '2.34.0', csrfToken })

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'codeburn-agy-'))
    dir = join(home, '.gemini', 'antigravity', 'daemon')
    mkdirSync(dir, { recursive: true })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })

  it('takes the token from the newest file naming the server pid', () => {
    writeHub('hub_59999.json', hub(4321, 'stale-token'), 1_900_000_000)
    writeHub('hub_54322.json', hub(4321))
    expect(reader.classifyProcessLine(hubLine, dir)).toEqual({ pid: '4321', cli: false, csrf: hubToken, extPort: undefined })
  })

  it('skips the server when no file names its pid', () => {
    writeHub('hub_54322.json', hub(9999))
    expect(reader.classifyProcessLine(hubLine, dir)).toBeNull()
  })

  it('skips the server when the file is malformed', () => {
    writeHub('hub_54322.json', '{"pid": 4321, "csrfToken":')
    writeHub('hub_54323.json', JSON.stringify({ pid: 4321, csrfToken: 'bad token\r\nX: 1' }))
    expect(reader.classifyProcessLine(hubLine, dir)).toBeNull()
  })

  it('skips the server when there is no file', () => {
    expect(reader.classifyProcessLine(hubLine, dir)).toBeNull()
    expect(reader.classifyProcessLine(hubLine, join(home, 'missing'))).toBeNull()
  })

  it('keeps the command-line token of an older server', () => {
    writeHub('hub_54322.json', hub(1234))
    expect(reader.classifyProcessLine(appLine, dir)).toMatchObject({ pid: '1234', csrf: 'fixture-token' })
  })

  it('sends the file token when probing a 2.34 server found in the home folder', async () => {
    writeHub('hub_54322.json', hub(4321))
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    const request = vi.fn<cli.LocalRequestFn>(async () => ({ status: 200, text: JSON.stringify(summary) }))
    const quota = await reader.fetchAntigravityQuota({
      execFile: async file => ({ stdout: /(^|\/)ps$/.test(file) ? hubLine : 'server 4321 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:54322 (LISTEN)\n' }),
      request,
      platform: 'darwin',
      findAgy: () => null,
    })
    expect(quota.connection).toBe('connected')
    expect(request.mock.calls[0]).toEqual([54322, true, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary', '{}', hubToken])
  })
})

describe('Antigravity CLI usage as the second source', () => {
  const agyLine = '777 agy\n'
  const ports = 'agy 777 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:50001 (LISTEN)\n'
  const agyListing: cli.ExecFileFn = async file => ({ stdout: /(^|\/)ps$/.test(file) ? agyLine : ports })
  const refused: cli.LocalRequestFn = async () => ({ status: 401, text: '{"code":"unauthenticated","message":"unauthenticated: missing CSRF token"}' })
  const usage = (groups: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({
    conversation_id: '', status: 'SUCCESS', response: 'Gemini Models\tWeekly\t10%', duration_seconds: 0, num_turns: 0, usage: {},
    command: { name: 'usage', data: { description: 'x', groups } }, ...extra,
  })
  const groups = [
    { name: 'Gemini Models', description: 'Models within this group: x', buckets: [
      { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.6, reset_time: '2026-12-15T13:14:47Z' },
      { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-09T11:57:58Z' },
    ] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
    ] },
  ]
  const run = (stdout: string, more: Partial<cli.AgyRun> = {}) => vi.fn(async () => ({ stdout, stderr: '', code: 0, timedOut: false, ...more }))
  // Never asked before, so every read here may start the command.
  const cliAttempts = { last: async () => null, record: async () => {} }
  const read = (runAgy: cli.AntigravityDeps['runAgy'], findAgy: () => string | null = () => '/opt/bin/agy') =>
    cli.fetchAntigravityQuota({ platform: 'darwin', execFile: agyListing, request: refused, findAgy, runAgy, cliAttempts })
  // No process listed, so the local server alone would say "not running".
  const readAbsent = (runAgy: cli.AntigravityDeps['runAgy']) =>
    cli.fetchAntigravityQuota({ platform: 'darwin', execFile: async () => ({ stdout: '' }), request: refused, findAgy: () => '/opt/bin/agy', runAgy, cliAttempts })

  it('does not run agy when the local server answers', async () => {
    const runAgy = run(usage(groups))
    const quota = await cli.fetchAntigravityQuota({ platform: 'darwin', execFile, request: async () => ({ status: 200, text: JSON.stringify(summary) }), findAgy: () => '/opt/bin/agy', runAgy, cliAttempts })
    expect(quota.connection).toBe('connected')
    expect(quota.footerLines).toEqual([])
    expect(runAgy).not.toHaveBeenCalled()
  })

  it('shows the CLI windows, named like the local ones, when the local server refuses', async () => {
    const runAgy = run(usage(groups))
    const quota = await read(runAgy)
    expect(runAgy).toHaveBeenCalledWith('/opt/bin/agy', expect.any(Object), expect.any(Function))
    expect(quota.connection).toBe('connected')
    expect(quota.footerLines).toEqual(['Source: Antigravity CLI'])
    expect(quota.details.map(w => [w.label, Math.round(w.percent * 100), w.resetsAt])).toEqual([
      ['Gemini Models · Weekly Limit Remaining', 40, '2026-12-15T13:14:47.000Z'],
      ['Gemini Models · Five Hour Limit Remaining', 10, '2026-12-09T11:57:58.000Z'],
      ['Claude and GPT models · Weekly Limit Remaining', 0, null],
    ])
    const table = renderQuotaTable(await collectQuota({ readers: [{ id: 'antigravity', name: 'Antigravity', read: () => read(run(usage(groups))) }] }), { color: false })
    expect(table).toContain('Source: Antigravity CLI')
  })

  it.each([
    ['not JSON', 'Error: something'],
    ['a wrong command', usage(groups, { command: { name: 'credits', data: { groups } } })],
    ['no buckets', usage([{ name: 'Gemini Models' }])],
    ['no groups', usage(undefined)],
  ])('says the answer was not understood for %s', async (_case, stdout) => {
    const row = toCommandProvider('antigravity', 'Antigravity', await read(run(stdout)))
    expect(row.state).toBe('unreadableAnswer')
  })

  it('clamps fractions outside 0 to 1 and drops ones that are not numbers', async () => {
    const quota = await read(run(usage([{ name: 'G', buckets: [
      { id: 'a', name: 'Over', remaining_fraction: 1.5 },
      { id: 'b', name: 'Under', remaining_fraction: -0.5 },
      { id: 'c', name: 'Text', remaining_fraction: '0.5' },
    ] }])))
    expect(quota.details.map(w => [w.label, w.percent])).toEqual([['G · Under', 1], ['G · Over', 0]])
  })

  it('a timeout is unavailable when no local server was found', async () => {
    const row = toCommandProvider('antigravity', 'Antigravity', await readAbsent(run('', { code: -1, timedOut: true })))
    expect(row.state).toBe('unavailable')
    expect(row.message).toMatch(/^The Antigravity CLI did not answer within 10 seconds when CodeBurn asked at .+\. Run this again after .+\.$/)
  })

  it('a non-zero exit is unavailable; a signed-out answer asks to sign in', async () => {
    expect(toCommandProvider('antigravity', 'Antigravity', await readAbsent(run('', { code: 2 }))).state).toBe('unavailable')
    const row = toCommandProvider('antigravity', 'Antigravity', await read(run('', { code: 1, stderr: 'Error: not signed in' })))
    expect(row.state).toBe('noLogin')
    expect(row.message).toBe('The Antigravity CLI says you are not signed in. Run agy and sign in, then run this again.')
  })

  it.each([
    ['its help', 'Usage:\n  agy [command]\n\nAvailable Commands:\n  chat   Start a chat\n  login  Log in to Antigravity\n'],
    ['an unknown command', 'Error: unknown command "usage" for "agy"\nRun \'agy --help\' for usage.\n'],
  ])('an agy without a usage command that prints %s is not called signed out', async (_case, stderr) => {
    const row = toCommandProvider('antigravity', 'Antigravity', await readAbsent(run('', { code: 1, stderr })))
    expect(row.state).toBe('unavailable')
    expect(row.message).toMatch(/^This agy has no usage command/)
    expect(row.message).not.toMatch(/signed in|sign in/i)
  })

  it('a JSON answer whose status is not SUCCESS is a failed run, not a reason to update CodeBurn', async () => {
    const row = toCommandProvider('antigravity', 'Antigravity', await readAbsent(run(usage(groups, { status: 'ERROR' }))))
    expect(row.state).toBe('unavailable')
    expect(row.message).toMatch(/^The Antigravity CLI could not report usage/)
    expect(row.message).not.toMatch(/update CodeBurn/)
  })

  it.each([
    ['timed out', { code: -1, timedOut: true }],
    ['failed', { code: 2 }],
  ])('an agy that %s gives the row origin/main gave with no reading, not a reconnect', async (_case, more) => {
    const row = toCommandProvider('antigravity', 'Antigravity', await readAbsent(run('', more)))
    expect(row).toMatchObject({ available: false, windows: [], state: 'unavailable' })
    expect(row.error).toBeUndefined()
  })

  it('with no agy on the PATH the local refusal stands', async () => {
    const runAgy = run(usage(groups))
    const row = toCommandProvider('antigravity', 'Antigravity', await read(runAgy, () => null))
    expect(row.state).toBe('requestRefused')
    expect(runAgy).not.toHaveBeenCalled()
  })

  it('keeps the more specific failure when both sources fail', async () => {
    expect(toCommandProvider('antigravity', 'Antigravity', await read(run('', { code: 3, timedOut: true }))).state).toBe('requestRefused')
    expect(toCommandProvider('antigravity', 'Antigravity', await readAbsent(run('nope'))).state).toBe('unreadableAnswer')
  })
})

describe('Antigravity CLI usage is started at most once every five minutes', () => {
  const T0 = new Date('2026-12-08T12:00:00Z').getTime()
  const minutes = (n: number) => new Date(T0 + n * 60_000)
  const seconds = (n: number) => new Date(T0 + n * 1000)
  const clock = (at: Date) => at.toLocaleTimeString()
  const good = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', remaining_fraction: 0.7 }] },
  ] } } })
  let runAgy: ReturnType<typeof vi.fn<cli.AntigravityDeps['runAgy']>>

  beforeEach(() => {
    vi.stubEnv('HOME', mkdtempSync(join(tmpdir(), 'codeburn-agy-home-')))
    vi.stubEnv('CODEBURN_CACHE_DIR', mkdtempSync(join(tmpdir(), 'codeburn-agy-cache-')))
    runAgy = vi.fn(async () => ({ stdout: good, stderr: '', code: 0, timedOut: false }))
  })
  afterEach(() => { vi.unstubAllEnvs() })

  const readAt = (at: Date) => collectQuota({
    readers: [{ id: 'antigravity', name: 'Antigravity', read: () => cli.fetchAntigravityQuota({
      platform: 'darwin', execFile: async () => ({ stdout: '' }), request: async () => null,
      findAgy: () => '/opt/bin/agy', runAgy, now: () => at,
    }) }],
    remember: true,
    now: () => at,
  })

  it('a second read at four minutes is a connected row with the same windows, and the command started once', async () => {
    const first = (await readAt(minutes(0))).providers[0]!
    const second = (await readAt(minutes(4))).providers[0]!
    expect(runAgy).toHaveBeenCalledTimes(1)
    expect(second).toMatchObject({ available: true, source: 'cli', windows: first.windows, notes: ['Source: Antigravity CLI, read 4 min ago'] })
    expect(second.state).toBeUndefined()
    expect(second.message).toBeUndefined()
    expect(first.notes).toEqual(['Source: Antigravity CLI'])
  })

  it('a repeated reading keeps each window\'s full name', async () => {
    runAgy.mockImplementation(async () => ({ stdout: JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', name: 'Five Hour Limit Remaining', remaining_fraction: 0.9 }] },
      { name: 'x'.repeat(60), buckets: [{ id: 'w', name: 'y'.repeat(60), remaining_fraction: 0.5 }] },
    ] } } }), stderr: '', code: 0, timedOut: false }))
    const labels = async (at: number) => (await readAt(minutes(at))).providers[0]!.windows.map(w => w.label)
    const first = await labels(0)
    expect(first).toEqual([`${'x'.repeat(40)} · ${'y'.repeat(40)}`, 'Claude and GPT models · Five Hour Limit Remaining'])
    expect(await labels(4)).toEqual(first)
    expect(runAgy).toHaveBeenCalledTimes(1)
  })

  it('a read after five minutes starts it again', async () => {
    await readAt(minutes(0))
    const report = await readAt(minutes(5))
    expect(runAgy).toHaveBeenCalledTimes(2)
    expect(report.providers[0]!.notes).toEqual(['Source: Antigravity CLI'])
  })

  it('a failed attempt keeps its failure, with the older reading, for five minutes', async () => {
    await readAt(minutes(0))
    runAgy.mockImplementation(async () => ({ stdout: '', stderr: '', code: -1, timedOut: true }))
    for (const at of [6, 10]) {
      const report = await readAt(minutes(at))
      const row = report.providers[0]!
      expect(row).toMatchObject({ available: false, state: 'unavailable', lastReading: { at: minutes(0).toISOString(), source: 'cli' } })
      expect(row.message).toBe(`The Antigravity CLI did not answer within 10 seconds when CodeBurn asked at ${clock(minutes(6))}. Run this again after ${clock(minutes(11))}.`)
      expect(renderQuotaTable(report, { color: false, now: minutes(at) })).toContain('Source: Antigravity CLI')
    }
    expect(runAgy).toHaveBeenCalledTimes(2)
    await readAt(minutes(11))
    expect(runAgy).toHaveBeenCalledTimes(3)
  })

  it('a signed-out answer is asked again after 30 seconds, and until then says when', async () => {
    runAgy.mockImplementation(async () => ({ stdout: '', stderr: 'Error: not signed in', code: 1, timedOut: false }))
    const first = (await readAt(seconds(0))).providers[0]!
    expect(first.message).toBe('The Antigravity CLI says you are not signed in. Run agy and sign in, then run this again.')
    const kept = (await readAt(seconds(20))).providers[0]!
    expect(runAgy).toHaveBeenCalledTimes(1)
    expect(kept).toMatchObject({ available: false, state: 'noLogin' })
    expect(kept.message).toBe(`The Antigravity CLI said you were not signed in when CodeBurn asked at ${clock(seconds(0))}. Run agy and sign in, then run this again after ${clock(seconds(30))}.`)
    await readAt(seconds(30))
    expect(runAgy).toHaveBeenCalledTimes(2)
  })

  it('a kept local-server reading is never labelled as the CLI', async () => {
    const local = { id: 'antigravity' as const, name: 'Antigravity', read: () => cli.fetchAntigravityQuota({
      platform: 'darwin', execFile, request: async () => ({ status: 200, text: JSON.stringify(summary) }), findAgy: () => null,
    }) }
    await collectQuota({ readers: [local], remember: true, now: () => minutes(0) })
    runAgy.mockImplementation(async () => ({ stdout: '', stderr: '', code: 2, timedOut: false }))
    const report = await readAt(minutes(1))
    const row = report.providers[0]!
    expect(row.lastReading?.source).toBe('local')
    const table = renderQuotaTable(report, { color: false, now: minutes(1) })
    expect(table).toContain('Source: Antigravity local server')
    expect(table).not.toContain('Source: Antigravity CLI')
  })

  it('a kept reading without a source gets no source line', async () => {
    writeFileSync(join(process.env.CODEBURN_CACHE_DIR!, 'quota-last-readings.json'), JSON.stringify({ version: 1, readings: {
      antigravity: { at: minutes(0).toISOString(), windows: [{ label: 'Gemini Models · Weekly Limit Remaining', usedPct: 30 }] },
    } }))
    runAgy.mockImplementation(async () => ({ stdout: '', stderr: '', code: 2, timedOut: false }))
    const report = await readAt(minutes(1))
    expect(report.providers[0]!.lastReading?.source).toBeUndefined()
    expect(renderQuotaTable(report, { color: false, now: minutes(1) })).not.toContain('Source:')
  })
})

describe('how agy is started', () => {
  const refusedLocal: cli.LocalRequestFn = async () => ({ status: 401, text: '' })
  const ok = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'G', buckets: [{ id: 'w', name: 'Weekly', remaining_fraction: 0.5 }] }] } } })
  const never = { last: async () => null, record: async () => {} }

  it.each(['darwin', 'win32'])('passes only the allowed environment on %s', async platform => {
    vi.stubEnv('ZAI_API_KEY', 'secret')
    vi.stubEnv('CODEBURN_DOCK_KEY', 'secret')
    vi.stubEnv('HTTPS_PROXY', 'http://proxy:1')
    vi.stubEnv('no_proxy', 'localhost')
    vi.stubEnv('LC_ALL', 'C')
    vi.stubEnv('XDG_CONFIG_HOME', '/x')
    vi.stubEnv('APPDATA', 'C:\\a')
    const given: NodeJS.ProcessEnv[] = []
    await cli.fetchAntigravityQuota({
      platform, execFile: async () => ({ stdout: '' }), request: refusedLocal, findAgy: () => '/opt/bin/agy', cliAttempts: never,
      runAgy: async (_file, env) => { given.push(env); return { stdout: ok, stderr: '', code: 0, timedOut: false } },
    })
    vi.unstubAllEnvs()
    const keys = Object.keys(given[0]!)
    expect(keys).toEqual(expect.arrayContaining(['PATH', 'HTTPS_PROXY', 'no_proxy', 'LC_ALL', 'XDG_CONFIG_HOME']))
    expect(keys).not.toContain('ZAI_API_KEY')
    expect(keys).not.toContain('CODEBURN_DOCK_KEY')
    expect(keys.includes('APPDATA')).toBe(platform === 'win32')
  })

  it.skipIf(process.platform === 'win32')('stops a program that ignores the first signal and reports a timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codeburn-agy-stubborn-'))
    const script = join(dir, 'agy')
    writeFileSync(script, `#!/bin/sh\ntrap '' TERM\necho $$ > "${dir}/pid"\nexec sleep 40\n`, { mode: 0o755 })
    const exitListeners = process.listenerCount('exit')
    const started = Date.now()
    const run = await cli.runAgyUsage(script, { PATH: '/usr/bin:/bin' }, { stopAfterMs: 1_000, killAfterMs: 300 })
    expect(run.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(3_000)
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow()
    expect(process.listenerCount('exit')).toBe(exitListeners)
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('Antigravity labels reach the terminal clean', () => {
  const nasty = '\x1b]0;owned\x07Gemini\x1b[31m Models\n\x07'
  const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i))

  it('the command source cleans, caps and drops what does not fit', () => {
    const body = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { name: nasty, buckets: [
        { id: 'w', name: 'Weekly\x07', remaining_fraction: 0.5, reset_time: 1_700_000_000 },
        { id: { x: 1 }, name: 'Object id', remaining_fraction: 0.5 },
        { id: 'n', name: { x: 1 }, remaining_fraction: 0.5 },
        { id: 'r', name: 'Bad reset', remaining_fraction: 0.5, reset_time: 'soon' },
      ] },
      { name: 5, buckets: [{ id: 'g', name: 'Numbered group', remaining_fraction: 0.5 }] },
    ] } } }
    expect(cli.decodeAgyUsage(body).map(w => [w.label, w.resetsAt])).toEqual([
      ['Gemini Models · Weekly', null],
      ['Gemini Models · Bad reset', null],
    ])
    const capped = { status: 'SUCCESS', command: { name: 'usage', data: { groups: many(15, g => ({
      name: `G${g}`, buckets: many(10, b => ({ id: `b${b}`, name: `B${b}`, remaining_fraction: 0.5 })),
    })) } } }
    expect(cli.decodeAgyUsage(capped)).toHaveLength(12 * 8)
  })

  it('the local server decoder cleans, caps and never prints an object', () => {
    const windows = cli.decodeAntigravitySummary({ groups: [
      { displayName: nasty, buckets: [
        { displayName: 'Weekly\x1b[0m', remainingFraction: 0.5 },
        { bucketId: { x: 1 }, remainingFraction: 0.5 },
      ] },
    ] })
    expect(windows.map(w => w.label)).toEqual(['Gemini Models · Weekly'])
    expect(cli.decodeAntigravitySummary({ groups: many(15, g => ({
      displayName: `G${g}`, buckets: many(10, b => ({ bucketId: `b${b}`, remainingFraction: 0.5 })),
    })) })).toHaveLength(12 * 8)
  })
})

describe('the older local-server answer reaches the terminal clean', () => {
  it('cleans and caps its window names and its plan', async () => {
    const nasty = '\x1b]0;owned\x07Gemini\x1b[31m Models\n\x07'
    const configs = Array.from({ length: 120 }, (_, i) => ({ label: i === 0 ? nasty : `M${i} ${'x'.repeat(80)}`, quotaInfo: { remainingFraction: 0.5 } }))
    const body = { userStatus: { userTier: { name: `${nasty} ${'y'.repeat(80)}` }, cascadeModelConfigData: { clientModelConfigs: configs } } }
    const windows = cli.decodeAntigravityStatus(body)
    expect(windows[0]!.label).toBe('Gemini Models')
    expect(windows.every(w => w.label.length <= 40)).toBe(true)
    expect(windows).toHaveLength(12 * 8)
    const quota = await cli.fetchAntigravityQuota({
      platform: 'darwin', execFile, findAgy: () => null,
      request: async (_port, _tls, pathName) => ({ status: 200, text: JSON.stringify(pathName.endsWith('/GetUserStatus') ? body : {}) }),
    })
    expect(quota.planLabel).toMatch(/^Gemini Models y+$/)
    expect(quota.planLabel!.length).toBeLessThanOrEqual(40)
  })
})

describe('a live local-server row is unchanged', () => {
  // main-local-row.json was printed by origin/main (75a1e572) code from these same inputs.
  it('prints byte for byte what origin/main prints', async () => {
    vi.stubEnv('HOME', mkdtempSync(join(tmpdir(), 'codeburn-agy-home-')))
    vi.stubEnv('CODEBURN_CACHE_DIR', mkdtempSync(join(tmpdir(), 'codeburn-agy-cache-')))
    const request: cli.LocalRequestFn = async (_port, _tls, pathName) => ({
      status: 200, text: JSON.stringify(pathName.endsWith('/GetUserStatus') ? status : summary),
    })
    const report = await collectQuota({
      readers: [{ id: 'antigravity', name: 'Antigravity', read: () => cli.fetchAntigravityQuota({ platform: 'darwin', findAgy: () => null, execFile, request }) }],
      remember: true,
    })
    vi.unstubAllEnvs()
    const expected = readFileSync(new URL('./fixtures/antigravity-quota-216/main-local-row.json', import.meta.url), 'utf8')
    expect(JSON.stringify(report, null, 2) + '\n').toBe(expected)
  })
})
