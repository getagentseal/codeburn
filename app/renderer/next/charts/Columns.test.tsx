// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { Columns } from './Columns'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

const chart = (width: number, tick: string) => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width)
  const columns = Array.from({ length: 20 }, (_, i) => ({ key: i, values: [1], sum: 1, amount: '', label: String(i), tick: i === 19 ? tick : '1', tip: () => ({ name: '' }) }))
  render(<Columns label="Chart" from="start" ticks={[{ at: 1, text: '1' }]} average={null} colors={[{ color: 'red' }]} columns={columns} />)
  return document.querySelector('.cb-columns')!.classList.contains('fits')
}

it('keeps the last name in the middle of its column where it has room', () => {
  expect(chart(700, '20')).toBe(true)
})
it('moves the last name inside where it is wider than its column', () => {
  expect(chart(300, 'Today')).toBe(false)
})
