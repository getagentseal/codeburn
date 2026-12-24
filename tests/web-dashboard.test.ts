import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { request, type Server } from 'http'
import type { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { KEY_CALLS } from '../app/renderer/web/calls.js'
import { injectBoot, isAllowedHost, isAllowedOrigin, runWebDashboard } from '../src/web-dashboard.js'
import { setHome } from './setup/home.js'

/// What the browser is opened with, and what the list of running programs shows of that.
const { opened, listed } = vi.hoisted(() => ({ opened: [] as string[], listed: [] as string[] }))
vi.mock('child_process', async original => {
  const real = await original<typeof import('child_process')>()
  return {
    ...real,
    exec: (command: string) => { opened.push(command); listed.push(command) },
    spawn: (command: string, ...rest: [any, any?]) => {
      if (command !== 'osascript') return real.spawn(command, ...rest)
      listed.push([command, ...Array.isArray(rest[0]) ? rest[0] : []].join(' '))
      const child = { on: () => child, stdin: { on: () => child.stdin, end: (text: string) => { opened.push(text) } } }
      return child
    },
  }
})

const START = { period: 'today', provider: 'all', project: [] as string[], exclude: [] as string[], port: 0, open: false }
const JSON_TYPE = { 'content-type': 'application/json' }
const PAGE = '<!doctype html><html><head><title>CodeBurn</title></head><body></body></html>'

const asked: string[][] = []
const tool = {
  spawnCli: async (args: string[]) => { asked.push(args); return [] },
  spawnCliAction: async (args: string[]) => {
    asked.push(args)
    const saved = join(args[args.indexOf('-o') + 1] ?? '', 'codeburn-export-2026-12-22')
    if (args[0] === 'export') { await mkdir(saved); await writeFile(join(saved, 'summary.csv'), 'cost\n1\n') }
    return { ok: true, stdout: `Exported (Today) to: ${saved}\n`, stderr: '', code: 0 }
  },
  stopYield: () => {},
  resolveCodeburnPath: () => null,
  getQuota: async () => [],
} as unknown as NonNullable<Parameters<typeof runWebDashboard>[1]>

let folder: string
const before = { home: process.env['HOME'], cache: process.env['CODEBURN_CACHE_DIR'], dash: process.env['CODEBURN_DASH_DIR'] }
process.setMaxListeners(40)
const listeners = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, process.listeners(signal as NodeJS.Signals)] as const)
const servers: Server[] = []

async function start(opts: Partial<typeof START & { allowedHosts: string[]; from: string; to: string }> = {}) {
  const said: string[] = []
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(text => { said.push(String(text)); return true })
  const server = await runWebDashboard({ ...START, ...opts }, tool).finally(() => write.mockRestore())
  servers.push(server)
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key = /#key=(\S+)/.exec(said.join(''))![1]!
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method: 'POST', headers: { ...JSON_TYPE, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })
  return { base, key, post, withKey: { 'x-codeburn-key': key }, call: async (call: string, args: unknown[], headers?: Record<string, string>, project?: string) => JSON.parse((await (await post('/api/call', { call, args, project }, headers)).text()).trim().split('\n').at(-1)!) }
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'codeburn-web-'))
  await mkdir(join(folder, 'dash', 'assets'), { recursive: true })
  await writeFile(join(folder, 'dash', 'index.html'), PAGE)
  await writeFile(join(folder, 'dash', 'secret.txt'), 'outside of assets')
  await writeFile(join(folder, 'dash', 'assets', 'index-1.js'), 'export {}')
  setHome(folder)
  process.env['CODEBURN_CACHE_DIR'] = join(folder, 'cache')
  process.env['CODEBURN_DASH_DIR'] = join(folder, 'dash')
})

afterAll(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections() })))
  for (const [signal, own] of listeners) for (const listener of process.listeners(signal as NodeJS.Signals)) if (!own.includes(listener)) process.off(signal, listener)
  setHome(before.home)
  for (const [name, value] of [['CODEBURN_CACHE_DIR', before.cache], ['CODEBURN_DASH_DIR', before.dash]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('what codeburn web writes into its page', () => {
  it('keeps any text, without ending the script it stands in', () => {
    const boot = { start: { provider: "</script><script>alert(1)</script> $` $' $& $1" } }
    const html = injectBoot(PAGE, boot), text = html.split('id="codeburn-boot">')[1]!.split('</script>')[0]!
    expect(JSON.parse(text)).toEqual(boot)
    expect(html.match(/<\/script>/g)).toHaveLength(1)
  })
})

describe('who may address codeburn web', () => {
  const none = new Set<string>(), proxied = new Set(['dash.example.org'])

  it('accepts only names of this computer by default', () => {
    for (const host of ['127.0.0.1:4747', 'localhost', 'LOCALHOST:80', '[::1]:4747', '::1']) expect(isAllowedHost(host, none), host).toBe(true)
    for (const host of ['dash.example.org', 'evil.example', '127.0.0.1.evil.example', '', undefined]) expect(isAllowedHost(host, none), String(host)).toBe(false)
  })

  it('accepts an --allowed-host name with any port, and nothing that merely contains it', () => {
    for (const host of ['dash.example.org:8443', 'DASH.example.org']) expect(isAllowedHost(host, proxied), host).toBe(true)
    for (const host of ['dash.example.org.evil.example', 'evil-dash.example.org']) expect(isAllowedHost(host, proxied), host).toBe(false)
  })

  it('takes a page from elsewhere for a stranger, also one on another port of this computer', () => {
    const at = '127.0.0.1:4747'
    expect(isAllowedOrigin('http://127.0.0.1:4747', at, none)).toBe(true)
    for (const origin of ['http://127.0.0.1:3000', 'http://localhost:4747', 'https://dash.example.org', 'null', 'file:///x']) expect(isAllowedOrigin(origin, at, none), origin).toBe(false)
    expect(isAllowedOrigin('https://dash.example.org:8443', 'dash.example.org', proxied)).toBe(true)
    for (const origin of ['https://evil.example', 'file://dash.example.org', 'null']) expect(isAllowedOrigin(origin, 'dash.example.org', proxied), origin).toBe(false)
  })

  it('refuses every request that names another address, the page included', async () => {
    const { base, key } = await start({ allowedHosts: ['dash.example.org'] })
    // fetch() may not set Host.
    const status = (path: string, headers: Record<string, string>, method = 'GET') => new Promise<number>((resolve, reject) => {
      const req = request(base + path, { method, headers }, res => { res.resume(); resolve(res.statusCode ?? 0) })
      req.on('error', reject)
      req.end(method === 'POST' ? '{}' : undefined)
    })
    const api = { ...JSON_TYPE, 'x-codeburn-key': key }
    expect(await status('/', { host: 'dash.example.org' })).toBe(200)
    expect(await status('/', { host: 'evil.example' })).toBe(403)
    expect(await status('/api/access', { ...api, host: 'dash.example.org:8443', origin: 'https://dash.example.org:8443' }, 'POST')).toBe(200)
    expect(await status('/api/access', { ...api, host: 'dash.example.org', origin: 'https://evil.example' }, 'POST')).toBe(403)
    expect(await status('/api/access', { ...api, origin: 'http://127.0.0.1:3000' }, 'POST')).toBe(403)
  })
})

describe('the pages', () => {
  it('answers every address with the page, which may not load or be framed from elsewhere', async () => {
    const { base } = await start()
    for (const path of ['/', '/sessions/abc?period=week', '/secret.txt', '/index.html', '/assets/..%2fsecret.txt', '/%2e%2e/%2e%2e/etc/passwd']) {
      const answer = await fetch(base + path)
      expect([path, answer.status, (await answer.text()).includes('codeburn-boot')]).toEqual([path, 200, true])
      expect(answer.headers.get('content-security-policy')).toMatch(/default-src 'self'.*frame-ancestors 'self'/)
    }
    expect((await fetch(`${base}/assets/index-1.js`)).headers.get('content-type')).toMatch(/javascript/)
    expect((await fetch(`${base}/assets/index-2.js`)).status).toBe(404)
    expect((await fetch(`${base}/%zz`)).status).toBe(400)
  })

  it('tells the page the days and the tool the command was started with, and nothing of what it leaves out', async () => {
    const { base, post, withKey } = await start({ period: 'month', provider: 'codex', exclude: ['secret-client'] })
    const html = await (await fetch(base)).text()
    expect(html).toContain('"start":{"period":"month","provider":"codex","range":null}')
    expect(html).not.toContain('secret-client')
    expect(await (await post('/api/access', {})).text()).not.toContain('secret-client')
    expect(await (await post('/api/access', {}, withKey)).json()).toMatchObject({ access: 'full', scope: { exclude: ['secret-client'] } })
  })

  it('does not start with days that make no sense', async () => {
    await expect(start({ period: 'garbage' })).rejects.toThrow(/Unknown period "garbage"/)
    await expect(start({ from: '2026-13-45' })).rejects.toThrow()
  })
})

describe('the key of codeburn web', () => {
  it('lets a visitor without it only read', async () => {
    const { post, call, withKey } = await start()
    expect(await (await post('/api/access', {})).json()).toMatchObject({ access: 'read' })
    expect(await (await post('/api/access', {}, withKey)).json()).toMatchObject({ access: 'full' })
    asked.length = 0
    for (const name of KEY_CALLS) expect(await call(name, ['claude', 'x']), name).toMatchObject({ ok: false, error: { message: expect.stringMatching(/can only read/) } })
    expect((await post('/api/export', { format: 'csv' })).status).toBe(403)
    expect(asked).toEqual([])
    expect(await call('setCurrency', ['EUR'], withKey)).toMatchObject({ ok: true })
    expect(asked).toEqual([['currency', 'EUR']])
  })

  it('knows no call but the ones listed, with the key either', async () => {
    const { call, withKey } = await start()
    for (const name of ['exportData', 'chooseDirectory', 'installUpdate', 'constructor', '__proto__', 'toString', undefined]) expect(await call(name as string, [], withKey), name).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown call/) } })
  })

  it('refuses the key of an earlier run, so that the page can say so', async () => {
    const { post } = await start(), { key } = await start()
    for (const stale of [key, 'x', '']) {
      const answer = await post('/api/call', { call: 'getLanguage', args: [] }, { 'x-codeburn-key': stale })
      expect([answer.status, await answer.json()], stale).toEqual([401, { ok: false, error: { kind: 'old-key', message: expect.any(String) } }])
    }
  })

  it('gives the browser it opens a code that works once', async () => {
    const { post, key } = await start({ open: true }), command = opened.at(-1)!
    expect(command).not.toContain(key)
    const once = /#once=([\w-]+)/.exec(command)![1]
    expect(await (await post('/api/access', { once: 'other' })).json()).toMatchObject({ access: 'read' })
    expect(await (await post('/api/access', { once })).json()).toMatchObject({ access: 'full', key })
    expect(await (await post('/api/access', { once })).json()).toEqual(expect.not.objectContaining({ key }))
  })

  it.runIf(process.platform === 'darwin')('keeps that code out of the list of running programs', async () => {
    await start({ open: true })
    expect(opened.at(-1)).toContain('#once=')
    expect(listed.at(-1)).toBe('osascript')
  })

  it('has no code when it opens no browser', async () => {
    const { post } = await start()
    for (const once of [null, undefined, '', 'null']) expect(await (await post('/api/access', { once })).json()).toMatchObject({ access: 'read' })
  })
})

describe('the calls of a page', () => {
  it('takes only JSON, which a form of another page cannot send, and goes on after a broken request', async () => {
    const { base, post, call } = await start()
    expect((await fetch(`${base}/api/call`)).status).toBe(405)
    expect((await post('/api/call', '{}', { 'content-type': 'text/plain' })).status).toBe(415)
    for (const body of ['{', '[]', '"x"', 'null']) expect((await post('/api/call', body)).status, body).toBe(400)
    expect((await post('/api/nothing', {})).status).toBe(404)
    expect(await call('getSessions', ['garbage', 'all'])).toMatchObject({ ok: false, error: { kind: 'bad-args' } })
    expect(await call('getSessions', ['week', 'all'])).toEqual({ ok: true, value: [] })
  })

  it('sends the tables as one archive', async () => {
    const { post, withKey } = await start()
    const answer = await post('/api/export', { format: 'csv', provider: 'all' }, withKey)
    expect(answer.headers.get('content-disposition')).toBe('attachment; filename="codeburn-export-2026-12-22.zip"')
    expect(Buffer.from(await answer.arrayBuffer()).subarray(0, 4).toString('latin1')).toBe('PK\x03\x04')
  })
})
