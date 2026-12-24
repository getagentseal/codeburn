import { crc32, deflateRawSync } from 'zlib'

const UTF8_NAMES = 0x0800
const DEFLATED = 8

/// A zip archive of these files. For exports, which are far below the 4 GB the plain format can hold.
export function zip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const now = new Date()
  const time = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1
  const date = (now.getFullYear() - 1980) << 9 | (now.getMonth() + 1) << 5 | now.getDate()
  const bodies: Buffer[] = [], entries: Buffer[] = []
  let at = 0
  for (const file of files) {
    const name = Buffer.from(file.name), packed = deflateRawSync(file.data)
    const about = Buffer.alloc(26)
    about.writeUInt16LE(20, 0)
    about.writeUInt16LE(UTF8_NAMES, 2)
    about.writeUInt16LE(DEFLATED, 4)
    about.writeUInt16LE(time, 6)
    about.writeUInt16LE(date, 8)
    about.writeUInt32LE(crc32(file.data), 10)
    about.writeUInt32LE(packed.length, 14)
    about.writeUInt32LE(file.data.length, 18)
    about.writeUInt16LE(name.length, 22)
    const place = Buffer.alloc(14)
    place.writeUInt32LE(at, 10)
    entries.push(Buffer.from('PK\x01\x02\x14\x00'), about, place, name)
    const body = [Buffer.from('PK\x03\x04'), about, name, packed]
    bodies.push(...body)
    at += body.reduce((sum, part) => sum + part.length, 0)
  }
  const list = Buffer.concat(entries), end = Buffer.alloc(22)
  end.write('PK\x05\x06')
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(list.length, 12)
  end.writeUInt32LE(at, 16)
  return Buffer.concat([...bodies, list, end])
}
