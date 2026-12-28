import { once } from 'node:events'
import type { Writable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import type { Report } from './sync-types.js'

// Encode independent pages, even if a single day or session exceeds a page.
// Splitting JSON text before UTF-8 conversion would break surrogate pairs.
export async function streamReports(reports: Report[], output: Writable) {
  let page = '',
    index = 0
  async function send(line: string) {
    if (!output.write(line + '\n')) await once(output, 'drain')
  }
  async function flush() {
    if (!page) return
    const bytes = Buffer.from(page)
    page = ''
    for (let i = 0; i < bytes.length; i += 1048576) {
      await send(index++ + ':' + gzipSync(bytes.subarray(i, i + 1048576), { level: 1 }).toString('base64'))
    }
  }
  for (const { days, ...peer } of reports) {
    page += JSON.stringify(['peer', peer]) + '\n'
    for (const day of days) {
      page += JSON.stringify(['day', day.date]) + '\n'
      for (const row of day.rows) {
        page += JSON.stringify(['row', row]) + '\n'
        if (page.length >= 524288) await flush()
      }
    }
  }
  await flush()
  await send(index + ':end')
}
