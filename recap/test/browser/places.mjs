import { checks, open } from './chrome.mjs'

/** In every language no words may leave the picture or touch each other. */
export async function places() {
  const { check, failed } = checks('places')
  const { browser, page, problems } = await open('stage.html')
  await page.waitForFunction(() => window.stage)
  // The arcade has a small screen of its own and is not measured here.
  const [languages, styles] = await page.evaluate(() => [stage.languages, stage.styles.filter(style => style !== 'arcade')])
  await page.evaluate(() => {
    window.words = []
    const { fillText } = CanvasRenderingContext2D.prototype
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
      if (this.canvas === window.picture && this.globalAlpha > 0.3 && text.trim()) {
        const size = this.measureText(text)
        const place = this.getTransform()
        const from = place.transformPoint(new DOMPoint(x - size.actualBoundingBoxLeft, y - size.actualBoundingBoxAscent))
        const to = place.transformPoint(new DOMPoint(x + size.actualBoundingBoxRight, y + size.actualBoundingBoxDescent))
        window.words.push({ text, left: from.x, top: from.y, right: to.x, bottom: to.y })
      }
      return fillText.call(this, text, x, y)
    }
  })
  for (const language of languages) {
    const wrong = await page.evaluate(
      async ([language, styles]) => {
        const wrong = new Set()
        const picture = (window.picture = document.createElement('canvas'))
        for (const person of ['year', 'extreme', 'beginner']) {
          const { draw, moments } = await stage.meet(person, undefined, false, language)
          for (const style of styles) {
            for (const format of stage.formats) {
              moments.forEach((second, i) => {
                window.words = []
                draw(picture, style, format, second, 960)
                const { words } = window
                const where = `${person} ${style} ${format} ${i}: `
                // One line is drawn on a long strip that moves through the picture.
                const isStrip = style === 'line' && i < moments.length - 1
                for (const { text, left, top, right, bottom } of words) {
                  if (!isStrip && Math.min(left, top, picture.width - right, picture.height - bottom) < -1) wrong.add(where + text)
                }
                words.forEach((a, n) => {
                  for (const b of words.slice(n + 1)) {
                    const [x, y] = [Math.min(a.right, b.right) - Math.max(a.left, b.left), Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)]
                    if (x > 2 && y > 5 && a.text !== b.text) wrong.add(`${where}${a.text} / ${b.text}`)
                  }
                })
              })
            }
          }
        }
        return [...wrong]
      },
      [language, styles]
    )
    check(`every word of ${language} has its place`, !wrong.length, wrong.slice(0, 5).join(' | '))
  }
  check('no errors while measuring', !problems.length, problems.join('\n'))
  await browser.close()
  return failed()
}
