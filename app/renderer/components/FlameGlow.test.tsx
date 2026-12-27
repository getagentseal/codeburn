// @vitest-environment jsdom
import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FlameGlow } from './FlameGlow'

function fakeGl(loseContext: () => void): WebGLRenderingContext {
  return new Proxy({}, {
    get: (_, key) => {
      if (key === 'getShaderParameter') return () => true
      if (key === 'getExtension') return () => ({ loseContext })
      if (typeof key === 'string' && key === key.toUpperCase()) return 0
      return () => ({})
    },
  }) as WebGLRenderingContext
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('FlameGlow', () => {
  it('shows the still mark when a WebGL context cannot be created', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const { container } = render(<FlameGlow size={232} />)
    expect(container.querySelector('canvas')).toBeNull()
    expect(container.querySelector('.flame-still .flamemark')).not.toBeNull()
  })

  it('shows the still mark when the context is lost, and lets go of the context', () => {
    const loseContext = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeGl(loseContext) as never)
    const { container } = render(<FlameGlow size={232} />)
    const canvas = container.querySelector('canvas')
    expect(canvas).not.toBeNull()
    act(() => { canvas!.dispatchEvent(new Event('webglcontextlost')) })
    expect(container.querySelector('canvas')).toBeNull()
    expect(container.querySelector('.flame-still .flamemark')).not.toBeNull()
    expect(loseContext).toHaveBeenCalled()
  })

  it('stops drawing and releases the context when it unmounts', () => {
    const loseContext = vi.fn()
    const cancel = vi.spyOn(window, 'cancelAnimationFrame')
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(fakeGl(loseContext) as never)
    const { unmount } = render(<FlameGlow size={232} />)
    unmount()
    expect(cancel).toHaveBeenCalled()
    expect(loseContext).toHaveBeenCalledTimes(1)
  })

  it('goes on moving on a fresh canvas when the ground changes from dark to light', () => {
    const sources: string[] = [], lost = vi.fn()
    const gl = new Proxy(fakeGl(lost), { get: (real, key) => key === 'shaderSource' ? (_: unknown, source: string) => { sources.push(source) } : Reflect.get(real, key) })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(gl as never)
    const { container, rerender } = render(<FlameGlow size={232} />)
    const before = container.querySelector('canvas')
    rerender(<FlameGlow size={232} ground="light" />)
    const after = container.querySelector('canvas')
    expect(after).not.toBeNull()
    expect(after).not.toBe(before)
    expect(lost).toHaveBeenCalledTimes(1)
    expect(sources.map(source => source.startsWith('#define LIGHT'))).toEqual([false, false, false, true])
  })

  it('never asks for WebGL when the dots would be under 3 device px', () => {
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    const { container } = render(<FlameGlow size={64} />)
    expect(getContext).not.toHaveBeenCalled()
    expect(container.querySelector('.flame-still .flamemark')).not.toBeNull()
  })
})
