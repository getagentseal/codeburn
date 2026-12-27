/// Text measured in terminal cells, so Chinese, Japanese and emoji stay in line.

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })
/// Printable ASCII and the arrows, frames, blocks and dots the screens are drawn with: one code unit is one cell.
const NARROW = /^[\x20-\x7e\u2010-\u2027\u2039\u203a\u2190-\u21ff\u2200-\u22ff\u2500-\u25fc\u2800-\u28ff]*$/
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\ufe0f]|[\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u
const INVISIBLE = /^[\p{Cc}\p{Cf}\p{Mn}\p{Me}\p{Zl}\p{Zp}]+$/u

export function glyphs(text: string): string[] {
  return NARROW.test(text) ? text.split('') : Array.from(segmenter.segment(text), part => part.segment)
}

/// 0 for anything a terminal must never get as text, such as an escape character in a file name.
export function glyphWidth(glyph: string): 0 | 1 | 2 {
  if (NARROW.test(glyph)) return 1
  return INVISIBLE.test(glyph) ? 0 : WIDE.test(glyph) ? 2 : 1
}

export function textWidth(text: string): number {
  return NARROW.test(text) ? text.length : glyphs(text).reduce((sum, glyph) => sum + glyphWidth(glyph), 0)
}

function firstCells(parts: string[], room: number): string {
  let out = '', used = 0
  for (const glyph of parts) {
    used += glyphWidth(glyph)
    if (used > room) break
    out += glyph
  }
  return out
}

export function cut(text: string, room: number, ellipsis = '…'): string {
  if (textWidth(text) <= room) return text
  const mark = ellipsis.slice(0, Math.max(0, room))
  return firstCells(glyphs(text), room - mark.length).trimEnd() + mark
}

/// Keeps the end too: for names that only differ there.
export function cutMiddle(text: string, room: number, ellipsis = '…'): string {
  if (textWidth(text) <= room) return text
  const end = firstCells(glyphs(text).reverse(), Math.floor(room * 0.6) - ellipsis.length)
  const tail = glyphs(end).reverse().join('')
  return cut(text, room - textWidth(tail), ellipsis) + tail
}

export function wrap(text: string, room: number): string[] {
  const lines: string[] = []
  let line = ''
  for (let word of text.split(/\s+/).filter(Boolean)) {
    if (line && textWidth(line) + 1 + textWidth(word) <= room) { line += ` ${word}`; continue }
    if (line) lines.push(line)
    while (textWidth(word) > room) {
      const head = firstCells(glyphs(word), room) || word
      lines.push(head)
      word = word.slice(head.length)
    }
    line = word
  }
  if (line || !lines.length) lines.push(line)
  return lines
}
