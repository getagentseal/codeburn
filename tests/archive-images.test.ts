import { expect, it } from 'vitest'
import { image, stubBinaryRuns } from '../src/archive/images.js'

it('stubs a padded binary run across any block boundary, preserving surrounding text', () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const data = Buffer.concat([png, Buffer.alloc(3065, 255)]).toString('base64url') + '=='
  const stub = JSON.stringify(image(data, 'image/png'))
  for (const offset of [0, 1, 1023, 1024, 1025]) {
    const prefix = ' '.repeat(offset)
    expect(stubBinaryRuns(prefix + data + ':' + data)).toBe(prefix + stub + ':' + stub)
  }
})

it('leaves a 4096-character run, long non-images and ordinary prose alone', () => {
  const text = 'iVBORw0KGgo' + 'A'.repeat(4085) + ' ' + 'X'.repeat(8192)
  expect(stubBinaryRuns(text)).toBe(text)
  const prose = 'one two three '.repeat(500)
  expect(stubBinaryRuns(prose)).toBe(prose)
})
