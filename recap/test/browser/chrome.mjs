import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const dist = fileURLToPath(new URL('../../dist/', import.meta.url))

/** Opens a built page in the installed Chrome, because only that one can encode the video. It stays offline. */
export async function open(file, { before, ...options } = {}) {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--mute-audio'] })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, ...options })
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, route => route.fulfill({ body: 'offline' }))
  if (before) await context.addInitScript(before)
  const page = await context.newPage()
  const problems = []
  page.on('pageerror', error => problems.push(error.message))
  await page.goto(file.startsWith('http') ? file : 'file://' + dist + file)
  return { browser, context, page, problems }
}

/** Counts what went wrong. `check(name, ok, more)` prints one line per check. */
export function checks(group) {
  let failed = 0
  const check = (name, ok, more = '') => {
    if (!ok) failed++
    console.log(ok ? 'ok  ' : 'FAIL', `${group}: ${name}`, more)
  }
  return { check, failed: () => failed }
}
