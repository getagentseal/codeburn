// @vitest-environment jsdom
import { act } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { SidebarState, Summary } from './summary'

const summary: Summary = {
  at: new Date(2020, 0, 2, 9, 0).getTime(), currency: { code: 'USD', symbol: '$', rate: 1 },
  today: { cost: 1, estimated: false }, week: null, month: null, topModels: [], topProjects: [], workspace: null, quota: [], optimize: null,
}
const asOf = new Date(2020, 0, 2, 14, 3).toISOString()

async function show(state: Partial<SidebarState>): Promise<HTMLElement> {
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'summary', state: { status: 'ready', error: null, summary, workspaceLabel: null, runtimeNote: null, ...state } } }))
  })
  return document.querySelector('.cbs-asof') as HTMLElement
}

beforeEach(async () => {
  vi.resetModules()
  const boot = { view: 'sidebar', version: '1.0.0', platform: 'darwin', arch: 'arm64', locale: 'fr', scope: { workspace: false, label: null, id: 'x' }, seed: {} }
  Object.assign(window, { acquireVsCodeApi: () => ({ postMessage: vi.fn(), getState: () => undefined, setState: vi.fn() }) })
  document.body.innerHTML = `<script type="application/json" id="codeburn-boot">${JSON.stringify(boot)}</script><div id="root"></div>`
  await act(async () => { await import('./sidebar') })
})

describe('the time line of the side panel', () => {
  it('names the source in the editor language, on the line that shows the time', async () => {
    const before = await show({})
    const plain = before.textContent!
    expect(plain).not.toMatch(/Journaux|Base de données/)
    expect(before.hasAttribute('title')).toBe(false)

    const logs = await show({ summary: { ...summary, source: { source: 'logs', reason: 'filling', asOf } } })
    expect(logs).toBe(before)
    expect(logs.textContent).toMatch(/^Journaux · .*14:03/)
    expect(logs.title).toMatch(/^Lu dans les journaux/)

    const database = await show({ summary: { ...summary, source: { source: 'database', asOf } } })
    expect(database).toBe(before)
    expect(database.textContent).toMatch(/^Base de données · .*14:03/)
    expect(database.className).toBe('cbs-asof')
    expect(database.hasAttribute('title')).toBe(false)
  })
})
