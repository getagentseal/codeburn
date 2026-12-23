// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installReel } from './reel'

const motion = vi.hoisted(() => ({ reduced: false }))
vi.mock('../lib/motion', () => ({ reducedMotion: () => motion.reduced }))

let stop: () => void
const at = (id: string) => document.getElementById(id)!
const point = (el: Element, type = 'pointerover', pointerType = 'mouse') => el.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { pointerType }))

beforeEach(() => {
  vi.useFakeTimers()
  document.body.innerHTML = `
    <div class="cb"><button class="cb-option" id="row"><i id="icon"></i><span class="cb-cut" id="long">a long name</span></button><span class="cb-cut" id="short">short</span></div>
    <span class="cb-cut" id="old">a long name on an old page</span>`
  for (const [id, whole] of [['long', 300], ['short', 100], ['old', 300]] as const) {
    let left = 0
    Object.defineProperties(at(id), { clientWidth: { value: 100 }, scrollWidth: { value: whole }, scrollLeft: { get: () => left, set: (x: number) => { left = x } } })
  }
  motion.reduced = false
  stop = installReel()
})
afterEach(() => { stop(); vi.useRealTimers() })

describe('a name that is cut off', () => {
  it('slides to its end when the pointer is anywhere on its row, and back when it leaves', () => {
    point(at('icon'))
    vi.advanceTimersByTime(200)
    expect(at('long').scrollLeft).toBe(0)
    vi.advanceTimersByTime(4000)
    expect(at('long').scrollLeft).toBeCloseTo(200)
    expect(at('long')).toHaveClass('cb-reel')
    point(document.body)
    vi.advanceTimersByTime(1000)
    expect(at('long').scrollLeft).toBeCloseTo(0)
    expect(at('long')).not.toHaveClass('cb-reel')
  })

  it('stays where it is when it fits, on an old page, and under a finger', () => {
    point(at('short'))
    point(at('old'))
    point(at('long'), 'pointerover', 'touch')
    vi.advanceTimersByTime(4000)
    expect(['short', 'old', 'long'].map(id => at(id).scrollLeft)).toEqual([0, 0, 0])
  })

  it('shows in a tip instead for people who want no motion', () => {
    motion.reduced = true
    point(at('long'))
    vi.advanceTimersByTime(4000)
    expect(at('long').scrollLeft).toBe(0)
    expect(at('long').title).toBe('a long name')
  })

  it('goes back at once and stays still after the design is turned off', () => {
    point(at('long'))
    vi.advanceTimersByTime(1000)
    expect(at('long').scrollLeft).toBeGreaterThan(0)
    stop()
    expect(at('long').scrollLeft).toBe(0)
    expect(at('long')).not.toHaveClass('cb-reel')
    point(at('long'))
    vi.advanceTimersByTime(4000)
    expect(at('long').scrollLeft).toBe(0)
  })
})
