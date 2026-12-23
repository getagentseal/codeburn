// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AccentPicker } from './AccentPicker'
import { readAccent, setAccent, setDesign, useAccentColors, useDesign } from './design'

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => { stored.set(key, value) },
  removeItem: (key: string) => { stored.delete(key) },
})
const picked = (name: string) => document.documentElement.style.getPropertyValue(`--pick-${name}`)

beforeEach(() => { stored.clear() })

describe('the switch', () => {
  it('is off until somebody turns it on, and turns without a restart', () => {
    const { result } = renderHook(() => useDesign())
    expect(result.current).toBe('today')
    act(() => setDesign('next'))
    expect(result.current).toBe('next')
    act(() => setDesign('today'))
    expect(result.current).toBe('today')
    expect(stored.has('codeburn.design')).toBe(false)
  })

  it('notices a value written past the app when the window gets the focus', () => {
    const { result } = renderHook(() => useDesign())
    stored.set('codeburn.design', 'next')
    act(() => { window.dispatchEvent(new Event('focus')) })
    expect(result.current).toBe('next')
  })
})

describe('the main color', () => {
  it('falls back to blue for anything that is not a color', () => {
    for (const bad of ['', 'plaid', 'red;}', '#12', 'toString']) { stored.set('codeburn.accent', bad); expect(readAccent()).toBe('blue') }
    stored.set('codeburn.accent', '#e0567a')
    expect(readAccent()).toBe('#e0567a')
  })

  it('reaches the page while the new design is on and leaves nothing behind', () => {
    const { rerender } = renderHook(({ on }) => useAccentColors(on), { initialProps: { on: false } })
    expect(document.documentElement.getAttribute('style') ?? '').toBe('')
    rerender({ on: true })
    expect(picked('accent')).toContain('#2b62c4')
    act(() => setAccent('green'))
    expect(picked('accent')).toContain('#2b7848')
    rerender({ on: false })
    expect(document.documentElement.getAttribute('style') ?? '').toBe('')
  })
})

describe('AccentPicker', () => {
  it('marks the chosen color and applies another at once', () => {
    render(<AccentPicker />)
    expect(screen.getByRole('button', { name: 'Blue' })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Teal' }))
    expect(stored.get('codeburn.accent')).toBe('teal')
    expect(screen.getByRole('button', { name: 'Blue' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('slider')).toBeNull()
  })

  it('takes a color code, and says what is wrong with half of one while keeping the last good one', () => {
    render(<AccentPicker />)
    fireEvent.click(screen.getByRole('button', { name: 'Your own' }))
    const code = screen.getByRole('textbox', { name: 'Color code' })
    fireEvent.change(code, { target: { value: '#0a7f3' } })
    expect(code).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Six letters or digits, 0 to 9 and a to f')).toBeInTheDocument()
    expect(stored.get('codeburn.accent')).toBe('#e0567a')
    fireEvent.change(code, { target: { value: '0A7F3C' } })
    expect(stored.get('codeburn.accent')).toBe('#0a7f3c')
    expect(code).toHaveAttribute('aria-invalid', 'false')
  })

  it('works with the arrow keys and keeps the hue of a color taken down to black', () => {
    stored.set('codeburn.accent', '#0a7f3c')
    render(<AccentPicker />)
    const plane = screen.getByRole('slider', { name: 'Strength and brightness' })
    for (let i = 0; i < 40; i++) fireEvent.keyDown(plane, { key: 'ArrowDown' })
    expect(stored.get('codeburn.accent')).toBe('#000000')
    for (let i = 0; i < 25; i++) fireEvent.keyDown(plane, { key: 'ArrowUp' })
    const [r, g, b] = [1, 3, 5].map(i => parseInt(stored.get('codeburn.accent')!.slice(i, i + 2), 16))
    expect(g).toBeGreaterThan(b)
    expect(b).toBeGreaterThan(r)
  })

  it('returns to the own color after a look at a preset', () => {
    stored.set('codeburn.accent', '#0a7f3c')
    render(<AccentPicker />)
    fireEvent.click(screen.getByRole('button', { name: 'Red' }))
    fireEvent.click(screen.getByRole('button', { name: 'Your own' }))
    expect(stored.get('codeburn.accent')).toBe('#0a7f3c')
  })
})
