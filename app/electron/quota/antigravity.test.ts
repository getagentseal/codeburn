import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CliError } from '../cli'
import { classifyProcessLine, decodeAntigravityStatus, decodeAntigravitySummary, fetchAntigravityQuota, parseNetstatPorts } from './antigravity'

// No folder to find `agy` in, so no test here can start the one on this machine.
beforeEach(() => { vi.stubEnv('CODEBURN_PATH_DIRS', '') })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

const appLine = '1234 /Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm --app_data_dir antigravity --csrf_token tok-123 --extension_server_port 54321'
const ideLine = '1235 /Applications/Antigravity IDE.app/.../extensions/antigravity/bin/language_server --app_data_dir antigravity-ide --csrf_token ide-tok'
const tokenlessAppLine = '1236 /usr/local/lib/language_server_macos --app_data_dir antigravity'
const cliLine = '1237 /opt/homebrew/bin/agy serve'

describe('process classification', () => {
  it('classifies the app language server with its CSRF token and fallback port', () => {
    expect(classifyProcessLine(appLine)).toEqual({ pid: '1234', cli: false, csrf: 'tok-123', extPort: 54321 })
  })

  it('skips tokenless app servers with no daemon file and IDE servers, accepts the agy CLI without a token', () => {
    expect(classifyProcessLine(tokenlessAppLine, '/nonexistent/codeburn-test-daemon')).toBeNull()
    expect(classifyProcessLine(ideLine)).toBeNull()
    const candidate = classifyProcessLine(cliLine)
    expect(candidate).toMatchObject({ pid: '1237', cli: true })
    expect(candidate?.csrf).toBeUndefined()
  })

  it('ignores unrelated language servers and non-matching lines', () => {
    expect(classifyProcessLine('999 /usr/bin/codeium_language_server --csrf_token x')).toBeNull()
    expect(classifyProcessLine('998 vim /tmp/agy-notes.md')).toBeNull()
    expect(classifyProcessLine('garbage line')).toBeNull()
  })
})

describe('payload decoding', () => {
  it('decodes summary groups into joined windows', () => {
    const windows = decodeAntigravitySummary({
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { displayName: 'Weekly limit', remaining: { remainingFraction: 0.8 } },
            { displayName: 'Five hour limit', remaining: { remainingFraction: 0.25 } },
            { displayName: 'No fraction row' },
          ],
        },
        { displayName: 'Claude and GPT models', buckets: [{ bucketId: 'claude_weekly', remaining: { remainingFraction: 1 } }] },
      ],
    })
    expect(windows.map(row => row.label)).toEqual(['Gemini Models · Weekly limit', 'Gemini Models · Five hour limit', 'Claude and GPT models · claude_weekly'])
    expect(windows[1]!.percent).toBeCloseTo(0.75)
    expect(windows[2]!.percent).toBe(0)
  })

  it('decodes the legacy GetUserStatus quota rows with reset times', () => {
    const windows = decodeAntigravityStatus({
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            { modelName: 'gemini-2.5-pro', quotaInfo: { remainingFraction: 0.5, resetTime: 1_800_000_000 } },
            { modelName: 'claude-sonnet-4', quotaInfo: { remainingFraction: 0.9, resetTime: '2026-07-12T00:00:00Z' } },
            { modelName: 'no-quota-model' },
          ],
        },
      },
    })
    expect(windows.map(row => row.label)).toEqual(['gemini-2.5-pro', 'claude-sonnet-4'])
    expect(windows[0]!.resetsAt).toBe(new Date(1_800_000_000 * 1000).toISOString())
    expect(windows[1]!.resetsAt).toBe('2026-07-12T00:00:00.000Z')
  })

  it('returns no windows for garbage payloads', () => {
    expect(decodeAntigravitySummary(null)).toEqual([])
    expect(decodeAntigravityStatus({ userStatus: {} })).toEqual([])
  })
})

describe('Antigravity local probe', () => {
  const psOutput = [appLine, cliLine].join('\n')

  it('probes the app server over loopback TLS then HTTP and renders the most constrained window first', async () => {
    const calls: Array<[number, boolean, string]> = []
    const request = vi.fn(async (port: number, tls: boolean, pathName: string) => {
      calls.push([port, tls, pathName])
      if (!tls) return null
      if (pathName.includes('RetrieveUserQuotaSummary')) return { status: 200, text: JSON.stringify({ groups: [{ displayName: 'Gemini Models', buckets: [{ displayName: 'Weekly limit', remaining: { remainingFraction: 0.7 } }] }] }) }
      return { status: 200, text: '{}' }
    })
    const execFile = vi.fn(async (_file: string, args: string[]) => args[0] === '-ax'
      ? { stdout: psOutput }
      : { stdout: `python 1234 user 12u IPv4 0x1 0t0 TCP 127.0.0.1:60123 (LISTEN)\n` })
    const { quota } = await fetchAntigravityQuota({ execFile, request, platform: "darwin" })
    expect(quota.connection).toBe('connected')
    expect(quota.primary?.percent).toBeCloseTo(0.3)
    expect(quota.primary?.label).toBe('Gemini Models · Weekly limit')
    expect(calls.every(([port]) => port === 60123)).toBe(true)
    expect(calls[0]).toEqual([60123, true, '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary'])
  })

  it('sends the CSRF header for app servers and none for the agy CLI', async () => {
    const headers: Array<string | undefined> = []
    let call = 0
    const request = vi.fn(async (_port: number, _tls: boolean, _pathName: string, _body: string, csrf?: string) => {
      headers.push(csrf)
      call += 1
      return call <= 2
        ? null
        : { status: 200, text: JSON.stringify({ groups: [{ displayName: 'Claude + GPT', buckets: [{ bucketId: 'weekly', remaining: { remainingFraction: 0.1 } }] }] }) }
    })
    const execFile = vi.fn(async (_file: string, args: string[]) => args[0] === '-ax'
      ? { stdout: cliLine }
      : { stdout: `agy 1237 user 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n` })
    const { quota } = await fetchAntigravityQuota({ execFile, request, platform: "darwin" })
    expect(quota.connection).toBe('connected')
    expect(quota.planLabel).toBeNull()
    expect(headers[0]).toBeUndefined()
  })

  it('says when half of the answer is missing, but not for a server that never had the summary', async () => {
    const summary = { status: 200, text: JSON.stringify({ groups: [{ displayName: 'G', buckets: [{ bucketId: 'weekly', remainingFraction: 0.1 }] }] }) }
    const status = { status: 200, text: JSON.stringify({ userStatus: { email: 'a@example.com', cascadeModelConfigData: { clientModelConfigs: [{ label: 'M', quotaInfo: { remainingFraction: 0.4 } }] } } }) }
    const failed = (code: number) => ({ status: code, text: '' })
    const partial = async (summaryAnswer: typeof summary | null, statusAnswer: typeof status | null) => (await fetchAntigravityQuota({
      platform: 'darwin',
      request: async (_port, _tls, name) => name.includes('GetUserStatus') ? statusAnswer : summaryAnswer,
      execFile: async (_file, args) => ({ stdout: args[0] === '-ax' ? cliLine : 'agy 1237 user 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n' }),
    })).partial
    expect([await partial(summary, status), await partial(failed(404), status), await partial(failed(501), status)]).toEqual([false, false, false])
    expect([await partial(summary, null), await partial(summary, failed(500)), await partial(null, status), await partial(failed(503), status)]).toEqual([true, true, true, true])
  })

  it('falls back to GetUserStatus and lifts planName when the summary has no windows', async () => {
    const request = vi.fn(async (_port: number, tls: boolean, pathName: string) => tls && pathName.includes('GetUserStatus')
      ? { status: 200, text: JSON.stringify({ userStatus: { planName: 'AI Pro', cascadeModelConfigData: { clientModelConfigs: [{ modelName: 'gemini-2.5-pro', quotaInfo: { remainingFraction: 0.4 } }] } } }) }
      : null)
    const execFile = vi.fn(async (_file: string, args: string[]) => args[0] === '-ax'
      ? { stdout: cliLine }
      : { stdout: `agy 1237 user 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n` })
    const { quota } = await fetchAntigravityQuota({ execFile, request, platform: "darwin" })
    expect(quota.planLabel).toBe('AI Pro')
    expect(quota.details.map(row => row.label)).toEqual(['gemini-2.5-pro'])
  })

  it('reports disconnected when nothing local is listening', async () => {
    const request = vi.fn()
    const execFile = vi.fn(async () => ({ stdout: '' }))
    const { quota } = await fetchAntigravityQuota({ execFile, request, platform: "darwin" })
    expect(quota.connection).toBe('disconnected')
    expect(request).not.toHaveBeenCalled()
  })

  it('reports disconnected when every port probe fails', async () => {
    const request = vi.fn(async () => null)
    const execFile = vi.fn(async (_file: string, args: string[]) => args[0] === '-ax'
      ? { stdout: cliLine }
      : { stdout: `agy 1237 user 5u IPv4 0x1 0t0 TCP *:60555 (LISTEN)\n` })
    const { quota } = await fetchAntigravityQuota({ execFile, request, platform: "darwin" })
    expect(quota.connection).toBe('disconnected')
  })

  it('degrades an unexpected ps failure to transientFailure with sanitized diagnostics', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const execFile = vi.fn(async () => { throw new Error('ps exploded Bearer sk-secret eyJabc.def\0tail') })
    const { quota } = await fetchAntigravityQuota({ execFile, platform: "darwin" })
    expect(quota.connection).toBe('transientFailure')
    const logged = warn.mock.calls.flat().join(' ')
    expect(logged).not.toMatch(/sk-secret|eyJabc|\0/)
    expect(logged).toContain('[REDACTED]')
  })

  // The desktop app's own stderr on Windows carried "ps: unknown option -- x" on every quota
  // poll: `ps` there is not a spawn that comes back empty, it is a spawn that fails.
  it('never asks Windows for ps or lsof', async () => {
    const asked: string[] = []
    const request = vi.fn(async () => { throw new Error('the test must not probe a port') })
    const { quota } = await fetchAntigravityQuota({
      platform: 'win32',
      execFile: async (file, args) => {
        asked.push(file)
        expect(file).not.toMatch(/(^|[\\/])(ps|lsof)(\.exe)?$/i)
        expect(args).not.toContain('-ax')
        return { stdout: '' }
      },
      request,
    })

    expect(quota.connection).toBe('disconnected')
    expect(asked[0]).toMatch(/powershell\.exe$/i)
    expect(request).not.toHaveBeenCalled()
  })

  it('finds a language server through the Windows process listing', async () => {
    const line = '4321 C:\\Users\\x\\AppData\\Local\\antigravity\\language_server_windows_x64.exe'
      + ' --app_data_dir=antigravity --csrf_token=abc --extension_server_port=51234'
    const { quota } = await fetchAntigravityQuota({
      platform: 'win32',
      execFile: async file => /powershell\.exe$/i.test(file)
        ? { stdout: `${line}\r\n` }
        : { stdout: '  TCP    127.0.0.1:51234   0.0.0.0:0   LISTENING   4321\r\n' },
      request: async (port, _tls, _path, _body, csrf) => {
        expect(port).toBe(51234)
        expect(csrf).toBe('abc')
        return {
          status: 200,
          text: JSON.stringify({ groups: [{ displayName: 'Weekly', buckets: [{ displayName: 'Sonnet', remaining: { remainingFraction: 0.25 } }] }] }),
        }
      },
    })

    expect(quota.connection).toBe('connected')
    expect(quota.primary?.label).toBe('Weekly · Sonnet')
  })

  it('reads only this pid out of a netstat listing', () => {
    const stdout = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:51234        0.0.0.0:0              LISTENING       4321',
      '  TCP    127.0.0.1:60000        0.0.0.0:0              LISTENING       9999',
      '  TCP    [::]:51999             [::]:0                 LISTENING       4321',
      '  UDP    127.0.0.1:5353         *:*                                    4321',
    ].join('\r\n')

    expect(parseNetstatPorts(stdout, '4321')).toEqual([51234, 51999])
    expect(parseNetstatPorts(stdout, '1')).toEqual([])
  })
})

describe('Antigravity through `codeburn quota`', () => {
  const agyRunning = async (_file: string, args: string[]) => ({ stdout: args[0] === '-ax' ? '777 agy\n' : 'agy 777 user 5u IPv4 0x1 0t0 TCP 127.0.0.1:50001 (LISTEN)\n' })
  const refused = async () => ({ status: 401, text: '{"code":"unauthenticated"}' })
  const row = {
    id: 'antigravity', name: 'Antigravity', available: true, source: 'cli', notes: ['Source: Antigravity CLI, read 4 min ago'],
    windows: [
      { label: 'Gemini Models · Weekly Limit Remaining', usedPct: 62, resetsAt: '2026-12-26T07:11:16.408Z' },
      { label: 'Claude and GPT models · Weekly Limit Remaining', usedPct: 0 },
    ],
  }
  const answer = (askCli: () => Promise<unknown>, more: Partial<Parameters<typeof fetchAntigravityQuota>[0]> = {}) =>
    fetchAntigravityQuota({ execFile: agyRunning, request: refused, platform: 'darwin', hasAgy: () => true, askCli, ...more })
  const read = async (...asked: Parameters<typeof answer>) => (await answer(...asked)).quota
  const failed = (state: string) => async () => ({ providers: [{ id: 'antigravity', available: false, windows: [], state, message: 'Run this command again.' }] })

  it('shows the windows the command read when the local server refuses', async () => {
    expect(await read(async () => ({ providers: [row] }))).toEqual({
      provider: 'antigravity', connection: 'connected', planLabel: null, footerLines: ['Source: Antigravity CLI'],
      primary: { label: 'Gemini Models · Weekly Limit Remaining', percent: 0.62, resetsAt: '2026-12-26T07:11:16.408Z' },
      details: [
        { label: 'Gemini Models · Weekly Limit Remaining', percent: 0.62, resetsAt: '2026-12-26T07:11:16.408Z' },
        { label: 'Claude and GPT models · Weekly Limit Remaining', percent: 0, resetsAt: null },
      ],
    })
  })

  it('marks what the command read as not worth keeping, since it names no account and can be minutes old', async () => {
    expect(await answer(async () => ({ providers: [row] }))).toMatchObject({ quota: { connection: 'connected' }, partial: true })
  })

  it('keeps the plan and names no source when the command read a local server itself', async () => {
    const { source: _source, ...local } = row
    expect(await read(async () => ({ providers: [{ ...local, plan: 'Google AI Pro' }] }))).toMatchObject({ connection: 'connected', planLabel: 'Google AI Pro', footerLines: [] })
  })

  it('does not ask when the local server answers, or when there is no agy to run', async () => {
    const askCli = vi.fn(async () => ({ providers: [row] }))
    const answered = async () => ({ status: 200, text: JSON.stringify({ groups: [{ displayName: 'G', buckets: [{ bucketId: 'w', remainingFraction: 0.5 }] }] }) })
    expect((await read(askCli, { request: answered })).connection).toBe('connected')
    expect((await read(askCli, { hasAgy: () => false })).connection).toBe('disconnected')
    expect(askCli).not.toHaveBeenCalled()
  })

  it('reads as signed out only when the command says so, and as no limits for any other failure', async () => {
    expect(await read(failed('noLogin'))).toMatchObject({ connection: 'disconnected', connectable: true, details: [], primary: null })
    expect(await read(failed('appNotRunning'))).toMatchObject({ connection: 'disconnected' })
    for (const state of ['unavailable', 'unreadableAnswer', 'requestRefused', 'a state added later']) {
      expect(await read(failed(state))).toMatchObject({
        connection: 'terminalFailure', footerLines: ['Antigravity gave no limits this time. Refresh in a few minutes to try again.'], details: [], primary: null,
      })
    }
  })

  it('never shows a figure it did not get', async () => {
    for (const report of [null, {}, { providers: 'x' }, { providers: [null] }, { providers: [{ id: 'codex', available: true, windows: row.windows }] },
      { providers: [{ ...row, windows: [] }] }, { providers: [{ ...row, windows: [{ label: 'Weekly' }, { label: 'Weekly', usedPct: '10' }, null] }] }]) {
      expect(await read(async () => report)).toMatchObject({ connection: 'transientFailure', details: [], primary: null })
    }
  })

  it('a command that fails is unknown, and what it printed stays out of the log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await read(async () => { throw new CliError('nonzero', 'someone@example.com Bearer secret-value') })).toMatchObject({ connection: 'transientFailure' })
    expect(await read(async () => { throw new Error('someone@example.com') })).toMatchObject({ connection: 'transientFailure' })
    expect(warn.mock.calls.flat()).toEqual([
      'Antigravity quota unavailable: codeburn quota failed (nonzero)', 'Antigravity quota unavailable: codeburn quota failed (unknown)',
    ])
  })

  it.skipIf(process.platform === 'win32')('asks the command line tool for Antigravity alone, and only once agy is on its path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codeburn-app-agy-'))
    try {
      writeFileSync(join(dir, 'codeburn'), `#!/bin/sh\necho "$@" >> "${dir}/asked"\ncat "${dir}/report"\n`, { mode: 0o755 })
      writeFileSync(join(dir, 'report'), JSON.stringify({ providers: [row] }))
      vi.stubEnv('CODEBURN_BIN', join(dir, 'codeburn'))
      vi.stubEnv('CODEBURN_PATH_DIRS', dir)
      const local = { execFile: agyRunning, request: refused, platform: 'darwin' }
      expect((await fetchAntigravityQuota(local)).quota.connection).toBe('disconnected')
      expect(existsSync(join(dir, 'asked'))).toBe(false)
      writeFileSync(join(dir, 'agy'), '#!/bin/sh\n', { mode: 0o755 })
      expect((await fetchAntigravityQuota(local)).quota.connection).toBe('connected')
      expect(readFileSync(join(dir, 'asked'), 'utf8')).toBe('quota --format json --provider antigravity\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
