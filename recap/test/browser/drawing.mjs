import { mkdirSync, writeFileSync } from 'node:fs'
import { checks, open } from './chrome.mjs'

/** Draws every person in every style and size. With a folder it saves the cards to look at them. */
export async function drawing(folder) {
  const { check, failed } = checks('drawing')
  const { browser, page, problems } = await open('stage.html')
  await page.waitForFunction(() => window.stage)
  const people = await page.evaluate(() => stage.people)
  if (folder) mkdirSync(folder, { recursive: true })
  for (const person of people) {
    const { wrong, cards } = await page.evaluate(async person => {
      const { draw, total } = await stage.meet(person)
      const canvas = document.createElement('canvas')
      const wrong = []
      const cards = {}
      for (const style of stage.styles) {
        for (const format of stage.formats) {
          try {
            for (let second = 0; second < total; second += 0.7) draw(canvas, style, format, second, 240)
            draw(canvas, style, format, total, 600)
            const c = canvas.getContext('2d')
            c.resetTransform()
            c.fillStyle = '#123456'
            c.fillRect(0, 0, 1, 1)
            cards[`${style}-${format}`] = canvas.toDataURL('image/png')
            // A canvas with too much to do stops without an error.
            if (c.getImageData(0, 0, 1, 1).data[1] !== 0x34) throw new Error('the canvas stopped')
          } catch (problem) {
            wrong.push(`${style} ${format}: ${problem.message}`)
          }
        }
      }
      return { wrong, cards }
    }, person)
    check('draws ' + person, !wrong.length, wrong.join(' | '))
    if (!folder) continue
    for (const [name, url] of Object.entries(cards)) writeFileSync(`${folder}/${person}-${name}.png`, Buffer.from(url.split(',')[1], 'base64'))
  }
  check('no errors while drawing', !problems.length, problems.join('\n'))
  await browser.close()
  return failed()
}
