import { describe, expect, it } from 'vitest'
import { archiveWorkerUrl } from '../src/archive/pipeline.js'

describe('archive worker path in the built package', () => {
  const files = new Set(['/pkg/dist/main.js', '/pkg/dist/archive/cli.js', '/pkg/dist/archive/worker.js', '/pkg/dist/shadow/build-child.js'])
  const exists = (path: string) => files.has(path)

  it('finds the worker from dist/main.js', () => {
    expect(archiveWorkerUrl('file:///pkg/dist/main.js', exists).pathname).toBe('/pkg/dist/archive/worker.js')
  })

  it('finds the worker from dist/archive/cli.js', () => {
    expect(archiveWorkerUrl('file:///pkg/dist/archive/cli.js', exists).pathname).toBe('/pkg/dist/archive/worker.js')
  })

  it('finds the worker from dist/shadow/build-child.js', () => {
    expect(archiveWorkerUrl('file:///pkg/dist/shadow/build-child.js', exists).pathname).toBe('/pkg/dist/archive/worker.js')
  })
})
