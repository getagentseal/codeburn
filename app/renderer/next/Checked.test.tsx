// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { setCurrentLocale } from '../i18n'
import type { Check } from './check'
import { Offer, Since } from './Checked'

beforeEach(() => { setCurrentLocale('en'); vi.useFakeTimers({ now: new Date(2026, 11, 22, 12), toFake: ['Date'] }) })
afterEach(() => { cleanup(); vi.useRealTimers() })

const check = (over: object): Check => ({ report: null, at: null, running: false, error: null, old: false, request: vi.fn(), stop: vi.fn(), ...over }) as never
const answer = { report: { details: [] }, at: new Date(2026, 11, 22, 10, 30).getTime() }

it.each<[string, object, string, string, 'request' | 'stop']>([
  ['nobody asked', {}, 'This can take a few minutes.', 'Look for commits', 'request'],
  ['it runs', { running: true }, 'Looking through your git history.', 'Stop', 'stop'],
  ['it failed', { error: { kind: 'nonzero', message: 'no git here' } }, 'could not be read: no git here', 'Check again', 'request'],
  ['it runs once more after a failure', { running: true, error: { kind: 'nonzero', message: 'no git here' } }, 'Looking through your git history.', 'Stop', 'stop'],
  ['nothing was found', answer, 'No session here could be matched', 'Check again', 'request'],
  ['nothing was found on an earlier day', { ...answer, old: true }, 'This can take a few minutes.', 'Check again', 'request'],
])('offers the check and says why there is no answer: %s', (_, over, said, label, called) => {
  const one = check(over)
  render(<Offer check={one} />)
  expect(screen.getByRole('status').textContent).toContain(said)
  fireEvent.click(screen.getByRole('button', { name: label }))
  expect(one[called]).toHaveBeenCalledOnce()
})

it.each<[string, object, string[]]>([
  ['an answer', {}, ['as of 10:30', 'Check again']],
  ['one that is looked up again', { running: true }, ['as of 10:30', expect.stringMatching(/^Looking through your git history/) as never, 'Stop']],
  ['one from before a failure', { error: { kind: 'nonzero', message: 'x' } }, ['as of 10:30', 'The git history could not be read.', 'Check again']],
])('says when git was asked: %s', (_, over, parts) => {
  render(<ul><Since check={check({ ...answer, ...over })} /></ul>)
  expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual(parts)
})
