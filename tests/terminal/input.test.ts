import { describe, expect, it } from 'vitest'

import { type Input, InputParser } from '../../src/terminal/io/input.js'

const read = (...chunks: Array<string | Buffer>): Input[] => { const parser = new InputParser(); return chunks.flatMap(chunk => parser.feed(Buffer.from(chunk))) }
const names = (inputs: Input[]): string[] => inputs.map(input => input.kind === 'key' ? input.key : input.kind === 'text' ? input.text : input.kind)

describe('keys', () => {
  it('reads the arrows however a terminal sends them', () => {
    expect(names(read('\x1b[A\x1b[B\x1bOC\x1bOD\x1b[1;5C\x1b[5~\x1b[6;2~\x1b[H\x1b[4~\x1b[Z'))).toEqual(['up', 'down', 'right', 'left', 'right', 'pageUp', 'pageDown', 'home', 'end', 'backTab'])
  })

  it('puts a key together that arrives in pieces, and a letter cut in half', () => {
    expect(names(read('\x1b', '[', 'A'))).toEqual(['up'])
    const letter = Buffer.from('行')
    expect(names(read(letter.subarray(0, 1), letter.subarray(1)))).toEqual(['行'])
  })

  it('takes a lone escape character for the key only once nothing follows', () => {
    const parser = new InputParser()
    expect(parser.feed(Buffer.from('\x1b'))).toEqual([])
    expect(parser.wait).toBe(40)
    expect(names(parser.settle())).toEqual(['escape'])
    expect(parser.settle()).toEqual([])
    expect(names(read('\x1b\x1b[A'))).toEqual(['escape', 'up'])
  })

  it('leaves out what it does not know, without taking its letters for keys', () => {
    expect(read('\x1b[15~\x1b[[A\x1bq\x1b[?62;4c\x1b[I\x1b[O\x1bP1$r0m\x1b\\')).toEqual([])
    expect(names(read('\x1b[M #!q'))).toEqual(['q'])
  })

  it('reads them as numbers from a terminal that another program left that way', () => {
    expect(names(read('\x1b[99;5u\x1b[27u\x1b[13;1u\x1b[9u\x1b[127u\x1b[113u\x1b[113;5u\x1b[57399u'))).toEqual(['interrupt', 'escape', 'enter', 'tab', 'backspace', 'q'])
    // Shift with Tab, and a key that is let go of.
    expect(names(read('\x1b[9;2u\x1b[97;1:1u\x1b[97;1:3u'))).toEqual(['backTab', 'a'])
  })
})

describe('pasted text', () => {
  it('is one text, whatever it holds and however it arrives', () => {
    expect(read('\x1b[200~q\nr\x1b[A', '\x1b[20', '1~j')).toEqual([{ kind: 'text', text: 'q\nr\x1b[A', pasted: true }, { kind: 'text', text: 'j', pasted: false }])
  })

  it('ends after a while when its end got lost, so that the keys work again', () => {
    const parser = new InputParser()
    expect(parser.feed(Buffer.from('\x1b[200~half a text'))).toEqual([])
    expect(parser.wait).toBe(5000)
    expect(parser.settle()).toEqual([{ kind: 'text', text: 'half a text', pasted: true }])
    expect(names(parser.feed(Buffer.from('q')))).toEqual(['q'])
  })

  it('never takes Ctrl+C away', () => {
    expect(names(read('\x1b[200~a text without an end', '\x03', 'q'))).toEqual(['interrupt', 'q'])
  })
})

describe('the mouse', () => {
  it('counts from the top left corner', () => {
    expect(read('\x1b[<0;1;1M\x1b[<0;1;1m\x1b[<35;200;50M\x1b[<64;3;4M\x1b[<65;3;4M')).toEqual([
      { kind: 'mouse', what: 'press', x: 0, y: 0 }, { kind: 'mouse', what: 'move', x: 199, y: 49 }, { kind: 'mouse', what: 'wheelUp', x: 2, y: 3 }, { kind: 'mouse', what: 'wheelDown', x: 2, y: 3 },
    ])
  })

  it('leaves the other buttons, sideways wheels and Shift with a click to the terminal', () => {
    expect(read('\x1b[<1;1;1M\x1b[<2;1;1M\x1b[<4;1;1M\x1b[<16;1;1M\x1b[<66;1;1M\x1b[<128;1;1M\x1b[<0;0;0M')).toEqual([])
  })
})

it('reads the background color in every length terminals answer with', () => {
  expect(read('\x1b]11;rgb:1d1d/1f1f/2727\x07\x1b]11;rgb:ff/ff/ff\x1b\\\x1b]11;rgba:F/0/F/f\x07\x1b]10;rgb:0/0/0\x07')).toEqual([{ kind: 'background', color: '#1d1f27' }, { kind: 'background', color: '#ffffff' }, { kind: 'background', color: '#ff00ff' }])
})
