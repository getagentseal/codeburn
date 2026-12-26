import { checks, open } from './chrome.mjs'

/** Uses the page like a person with a phone. The share window is replaced by one that remembers what it was given. */
export async function phone() {
  const { check, failed } = checks('phone')
  const { browser, page, problems } = await open('sample.html', {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    permissions: ['clipboard-read', 'clipboard-write'],
    before: () => {
      navigator.canShare = () => true
      navigator.share = async ({ files: [file], text }) => {
        window.shared = { name: file.name, size: file.size, text, inTime: navigator.userActivation.isActive }
      }
    },
  })
  const ready = () => page.waitForSelector('#go:enabled:text-is("Share")', { timeout: 90000 })
  const share = async () => {
    await page.tap('#go')
    await page.waitForFunction(() => window.shared)
    return page.evaluate(() => [window.shared, (window.shared = null)][0])
  }

  await ready()
  check('starts tall', await page.evaluate(() => document.querySelector('#cv').height > document.querySelector('#cv').width))
  check('is not wider than the screen', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const small = await page.$$eval('button', buttons =>
    buttons.filter(button => button.offsetParent && button.offsetHeight < 43).map(button => button.textContent),
  )
  check('has buttons for a thumb', !small.length, small.join(', '))

  const picture = await share()
  check('shares the picture with its text', picture.name.endsWith('.png') && picture.size > 20000 && picture.text.length > 40 && picture.inTime)
  await page.tap('#nets [data-net=instagram]')
  await page.tap('#kind [data-kind=video]')
  await ready()
  const video = await share()
  check('shares the video', video.name.endsWith('.mp4') && !video.text && video.inTime)
  check('copies the text', (await page.evaluate(() => navigator.clipboard.readText())) === (await page.inputValue('#text')).trim())
  for (const style of ['city', 'blocks']) {
    await page.tap(`#styles [data-style=${style}]`)
    await page.tap('#kind [data-kind=picture]')
    const { inTime, name } = await share()
    check(`shares right after changing to ${style}`, inTime && name.endsWith('.png'))
  }
  check('no errors on the phone', !problems.length, problems.join('\n'))
  await browser.close()
  return failed()
}
