import type { DatabaseSync } from 'node:sqlite'
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, writeSync } from 'node:fs'
import { decode } from './codec.js'
import type { FrameInput } from './schema.js'

type Location = { file_offset: number; file_bytes: number }

export function invalidLocations(db: DatabaseSync, schema: 'main' | 'stored') {
  const row = db.prepare(`
    SELECT count(*) AS n FROM (
      SELECT file_offset, file_bytes, lag(file_offset + file_bytes, 1, 0) OVER (ORDER BY id) AS expected
      FROM ${schema}.frames
    ) WHERE file_offset <> expected OR file_bytes < 0
  `).get()!
  return Number(row.n)
}

export class FrameReader {
  private fd?: number

  constructor(private readonly path: string) {}

  lines({ file_offset, file_bytes, compression }: Location & Pick<FrameInput, 'compression'>) {
    if (!file_bytes) return []
    const fd = this.fd ??= openSync(this.path + '.frames', 'r')
    const data = Buffer.allocUnsafe(file_bytes)
    let offset = 0
    while (offset < file_bytes) {
      const n = readSync(fd, data, offset, file_bytes - offset, file_offset + offset)
      if (!n) throw new Error('Truncated archive frame')
      offset += n
    }
    return decode({ data, compression })
  }

  close() {
    if (this.fd !== undefined) closeSync(this.fd)
  }
}

export class FrameWriter {
  private readonly fd: number
  private readonly committed: number
  end: number

  constructor(path: string, db: DatabaseSync | null) {
    const last = db?.prepare('SELECT file_offset + file_bytes AS end FROM frames ORDER BY id DESC LIMIT 1').get()
    const committed = Number(last?.end ?? 0)
    this.committed = this.end = committed
    // Windows refuses to truncate a handle opened for appending.
    this.fd = openSync(path + '.frames', committed ? 'r+' : constants.O_RDWR | constants.O_CREAT, 0o600)
    try {
      const size = fstatSync(this.fd).size
      if (size < committed) throw new Error('Archive file is shorter than its committed length')
      // Only a writer holding BEGIN IMMEDIATE can reclaim the uncommitted tail.
      if (size > committed) {
        if (db && invalidLocations(db, 'main')) throw new Error('Invalid archive file offsets')
        this.truncate(committed)
      }
    } catch (error) {
      this.close()
      throw error
    }
  }

  append(data: Uint8Array): Location {
    const file_offset = this.end
    let offset = 0
    while (offset < data.length) {
      const n = writeSync(this.fd, data, offset, data.length - offset, this.end)
      if (!n) throw new Error('Failed to write archive frame')
      offset += n
      this.end += n
    }
    return { file_offset, file_bytes: data.length }
  }

  truncate(end: number) {
    ftruncateSync(this.fd, end)
    this.end = end
  }

  flush() {
    if (this.end !== this.committed) fsyncSync(this.fd)
  }

  close() {
    closeSync(this.fd)
  }
}
