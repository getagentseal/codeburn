import { checks, open } from './chrome.mjs'

const STYLES = ['blocks', 'sparks', 'line', 'city', 'arcade', 'sentences', 'posters']

/** Uses the page like a person at a computer. */
export async function desktop() {
  const { check, failed } = checks('desktop')
  const { browser, context, page, problems } = await open('sample.html', { permissions: ['clipboard-read', 'clipboard-write'] })
  const textOf = selector => page.textContent(selector)
  const played = () => page.evaluate(() => parseFloat(document.querySelector('#bar i').style.width))
  const ready = () => page.waitForSelector('#go:enabled:has-text("Post on")', { timeout: 90000 })
  const saved = async selector => {
    const [file] = await Promise.all([page.waitForEvent('download', { timeout: 90000 }), page.click(selector)])
    await file.path()
    return file.suggestedFilename()
  }
  const post = async () => {
    const [tab] = await Promise.all([context.waitForEvent('page'), page.click('#go')])
    await tab.waitForLoadState()
    const address = new URL(tab.url())
    await tab.close()
    await page.bringToFront()
    return address
  }

  await ready()
  await page.evaluate(() => {
    window.longest = 0
    const note = list => list.getEntries().forEach(({ duration }) => (window.longest = Math.max(window.longest, duration)))
    new PerformanceObserver(note).observe({ type: 'longtask' })
    // The film goes on in silence when a song is broken.
    window.songs = 0
    const { start } = AudioBufferSourceNode.prototype
    AudioBufferSourceNode.prototype.start = function (...when) {
      if (this.context instanceof AudioContext && this.buffer.getChannelData(0).some(value => Math.abs(value) > 0.1)) window.songs++
      return start.apply(this, when)
    }
  })
  const tunes = await page.$$eval('#tunes [data-tune]:not([data-tune=off])', buttons => buttons.map(button => button.dataset.tune))
  for (const tune of tunes) {
    const before = await page.evaluate(() => window.songs)
    await page.click(`#tunes [data-tune=${tune}]`)
    const heard = await page.waitForFunction(before => window.songs > before, before, { timeout: 10000 }).catch(() => null)
    await page.waitForFunction(() => parseFloat(document.querySelector('#bar i').style.width) > 0.5, null, { timeout: 10000 }).catch(() => {})
    // The first press opens the sound of the computer, which no page can do in the background.
    if (tune === tunes[0]) await page.evaluate(() => (window.longest = 0))
    check(`plays ${tune}`, heard && (await page.getAttribute('#play', 'aria-label')) === 'Pause' && (await played()) > 0.5)
  }
  const longest = Math.round(await page.evaluate(() => window.longest))
  check('answers while the music is cut', longest < 250, `longest wait ${longest} ms`)
  await page.waitForTimeout(300)
  await page.click('#play')
  const paused = await played()
  await page.waitForTimeout(300)
  check('pauses', (await played()) === paused)
  for (let i = 0; i < 4; i++) await page.click('#play')
  await page.waitForTimeout(400)
  check('ends paused after four quick presses', (await page.getAttribute('#play', 'aria-label')) === 'Play')

  await page.click('#copyimg')
  await page.waitForSelector('#copyimg:has-text("Copied")')
  const copied = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read()
    const { width, height } = await createImageBitmap(await item.getType('image/png'))
    return `${item.types} ${width}x${height}`
  })
  check('copies the image', copied === 'image/png 2400x1350', copied)
  check('saves the image', (await saved('#img')) === 'my-2026-with-ai.png')
  for (const style of STYLES) {
    await page.click(`#styles [data-style=${style}]`)
    check(`saves the video of ${style}`, (await saved('#vid')) === 'my-2026-with-ai.mp4')
  }

  for (const network of ['x', 'linkedin', 'reddit']) {
    await page.click(`#nets [data-net=${network}]`)
    await ready()
    const address = await post()
    const types = await page.evaluate(async () => (await navigator.clipboard.read()).flatMap(item => item.types))
    check(`posts on ${network}`, address.searchParams.get('text') === (await page.inputValue('#text')).trim() && types.includes('image/png'))
    check('says what to press now', (await textOf('#note')).startsWith('Now press'))
  }

  await page.click('#styles [data-style=posters]')
  await page.click('#nets [data-net=x]')
  await page.click('#names [data-step="1"]')
  const titles = await page.$$eval('#who button', buttons => buttons.map(button => button.dataset.who))
  const card = () => page.evaluate(() => ['#cv', '#styles [data-style=posters] canvas'].map(canvas => document.querySelector(canvas).toDataURL()).join())
  const first = await card()
  await page.click(`#who [data-who="${titles[1]}"]`)
  const text = await page.inputValue('#text')
  const nameOf = title => textOf(`#who [data-who="${title}"]`)
  const names = await page.$$eval('#who [data-who]:not([data-who=""])', buttons => buttons.map(button => button.textContent))
  check('shows another title on the card and in the text', first !== (await card()) && text.includes(`The ${await nameOf(titles[1])}.`))
  await page.click('#who [data-who=""]')
  const plain = await page.inputValue('#text')
  check('leaves the title away on the card and in the text', first !== (await card()) && plain && !names.some(name => plain.includes(name)))
  await page.click(`#who [data-who="${titles[0]}"]`)
  check('goes back to the first title', first === (await card()))

  await page.click(`#who [data-who="${titles[1]}"]`)
  await page.selectOption('#language', 'ja')
  check('speaks another language everywhere', (await textOf('#img')) === '画像を保存' && (await textOf('header h1')).includes('あなたの2026年') && first !== (await card()))
  check('keeps the title in another language', (await page.getAttribute('#who .on', 'data-who')) === titles[1])
  await page.fill('#text', 'あ'.repeat(141))
  check('counts Japanese letters twice', (await textOf('#count')) === '残り-2文字')
  check('saves an image in another language', (await saved('#img')) === 'my-2026-with-ai.png')
  await page.selectOption('#language', 'en')
  await page.click(`#who [data-who="${titles[0]}"]`)
  check('comes back to English', first === (await card()) && (await textOf('#img')) === 'Save image')

  await page.click('#styles [data-style=city]')
  check('offers no titles for a card without one', !(await page.isVisible('#who')))

  await page.click('#names [data-step="-1"]')
  await page.fill('#text', 'my own words')
  await page.click('#names [data-step="1"]')
  await page.click('#names [data-step="-1"]')
  check('keeps own words', (await page.inputValue('#text')) === 'my own words')
  await page.fill('#text', 'a'.repeat(282))
  check('counts the characters', (await textOf('#count')) === '-2 characters left')
  await page.click('#copy')
  check('copies the text', (await page.evaluate(() => navigator.clipboard.readText())).length === 282)

  await page.click('#nets [data-net=reddit]')
  await page.click('#kind [data-kind=video]')
  for (const style of STYLES) await page.click(`#styles [data-style=${style}]`)
  await ready()
  const [film] = await Promise.all([page.waitForEvent('download'), post()])
  check('posts a video after quick changes', film.suggestedFilename().endsWith('.mp4'))
  await page.click('#kind [data-kind=image]')

  for (const [size, shape] of [['wide', 9 / 16], ['post', 5 / 4], ['story', 16 / 9]]) {
    await page.click(`#formats [data-format=${size}]`)
    const now = await page.evaluate(() => document.querySelector('#cv').height / document.querySelector('#cv').width)
    check(`draws the size ${size}`, Math.abs(now - shape) < 0.01)
  }
  check('saves a tall video', (await saved('#vid')).endsWith('.mp4'))
  await page.click('#formats [data-format=wide]')
  await page.click('#nets [data-net=instagram]')
  check('makes the film tall for Instagram', (await textOf('#formats .on')).startsWith('Post'))
  await ready()
  const [picture] = await Promise.all([page.waitForEvent('download'), post()])
  check('saves the picture for Instagram', picture.suggestedFilename().endsWith('.png'))
  check('copies the text for Instagram', (await page.evaluate(() => navigator.clipboard.readText())) === (await page.inputValue('#text')).trim())
  await page.evaluate(() => (navigator.clipboard.writeText = () => Promise.reject(new Error('not allowed'))))
  await Promise.all([page.waitForEvent('download'), post()])
  check('says so when the text was not copied', (await textOf('#note')).includes('did not allow copying'))
  check('no errors on the page', !problems.length, problems.join('\n'))
  await browser.close()
  return failed()
}
