// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FigureList } from './Figures'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

/** A list as wide as `width`, in which a letter takes 15 px, the way a browser would lay it out. */
function show(width: number, values: string[]) {
  const wanted = (el: Element) => Number((el.closest('dl') as HTMLElement).dataset.columns ?? values.length)
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.tagName === 'DD' ? width / wanted(this) - 26 : width })
  vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockImplementation(function (this: Element) { return Math.max(this.clientWidth, this.textContent!.length * 15) })
  render(<FigureList figures={values.map((value, i) => ({ name: `Figure ${i}`, value, note: 'a longer line which wraps under the number' }))} />)
  return document.querySelector('dl')!.dataset.columns
}

describe('the figures at the top of a page', () => {
  it('stand in one row while the numbers have room', () => expect(show(900, ['$1,234.56', '12', '3', '4', '5'])).toBeUndefined())
  it('stand in more rows when one number is longer than its place', () => {
    expect(show(900, ['~IDR6,144,903', '12', '3', '4', '5'])).toBe('3')
    cleanup()
    expect(show(600, ['~IDR1,234,567,890', '12', '3', '4', '5'])).toBe('2')
    cleanup()
    expect(show(300, ['~IDR1,234,567,890', '12', '3', '4', '5'])).toBe('1')
  })
})
