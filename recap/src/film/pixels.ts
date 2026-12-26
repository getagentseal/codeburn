import type { Canvas2D } from '../types.js'
import { short } from './math.js'
import { fontOf, isWide } from './paint.js'

/** Letters of 5 by 7 pixels. Each character is one row, read as a number to the base 32. */
const FONT: Record<string, string> = {
  A: 'EHHVHHH', B: 'UHHUHHU', C: 'EHGGGHE', D: 'UHHHHHU', E: 'VGGUGGV', F: 'VGGUGGG', G: 'EHGNHHE', H: 'HHHVHHH', I: 'E44444E', J: '72222IC', K: 'HIKOKIH', L: 'GGGGGGV', M: 'HRLLHHH',
  N: 'HPLJHHH', O: 'EHHHHHE', P: 'UHHUGGG', Q: 'EHHHLID', R: 'UHHUKIH', S: 'FGGE11U', T: 'V444444', U: 'HHHHHHE', V: 'HHHHHA4', W: 'HHHLLLA', X: 'HHA4AHH', Y: 'HHA4444', Z: 'V1248GV',
  0: 'EHJLPHE', 1: '4C4444E', 2: 'EH1248V', 3: 'U11E11U', 4: '26AIV22', 5: 'VGU11HE', 6: '68GUHHE', 7: 'V124888', 8: 'EHHEHHE', 9: 'EHHF12C',
  Б: 'VGGUHHU', Г: 'VGGGGGG', Д: '6AAAAVH', Ж: 'LLE4ELL', З: 'EH161HE', И: 'HHJLPHH', Л: '799999H', П: 'VHHHHHH', У: 'HHHF1HE', Ф: '4ELLLE4', Ц: 'IIIIIV1',
  Ч: 'HHHF111', Ш: 'LLLLLLV', Щ: 'LLLLLV1', Ъ: 'O88E99E', Ы: 'HHHPLLP', Ь: 'GGGUHHU', Э: 'EH171HE', Ю: 'ILLTLLI', Я: 'FHHF59H',
  '.': '00000CC', '…': '000000L', ',': '0000C48', '-': '000E000', '!': '4444404', '%': 'OP248J3', ':': '0CC0CC0', '/': '1124GG0', '+': '044V440', ' ': '0000000', '¡': '4044444', '¿': '4048GHE', '?': 'EH12404', '’': '4480000', "'": '4400000',
}
/** Russian letters that look like Latin ones. */
;[...'АВЕКМНОРСТХ'].forEach((letter, i) => (FONT[letter] = FONT['ABEKMHOPCTX'[i]]))
/** Accents: the row they begin in, and their two rows. */
const MARKS: Record<string, [row: number, rows: string]> = {
  '\u0301': [-2, '24'], '\u0300': [-2, '84'], '\u0302': [-2, '4A'], '\u0303': [-2, 'DM'], '\u0308': [-2, 'A0'], '\u0306': [-2, 'A4'], '\u0327': [7, '48'],
}
const STEP = 6
/** Chinese, Japanese and Korean letters are square and need more room. */
const WIDE_STEP = 9

/** A letter with its accents, as far as there are pixels for it. */
function pixelsOf(letter: string): [row: number, rows: string][] | null {
  if (FONT[letter]) return [[0, FONT[letter]]]
  const [base, ...marks] = letter.normalize('NFD')
  return FONT[base] && marks.every(mark => MARKS[mark]) ? [[0, FONT[base]], ...marks.map(mark => MARKS[mark])] : null
}
const lettersOf = (text: string) => [...text.replace(/\s/g, ' ').toUpperCase()]
const stepOf = (letter: string) => (isWide(letter) ? WIDE_STEP : STEP)

export const lengthOf = (text: string, size = 1) => (lettersOf(text).reduce((sum, letter) => sum + stepOf(letter), 0) - 1) * size
/** The largest whole size, up to `most`, at which the text is not wider than `room`. */
export const sizeFor = (text: string, most: number, room: number) => Math.max(1, Math.min(most, Math.floor(room / lengthOf(text))))

/** The text, or as much of its beginning as fits. */
export function shorten(text: string, room: number) {
  let most = [...text].length
  while (most > 1 && lengthOf(short(text, most)) > room) most--
  return short(text, most)
}

/** Lines that are not longer than `room`. They break after words and hyphens, in Chinese and Japanese after every letter, but never before a dot. */
export function wrap(text: string, room: number) {
  const lines = ['']
  for (const piece of text.match(/[\u2e80-\u9fff\uff00-\uffef][。、，！？]*|[^\s\u2e80-\u9fff\uff00-\uffef-]*-?\s*/g) ?? []) {
    const longer = lines[lines.length - 1] + piece
    if (lines[lines.length - 1] && lengthOf(longer.trimEnd()) > room) lines.push(piece)
    else lines[lines.length - 1] = longer
  }
  return lines.map(line => line.trimEnd())
}

/** The largest size, up to `most`, at which the text fits into the room. Chinese, Japanese and Korean stay in one line. */
export function largest(text: string, most: number, room: number, height: number) {
  for (let size = most; ; size--) {
    const lines = wrap(text, room / size)
    const fits = lines.length * 9 * size <= height && lines.every(line => lengthOf(line, size) <= room)
    if (size === 1 || (fits && (lines.length === 1 || ![...text].some(isWide)))) return { lines, size }
  }
}

type Letter = (c: Canvas2D, scale: number) => void
let waiting: Letter[] = []
/** Letters without pixels need more room than the small screen has. They go onto the large picture after it. */
export function lettersToCome() {
  const letters = waiting
  waiting = []
  return letters
}

/** Writes in capital letters. A letter without pixels comes from the normal font. */
export function write(c: Canvas2D, text: string, x: number, y: number, color: string, { size = 1, shadow = '' } = {}) {
  if (shadow) write(c, text, x + size, y + size, shadow, { size })
  c.fillStyle = color
  let left = Math.round(x)
  const top = Math.round(y)
  for (const letter of lettersOf(text)) {
    const parts = pixelsOf(letter)
    for (const [from, rows] of parts ?? []) {
      ;[...rows].forEach((row, i) => {
        const bits = parseInt(row, 32)
        for (let column = 0; column < 5; column++) if (bits & (16 >> column)) c.fillRect(left + column * size, top + (from + i) * size, size, size)
      })
    }
    if (!parts) {
      const at = left
      waiting.push((c, scale) => {
        c.font = fontOf((isWide(letter) ? 8.6 : 7) * size * scale, 800)
        c.letterSpacing = '0px'
        c.textAlign = 'left'
        c.fillStyle = color
        c.fillText(letter, at * scale, (top + 7 * size) * scale)
      })
    }
    left += stepOf(letter) * size
  }
}

/** Draws a picture whose characters stand for colors. A dot is empty. */
export function sprite(c: Canvas2D, rows: string[], x: number, y: number, colors: Record<string, string>, size = 1) {
  rows.forEach((row, j) => {
    for (let i = 0; i < row.length; i++) {
      if (row[i] === '.') continue
      c.fillStyle = colors[row[i]]
      c.fillRect(Math.round(x) + i * size, Math.round(y) + j * size, size, size)
    }
  })
}
