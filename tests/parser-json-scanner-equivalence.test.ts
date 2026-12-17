import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { findJsonContainerEndBuffer, findJsonStringEndBuffer } from '../src/parser.js'

// The byte-by-byte scanners these replaced, kept as the reference.
function referenceStringEnd(source: Buffer, start: number, limit = source.length): number {
  for (let i = start + 1; i < limit; i++) {
    const ch = source[i]
    if (ch === 0x5c) {
      i++
      continue
    }
    if (ch === 0x22) return i
  }
  return -1
}

function referenceContainerEnd(source: Buffer, start: number, open: number, close: number, limit = source.length): number {
  let depth = 0
  let inString = false
  for (let i = start; i < limit; i++) {
    const ch = source[i]
    if (inString) {
      if (ch === 0x5c) {
        i++
      } else if (ch === 0x22) {
        inString = false
      }
      continue
    }
    if (ch === 0x22) {
      inString = true
    } else if (ch === open) {
      depth++
    } else if (ch === close) {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

let seed = 12345
const rnd = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!

const PIECES = ['a', ' ', '"', '\\', '\\\\', '\\"', '{', '}', '[', ']', ',', ':', '\n', '☃', 'é', '😀', '\\u2603', '\\\\"', '"}', '{"', 'x'.repeat(50)]

function randomString(maxLen: number): string {
  let s = ''
  const n = Math.floor(rnd() * maxLen)
  for (let i = 0; i < n; i++) s += pick(PIECES)
  return s
}

function randomValue(depth: number, hugeChance: number): unknown {
  const r = rnd()
  if (depth > 5 || r < 0.35) {
    if (rnd() < hugeChance) return randomString(400).repeat(10)
    return pick([randomString(30), 1, -2.5e3, true, false, null])
  }
  if (r < 0.65) {
    const o: Record<string, unknown> = {}
    const n = Math.floor(rnd() * 6)
    for (let i = 0; i < n; i++) o[randomString(8)] = randomValue(depth + 1, hugeChance)
    return o
  }
  return Array.from({ length: Math.floor(rnd() * 6) }, () => randomValue(depth + 1, hugeChance))
}

function randomLine(): Buffer {
  let text = JSON.stringify({ type: pick(['user', 'assistant', 'api-request']), message: randomValue(0, 0.02), pad: randomString(10) })
  const mutation = rnd()
  if (mutation < 0.2) text = text.slice(0, Math.floor(rnd() * text.length))
  else if (mutation < 0.35) {
    const at = Math.floor(rnd() * text.length)
    text = text.slice(0, at) + pick(PIECES) + text.slice(at)
  } else if (mutation < 0.45) {
    const target = pick([32 * 1024 - 1, 32 * 1024, 32 * 1024 + 1])
    text = text.length < target ? text.slice(0, -1) + ',"fill":"' + 'y'.repeat(Math.max(0, target - text.length - 10)) + '"}' : text
  }
  return Buffer.from(text)
}

function expectSameAt(buf: Buffer, start: number, limit: number): void {
  expect(findJsonStringEndBuffer(buf, start, limit)).toBe(referenceStringEnd(buf, start, limit))
  expect(findJsonContainerEndBuffer(buf, start, 0x7b, 0x7d, limit)).toBe(referenceContainerEnd(buf, start, 0x7b, 0x7d, limit))
  expect(findJsonContainerEndBuffer(buf, start, 0x5b, 0x5d, limit)).toBe(referenceContainerEnd(buf, start, 0x5b, 0x5d, limit))
}

function expectSameOverLine(buf: Buffer, everyStart: boolean): void {
  expectSameAt(buf, 0, buf.length)
  if (everyStart) {
    for (let start = 0; start < buf.length; start++) {
      expectSameAt(buf, start, buf.length)
      expectSameAt(buf, start, start + Math.floor(rnd() * (buf.length - start + 2)))
    }
    return
  }
  for (let n = 0; n < 60; n++) {
    const start = Math.floor(rnd() * buf.length)
    expectSameAt(buf, start, buf.length)
    expectSameAt(buf, start, start + Math.floor(rnd() * (buf.length - start + 2)))
  }
}

describe('buffer JSON scanners match the byte-by-byte reference', () => {
  // A thousand lines take a few seconds here and stay inside the timeout on a loaded CI runner, where three thousand did not.
  it('on a thousand generated lines, from every start and with cut limits', () => {
    for (let n = 0; n < 1000; n++) {
      const buf = randomLine()
      expectSameOverLine(buf, buf.length < 600)
    }
  })

  it('on escape runs and quotes at the limit', () => {
    for (const text of ['"\\"', '"\\\\"', '"\\\\\\"x"', '"a\\', '"', '{"a":"\\\\\\\\"}', '{"a":"}"}', '[{"a":["]"]}]', '\\"abc"', '{"\\\\":1}', '{"a":"b\\"}"}']) {
      const buf = Buffer.from(text)
      for (let start = 0; start < buf.length; start++) for (let limit = start; limit <= buf.length + 1; limit++) expectSameAt(buf, start, limit)
    }
  })

  // CODEBURN_SCANNER_REAL_FILES=a.jsonl:b.jsonl checks every large line of real logs.
  const realFiles = (process.env['CODEBURN_SCANNER_REAL_FILES'] ?? '').split(':').filter(Boolean)
  it.skipIf(realFiles.length === 0)('on every large line of the given real files', () => {
    let checked = 0
    for (const file of realFiles) {
      const data = readFileSync(file)
      let pos = 0
      while (pos < data.length) {
        let nl = data.indexOf(0x0a, pos)
        if (nl === -1) nl = data.length
        if (nl - pos > 32 * 1024) {
          const buf = data.subarray(pos, nl)
          const rootEnd = findJsonContainerEndBuffer(buf, 0, 0x7b, 0x7d)
          expect(rootEnd).toBe(referenceContainerEnd(buf, 0, 0x7b, 0x7d))
          for (let start = 1; start < buf.length; start++) {
            const ch = buf[start]
            if (ch !== 0x22 && ch !== 0x7b && ch !== 0x5b) continue
            if (ch === 0x22) expect(findJsonStringEndBuffer(buf, start)).toBe(referenceStringEnd(buf, start))
            else if (rnd() < 0.02) {
              const close = ch === 0x7b ? 0x7d : 0x5d
              expect(findJsonContainerEndBuffer(buf, start, ch, close)).toBe(referenceContainerEnd(buf, start, ch, close))
            }
          }
          checked++
        }
        pos = nl + 1
      }
    }
    expect(checked).toBeGreaterThan(0)
  }, 1_800_000)
})
