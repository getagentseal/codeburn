// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

/** Every selector of a style sheet, without comments, media and the steps of an animation. */
const selectorsOf = (css: string) => [...css.replace(/\/\*[^]*?\*\//g, '').matchAll(/([^{}]+)\{/g)].flatMap(([, selectors]) => selectors!.split(/,(?![^(]*\))/)).map(selector => selector.trim()).filter(selector => !/^(@|from$|to$|[\d.]+%)/.test(selector))

it('keeps the styles of a page to that page: what others use too is in system.css', () => {
  const sheets = (readdirSync(__dirname, { recursive: true }) as string[]).filter(file => /^\w+[\\/]\w+\.css$/.test(file))
  expect(sheets.length).toBeGreaterThan(9)
  const reaching = sheets.flatMap(file => {
    const own = `.cb-${file.split(/[\\/]/)[0]!.replace(/^notices$/, 'notice')}`
    return selectorsOf(readFileSync(join(__dirname, file), 'utf8')).filter(selector => !selector.includes(own)).map(selector => `${file}: ${selector}`)
  })
  expect(reaching).toEqual([])
})

it('gives a card the whole width when there is nothing to stand beside it', () => {
  const style = document.head.appendChild(document.createElement('style'))
  style.textContent = readFileSync(join(__dirname, 'system.css'), 'utf8').split('\n').filter(line => line.startsWith('.cb-halves')).join('\n')
  document.body.innerHTML = '<div class="cb"><div class="cb-halves"><div></div><div><section class="cb-tile"></section></div></div></div>'
  expect([...document.querySelector('.cb-halves')!.children].map(column => getComputedStyle(column).display)).toEqual(['none', 'flex'])
})
