import { gunzipSync } from 'node:zlib'
import { StringDecoder } from 'node:string_decoder'

type Day = { date: string; rows: unknown[] }
type Peer = { days: Day[] }

// Local CLI pipe only. Keep at most one incomplete compressed frame and one
// partial JSON record, rather than a second copy of the complete history.
export class SyncStream {
  private text = new StringDecoder('utf8')
  private wire = ''
  private record = ''
  private index = 0
  private ended = false
  private peers: Peer[] = []
  private day?: Day

  push(chunk: string) {
    this.wire += chunk
    let pos: number
    while ((pos = this.wire.indexOf('\n')) !== -1) {
      const line = this.wire.slice(0, pos)
      this.wire = this.wire.slice(pos + 1)
      if (this.ended || line.length > 1500000 || !line.startsWith(this.index + ':')) throw Error('Invalid sync frame')
      const body = line.slice(line.indexOf(':') + 1)
      if (body === 'end') {
        if (this.text.end() || this.record) throw Error('Incomplete sync record')
        this.ended = true
        continue
      }
      this.index++
      const bytes = gunzipSync(Buffer.from(body, 'base64'), { maxOutputLength: 1048576 })
      const lines = (this.record + this.text.write(bytes)).split('\n')
      this.record = lines.pop()!
      for (const row of lines) {
        const [type, value] = JSON.parse(row)
        if (type === 'peer' && typeof value?.id === 'string') {
          this.peers.push({ ...value, days: [] })
          this.day = undefined
        } else if (type === 'day' && this.peers.length && typeof value === 'string') {
          this.day = { date: value, rows: [] }
          this.peers.at(-1)!.days.push(this.day)
        } else if (type === 'row' && this.day && typeof value?.kind === 'string') this.day.rows.push(value)
        else throw Error('Invalid sync record')
      }
    }
    if (this.wire.length > 1500000) throw Error('Oversized sync frame')
  }
  finish() {
    if (!this.ended || this.wire) throw Error('Incomplete sync report')
    return this.peers
  }
}
