// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

import { latestNews, newsOf } from './news'

const news = {
  id: 'languages', title: { en: 'The recap speaks nine languages.', fr: 'Le récap parle neuf langues.' }, text: { en: 'Pick yours at the top of the page.' },
  button: { en: 'Have a look' }, url: 'https://codeburn.app/recap', image: 'data:image/png;base64,AAAA',
}

describe('the message for everyone', () => {
  it('is what the server says, with or without a text and a picture', () => {
    expect(newsOf(news)).toEqual(news)
    const { text: _text, image: _image, ...line } = news
    expect(newsOf(line)).toEqual(line)
    expect(newsOf({ ...news, text: 'See', image: 'https://example.com/a.png' })).toEqual(line)
  })

  it('is nothing where the answer is not whole', () => {
    for (const broken of [null, [], 'text', {}, { ...news, id: '' }, { ...news, title: { fr: 'Bonjour' } }, { ...news, title: { en: 'Hi', fr: 3 } }, { ...news, button: undefined }]) {
      expect(newsOf(broken)).toBeNull()
    }
  })

  it('leads to our own pages only', () => {
    expect(newsOf({ ...news, url: 'https://github.com/getagentseal/codeburn/releases' })).not.toBeNull()
    for (const url of ['https://codeburn.app.example.com/', 'https://github.com/getagentseal/../someone/else', 'https://github.com/getagentseal/%2E%2e/someone/else', 'http://codeburn.app/', 'javascript:alert(1)', 'languages']) {
      expect(newsOf({ ...news, url })).toBeNull()
    }
  })

  it('is asked for once a day, and an hour later where that failed', async () => {
    const HOUR = 60 * 60 * 1000
    const at = async (hours: number, answer: () => Response) => {
      const ask = vi.fn(async () => answer())
      return [(await latestNews(Date.now() + hours * HOUR, ask as typeof fetch))?.id ?? null, ask.mock.calls.length]
    }
    const offline = () => { throw new Error('offline') }
    expect(await at(0, offline)).toEqual([null, 1])
    expect(await at(0.5, () => Response.json(news))).toEqual([null, 0])
    expect(await at(2, () => Response.json(news))).toEqual(['languages', 1])
    expect(await at(25, offline)).toEqual(['languages', 0])
    expect(await at(27, () => Response.json({ ...news, id: 'next' }, { status: 500 }))).toEqual(['languages', 1])
    expect(await at(29, () => new Response(null, { status: 204 }))).toEqual([null, 1])
  })
})
