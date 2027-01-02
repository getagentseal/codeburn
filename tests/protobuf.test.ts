import { describe, expect, it } from 'vitest'
import {
  firstProtoField,
  parseProtoFields,
  protoFieldPositiveInteger,
  readProtoVarint,
} from '../src/protobuf.js'

function varint(value: bigint): number[] {
  let v = value
  const out: number[] = []
  do {
    const byte = Number(v & 0x7fn)
    v >>= 7n
    out.push(v > 0n ? byte | 0x80 : byte)
  } while (v > 0n)
  return out
}

const MAX_UINT64 = (1n << 64n) - 1n

describe('readProtoVarint uint64 bounds', () => {
  it('decodes standard multi-byte varints from an offset', () => {
    const bytes = Uint8Array.from([0x08, 0x96, 0x01, 0x10])
    expect(readProtoVarint(bytes, 1)).toEqual({ value: 150n, offset: 3 })
  })

  it('decodes uint64 boundary values within ten bytes', () => {
    expect(varint(MAX_UINT64)).toHaveLength(10)
    expect(readProtoVarint(Uint8Array.from(varint(MAX_UINT64)), 0)).toEqual({
      value: MAX_UINT64,
      offset: 10,
    })

    const two63 = 1n << 63n
    expect(readProtoVarint(Uint8Array.from(varint(two63)), 0)).toEqual({ value: two63, offset: 10 })

    const nineByteMax = (1n << 63n) - 1n
    expect(readProtoVarint(Uint8Array.from(varint(nineByteMax)), 0)).toEqual({
      value: nineByteMax,
      offset: 9,
    })
  })

  it('accepts non-minimal encodings up to the ten-byte limit', () => {
    expect(readProtoVarint(Uint8Array.from([0x80, 0x00]), 0)).toEqual({ value: 0n, offset: 2 })
    const tenByteZero = [...new Array<number>(9).fill(0x80), 0x00]
    expect(readProtoVarint(Uint8Array.from(tenByteZero), 0)).toEqual({ value: 0n, offset: 10 })
  })

  it('rejects varints longer than ten bytes', () => {
    const elevenBytes = Uint8Array.from([
      ...new Array<number>(10).fill(0x80),
      0x01,
      0x10,
      0x2a,
    ])
    expect(readProtoVarint(elevenBytes, 0)).toBeNull()

    const elevenByteZero = Uint8Array.from([
      ...new Array<number>(10).fill(0x80),
      0x00,
    ])
    expect(readProtoVarint(elevenByteZero, 0)).toBeNull()
  })

  it('rejects ten-byte varints that exceed uint64', () => {
    const bit64Only = [...new Array<number>(9).fill(0x80), 0x02]
    expect(readProtoVarint(Uint8Array.from(bit64Only), 0)).toBeNull()

    const allBitsPlusOne = [...new Array<number>(9).fill(0xff), 0x02]
    expect(readProtoVarint(Uint8Array.from(allBitsPlusOne), 0)).toBeNull()
  })

  it('still returns null for truncated varints', () => {
    expect(readProtoVarint(new Uint8Array(), 0)).toBeNull()
    expect(readProtoVarint(Uint8Array.from([0x96]), 0)).toBeNull()
  })
})

describe('parseProtoFields varint bounds', () => {
  it('stops cleanly on an 11-byte length varint instead of desynchronizing', () => {
    // Field 1 (wire type 2) with an 11-byte non-minimal length of 0, followed by a tag.
    // An unbounded reader swallows the 11th 0x00 as length 0 and misparses the tail.
    const bytes = Uint8Array.from([
      0x0a,
      ...new Array<number>(10).fill(0x80),
      0x00,
      0x08,
      0x2a,
    ])
    expect(parseProtoFields(bytes)).toEqual([])
  })

  it('drops a trailing overflowing varint and keeps preceding fields', () => {
    // Field 2 = 42, then field 3 with a 10-byte varint whose 10th byte is 0x02.
    const bytes = Uint8Array.from([
      0x10,
      0x2a,
      0x18,
      ...new Array<number>(9).fill(0xff),
      0x02,
    ])
    expect(parseProtoFields(bytes)).toEqual([{ number: 2, wireType: 0, value: 42n }])
  })

  it('keeps exact field offsets after a max uint64 value', () => {
    const bytes = Uint8Array.from([
      0x10,
      ...varint(MAX_UINT64),
      0x18,
      0x2a,
      0x28,
      0x07,
    ])
    expect(parseProtoFields(bytes)).toEqual([
      { number: 2, wireType: 0, value: MAX_UINT64 },
      { number: 3, wireType: 0, value: 42n },
      { number: 5, wireType: 0, value: 7n },
    ])
  })

  it('does not report a malformed ModelUsageStats field as a token count', () => {
    // ModelUsageStats-like tags: 1 model enum, 2 input, 3 output, 9 thinking, 10 response.
    // Field 3's value overflows uint64 in its 10th byte (0x02).
    const bytes = Uint8Array.from([
      0x08,
      0x03,
      0x10,
      0x78,
      0x18,
      ...new Array<number>(9).fill(0xff),
      0x02,
      0x48,
      0x0a,
      0x50,
      0x14,
    ])
    const fields = parseProtoFields(bytes)
    expect(fields.map(f => f.number)).toEqual([1, 2])
    expect(protoFieldPositiveInteger(firstProtoField(fields, 2))).toBe(120)
    expect(firstProtoField(fields, 3)).toBeUndefined()
  })
})