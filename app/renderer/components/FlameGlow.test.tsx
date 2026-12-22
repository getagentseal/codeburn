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

  it('never asks for WebGL when the dots would be under 3 device px', () => {
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    const { container } = render(<FlameGlow size={64} />)
    expect(getContext).not.toHaveBeenCalled()
    expect(container.querySelector('.flame-still .flamemark')).not.toBeNull()
  })
})
