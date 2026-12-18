import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { archiveWorkerUrl } from '../src/archive/pipeline.js'

describe('archive worker path in the built package', () => {
  const url = (path: string) => pathToFileURL(path).href
  const files = new Set(['/pkg/dist/main.js', '/pkg/dist/archive/cli.js', '/pkg/dist/archive/worker.js', '/pkg/dist/shadow/build-child.js'].map(path => fileURLToPath(url(path))))
  const exists = (path: string) => files.has(path)

  it('finds the worker from dist/main.js', () => {
    expect(archiveWorkerUrl(url('/pkg/dist/main.js'), exists).href).toBe(url('/pkg/dist/archive/worker.js'))
  })

  it('finds the worker from dist/archive/cli.js', () => {
    expect(archiveWorkerUrl(url('/pkg/dist/archive/cli.js'), exists).href).toBe(url('/pkg/dist/archive/worker.js'))
  })

  it('finds the worker from dist/shadow/build-child.js', () => {
    expect(archiveWorkerUrl(url('/pkg/dist/shadow/build-child.js'), exists).href).toBe(url('/pkg/dist/archive/worker.js'))
  })
})
