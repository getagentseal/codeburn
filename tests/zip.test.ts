import { crc32, inflateRawSync } from 'zlib'

import { expect, it } from 'vitest'

import { zip } from '../src/zip.js'

it('holds every file, found through the list at the end as an unpacking tool does', () => {
  const files = [
    { name: 'export/summary.csv', data: Buffer.from('cost\n1\n'.repeat(500)) },
    { name: 'export/projets-é.csv', data: Buffer.from('été') },
    { name: 'export/empty.csv', data: Buffer.alloc(0) },
  ]
  const whole = zip(files), end = whole.length - 22
  expect(whole.readUInt32LE(end)).toBe(0x06054b50)
  expect(whole.readUInt16LE(end + 10)).toBe(files.length)
  expect(whole.readUInt32LE(end + 16) + whole.readUInt32LE(end + 12)).toBe(end)
  let at = whole.readUInt32LE(end + 16)
  for (const { name, data } of files) {
    expect(whole.readUInt32LE(at)).toBe(0x02014b50)
    const packed = whole.readUInt32LE(at + 20), length = whole.readUInt16LE(at + 28), place = whole.readUInt32LE(at + 42)
    expect(whole.subarray(at + 46, at + 46 + length).toString()).toBe(name)
    expect(whole.readUInt32LE(place)).toBe(0x04034b50)
    const from = place + 30 + whole.readUInt16LE(place + 26) + whole.readUInt16LE(place + 28)
    const content = inflateRawSync(whole.subarray(from, from + packed))
    expect(content.equals(data)).toBe(true)
    expect(whole.readUInt32LE(at + 16)).toBe(crc32(content))
    at += 46 + length + whole.readUInt16LE(at + 30) + whole.readUInt16LE(at + 32)
  }
  expect(at).toBe(end)
})
