import type { Canvas2D } from '../types.js'

/** Letters of 5 by 7 pixels. Each character is one row, read as a number to the base 32. */
const FONT: Record<string, string> = {
  A: 'EHHVHHH', B: 'UHHUHHU', C: 'EHGGGHE', D: 'UHHHHHU', E: 'VGGUGGV', F: 'VGGUGGG', G: 'EHGNHHE', H: 'HHHVHHH', I: 'E44444E', J: '72222IC', K: 'HIKOKIH', L: 'GGGGGGV', M: 'HRLLHHH',
  N: 'HPLJHHH', O: 'EHHHHHE', P: 'UHHUGGG', Q: 'EHHHLID', R: 'UHHUKIH', S: 'FGGE11U', T: 'V444444', U: 'HHHHHHE', V: 'HHHHHA4', W: 'HHHLLLA', X: 'HHA4AHH', Y: 'HHA4444', Z: 'V1248GV',
  0: 'EHJLPHE', 1: '4C4444E', 2: 'EH1248V', 3: 'U11E11U', 4: '26AIV22', 5: 'VGU11HE', 6: '68GUHHE', 7: 'V124888', 8: 'EHHEHHE', 9: 'EHHF12C',
  '.': '00000CC', '…': '000000L', ',': '0000C48', '-': '000E000', '!': '4444404', '%': 'OP248J3', ':': '0CC0CC0', '/': '1124GG0', '+': '044V440', ' ': '0000000',
}
const STEP = 6

export const lengthOf = (text: string, size = 1) => (text.length * STEP - 1) * size
/** The largest whole size, up to `most`, at which the text is not wider than `room`. */
export const sizeFor = (text: string, most: number, room: number) => Math.max(1, Math.min(most, Math.floor(room / lengthOf(text))))

/** Writes in capital letters. A character without a pixel letter comes from the normal font. */
export function write(c: Canvas2D, text: string, x: number, y: number, color: string, { size = 1, shadow = '' } = {}) {
  if (shadow) write(c, text, x + size, y + size, shadow, { size })
  c.fillStyle = color
  ;[...text.toUpperCase()].forEach((letter, i) => {
    const left = Math.round(x) + i * STEP * size
    const rows = FONT[letter]
    if (!rows) {
      c.font = `700 ${7 * size}px G`
      c.letterSpacing = '0px'
      c.textAlign = 'left'
      c.fillText(letter, left, Math.round(y) + 7 * size)
      return
    }
    for (let row = 0; row < 7; row++) {
      const bits = parseInt(rows[row], 32)
      for (let column = 0; column < 5; column++) if (bits & (16 >> column)) c.fillRect(left + column * size, Math.round(y) + row * size, size, size)
    }
  })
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
