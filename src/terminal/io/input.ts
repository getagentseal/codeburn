/// Turns what the terminal sends into keys, mouse moves, pasted text and answers about its background color.

import { StringDecoder } from 'node:string_decoder'

export type KeyName =
  | 'up' | 'down' | 'left' | 'right' | 'home' | 'end' | 'pageUp' | 'pageDown' | 'enter' | 'tab' | 'backTab' | 'escape' | 'backspace'
  | 'clearLine' | 'interrupt' | 'suspend' | 'redraw'
export type Input =
  | { kind: 'key'; key: KeyName }
  /// One typed character, or a whole pasted text.
  | { kind: 'text'; text: string; pasted: boolean }
  | { kind: 'mouse'; what: 'press' | 'move' | 'wheelUp' | 'wheelDown'; x: number; y: number }
  | { kind: 'background'; color: `#${string}` }

const CONTROLS: Record<string, KeyName> = {
  '\r': 'enter', '\n': 'enter', '\t': 'tab', '\x7f': 'backspace', '\b': 'backspace', '\x15': 'clearLine', '\x03': 'interrupt', '\x1a': 'suspend', '\x0c': 'redraw',
}
const FINALS: Record<string, KeyName> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'backTab', M: 'enter' }
const NUMBERED: Record<string, KeyName> = { 1: 'home', 4: 'end', 5: 'pageUp', 6: 'pageDown', 7: 'home', 8: 'end' }

const PASTE_ENDS = '\x1b[201~', INTERRUPT = 3
const ESCAPE_WAIT = 40, PASTE_WAIT = 5000
/// Longer than any answer a terminal gives.
const LONGEST_REPLY = 1024

export class InputParser {
  private readonly decoder = new StringDecoder('utf8')
  private rest = ''
  private pasted: string | null = null

  feed(chunk: Buffer): Input[] {
    // Alone it was pressed, not pasted: the way out while a paste has no end.
    if (this.pasted !== null && chunk.length === 1 && chunk[0] === INTERRUPT) {
      this.pasted = null
      this.rest = ''
      return [{ kind: 'key', key: 'interrupt' }]
    }
    this.rest += this.decoder.write(chunk)
    const found: Input[] = []
    while (this.rest) {
      const step = this.pasted === null ? this.next() : this.paste()
      if (!step) break
      this.rest = this.rest.slice(step.used)
      if (step.input) found.push(step.input)
    }
    return found
  }

  /// How long to wait for the rest before `settle`: after a lone escape character, which is a key of its own or the
  /// start of a longer one, and in a paste whose end got lost.
  get wait(): number | null {
    if (this.pasted !== null) return PASTE_WAIT
    return this.rest.startsWith('\x1b') && this.rest.length <= 2 ? ESCAPE_WAIT : null
  }

  /// Nothing followed.
  settle(): Input[] {
    if (this.wait === null) return []
    if (this.pasted !== null) {
      const text = this.pasted + this.rest
      this.pasted = null
      this.rest = ''
      return [{ kind: 'text', text, pasted: true }]
    }
    const lone = this.rest === '\x1b'
    this.rest = ''
    return lone ? [{ kind: 'key', key: 'escape' }] : []
  }

  private paste(): { used: number; input?: Input } | null {
    const end = this.rest.indexOf(PASTE_ENDS)
    if (end < 0) {
      // The end mark itself can arrive in two pieces.
      const safe = Math.max(0, this.rest.length - PASTE_ENDS.length + 1)
      this.pasted += this.rest.slice(0, safe)
      this.rest = this.rest.slice(safe)
      return null
    }
    const text = this.pasted + this.rest.slice(0, end)
    this.pasted = null
    return { used: end + PASTE_ENDS.length, input: { kind: 'text', text, pasted: true } }
  }

  private next(): { used: number; input?: Input } | null {
    const first = this.rest[0]!
    if (first !== '\x1b') {
      const key = CONTROLS[first], text = String.fromCodePoint(this.rest.codePointAt(0)!)
      if (key) return { used: 1, input: { kind: 'key', key } }
      return first < ' ' ? { used: 1 } : { used: text.length, input: { kind: 'text', text, pasted: false } }
    }
    const second = this.rest[1]
    if (second === undefined) return null
    if (second === '\x1b') return { used: 1, input: { kind: 'key', key: 'escape' } }
    if (second === '[') return this.sequence()
    if (second === 'O') return this.rest.length < 3 ? null : { used: 3, input: keyInput(FINALS[this.rest[2]!]) }
    if (second === ']' || second === 'P' || second === '_' || second === '^') return this.reply()
    // Alt with a character: no key here, and never the character itself.
    return { used: 1 + String.fromCodePoint(this.rest.codePointAt(1)!).length }
  }

  private sequence(): { used: number; input?: Input } | null {
    const match = this.rest.match(/^\x1b\[([<=>?]?)([\d;:]*)[ -/]*([@-~])/)
    if (!match) return /^\x1b\[[<=>?]?[\d;:]*[ -/]*$/.test(this.rest) ? null : { used: 2 }
    const [whole, mark, numbers, final] = match, used = whole.length
    if (mark === '<') return { used, input: mouseInput(numbers!, final!) }
    if (mark) return { used }
    if (whole === '\x1b[200~') { this.pasted = ''; return { used } }
    // The mouse in its oldest form, from a terminal that knows no other: three more characters follow.
    if (whole === '\x1b[M') return this.rest.length < used + 3 ? null : { used: used + 3 }
    // The function keys of the Linux console.
    if (whole === '\x1b[[') return this.rest.length < used + 1 ? null : { used: used + 1 }
    if (final === 'u') return { used, input: codedInput(numbers!) }
    return { used, input: keyInput(final === '~' ? NUMBERED[numbers!.split(';')[0]!] : final === 'M' ? undefined : FINALS[final!]) }
  }

  private reply(): { used: number; input?: Input } | null {
    const match = this.rest.match(/^\x1b[\]P_^]([^\x07\x1b]*)(\x07|\x1b\\)/)
    if (!match) return this.rest.length > LONGEST_REPLY ? { used: 2 } : null
    const color = match[1]!.match(/^11;rgba?:([\da-f]+)\/([\da-f]+)\/([\da-f]+)/i)
    if (!color) return { used: match[0].length }
    // Each part has one to four digits; the first two say enough.
    const parts = color.slice(1, 4).map(part => part.length === 1 ? part + part : part.slice(0, 2))
    return { used: match[0].length, input: { kind: 'background', color: `#${parts.join('').toLowerCase()}` } }
  }
}

const SHIFT = 1, CONTROL = 4, LET_GO = 3, HELD_BY_CTRL: Record<number, KeyName> = { 99: 'interrupt', 117: 'clearLine', 122: 'suspend', 108: 'redraw' }
const CODED: Record<number, KeyName> = { 9: 'tab', 13: 'enter', 27: 'escape', 127: 'backspace' }

/// A key as its number, from a terminal that another program left in the mode for it.
function codedInput(numbers: string): Input | undefined {
  const [[code = 0] = [], [modifiers = 1, event] = []] = numbers.split(';').map(part => part.split(':').map(Number)), held = modifiers - 1
  if (event === LET_GO) return undefined
  if (held & CONTROL) return keyInput(HELD_BY_CTRL[code])
  if (held & SHIFT && CODED[code] === 'tab') return keyInput('backTab')
  return keyInput(CODED[code]) ?? (held === 0 && code >= 32 && code < 127 ? { kind: 'text', text: String.fromCharCode(code), pasted: false } : undefined)
}

const keyInput = (key: KeyName | undefined): Input | undefined => key && { kind: 'key', key }

const MOVES = 32, WHEEL = 64, MORE_BUTTONS = 128, MODIFIERS = 4 + 8 + 16

function mouseInput(numbers: string, final: string): Input | undefined {
  const [code, x, y] = numbers.split(';').map(Number)
  if (code === undefined || !x || !y) return undefined
  const at = { kind: 'mouse' as const, x: x - 1, y: y - 1 }, button = code & 3
  if (code & MORE_BUTTONS) return undefined
  if (code & WHEEL) return button > 1 ? undefined : { ...at, what: button === 0 ? 'wheelUp' : 'wheelDown' }
  if (code & MOVES) return { ...at, what: 'move' }
  // Only the left button, and not with Ctrl or Shift: those belong to the terminal.
  return final === 'M' && button === 0 && !(code & MODIFIERS) ? { ...at, what: 'press' } : undefined
}
