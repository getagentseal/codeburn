import { SyncExport, ExportScope } from './SyncExport'
import { samplePayload, sampleBlock } from '../overview/sample'
import { mergeReport } from './reports'
import { mergeSessions } from './native'
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SyncSettings } from './SyncSettings'
import { SyncPanel } from './SyncPanel'
import { rollup } from './rollup'
import { numbers, type Report } from '../../../../src/sharing/sync-types'

const mock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/ipc', async (orig) => ({ ...(await orig<typeof import('../../lib/ipc')>()), codeburn: { deviceSync: mock } }))
afterEach(() => {
  cleanup()
  mock.mockReset()
})
it('saves per device only after the user applies their choices', async () => {
  const item = { id: 'a'.repeat(64), name: 'Office', enabled: false, direction: 'send', categories: [] }
  mock.mockResolvedValue([item])
  render(<SyncSettings refresh={() => {}} />)
  fireEvent.click(await screen.findByRole('switch', { name: 'Send to Office' }))
  expect(screen.getByRole('switch', { name: 'Session summaries' }).getAttribute('aria-checked')).toBe('false')
  fireEvent.click(screen.getByRole('switch', { name: 'Session summaries' }))
  expect(mock).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: 'Save choices' }))
  await waitFor(() => expect(mock).toHaveBeenCalledWith('send', item.id, 'usage,sessions'))
})
const range = { from: '2026-04-01', to: '2026-04-19' }
function report(name: string, date: string): Report {
  return {
    categories: ['sessions'],
    id: name,
    name,
    local: false,
    saved: 12345,
    days: [
      {
        date,
        rows: [
          {
            kind: 'sessions',
            name: 'a'.repeat(64),
            start: date + 'T12:00:00Z',
            end: date + 'T12:30:00Z',
            ...numbers({ cost: 9, calls: 17 }),
          },
        ],
      },
    ],
  }
}
it('counts a mirrored session once and sums non-overlapping days', () => {
  const rows = rollup(
    [report('A', '2026-04-02'), report('B', '2026-04-02'), report('C', '2026-04-03'), report('D', '2026-05-01')],
    'sessions',
    range,
    '',
    '',
  )
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ cost: 18, calls: 34, devices: ['A', 'B', 'C'] })
})
it('shows the remote computer and its session details in the selected window', () => {
  render(
    <SyncPanel
      state={{ busy: false, error: '', reports: [report('Desk', '2026-04-02')], retry: vi.fn() }}
      period="lifetime"
      range={range}
      section="sessions"
    />,
  )
  expect(screen.getByText(/Desk/)).toBeTruthy()
  expect(mergeSessions([], [report('Desk', '2026-04-02'), report('Desk2', '2026-04-02')], range)).toMatchObject([
    { calls: 17, synced: { name: 'Desk' } },
  ])
})

it('extends the native chart before local history while preserving existing indices and live totals', () => {
  const raw = samplePayload(sampleBlock({ bucket: 'day', buckets: ['2026-04-20'], firstDay: '2026-04-20' }))
  const block = raw.overview!
  block.splits.model = { rows: [{ name: 'a', cost: 3 }], cells: [[0, 0, 3, 2]] }
  const peer = report('M1', '2026-04-18')
  peer.categories.push('usage', 'models')
  peer.days[0].rows.push(
    { kind: 'usage', name: 'total', ...numbers({ cost: 9, calls: 17 }) },
    { kind: 'models', name: 'b', ...numbers({ cost: 9, calls: 17 }) },
  )
  const result = mergeReport(raw, [peer], { from: '2026-04-18', to: '2026-04-20' })
  expect(result.overview!.buckets).toEqual(['2026-04-18', '2026-04-19', '2026-04-20'])
  expect(result.overview!.splits.model.cells).toEqual([
    [2, 0, 3, 2],
    [0, 1, 9, 0],
  ])
  expect(result.overview!.total.cost).toBe(block.total.cost + 9)
  expect(result.current.calls).toBe(raw.current.calls + 17)
  expect(result.combined).toEqual(raw.combined)
  expect(block.buckets).toEqual(['2026-04-20'])
  expect(mergeReport(raw, [peer], { from: '2026-04-20', to: '2026-04-20' }).current.calls).toBe(raw.current.calls)
})

import { History } from './History'
it('keeps monthly Git results by computer', () => {
  const desk = report('Desk', '2026-04-02')
  desk.categories.push('git')
  desk.days[0].rows.push({ kind: 'git', name: 'summary', analysis: { commits: 12, present: 17, added: 31 }, ...numbers({}) })
  render(<History reports={[desk]} kind="git" />)
  expect(document.querySelector('details')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Lines kept' }))
  expect(screen.getByRole('button', { name: /17 \/ 31/ })).toBeTruthy()
})

it('only offers refresh in the sync bar and keeps the dashboard visible', () => {
  const desk = report('Desk', '2026-04-02')
  desk.categories.push('projects')
  desk.days[0].rows[0].project = 'A'.repeat(160)
  const retry = vi.fn()
  render(
    <SyncPanel state={{ busy: false, error: '', reports: [desk], retry }} period="lifetime" range={range} section="sessions">
      Dashboard
    </SyncPanel>,
  )
  const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
  expect(screen.queryByRole('combobox')).toBeNull()
  click('Refresh')
  expect(retry).toHaveBeenCalledOnce()
  expect(screen.getAllByRole('button')).toHaveLength(1)
  fireEvent.click(screen.getByText('Desk'))
  expect(screen.queryByText(/Archived calls|linked to sessions/)).toBeNull()
  expect(screen.getByText('Dashboard')).toBeTruthy()
})
it('exports the current range and category from settings without pulling again', async () => {
  mock.mockResolvedValue([report('Desk', '2026-04-02')])
  render(
    <ExportScope.Provider value={{ dates: range, requested: 'sessions' }}>
      <SyncExport period="lifetime" refreshToken={1} />
    </ExportScope.Provider>,
  )
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
  expect(await screen.findByText('Download JSON')).toBeTruthy()
  expect(mock).toHaveBeenCalledWith('report')
  expect(screen.getByText('All categories by computer')).toBeTruthy()
  const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const url = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
  try {
    click('Download JSON')
    expect((save.mock.instances[0] as HTMLAnchorElement).download).toBe('codeburn-sessions-2026-04-01-2026-04-19.json')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'details' } })
    expect(save).toHaveBeenCalledOnce()
    click('Download JSON')
    expect((save.mock.instances[1] as HTMLAnchorElement).download).toBe('codeburn-details-2026-04-01-2026-04-19.json')
  } finally {
    save.mockRestore()
    url.mockRestore()
  }
})

it('keeps quick and full imports distinct in settings', async () => {
  const device = {
    id: 'a'.repeat(64),
    name: 'Office',
    enabled: true,
    direction: 'receive',
    categories: ['usage', 'git'],
    available: ['usage', 'git'],
    saved: 12345,
    fullSaved: 10000,
  }
  mock.mockResolvedValue([device])
  render(<SyncSettings refresh={() => {}} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Quick sync' }))
  await waitFor(() => expect(mock).toHaveBeenCalledWith('quick', device.id, undefined))
  expect(mock.mock.calls.some((args) => args[0] === 'pull')).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Full sync' }))
  await waitFor(() => expect(mock).toHaveBeenCalledWith('pull', device.id, undefined))
})

it('counts common commits once across computers and marks gaps in the timeline', () => {
  const local = report('M5', '2026-04-01'),
    peer = report('M1', '2026-04-01')
  local.local = true
  for (const device of [local, peer]) {
    device.categories.push('git')
    device.days[0].rows.push({
      kind: 'git',
      name: 'summary',
      ...numbers({}),
      analysis: { commits: 2, added: 10, present: 7 },
      commitKeys: [device.id, 'shared'],
    })
  }
  peer.days.push({
    ...peer.days[0],
    date: '2026-06-01',
    rows: [{ kind: 'git', name: 'summary', ...numbers({}), analysis: { commits: 0 }, commitKeys: [] }],
  })
  render(<History kind="git" reports={[local, peer]} />)
  expect(screen.getByText(/3 distinct commits/)).toBeTruthy()
  const april = screen.getByRole('button', { name: /April 2026 · 3/ })
  fireEvent.click(april)
  expect(screen.getAllByText(/2 commits · Lines kept/)).toHaveLength(2)
  expect(screen.getByRole('button', { name: /May 2026 · No data/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: /June 2026 · 0/ })).toBeTruthy()
})

it('compares monthly optimization scores without adding them and opens the findings in place', () => {
  const local = report('M5', '2026-04-01'),
    peer = report('M1', '2026-04-01')
  local.local = true
  for (const device of [local, peer]) {
    device.categories.push('archive')
    device.days[0].rows.push(
      { kind: 'archive', name: 'summary', ...numbers({}), savingsUSD: 12, analysis: { score: device.local ? 83 : 71, findings: 1 } },
      { kind: 'archive', name: 'test', ...numbers({}), analysis: { tokensSaved: 65 } },
    )
  }
  render(<History kind="archive" reports={[local, peer]} findingName={() => 'Optimize caching'} />)
  expect(screen.getByRole('group', { name: 'Potential savings' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Score' }))
  fireEvent.click(screen.getByRole('button', { name: /April 2026.*83\/100.*71\/100/ }))
  expect(screen.getAllByText(/Optimize caching.*65 tokens/)).toHaveLength(2)
})
