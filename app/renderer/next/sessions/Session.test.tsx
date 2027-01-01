// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Check } from '../check'
import { LOCALES, setCurrentLocale } from '../../i18n'
import { setActiveCurrency } from '../../lib/format'
import { EMPTY_FILTERS } from '../../lib/investigation'
import type { SessionDrillRow, SessionWhy } from '../../lib/types'
import { resultsOf } from './rows'
import { call, rowSample, tool, turnOf, whySample } from './sample'
import { SessionPage, type SessionPageProps } from './Session'

const mocks = vi.hoisted(() => ({ getSessionWhy: vi.fn(), getSessionParts: vi.fn(), openExternal: vi.fn(async () => {}) }))
vi.mock('../../lib/ipc', async orig => ({ ...await orig<typeof import('../../lib/ipc')>(), codeburn: mocks }))

const work = { report: null, at: null, running: false, error: null, request: vi.fn(), stop: vi.fn(), old: false } as unknown as Check
const write = vi.fn(async (_text: string) => {})
let calm = true

async function show(why: SessionWhy | null = whySample(), over: Partial<SessionPageProps> = {}) {
  if (why) mocks.getSessionWhy.mockResolvedValue(why)
  const row = over.row ?? rowSample()
  const props: SessionPageProps = { row, rows: [row], filters: EMPTY_FILTERS, toolName: id => id === 'claude' ? 'Claude' : id, workName: key => key[0]!.toUpperCase() + key.slice(1), work, results: null, unpriced: [], period: 'week', provider: 'all', limit: null, range: null, onBack: vi.fn(), onOpen: vi.fn(), ...over }
  const view = render(<SessionPage {...props} />)
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
  return { ...view, props, again: (next: Partial<SessionPageProps>) => view.rerender(<SessionPage {...props} {...next} />) }
}
const text = (selector: string) => document.querySelector(selector)?.textContent ?? null
const card = (title: string | RegExp) => screen.getByRole('heading', { level: 2, name: title }).closest<HTMLElement>('.cb-tile')!
const press = (name: string | RegExp, within_: HTMLElement = document.body) => fireEvent.click(within(within_).getByRole('button', { name }))
const prompt = () => text('.cb-detail h3')
const facts = () => Object.fromEntries([...card('In detail').querySelectorAll('.cb-terms > div')].map(line => [line.querySelector('dt')!.textContent, line.querySelector('dd')!.textContent]))
const openStep = () => document.querySelector('.cb-step[aria-expanded="true"]')?.getAttribute('data-step') ?? null

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 22, 12))
  setCurrentLocale('en')
  setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
  mocks.getSessionParts.mockResolvedValue([])
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: write } })
  calm = true
  vi.stubGlobal('matchMedia', () => ({ matches: calm, addEventListener: () => {}, removeEventListener: () => {} }))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('the head', () => {
  it('says what the session was and cost, with its helpers', async () => {
    const why = whySample()
    await show(why)
    expect(text('.cb-title h2')).toBe('Handle every webhook once')
    expect(text('.cb-title .cb-sub')).toMatch(/^api, Claude, Opus 5.5, Haiku 4.5, Monday, December 21, .*, branches main, fix\/webhooks-once, pull request acme\/api#512$/)
    expect([...document.querySelectorAll('.cb-figures > div')].map(figure => figure.textContent)).toEqual([
      `Cost$${(why.cost + why.helperCost).toFixed(2)}$0.28 per prompt`, 'Prompts523 model calls', expect.stringMatching(/^Time33m.*8m of it working$/), 'Tokens1M81% of input from cache', 'ResultNot checkedLook for commits',
    ])
    expect(text('.cb-title')).toContain('The cost includes $0.12 of background calls that belong to no prompt.')
  })
  it('says so when the list has another amount, or only a part was chosen', async () => {
    const row = rowSample()
    await show(whySample(), { row: { ...row, cost: row.cost + 1 }, filters: { ...EMPTY_FILTERS, categories: ['coding'] } })
    expect(text('.cb-title')).toContain(`$${(row.cost + 1).toFixed(2)}`)
    expect(text('.cb-title')).toContain(`$${(row.cost * 0.4).toFixed(2)}`)
    cleanup()
    await show()
    expect(document.querySelectorAll('.cb-title .cb-hint')).toHaveLength(1)
  })
  it('describes the whole session when the list holds only its last day', async () => {
    const full = whySample(), why = { ...full, cost: full.cost + 1, models: full.models.map((model, i) => i === 0 ? { ...model, cost: model.cost + 1 } : model) }, row = { ...rowSample(), cost: 0.2, startedAt: '2026-12-22T09:00:00.000Z', endedAt: '2026-12-22T09:05:00.000Z', durationMs: 300_000, cacheHitPercent: 12 }
    await show(why, { row, rows: Array.from({ length: 5 }, (_, i) => ({ ...row, sessionId: `s${i}`, cost: 1 })) })
    expect(text('.cb-title .cb-sub')).toContain('Monday, December 21')
    expect(text('.cb-figures > div:nth-child(3)')).toMatch(/^Time33m.*8m of it working$/)
    expect(text('.cb-figures > div:nth-child(4)')).toBe('Tokens1M81% of input from cache')
    expect(facts()['Read from cache']).toContain('81% of all input')
    expect(facts()['Cost by model']).toBe('Opus 5.5 $2.27, Haiku 4.5 $0.13')
    expect(card('In detail').querySelector('.cb-hint')!.textContent).toBe('Work, branches, days and pull requests are known for the $0.20 in the list only.')
  })
  it('looks for commits on request, and shows what became of the work', async () => {
    await show()
    press('Look for commits')
    expect(work.request).toHaveBeenCalledTimes(1)
    cleanup()
    const row = rowSample()
    const found = (category: string, over = {}) => resultsOf({ details: [{ sessionId: row.sessionId, project: row.project, category, commitCount: 0, ...over }] } as never)
    await show(whySample(), { results: found('productive', { commitCount: 1 }) })
    expect(text('.cb-figures > div:last-child')).toBe('ResultShipped1 commit')
    cleanup()
    await show(whySample(), { results: found('abandoned', { state: 'no-commit' }) })
    expect(text('.cb-figures > div:last-child')).toBe('ResultNot shippedNo commit')
  })
  it('copies a reason without an amount as it is', async () => {
    const why = whySample()
    await show({ ...why, findings: why.findings.filter(finding => finding.kind === 'failed').map(finding => ({ ...finding, usd: null })) as SessionWhy['findings'] })
    press('Copy as text')
    await waitFor(() => expect(write).toHaveBeenCalled())
    expect(write.mock.calls[0]![0]).toContain('- A command failed. Run the webhook tests')
  })
  it('copies the session as text', async () => {
    await show()
    press('Copy as text')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument())
    const copied = write.mock.calls[0]![0]
    expect(copied).toContain('# Handle every webhook once')
    expect(copied).toContain('- $0.37: One prompt cost 3 times the typical $0.13.')
    expect(copied.split('\n').filter(line => /^\| \d/.test(line))).toHaveLength(5)
    expect(copied).not.toMatch(/undefined|NaN|\[object/)
  })
})

describe('the head, when something is unusual', () => {
  const notes = () => [...document.querySelectorAll('.cb-title .cb-hint')].map(note => note.textContent)
  it('marks guesses everywhere', async () => {
    const why = whySample(), row = rowSample()
    for (const step of why.turns[1]!.steps) if (step.kind === 'model') step.basis = 'estimated'
    await show(why, { row: { ...row, estimatedCost: 0.2 } })
    expect(text('.cb-figures > div')).toMatch(/^Cost~\$1\.40~\$0\.28 per prompt$/)
    expect([...document.querySelectorAll('.cb-prompt > b')].map(cost => cost.textContent![0])).toEqual(['$', '~', '$', '$', '$'])
    expect(facts().Work).toMatch(/^Debugging ~\$/)
    fireEvent.click(document.querySelectorAll('.cb-prompt')[1]!)
    expect(document.querySelector('[data-step="0"]')!.lastElementChild!.textContent).toMatch(/^~\$/)
  })
  it('says what it goes on from, what it was for and what is missing', async () => {
    await show({ ...whySample(), forkedFrom: 'abcdef0123456', copiedItems: 3, detailsOmitted: true, goal: { objective: 'Ship the queue', status: 'complete', activeMs: 60_000, continuations: 2 } as SessionWhy['goal'] })
    expect(notes()).toEqual([expect.stringMatching(/Ship the queue .*2/), expect.stringContaining('background'), 'It goes on from session abcdef01.', 'It began with 3 lines of another session, which count there.', 'Some details weren\'t loaded, because this session is too large.'])
  })
  it('never says it worked for longer than it lasted', async () => {
    await show({ ...whySample(), endedAt: '2026-12-21T10:01:00.000Z' })
    expect(text('.cb-figures > div:nth-child(3)')).toBe('Time1m1m of it working')
  })
  it('says under the cost how much of it is from the days of the list', async () => {
    const row = rowSample()
    await show(whySample(), { row: { ...row, cost: 0.5 }, period: 'today' })
    expect(text('.cb-figures > div')).toBe('Cost$1.40$0.50 of it today$0.28 per prompt')
    expect(notes().join()).not.toContain('The list shows')
    press('Copy as text')
    await waitFor(() => expect(write.mock.calls[0]![0]).toContain('- Cost: $1.40 ($0.50 of it today, $0.28 per prompt)'))
    cleanup()
    await show(whySample(), { row: { ...row, cost: 0.5 }, period: 'today', range: { from: '2026-12-01', to: '2026-12-01' } })
    expect(text('.cb-figures > div')).toBe('Cost$1.40$0.50 of it on Tuesday, December 1$0.28 per prompt')
  })
  it('says while it reads the steps that the cost is only that of the days of the list', async () => {
    mocks.getSessionWhy.mockReturnValue(new Promise(() => {}))
    const row = { ...rowSample(), cost: 0.5 }
    render(<SessionPage row={row} rows={[row]} filters={EMPTY_FILTERS} toolName={id => id} workName={key => key} work={work} results={null} unpriced={[]} period="today" provider="all" limit={null} range={null} onBack={vi.fn()} onOpen={vi.fn()} />)
    await act(async () => { await Promise.resolve() })
    expect(text('.cb-figures > div')).toBe('Cost$0.50today, the rest is still being read')
    expect(card('Reading this session').textContent).toContain('A long one takes a few seconds.')
  })
  it('says where the rest counts when the list has all days', async () => {
    await show(whySample(), { row: { ...rowSample(), cost: 0.5 }, period: 'lifetime' })
    expect(text('.cb-figures > div')).toBe('Cost$1.40$0.28 per prompt')
    expect(notes()).toContain('The list shows $0.50 for it. The other calls in its file count for the session they were copied from.')
  })
  it('says why the list counts more prompts', async () => {
    await show(whySample(), { row: { ...rowSample(), turns: 8 } })
    expect(notes()).toContain('The list shows 8 prompts for it, because messages from its helpers count there as well.')
  })
  it('names three branches and counts the others', async () => {
    const row = rowSample(), names = Array.from({ length: 20 }, (_, i) => `branch-${i}`), [segment] = row.contributions!.segments
    row.contributions!.segments = names.map((branch, i) => ({ ...segment!, branch, cost: 1 + i / 100 }))
    await show(whySample(), { row: { ...row, branches: names } })
    expect(text('.cb-title .cb-sub')).toContain('branches branch-0, branch-1, branch-2 +17')
    expect(facts()['Cost by branch']).toMatch(/, 8 more \$\d+\.\d\d$/)
  })
  it('keeps to the latest answer', async () => {
    const { again } = await show()
    let late = (_why: SessionWhy) => {}
    mocks.getSessionWhy.mockReturnValueOnce(new Promise(done => { late = done })).mockResolvedValue({ ...whySample(), backgroundCost: 0.5 })
    again({ row: { ...rowSample(), calls: 50 } })
    again({ row: { ...rowSample(), calls: 51 } })
    await waitFor(() => expect(notes().join()).toContain('$0.50 of background'))
    await act(async () => { late({ ...whySample(), backgroundCost: 0.9 }); await Promise.resolve() })
    expect(notes().join()).toContain('$0.50 of background')
  })
})

describe('without a price or a time', () => {
  const unpriced = () => {
    const why = whySample()
    for (const turn of why.turns) {
      for (const steps of [turn.steps, ...turn.helpers.map(helper => helper.steps)]) for (const step of steps) if (step.kind === 'model') Object.assign(step, { basis: 'unpriced', cost: 0 })
      Object.assign(turn, { cost: 0, helperCost: 0 })
      for (const helper of turn.helpers) helper.cost = 0
    }
    return { ...why, cost: 0, helperCost: 0, backgroundCost: undefined, findings: [] }
  }
  it('shows no amounts that are not there', async () => {
    await show(unpriced(), { row: { ...rowSample(), cost: 0 }, unpriced: ['Opus 5.5'] })
    expect(text('.cb-figures > div')).toMatch(/^CostNo price/)
    expect([...document.querySelectorAll('.cb-prompt > b')].map(cost => cost.textContent)).toEqual(Array(5).fill('No price'))
    expect(card('Time each prompt took').querySelector('.cb-segments, [role="group"]')!.textContent).not.toContain('Cost')
    fireEvent.click(document.querySelectorAll('.cb-prompt')[2]!)
    expect(text('.cb-facts')).toMatch(/^No price2m 30s in all/)
    press('Helpers 4')
    expect(text('.cb-helpers .cb-sub')).toBe('4 helpers')
    expect(text('.cb-helpers')).not.toContain('$0.00')
    press('Replay this session')
    expect(text('.cb-play p')).toMatch(/^Prompt 1 of 5, at \d\d:\d\d/)
  })
  it('leaves out a time that was not recorded', async () => {
    const why = whySample()
    why.turns[1]!.ts = ''; why.turns[3]!.ts = '1970-01-01T00:00:00.000Z'
    await show(why)
    expect(document.body.textContent).not.toMatch(/Invalid|NaN/)
    expect([...document.querySelectorAll('.cb-prompt small > :first-child')].map(line => line.textContent!.includes(':'))).toEqual([true, false, true, false, true])
    fireEvent.click(document.querySelectorAll('.cb-prompt')[1]!)
    expect(text('.cb-detail .cb-sub')).toMatch(/^Prompt 2 of 5, plan mode/)
  })
})

describe('why it cost this much', () => {
  it('shows the three biggest reasons, and the rest on request', async () => {
    await show()
    const box = card('Why it cost this much')
    expect([...box.querySelectorAll(':scope > .cb-reason')].map(reason => reason.textContent)).toEqual([
      '$0.37One prompt cost 3 times the typical $0.1327% of the session, in 3 calls.Show prompt 1',
      '~$0.24The first call already carried 48K tokensInstructions, tools and memory files. 12 later calls read them again. 17% of the session.Show prompt 1',
      '$0.134 helpers did part of the workFind every retry timeout cost the most, $0.05, and took 1m 22s. 9% of the session.Show prompt 3',
    ])
    expect(within(box).getByText('4 more things worth a look')).toBeInTheDocument()
    expect(box.querySelectorAll('details .cb-reason')).toHaveLength(4)
  })
  it('marks the prompts they are about, also for a screen reader', async () => {
    await show()
    const names = [...document.querySelectorAll('.cb-per-prompt [data-mark]')].map(mark => mark.getAttribute('aria-label'))
    expect(names.map(name => name!.includes('One of the reasons above'))).toEqual([true, false, true, false, false])
  })
  it('opens the prompt and the step a reason is about, and brings them on screen', async () => {
    const seen = vi.fn()
    Element.prototype.scrollIntoView = seen
    await show()
    press('Show prompt 2')
    expect([prompt(), openStep()]).toEqual(['Run the tests', '1'])
    expect(seen).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(document.querySelector('[data-step="1"]'))
    expect(text('.cb-inside')).toContain('Exit code 1. AssertionError: expected 6 to be 5')
  })
  it('keeps what only took time out of the reasons for the cost', async () => {
    const why = whySample()
    await show({ ...why, findings: why.findings.filter(finding => finding.kind === 'prefix' || finding.usd === null) })
    expect(card('Why it cost this much').querySelectorAll(':scope > .cb-reason')).toHaveLength(1)
    expect(card('Why it cost this much').textContent).toContain('The biggest reason.')
    cleanup()
    await show({ ...why, findings: why.findings.filter(finding => finding.usd === null) })
    expect(screen.queryByText('Why it cost this much')).toBeNull()
  })
  it('says when nothing stood out', async () => {
    await show({ ...whySample(), findings: [] })
    expect(document.querySelectorAll('.cb-reason')).toHaveLength(0)
    const worth = screen.getByRole<HTMLButtonElement>('button', { name: /^Worth a look/ })
    expect(worth.disabled || worth.getAttribute('aria-disabled') === 'true').toBe(true)
  })
})

describe('each prompt', () => {
  it('opens from the chart and from the list', async () => {
    await show()
    expect(prompt()).toMatch(/^Webhooks from/)
    press(/^Prompt 5, \$0.34/)
    expect(prompt()).toMatch(/^Now do the same/)
    fireEvent.click(document.querySelectorAll('.cb-prompt')[1]!)
    expect(prompt()).toBe('Run the tests')
    expect(document.querySelectorAll('.cb-prompt[aria-current]')).toHaveLength(1)
    expect(document.querySelectorAll('[aria-pressed="true"][aria-label^="Prompt "]')).toHaveLength(1)
  })
  it('lists only what is worth a look on request', async () => {
    await show()
    press('Worth a look 4')
    expect([...document.querySelectorAll('.cb-prompt > i')].map(number => number.textContent)).toEqual(['1', '2', '3', '5'])
  })
  it('marks prompts that came in another way', async () => {
    await show()
    const marks = [...document.querySelectorAll('.cb-prompt small span:last-child')].map(mark => mark.textContent)
    expect(marks).toEqual(['costly, big start, +1', 'failed, plan mode', 'helpers', 'pasted', 'slow, waiting'])
    fireEvent.click(document.querySelectorAll('.cb-prompt')[3]!)
    expect(prompt()).toBe('(no text)')
  })
  it('names the tool when what it ran was not recorded', async () => {
    const turn = turnOf(1, '2026-12-21T10:00:00.000Z', 'Look', [call(0, 5, [10, 100, 0, 0]), tool(5, 6, 'shell', ''), tool(6, 7, 'Bash', 'ls')])
    await show({ ...whySample(), turns: [turn], findings: [] })
    expect([...document.querySelectorAll('.cb-step:not(.head) .cb-did')].slice(1).map(step => step.textContent)).toEqual(['Used shell', 'Ranls'])
  })
  it('filters its steps and turns them around', async () => {
    await show()
    fireEvent.click(document.querySelectorAll('.cb-prompt')[1]!)
    const steps = () => [...document.querySelectorAll('.cb-step:not(.head) .cb-did')].map(step => step.textContent)
    const all = steps()
    expect(all).toHaveLength(7)
    press('Commands')
    expect(steps()).toEqual(['Rannpm test -- src/webhooksfailed', 'Editedretry.ts', 'Rannpm test -- src/webhooks'])
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter steps' }), { target: { value: 'failed test' } })
    expect(steps()).toHaveLength(1)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter steps' }), { target: { value: 'zzz' } })
    expect(steps()).toEqual([])
    expect(text('.cb-steps')).toContain('No step matches')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter steps' }), { target: { value: '' } })
    press('All', document.querySelector<HTMLElement>('.cb-detail')!)
    press('Newest first')
    expect(steps()).toEqual([...all].reverse())
  })
  it('shows what a call was paid for, and nothing it does not know', async () => {
    const why = whySample()
    Object.assign(why.turns[0]!.steps[0]!, { basis: 'unpriced', cost: 0 })
    Object.assign(why.turns[0]!.steps[3]!, { basis: 'included' })
    await show(why)
    const rows = () => [...document.querySelectorAll('.cb-paid tbody tr')].map(line => [...(line as HTMLTableRowElement).cells].map(cell => cell.textContent!.trim()))
    fireEvent.click(document.querySelector('[data-step="0"]')!)
    expect(rows()).toEqual([['New input', '4K', ''], ['Written to cache Adding to the conversation', '32K', ''], ['Read from cache Re-reading the conversation', '12K', ''], ['Output Writing', '700', ''], ['Total', '48.7K', 'No price']])
    fireEvent.click(document.querySelector('[data-step="5"]')!)
    expect(rows().at(-1)).toEqual(['Total', '60.1K', '$0.05'])
    expect(document.querySelectorAll('.cb-inside')).toHaveLength(1)
    expect(document.querySelector('[data-step="3"]')!.textContent).toContain('Included')
  })
  it('says why a call failed, and what a web search cost', async () => {
    const why = whySample(), step = why.turns[0]!.steps[0]!
    Object.assign(step, { failure: 'quota', parts: { ...(step as { parts: object }).parts, webSearch: 0.03 } })
    why.turns[0]!.parts.webSearch = 0.03
    await show(why)
    expect(document.querySelector('[data-step="0"]')!.textContent).toContain('failed')
    fireEvent.click(document.querySelector('[data-step="0"]')!)
    expect(text('.cb-inside')).toContain('The call to Opus 5.5 failed after 12s: the limit was reached.')
    expect(text('.cb-inside .cb-paid')).toContain('Web search$0.03')
    expect(card('Cost of each prompt').querySelector('.cb-legend')!.textContent).toContain('Web search $0.03')
    cleanup()
    const cheap = whySample()
    for (const turn of cheap.turns) turn.parts.input = 0.0001
    await show(cheap)
    expect(card('Cost of each prompt').querySelector('.cb-legend')!.textContent).toContain('New input under $0.01')
  })
  it('numbers the calls, as the lines above them do', async () => {
    await show()
    expect(text('.cb-stood')).toContain('Call 2')
    expect([...document.querySelectorAll('.cb-step:not(.head)')].map(step => /Call \d/.exec(step.textContent!)?.[0])).toEqual(['Call 1', undefined, undefined, 'Call 2', undefined, 'Call 3'])
  })
  it('shows changes, output and what was left out', async () => {
    const why = whySample()
    await show(why)
    fireEvent.click(document.querySelector('[data-step="4"]')!)
    expect([text('.cb-code .gone'), document.querySelectorAll('.cb-code .add')]).toEqual(['-  await handle(event)', expect.objectContaining({ length: 2 })])
    fireEvent.click(document.querySelector('[data-step="2"]')!)
    expect(text('.cb-inside')).toBe('src/webhooks/**Nothing more was recorded about it.It added about 300 tokens to the conversation. Started together with others, 2 of 2.')
    cleanup()
    await show({ ...whySample(), detailsOmitted: true })
    fireEvent.click(document.querySelector('[data-step="2"]')!)
    expect(text('.cb-inside')).toContain('Its details weren\'t loaded, because this session is too large.')
    fireEvent.click(document.querySelectorAll('.cb-prompt')[1]!)
    fireEvent.click(document.querySelector('[data-step="1"]')!)
    expect(text('.cb-code .cause')).toBe('AssertionError: expected 6 to be 5')
    fireEvent.click(document.querySelector('[data-step="5"]')!)
    expect(text('.cb-inside')).toContain('No output')
  })
  it('stands right under its row where there is no room beside the list, also one that needs no look', async () => {
    const wide = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
    await show()
    const open = () => document.querySelector('.cb-prompt[aria-current]')!
    expect(open().nextElementSibling!.className).toContain('cb-detail')
    fireEvent.click(document.querySelectorAll('.cb-prompt')[2]!)
    expect(document.querySelectorAll('.cb-detail')).toHaveLength(1)
    expect([open().nextElementSibling!.querySelector('h3')!.textContent, open()]).toEqual([prompt(), document.querySelectorAll('.cb-prompt')[2]])
    wide.mockRestore()
  })
  it('brings a prompt chosen elsewhere into the view of the list', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return { top: this.matches('.cb-prompt-list') ? 100 : 1000 } as DOMRect })
    await show()
    const list = document.querySelector('.cb-prompt-list')!, before = list.scrollTop
    fireEvent.click(document.querySelectorAll('.cb-prompt')[3]!)
    expect(list.scrollTop - before).toBe(900 - 200)
    vi.restoreAllMocks()
  })
  it('says how many steps are missing, and where the conversation was shortened', async () => {
    const why = whySample()
    why.turns[0]!.truncatedSteps = 40
    await show(why)
    expect(text('.cb-detail')).toContain('40')
    fireEvent.click(document.querySelectorAll('.cb-prompt')[4]!)
    expect(text('.cb-detail')).toContain('The conversation was shortened here, from 77.4K to 31.3K tokens.')
  })
  it('draws a first part of a very long prompt, and always the step that is open', async () => {
    const why = whySample(), long = turnOf(1, why.turns[0]!.ts, 'long', Array.from({ length: 330 }, (_, i) => call(i, i + 1, [1, 1, 1, 1])))
    await show({ ...why, turns: [long], findings: [{ id: 'x', kind: 'slowCall', turn: 1, step: 310, usd: null, share: null, timeMs: 1000, model: 'M', outputTokens: 1 }] })
    expect([document.querySelectorAll('[data-step]').length, openStep()]).toEqual([330, '310'])
    press('Show fewer')
    expect([document.querySelectorAll('[data-step]').length, openStep()]).toEqual([300, null])
    press('Show all 330')
    expect(document.querySelectorAll('[data-step]')).toHaveLength(330)
  })
  it('shows time and size as well, and no size without calls', async () => {
    await show()
    press('Time')
    expect(card('Time each prompt took').textContent).toContain('Nothing running 1m 23s')
    press('Conversation size')
    expect(card('Size of the conversation at each prompt').textContent).toContain('80K')
    cleanup()
    const why = whySample()
    await show({ ...why, turns: why.turns.map(turn => ({ ...turn, steps: [] })) })
    expect(screen.queryByRole('button', { name: 'Conversation size' })).toBeNull()
  })
})

describe('helpers and the story', () => {
  const third = async (why = whySample()) => { const view = await show(why); fireEvent.click(document.querySelectorAll('.cb-prompt')[2]!); return view }
  it('says nothing about a task or a report that was never recorded', async () => {
    const why = whySample()
    Object.assign(why.turns[2]!.helpers[0]!, { task: '', taskTokensEst: 0, handedBackAt: null, state: 'stopped' })
    await third(why)
    press('Helpers 4')
    const first = document.querySelector('[data-helper="h1"]')!.textContent
    expect(first).not.toMatch(/Handed over|instructions|stopped|ended/)
    expect(first).toContain('no report')
    press('Story')
    expect(text('.cb-story')).toContain('No report from it was recorded.')
  })
  it('goes to the helper whose row was clicked', async () => {
    const seen = vi.fn()
    Element.prototype.scrollIntoView = seen
    await third()
    fireEvent.click(document.querySelectorAll('.cb-step:not(.head)')[2]!)
    expect((document.activeElement as HTMLElement).dataset.helper).toBe('h2')
    expect(seen).toHaveBeenCalledTimes(1)
  })
  it('says who cost what and what each one did', async () => {
    await third()
    press('Helpers 4')
    expect([...document.querySelectorAll('.cb-helper h4')].map(name => name.textContent)).toEqual(['Find every retry timeout', expect.stringMatching(/^Check how/), 'Read the queue tests', 'Watch the staging log'])
    expect(document.querySelectorAll('.cb-helper.in')).toHaveLength(1)
    const [first, , inner, stopped] = [...document.querySelectorAll<HTMLElement>('.cb-helper')]
    expect(first!.textContent).toContain('Its report is about 1.9K tokens and was read in call 3.')
    expect(inner!.textContent).not.toContain('was read in call')
    expect(stopped!.textContent).toMatch(/Haiku 4\.5, 3m 09s, no report.*Last seen.*No report from it was recorded\./)
    press('Show the task', first)
    expect(first!.textContent).toContain('Name the file and the line.')
  })
  it('opens the steps of one helper without opening the same step of another', async () => {
    await third()
    fireEvent.click(document.querySelectorAll('.cb-step:not(.head)')[1]!)
    const first = document.querySelector<HTMLElement>('[data-helper="h1"]')!
    expect(within(first).getByRole('button', { name: 'Hide its steps' })).toBeInTheDocument()
    fireEvent.click(first.querySelector('[data-step="h1/0"]')!)
    expect(first.querySelectorAll('.cb-inside')).toHaveLength(1)
    press('Show its 3 steps', document.querySelector<HTMLElement>('[data-helper="h2"]')!)
    expect(document.querySelectorAll('.cb-inside')).toHaveLength(0)
  })
  it('shows that a helper failed, why, and the way to it', async () => {
    const why = whySample(), step = why.turns[2]!.steps[1]! as { isError: boolean; error?: unknown }
    Object.assign(step, { isError: true, error: { exitCode: null, cause: 'The model is overloaded', location: null, secondary: [] } })
    why.findings = [{ id: 'f1', kind: 'failed', turn: 3, step: 1, usd: null, share: null, tool: 'Task', label: '', description: 'Find every retry timeout', error: { exitCode: null, cause: 'The model is overloaded', location: null, secondary: [] }, userStopped: false, afterCalls: null }] as unknown as SessionWhy['findings']
    await third(why)
    const row = document.querySelector('[data-step="1"]')!
    expect(row.textContent).toContain('failed')
    expect(card('Nothing stood out in its cost').textContent).toContain('1 thing worth a look')
    press('Show prompt 3')
    expect(document.activeElement).toBe(document.querySelector('[data-step="1"]'))
    expect(text('.cb-inside')).toContain('The model is overloaded')
    press('Show the helper')
    expect(document.querySelector('[data-helper="h1"]')).not.toBeNull()
  })
  it('leads with little context reused where no cost can be named', async () => {
    const why = whySample()
    Object.assign(why, { findings: why.findings.filter(finding => finding.usd === null), calls: 9, tokens: { input: 42_000, output: 900, cacheRead: 58_000, cacheWrite: 0 } })
    await show(why)
    expect(card('It reused little of its context').textContent).toContain('58% of its own input came from the cache')
    expect(screen.queryByText('Nothing stood out in its cost')).toBeNull()
    expect(card('It reused little of its context').querySelectorAll('.cb-reason')).toHaveLength(why.findings.length)
  })
  it('says how many steps are missing, and nothing else in their place', async () => {
    const why = whySample(), turn = why.turns[2]!
    turn.helpers[0]!.truncatedSteps = turn.helpers[0]!.steps.length; turn.helpers[0]!.steps = []
    await third(why)
    press('Helpers 4')
    const helper = document.querySelector('[data-helper="h1"]')!
    expect(helper.textContent).toContain('5 steps weren\'t loaded')
    expect(helper.textContent).not.toMatch(/No call|its 0 steps/)
    cleanup()
    const large = whySample()
    large.turns[0]!.truncatedSteps = large.turns[0]!.steps.length; large.turns[0]!.steps = []
    await show(large)
    expect(text('.cb-detail')).not.toContain('No steps are recorded here')
    expect(text('.cb-figures > div:nth-child(3)')).toMatch(/^Time33mfrom start to end$/)
    press('Conversation size')
    expect(document.querySelector('.cb-per-prompt [aria-label^="Prompt 1,"]')!.getAttribute('aria-label')).toContain('Not recorded')
    expect(document.querySelector('.cb-area path')!.getAttribute('d')).toMatch(/^M1,1 /)
  })
  it('goes back to the steps when the next prompt has no helpers', async () => {
    await third()
    press('Helpers 4')
    fireEvent.click(document.querySelectorAll('.cb-prompt')[0]!)
    expect(document.querySelector('.cb-steps')).not.toBeNull()
  })
  it('tells what happened, copies it, and opens a step from it', async () => {
    await third()
    press('Story')
    expect(text('.cb-story')).toContain('Find every retry timeout')
    press('Copy as text', document.querySelector<HTMLElement>('.cb-detail')!)
    await waitFor(() => expect(write).toHaveBeenCalled())
    fireEvent.click(document.querySelector('.cb-story li:nth-child(2) button')!)
    expect(openStep()).toBe('0')
  })
})

describe('the rest', () => {
  it('lists what the session used', async () => {
    await show()
    expect(facts()).toMatchObject({ Work: 'Debugging $0.84 (60%), Coding $0.56 (40%)', Helpers: '4, $0.13 together', Commands: 'Bash 3, Grep 3, Edit 2, Task 2, Read 1, Glob 1', Skills: 'ship 1', Servers: 'linear 1', 'First edit': '39s after the start', Folder: '/Users/alex/code/api' })
    expect(facts()).not.toHaveProperty('Account')
  })
  it('compares with the usual cost only when there is one', async () => {
    const row = rowSample(), rows = (cost: number) => Array.from({ length: 5 }, (_, i) => ({ ...row, sessionId: `s${i}`, cost }))
    const hint = async (cost: number) => { cleanup(); await show(whySample(), { rows: rows(cost) }); return card('In detail').querySelector('.cb-hint')?.textContent }
    expect(await hint(row.cost / 2)).toMatch(/^It cost 2 times as much as a typical session in api/)
    expect(await hint(row.cost * 2)).toMatch(/^It cost less than a typical session/)
    expect(await hint(row.cost)).not.toMatch(/times|less/)
    expect(await hint(row.cost / 1.1)).not.toMatch(/times|less/)
    cleanup(); await show()
    expect(card('In detail').querySelector('.cb-hint')).toBeNull()
  })
  it('asks what the money went into when the list did not say, and does without on an older tool', async () => {
    const full = rowSample(), bare = { ...full, contributions: undefined } as SessionDrillRow
    mocks.getSessionParts.mockResolvedValue([full])
    await show(whySample(), { row: bare })
    expect(mocks.getSessionParts).toHaveBeenCalledWith(full.sessionId, 'week', 'all', undefined, null)
    expect(facts().Work).toBe('Debugging $0.84 (60%), Coding $0.56 (40%)')
    cleanup()
    mocks.getSessionParts.mockRejectedValue({ kind: 'nonzero', message: 'unknown option' })
    await show(whySample(), { row: bare })
    expect(facts()).not.toHaveProperty('Work')
    expect(facts()['Cost by model']).toBe('Opus 5.5 $1.27, Haiku 4.5 $0.13')
  })
  it('takes what the money went into from its own project only', async () => {
    const full = rowSample()
    mocks.getSessionParts.mockResolvedValue([{ ...full, project: '/w/other' }])
    await show(whySample(), { row: { ...full, contributions: undefined } as SessionDrillRow })
    expect(facts()).not.toHaveProperty('Work')
  })
  it('names the session that sent it out, as a link only when the list has it', async () => {
    const full = { ...rowSample(), isSidechain: true, parentSessionId: 'parent-1' }, plain = { ...rowSample(), contributions: undefined } as SessionDrillRow
    mocks.getSessionParts.mockResolvedValue([full])
    const { props } = await show(whySample(), { row: plain })
    expect(facts()['Sent out by']).toBe('parent-1')
    expect(screen.queryByRole('button', { name: 'parent-1' })).toBeNull()
    cleanup()
    const onOpen = vi.fn()
    await show(whySample(), { row: full, rows: [full, { ...rowSample(), sessionId: 'parent-1', provider: 'claude', project: '/p' }], onOpen })
    press('parent-1')
    expect(onOpen).toHaveBeenCalledWith('claude\0/p\0parent-1')
    cleanup()
    await show(whySample(), { row: { ...full, account: 'home' }, rows: [full, ...['work', 'home'].map(account => ({ ...rowSample(), sessionId: 'parent-1', provider: 'claude', project: '/p', account }))], onOpen })
    press('parent-1')
    expect(onOpen).toHaveBeenLastCalledWith('claude\0/p\0parent-1\0home')
    expect(props.onOpen).not.toHaveBeenCalled()
  })
  it('takes the parts of the same account only', async () => {
    const full = { ...rowSample(), account: 'home' }
    mocks.getSessionParts.mockResolvedValue([{ ...full, account: 'work' }])
    await show(whySample(), { row: { ...full, contributions: undefined } as SessionDrillRow })
    expect(facts()).not.toHaveProperty('Work')
  })
  it('takes the parts of the same tool only', async () => {
    const full = rowSample()
    mocks.getSessionParts.mockResolvedValue([{ ...full, provider: 'codex' }])
    await show(whySample(), { row: { ...full, contributions: undefined } as SessionDrillRow })
    expect(facts()).not.toHaveProperty('Work')
  })
  it('shows days, helpers of the list and the account', async () => {
    const row = rowSample(), [first, second] = row.contributions!.segments
    const child = (n: number, extra: object) => ({ ...rowSample(), sessionId: `child-${n}-long-id`, title: '', cost: n, ...extra })
    await show(whySample(), { row: {
      ...row, contributions: { segments: [{ ...first!, day: '2026-12-21' }, { ...second!, day: '2026-12-20' }] }, identity: { hash: 'a', label: 'alex@example.com' },
      subagents: [child(3, { title: 'Read the logs' }), child(2, { opening: 'find it' }), child(1, {})] as SessionDrillRow['subagents'],
    } })
    expect(facts()).toMatchObject({ 'Cost by day': 'Dec 20 $0.56, Dec 21 $0.84', Helpers: 'Read the logs $3.00, find it $2.00, 1 more $1.00', Account: 'alex@example.com' })
  })
  it('names the helpers as their steps do, and none by its id', async () => {
    const helpers = whySample().turns.flatMap(turn => turn.helpers).slice(0, 2)
    const row = { ...rowSample(), subagents: helpers.map((helper, i) => ({ ...rowSample(), sessionId: i ? `${helper.id}@fork` : helper.id, title: '', opening: undefined, cost: 2 - i })) as SessionDrillRow['subagents'] }
    await show(whySample(), { row })
    expect(facts()).toMatchObject({ Helpers: `${helpers[0]!.description} $2.00, ${helpers[1]!.description} $1.00` })
    cleanup()
    await show(null, { row: { ...row, provider: 'gemini' } })
    expect(facts()).toMatchObject({ Helpers: '2, $3.00 together' })
  })
  it('compares nothing that was free', async () => {
    const row = { ...rowSample(), cost: 0 }
    await show(null, { row: { ...row, provider: 'gemini' }, rows: Array.from({ length: 5 }, (_, i) => ({ ...row, sessionId: `s${i}`, cost: 1 })) })
    expect(card('In detail').querySelector('.cb-hint')).toBeNull()
  })
  it('marks what a pull request got when it had to be split', async () => {
    const row = rowSample()
    row.contributions!.segments[1]!.approx = true
    await show(whySample(), { row })
    expect([...card('Pull requests').querySelectorAll('.cb-row > b')].map(cost => cost.textContent![0])).toContain('~')
  })
  it('shows pull requests with what they cost, and opens them', async () => {
    await show()
    const box = card('Pull requests')
    expect(box.textContent).toContain('Not tied to a pull request')
    press('Open', box)
    expect(mocks.openExternal).toHaveBeenCalledWith('https://github.com/acme/api/pull/512')
  })
  it('says how full the conversation was when the tool knows the size of the window', async () => {
    await show({ ...whySample(), context: { used: 60_000, window: 200_000, parts: [{ id: 'conversation', label: 'x', tokens: 50_000 }, { id: 'new_thing', label: 'New thing', tokens: 10_000 }, { id: 'mcp', label: 'x', tokens: 0 }] } } as unknown as SessionWhy)
    const box = card(/30%/)
    expect(box.textContent).toContain('New thing10K 17%')
    expect(box.querySelectorAll('dt')).toHaveLength(2)
  })
})

describe('without steps', () => {
  it('keeps what is known when the steps cannot be read, and tries again', async () => {
    mocks.getSessionWhy.mockRejectedValueOnce({ kind: 'nonzero', message: 'transcript is gone' })
    await show(null)
    expect(document.body.textContent).toContain('transcript is gone')
    expect([facts().Work, text('.cb-figures > div')]).toEqual(['Debugging $0.84 (60%), Coding $0.56 (40%)', expect.stringMatching(/^Cost\$1\.40/)])
    mocks.getSessionWhy.mockResolvedValue(whySample())
    press(/^Try again/)
    await waitFor(() => expect(prompt()).toMatch(/^Webhooks/))
    expect(document.body.textContent).not.toContain('transcript is gone')
  })
  it('does not ask for the steps of a tool that has none', async () => {
    await show(whySample(), { row: { ...rowSample(), provider: 'cursor' } })
    expect(mocks.getSessionWhy).not.toHaveBeenCalled()
    expect(document.querySelector('.cb-ghost, .cb-prompts, .cb-reasons')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Replay this session' })).toBeNull()
    expect(document.body.textContent).toContain('cursor')
    expect(facts().Output).toContain('tokens')
  })
  it('says what to do about it when the app knows', async () => {
    mocks.getSessionWhy.mockRejectedValue({ kind: 'not-found', message: 'spawn codeburn ENOENT' })
    await show(null)
    expect(document.body.textContent).not.toContain('ENOENT')
    expect(card('This session couldn\'t be read').textContent).toMatch(/install/i)
  })
  it('says when nothing was asked in it', async () => {
    await show({ ...whySample(), turns: [], findings: [] })
    expect(document.querySelector('.cb-prompts, .cb-reasons')).toBeNull()
    expect(document.body.textContent).toContain('Claude recorded no prompt in this session.')
  })
  it('reads the steps again when the session went on, without closing what is open', async () => {
    const { again } = await show()
    fireEvent.click(document.querySelectorAll('.cb-prompt')[1]!)
    const more = whySample()
    more.turns.push(turnOf(6, '2026-12-21T10:40:00.000Z', 'One more', [call(0, 5, [1, 1, 1, 1])]))
    mocks.getSessionWhy.mockResolvedValue(more)
    again({ row: { ...rowSample(), calls: 99 } })
    expect(document.querySelector('.cb-ghost')).toBeNull()
    await waitFor(() => expect(document.querySelectorAll('.cb-prompt')).toHaveLength(6))
    expect(prompt()).toBe('Run the tests')
    again({ row: { ...rowSample(), calls: 99 } })
    expect(mocks.getSessionWhy).toHaveBeenCalledTimes(2)
    mocks.getSessionWhy.mockRejectedValue({ kind: 'timeout', message: 'too slow' })
    again({ row: { ...rowSample(), calls: 120, cost: 5 } })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(prompt()).toBe('Run the tests')
    expect(card('This session couldn\'t be read').textContent).toContain('Everything here is from before.')
    expect(text('.cb-title')).not.toContain('This page counts every call')
    mocks.getSessionWhy.mockResolvedValue(more)
    press('Try again')
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull())
  })
})

describe('leaving and replaying', () => {
  it('leaves Escape to whatever is on top', async () => {
    const { props } = await show()
    fireEvent.keyDown(document.body, { key: 'Escape', isComposing: true })
    for (const [name, value] of [['role', 'dialog'], ['class', 'cb-tip on']]) {
      const over = document.body.appendChild(document.createElement('div'))
      over.setAttribute(name!, value!)
      fireEvent.keyDown(document.body, { key: 'Escape' })
      over.remove()
    }
    expect(props.onBack).not.toHaveBeenCalled()
  })
  it('goes back with the link and with Escape, but not out of a field', async () => {
    const { props } = await show()
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Filter steps' }), { key: 'Escape' })
    expect(props.onBack).not.toHaveBeenCalled()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    press('All sessions')
    expect(props.onBack).toHaveBeenCalledTimes(2)
  })
  it('plays from the first prompt to the last and stops by itself', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const { props } = await show()
    fireEvent.click(document.querySelectorAll('.cb-prompt')[3]!)
    press('Replay this session')
    expect(prompt()).toMatch(/^Webhooks/)
    expect(text('.cb-play p')).toContain('Prompt 1 of 5')
    expect(text('.cb-play p')).toContain('$0.00 of $1.28')
    expect(document.querySelectorAll('.cb-prompt.later')).toHaveLength(4)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(prompt()).toBe('Run the tests')
    press('Pause')
    for (let i = 0; i < 20; i++) act(() => { vi.advanceTimersByTime(1000) })
    expect(prompt()).toBe('Run the tests')
    press('Play')
    for (let i = 0; i < 30; i++) act(() => { vi.advanceTimersByTime(1000) })
    expect([document.querySelector('.cb-play'), document.querySelectorAll('.later, .now').length]).toEqual([null, 0])
    expect(prompt()).toMatch(/^Now do the same/)
    press('Replay this session')
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect([document.querySelector('.cb-play'), props.onBack]).toEqual([null, expect.objectContaining({ mock: expect.objectContaining({ calls: [] }) })])
  })
  it('goes as fast as chosen, and not ahead after the window was hidden', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    calm = false
    let frame = (_now: number) => {}
    vi.stubGlobal('requestAnimationFrame', (next: typeof frame) => { frame = next; return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => {})
    await show()
    const bar = () => document.querySelector<HTMLElement>('[data-step="0"] .cb-lane i')!.style.clipPath
    press('Replay this session')
    act(() => { vi.advanceTimersByTime(50); frame(performance.now()) })
    expect(bar()).toMatch(/^inset\(0(px)? 75%/)
    press('120×')
    act(() => { vi.advanceTimersByTime(25); frame(performance.now()) })
    expect(bar()).toMatch(/^inset\(0(px)? 50%/)
    press('Stop')
    expect(bar()).toBe('')
    press('Replay this session')
    act(() => { vi.advanceTimersByTime(600_000); frame(performance.now()) })
    expect(prompt()).toMatch(/^Webhooks/)
  })
  it('stops when someone opens another prompt', async () => {
    await show()
    press('Replay this session')
    fireEvent.click(document.querySelectorAll('.cb-prompt')[2]!)
    expect(document.querySelector('.cb-play')).toBeNull()
    expect(prompt()).toMatch(/^Send out helpers/)
  })
})

describe.each(LOCALES)('in %s', locale => {
  it('has a text for everything it shows', async () => {
    setCurrentLocale(locale)
    await show()
    for (const i of [0, 1, 2, 4]) {
      fireEvent.click(document.querySelectorAll('.cb-prompt')[i]!)
      for (const step of document.querySelectorAll('.cb-detail [data-step]')) { fireEvent.click(step); expect(document.body.textContent).not.toMatch(/next\.sess|sessions\.why|undefined|NaN|\{\w+\}/) }
      const tabs = document.querySelectorAll('.cb-detail .cb-tools [role="group"]:first-child button, .cb-detail .cb-tools > :first-child button')
      for (const tab of tabs) { fireEvent.click(tab); expect(document.body.textContent).not.toMatch(/next\.sess|sessions\.why|undefined|NaN|\{\w+\}/) }
    }
  })
})
