// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Profiler } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CompanionStatus, MacMenubarStatus } from '../../lib/types'
import { PluginsPage } from './Plugins'

const mocks = vi.hoisted(() => ({}) as Record<string, ReturnType<typeof vi.fn>> & { platform?: string })
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const OK = { ok: true, stdout: '', stderr: '', code: 0 }
const mac = (patch: Partial<MacMenubarStatus> = {}): MacMenubarStatus => ({ supported: true, canInstall: true, installed: true, path: null, version: '0.9.29', running: true, dock: false, outdated: false, ...patch })
const windows = (patch: Partial<CompanionStatus> = {}): CompanionStatus => ({ supported: true, menuBar: true, sidebar: false, store: false, canInstall: true, installed: true, running: true, version: '0.9.29', outdated: false, ...patch })
const LIST = [
  { name: 'team-reports', version: '1.4.0', status: 'loaded', capabilities: { commands: ['standup', 'recap'], syncAttributes: [{ key: 'team.ticket', disclosure: 'The ticket in the branch' }], payloadSections: [], spanKinds: [] } },
  { name: 'plain', version: '0.1.0', status: 'loaded', capabilities: { commands: [], syncAttributes: [], payloadSections: [], spanKinds: [] } },
  { name: 'old-export', status: 'rejected', reason: 'signature does not match' },
]

const user = userEvent.setup()
const onNavigate = vi.fn()
const card = (name: string | RegExp) => screen.getByRole('heading', { name }).closest('section')!
const row = (name: string) => screen.getByText(name).closest<HTMLElement>('.cb-setting')!
const button = (name: string) => screen.queryByRole('button', { name })
const app = async (status: object) => {
  if (mocks.platform === 'win32') mocks.companionStatus = vi.fn(async () => status)
  else mocks.macMenubarStatus = vi.fn(async () => status)
  const view = render(<PluginsPage onNavigate={onNavigate} />)
  await screen.findByRole('heading', { name: 'Menu bar app' })
  return view
}
/** From now on both the action and the next look answer with this. */
const becomes = (call: string, status: object, result?: object) => {
  mocks[mocks.platform === 'win32' ? 'companionStatus' : 'macMenubarStatus'] = vi.fn(async () => status)
  mocks[call] = vi.fn(async () => result ? { ...result, status } : status)
}

beforeEach(() => {
  for (const name of ['macMenubarStatus', 'macMenubarInstall', 'macMenubarOpen', 'macMenubarSetDock', 'macMenubarSettings', 'macMenubarQuit', 'macMenubarUninstall', 'companionStatus', 'companionInstall', 'companionOpen', 'companionSetDock', 'companionQuit', 'companionUninstall', 'pluginInfo', 'pluginAdd', 'pluginRemove', 'pluginVerify', 'chooseDirectory', 'openExternal']) mocks[name] = vi.fn(async () => OK)
  mocks.macMenubarStatus = vi.fn(async () => mac())
  mocks.companionStatus = vi.fn(async () => windows())
  mocks.pluginList = vi.fn(async () => LIST)
  mocks.onMacMenubarProgress = vi.fn(() => () => {})
  mocks.platform = 'darwin'
  ;(window as unknown as { codeburn: unknown }).codeburn = mocks
  onNavigate.mockReset()
})
afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as unknown as { codeburn?: unknown }).codeburn })

describe('what each system shows', () => {
  it('has the menu bar app, the team reports and the plugins on a Mac', async () => {
    render(<PluginsPage />)
    expect(await screen.findByRole('heading', { name: 'Menu bar app' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { name: '3 plugins installed' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Reports for a team' })).toBeInTheDocument()
    expect(mocks.companionStatus).not.toHaveBeenCalled()
  })

  it('never asks for plugins on Windows, and opens the settings of the app here', async () => {
    mocks.platform = 'win32'
    await app(windows())
    expect(mocks.pluginList).not.toHaveBeenCalled()
    expect(mocks.macMenubarStatus).not.toHaveBeenCalled()
    expect(button('Install a plugin')).toBeNull()
    await user.click(button('Show')!)
    expect(onNavigate).toHaveBeenCalledWith('settings', 'menubar')
    expect(mocks.macMenubarSettings).not.toHaveBeenCalled()
  })

  it('has no menu bar app on Linux, and holds no place for one', async () => {
    mocks.platform = 'linux'
    delete mocks.companionStatus
    mocks.macMenubarStatus = vi.fn(async () => mac({ supported: false, installed: false, running: false }))
    const { container } = render(<PluginsPage />)
    expect(container.querySelector('.cb-ghost')).toBeNull()
    await screen.findByRole('heading', { name: '3 plugins installed' })
    expect(screen.queryByRole('heading', { name: 'Menu bar app' })).toBeNull()
    expect(container.querySelector('.cb-board')!.firstElementChild).toHaveClass('cb-plugins-teams')
  })

  it('holds the place of the menu bar app until it is known, and gives it up when it cannot be', async () => {
    let refuse = () => {}
    mocks.macMenubarStatus = vi.fn(() => new Promise((_, reject) => { refuse = () => reject(new Error('gone')) }))
    render(<PluginsPage />)
    expect(screen.getByRole('status', { name: 'Menu bar app' })).toBeInTheDocument()
    await act(async () => refuse())
    expect(screen.queryByRole('status', { name: 'Menu bar app' })).toBeNull()
    cleanup()
    delete mocks.macMenubarStatus
    render(<PluginsPage />)
    await act(async () => {})
    expect(screen.queryByRole('status', { name: 'Menu bar app' })).toBeNull()
  })

  it('leads to the page where a team asks to join', async () => {
    render(<PluginsPage />)
    await user.click(button('Ask to join')!)
    expect(mocks.openExternal).toHaveBeenCalledWith('https://codeburn.app/teams')
  })
})

describe('the menu bar app', () => {
  it('offers only to install it while it is not there, and names each step', async () => {
    let tell = (_: string) => {}, finish = (_: unknown) => {}
    const stop = vi.fn()
    mocks.onMacMenubarProgress = vi.fn(cb => { tell = cb; return stop })
    await app(mac({ installed: false, running: false, version: null }))
    expect(card('Menu bar app')).toHaveTextContent('Not installed')
    expect(screen.queryByRole('switch')).toBeNull()
    expect(button('Uninstall')).toBeNull()
    mocks.macMenubarInstall = vi.fn(() => new Promise(resolve => { finish = resolve }))
    await user.click(button('Install')!)
    expect(button('Installing…')).toBeDisabled()
    act(() => tell('Checking the download'))
    expect(screen.getByText('Checking the download')).toBeInTheDocument()
    mocks.macMenubarStatus = vi.fn(async () => mac())
    await act(async () => finish({ ok: true, status: mac(), leftovers: ['/Applications/Old.app'] }))
    expect(card('Menu bar app')).toHaveTextContent('Running, version 0.9.29')
    expect(card('Menu bar app')).toHaveTextContent('/Applications/Old.app')
    expect(screen.queryByText('Checking the download')).toBeNull()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('says where to get it when this copy cannot install it', async () => {
    await app(mac({ installed: false, running: false, canInstall: false }))
    expect(card('Menu bar app')).toHaveTextContent('Get it from codeburn.app')
    expect(button('Install')).toBeNull()
  })

  it('stays not installed when that failed, with the reason', async () => {
    const none = mac({ installed: false, running: false })
    await app(none)
    becomes('macMenubarInstall', none, { ok: false, error: 'the download was cut off' })
    await user.click(button('Install')!)
    expect(await screen.findByRole('alert')).toHaveTextContent('the download was cut off')
    expect(card('Menu bar app')).toHaveTextContent('Not installed')
    expect(button('Install')).toBeEnabled()
  })

  it('can be started while it is stopped, and its dock changed only while it runs', async () => {
    await app(mac({ running: false }))
    expect(screen.getByRole('switch', { name: 'Capacity Dock' })).toBeDisabled()
    expect(row('Capacity Dock')).toHaveTextContent('Can be changed while the menu bar app runs')
    expect(button('Quit')).toBeNull()
    expect(button('Show')).toBeNull()
    expect(button('Uninstall')).toBeEnabled()
    becomes('macMenubarOpen', mac())
    await user.click(button('Open')!)
    expect(mocks.macMenubarOpen).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Capacity Dock' })).toBeEnabled())
    expect(button('Open')).toBeNull()
  })

  it('shows of the dock what came back, not what was asked for', async () => {
    await app(mac({ dock: false }))
    mocks.macMenubarSetDock = vi.fn(async () => mac({ dock: false }))
    await user.click(screen.getByRole('switch', { name: 'Capacity Dock' }))
    expect(mocks.macMenubarSetDock).toHaveBeenCalledWith(true)
    expect(screen.getByRole('switch', { name: 'Capacity Dock' })).toHaveAttribute('aria-checked', 'false')
    becomes('macMenubarSetDock', mac({ dock: true }))
    await user.click(screen.getByRole('switch', { name: 'Capacity Dock' }))
    expect(screen.getByRole('switch', { name: 'Capacity Dock' })).toHaveAttribute('aria-checked', 'true')
  })

  it('says that nothing was opened when this copy has no way to', async () => {
    await app(mac({ running: false }))
    delete mocks.macMenubarOpen
    await user.click(button('Open')!)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(card('Menu bar app')).toHaveTextContent('Installed, not running')
  })

  it('opens its own settings window on a Mac, and says when nobody answered', async () => {
    await app(mac())
    becomes('macMenubarSettings', mac(), { ok: false, error: null })
    await user.click(button('Show')!)
    expect(onNavigate).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).not.toBe('')
  })

  it.each([['Quit', 'macMenubarQuit', { running: false }, 'Installed, not running'], ['Uninstall', 'macMenubarUninstall', { running: false, installed: false }, 'Not installed']])('asks before it does this: %s', async (name, call, patch, after) => {
    await app(mac())
    await user.click(button(name)!)
    expect(mocks[call]).not.toHaveBeenCalled()
    const ask = screen.getByRole('group', { name: /^The menu bar app closes/ })
    await user.click(within(ask).getByRole('button', { name: 'Cancel' }))
    expect(ask).not.toBeInTheDocument()
    await user.click(button(name)!)
    becomes(call, mac(patch), { ok: true })
    await user.click(within(screen.getByRole('group', { name: /^The menu bar app closes/ })).getByRole('button', { name }))
    expect(mocks[call]).toHaveBeenCalledTimes(1)
    expect(card('Menu bar app')).toHaveTextContent(after)
    expect(screen.queryByRole('group', { name: /^The menu bar app closes/ })).toBeNull()
  })

  it('tells an older one nothing but to update', async () => {
    await app(mac({ outdated: true, dock: true, version: '0.9.20' }))
    expect(button('Update')).toBeEnabled()
    for (const name of ['Show', 'Quit', 'Uninstall']) expect(button(name)).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'Capacity Dock' })).toBeDisabled()
    becomes('macMenubarInstall', mac(), { ok: true })
    await user.click(button('Update')!)
    expect(button('Update')).toBeNull()
    expect(button('Quit')).toBeEnabled()
    cleanup()
    await app(mac({ outdated: true, canInstall: false }))
    expect(button('Update')).toBeNull()
    expect(card('Menu bar app')).toHaveTextContent('Get the new one from codeburn.app')
  })

  it('looks again every few seconds, and stops with the page', async () => {
    vi.useFakeTimers()
    mocks.macMenubarStatus = vi.fn(async () => mac())
    const drawn = vi.fn()
    const view = render(<Profiler id="page" onRender={drawn}><PluginsPage /></Profiler>)
    await act(async () => {})
    expect(card('Menu bar app')).toHaveTextContent('Running')
    // The same answer again draws nothing, and nobody looks at a hidden window.
    const before = drawn.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(8000) })
    expect(mocks.macMenubarStatus).toHaveBeenCalledTimes(3)
    expect(drawn).toHaveBeenCalledTimes(before)
    const seen = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await act(async () => { await vi.advanceTimersByTimeAsync(8000) })
    expect(mocks.macMenubarStatus).toHaveBeenCalledTimes(3)
    seen.mockRestore()
    mocks.macMenubarStatus = vi.fn(async () => mac({ running: false }))
    await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
    expect(card('Menu bar app')).toHaveTextContent('Installed, not running')
    view.unmount()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(mocks.macMenubarStatus).toHaveBeenCalledTimes(1)
  })

  it('waits for Windows to finish an installation', async () => {
    mocks.platform = 'win32'
    await app(windows({ running: false, restartRequired: true }))
    expect(button('Open')).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'Capacity Dock' })).toBeDisabled()
  })

  it('works the Windows app through its own calls, also an older one', async () => {
    mocks.platform = 'win32'
    await app(windows({ outdated: true }))
    expect(button('Quit')).toBeEnabled()
    expect(button('Update')).toBeEnabled()
    becomes('companionSetDock', windows({ sidebar: true, outdated: true }))
    await user.click(screen.getByRole('switch', { name: 'Capacity Dock' }))
    expect(mocks.companionSetDock).toHaveBeenCalledWith(true)
    expect(screen.getByRole('switch', { name: 'Capacity Dock' })).toHaveAttribute('aria-checked', 'true')
    mocks.companionQuit = vi.fn(async () => { throw new Error('access denied') })
    await user.click(button('Quit')!)
    await user.click(within(screen.getByRole('group', { name: /^The menu bar app closes/ })).getByRole('button', { name: 'Quit' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('access denied')
    expect(card('Menu bar app')).toHaveTextContent('Running')
    cleanup()
    await app(windows({ canInstall: false }))
    expect(button('Uninstall')).toBeNull()
    expect(button('Quit')).toBeEnabled()
  })
})

describe('the plugins', () => {
  it('says of each whether it runs and what it adds', async () => {
    render(<PluginsPage />)
    await screen.findByRole('heading', { name: '3 plugins installed' })
    expect(row('team-reports').textContent).toContain('1.4.0')
    expect(row('team-reports').textContent).toContain('2 commands · 1 field sent to your team')
    expect(row('team-reports').textContent).not.toContain('report part')
    expect(row('plain').textContent).toContain('Adds nothing that shows here')
    expect(row('old-export').textContent).toContain('Not running, it was refusedsignature does not match')
    expect(button('Details: old-export')).toBeNull()
    expect(button('Remove old-export')).toBeEnabled()
  })

  it('shows what one adds, from the answer as the tool gives it', async () => {
    mocks.pluginInfo = vi.fn(async () => ({ name: 'team-reports', description: 'A daily report', capabilities: LIST[0]!.capabilities }))
    render(<PluginsPage />)
    await user.click(await screen.findByRole('button', { name: 'Details: team-reports' }))
    expect(mocks.pluginInfo).toHaveBeenCalledWith('team-reports')
    expect(await screen.findByText('A daily report')).toBeInTheDocument()
    expect(screen.getByText('standup')).toBeInTheDocument()
    expect(screen.getByText('team.ticket')).toBeInTheDocument()
    expect(screen.getByText('The ticket in the branch')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Details: team-reports' }))
    expect(screen.queryByText('A daily report')).toBeNull()
  })

  it('calls a signature good only when it was found so', async () => {
    mocks.pluginVerify = vi.fn(async () => ({ ...OK, ok: false, stderr: 'the key is not known' }))
    render(<PluginsPage />)
    await user.click(await screen.findByRole('button', { name: 'Check signature: team-reports' }))
    expect(mocks.pluginVerify).toHaveBeenCalledWith('team-reports')
    expect((await screen.findByRole('alert')).textContent).toBe('The signature could not be confirmed.the key is not known')
    expect(screen.queryByText('The signature is good.')).toBeNull()
    mocks.pluginVerify = vi.fn(async () => OK)
    await user.click(screen.getByRole('button', { name: 'Check signature: team-reports' }))
    expect(await screen.findByText('The signature is good.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(mocks.pluginList).toHaveBeenCalledTimes(2)
  })

  it('removes one after asking, and keeps it when that failed', async () => {
    mocks.pluginRemove = vi.fn(async () => ({ ...OK, ok: false, stderr: 'folder in use' }))
    render(<PluginsPage />)
    const remove = async () => { await user.click(await screen.findByRole('button', { name: 'Remove plain' })); await user.click(within(screen.getByRole('group', { name: /^plain is deleted/ })).getByRole('button', { name: 'Remove' })) }
    await user.click(await screen.findByRole('button', { name: 'Remove plain' }))
    expect(mocks.pluginRemove).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    await remove()
    expect((await screen.findByRole('alert')).textContent).toContain('folder in use')
    expect(row('plain')).toBeInTheDocument()
    mocks.pluginRemove = vi.fn(async () => OK)
    mocks.pluginList = vi.fn(async () => [LIST[0]])
    await remove()
    expect(await screen.findByRole('heading', { name: '1 plugin installed' })).toBeInTheDocument()
    expect(screen.getByText('plain was removed.')).toBeInTheDocument()
  })

  it('offers to install the first one, and shows why the list could not be read', async () => {
    mocks.pluginList = vi.fn(async () => [])
    render(<PluginsPage />)
    expect(await screen.findByRole('heading', { name: 'No plugin installed' })).toBeInTheDocument()
    expect(button('Install a plugin')).toBeEnabled()
    cleanup()
    mocks.pluginList = vi.fn(async () => { throw { kind: 'nonzero', message: 'broken manifest' } })
    render(<PluginsPage />)
    expect(await screen.findByRole('alert')).toHaveTextContent('broken manifest')
    expect(screen.queryByRole('heading', { name: 'No plugin installed' })).toBeNull()
    mocks.pluginList = vi.fn(async () => LIST)
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('heading', { name: '3 plugins installed' })).toBeInTheDocument()
  })

  it('installs by name or from a folder, never without one, and names what came', async () => {
    render(<PluginsPage />)
    await user.click(await screen.findByRole('button', { name: 'Install a plugin' }))
    const install = () => within(card(/plugins? installed/)).getByRole('button', { name: 'Install' })
    expect(install()).toBeDisabled()
    expect(card(/plugins installed/)).toHaveTextContent('Its signature is checked before it is installed.')
    await user.type(screen.getByRole('textbox', { name: 'Name of the plugin' }), ' ticket-names ')
    mocks.pluginAdd = vi.fn(async () => ({ ...OK, ok: false, stderr: 'no-sync-config: nothing set up' }))
    await user.click(install())
    expect(mocks.pluginAdd).toHaveBeenCalledWith('ticket-names')
    expect((await screen.findByRole('alert')).textContent).toContain('no-sync-config: nothing set up')
    expect(screen.getByText('codeburn sync setup')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'A folder' }))
    expect(install()).toBeDisabled()
    mocks.chooseDirectory = vi.fn(async () => '/Users/alex/plugins/ticket-names')
    await user.click(screen.getByRole('button', { name: 'Choose…' }))
    mocks.pluginAdd = vi.fn(async () => ({ ...OK, stdout: 'Plugin "ticket-names@0.3.2" installed to /x\n' }))
    await user.click(install())
    expect(mocks.pluginAdd).toHaveBeenCalledWith('/Users/alex/plugins/ticket-names')
    expect(await screen.findByText('ticket-names 0.3.2 was installed.')).toBeInTheDocument()
    expect(mocks.pluginList).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('cannot be called off while it installs, and closes with Escape before', async () => {
    let finish = (_: unknown) => {}
    mocks.pluginAdd = vi.fn(() => new Promise(resolve => { finish = resolve }))
    render(<PluginsPage />)
    await user.click(await screen.findByRole('button', { name: 'Install a plugin' }))
    await user.type(screen.getByRole('textbox'), 'x{Escape}')
    expect(screen.queryByRole('textbox')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Install a plugin' }))
    await user.type(screen.getByRole('textbox'), 'x{Enter}')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.type(screen.getByRole('textbox'), '{Escape}')
    expect(screen.getByRole('button', { name: 'Installing…' })).toBeInTheDocument()
    await act(async () => finish(OK))
    expect(await screen.findByText('The plugin was installed.')).toBeInTheDocument()
  })
})
