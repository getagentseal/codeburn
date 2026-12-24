// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installBridge } from './bridge'
import type { Access, Boot } from './calls'

const BOOT: Boot = { version: '1.2.3', platform: 'linux', arch: 'x64', start: null }
const READ: Access = { access: 'read', scope: { project: [], exclude: [] }, id: 'home' }
type Asked = { path: string; key: string | null; body: any }

let asked: Asked[]
function serve(answers: Record<string, (asked: Asked) => { status?: number; text: string; headers?: Record<string, string> }>) {
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    const one = { path, key: new Headers(init.headers).get('x-codeburn-key'), body: JSON.parse(String(init.body)) }
    asked.push(one)
    const { status = 200, text, headers } = answers[path]!(one)
    return new Response(text, { status, headers })
  }))
}
const lines = (...all: unknown[]) => all.map(line => `${JSON.stringify(line)}\n`).join('')
const own = Object.getOwnPropertyDescriptor(window, 'localStorage')

beforeEach(() => {
  asked = []
  localStorage.clear()
  document.body.innerHTML = `<script type="application/json" id="codeburn-boot">${JSON.stringify(BOOT)}</script>`
  history.replaceState(null, '', '/overview?period=week')
})
afterEach(() => { vi.unstubAllGlobals(); if (own) Object.defineProperty(window, 'localStorage', own); else delete (window as { localStorage?: unknown }).localStorage })

describe('the bridge of the browser', () => {
  it('takes the key out of the address, keeps it, and sends it with every call', async () => {
    const storage = localStorage
    serve({ '/api/access': ({ key }) => ({ text: JSON.stringify(key === 'secret' ? { ...READ, access: 'full' } : READ) }), '/api/call': () => ({ text: lines({ ok: true, value: 7 }) }) })
    history.replaceState(null, '', '/overview?period=week#key=secret')
    await installBridge(window)
    expect(location.href).not.toContain('secret')
    expect(location.pathname + location.search).toBe('/overview?period=week')
    expect(window.codeburn).toMatchObject({ host: 'web', access: 'full', hostVersion: '1.2.3', platform: 'linux' })
    expect(await window.codeburn.getModels('week', 'all', false)).toBe(7)
    expect(asked.at(-1)).toEqual({ path: '/api/call', key: 'secret', body: { call: 'getModels', args: ['week', 'all', false], project: null } })
    expect(storage.getItem('codeburn.key')).toBe('secret')
  })

  it('turns the code of the browser that was opened into the key', async () => {
    serve({ '/api/access': ({ body }) => ({ text: JSON.stringify(body.once === 'one-use' ? { ...READ, access: 'full', key: 'secret' } : READ) }), '/api/call': () => ({ text: lines({ ok: true, value: 7 }) }) })
    history.replaceState(null, '', '/#once=one-use')
    await installBridge(window)
    await window.codeburn.getModels('week', 'all', false)
    expect([location.hash, asked.at(-1)!.key]).toEqual(['', 'secret'])
  })

  it('only reads with a key that is no longer valid, and forgets it', async () => {
    const storage = localStorage
    storage.setItem('codeburn.key', 'old')
    serve({ '/api/access': () => ({ text: JSON.stringify(READ) }), '/api/call': () => ({ text: lines({ ok: true, value: 7 }) }) })
    await installBridge(window)
    await window.codeburn.getModels('week', 'all', false)
    expect([window.codeburn.access, asked.at(-1)!.key, storage.getItem('codeburn.key')]).toEqual(['read', null, null])
  })

  it('forgets the key when the command was started again, and not when a login in front of the server has ended', async () => {
    const storage = localStorage, answers = [{ status: 401, text: '<html>Sign in' }, { status: 401, text: '{"error":"login_required"}' }, { status: 401, text: JSON.stringify({ ok: false, error: { kind: 'old-key', message: 'x' } }) }]
    storage.setItem('codeburn.key', 'secret')
    serve({ '/api/access': () => ({ text: JSON.stringify({ ...READ, access: 'full' }) }), '/api/call': () => answers.shift()! })
    await installBridge(window)
    for (let i = 0; i < 2; i++) await expect(window.codeburn.getModels('week', 'all', false)).rejects.toMatchObject({ message: expect.stringContaining('login') })
    expect(storage.getItem('codeburn.key')).toBe('secret')
    void window.codeburn.getModels('week', 'all', false)
    await vi.waitFor(() => expect(storage.getItem('codeburn.key')).toBeNull())
  })

  it.each([['no answer', undefined], ['the login of a proxy', { status: 401, text: '{"access":"read"}' }], ['another page', { text: '<html>Sign in' }]])('keeps the key for the next try after %s', async (_, answer) => {
    const storage = localStorage
    storage.setItem('codeburn.key', 'secret')
    serve({ '/api/access': () => { if (!answer) throw new TypeError('Failed to fetch'); return answer } })
    await installBridge(window)
    expect([window.codeburn.access, storage.getItem('codeburn.key')]).toEqual(['read', 'secret'])
    history.replaceState(null, '', '/#once=one-use')
    await installBridge(window)
    expect(location.hash).toBe('#once=one-use')
  })

  it('hands on the progress before the answer, and the reason of a failure', async () => {
    serve({ '/api/access': () => ({ text: JSON.stringify(READ) }), '/api/call': ({ body }) => ({ text: body.call === 'getModels' ? lines({ progress: { kind: 'done' } }, { ok: true, value: 7 }) : body.call === 'getPlans' ? lines({ ok: false, error: { kind: 'timeout', message: 'slow' } }) : lines({ progress: { kind: 'done' } }) }) })
    await installBridge(window)
    const seen: unknown[] = [], stop = window.codeburn.onProgress!(event => seen.push(event))
    expect(await window.codeburn.getModels('week', 'all', false)).toBe(7)
    stop()
    await window.codeburn.getModels('week', 'all', false)
    expect(seen).toEqual([{ kind: 'done' }])
    await expect(window.codeburn.getPlans('week')).rejects.toEqual({ kind: 'timeout', message: 'slow' })
    // The command was stopped while it answered.
    await expect(window.codeburn.getSessions('week', 'all')).rejects.toMatchObject({ kind: 'nonzero' })
  })

  it('sends the chosen project with each call, and offers no choice when the command has one', async () => {
    let project: string[] = []
    serve({ '/api/access': () => ({ text: JSON.stringify({ ...READ, scope: { project, exclude: [] } }) }), '/api/call': () => ({ text: lines({ ok: true, value: 7 }) }) })
    await installBridge(window)
    await window.codeburn.setTransientProject!('/code/web')
    await window.codeburn.getModels('week', 'all', false)
    expect(asked.at(-1)!.body.project).toBe('/code/web')
    project = ['web']
    await installBridge(window)
    expect(window.codeburn.setTransientProject).toBeUndefined()
  })
})
