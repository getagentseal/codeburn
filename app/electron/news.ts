// One short message for everyone who has the app, without a release. Our server gives out one, or none.
// The question carries nothing about the user or the install, and whoever turned the anonymous counts
// off is not asked for (main.ts): their app never talks to our server.

const NEWS_URL = 'https://api.codeburn.app/v1/news'
const FETCH_TIMEOUT_MS = 15_000
const HOUR_MS = 60 * 60 * 1000
/** Even somebody who got into the server could only lead people to a page of ours. */
const OUR_PAGES = ['https://codeburn.app/', 'https://github.com/getagentseal/']

type Words = { en: string; [language: string]: string }

export type News = {
  /** Another id is another message, and is shown again to people who closed the last one. */
  id: string
  /** By language (`en`, `fr`, `ja`, `ko`, `zh-CN`, `zh-TW`). English stands in for a missing one. */
  title: Words
  text?: Words
  button: Words
  url: string
  /** A data URL. */
  image?: string
}

const isWords = (value: unknown): value is Words =>
  typeof value === 'object' && value !== null && !!(value as Words).en && Object.values(value).every(text => typeof text === 'string')

/** The message in the answer, or null when it is not one we can show. */
export function newsOf(answer: unknown): News | null {
  const { id, title, text, button, url, image } = (answer ?? {}) as Record<string, unknown>
  if (typeof id !== 'string' || !id || !isWords(title) || !isWords(button) || typeof url !== 'string' || !URL.canParse(url)) return null
  const { href } = new URL(url)
  if (!OUR_PAGES.some(page => href.startsWith(page))) return null
  return {
    id, title, button, url: href,
    ...(isWords(text) && { text }),
    ...(typeof image === 'string' && /^data:image\/(png|jpeg);base64,/.test(image) && { image }),
  }
}

async function readNews(fetchImpl: typeof fetch): Promise<News | null> {
  const response = await fetchImpl(NEWS_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (response.status === 204) return null
  if (response.status !== 200) throw new Error(`news: ${response.status}`)
  return newsOf(await response.json())
}

let heard: Promise<News | null> = Promise.resolve(null)
let asksAgainAt = 0

/** The message as last heard. Asked for once a day, however often a page starts over, and an hour later where that failed. */
export function latestNews(now = Date.now(), fetchImpl: typeof fetch = globalThis.fetch): Promise<News | null> {
  if (now < asksAgainAt) return heard
  asksAgainAt = now + 24 * HOUR_MS
  const before = heard
  heard = readNews(fetchImpl).catch(() => { asksAgainAt = now + HOUR_MS; return before })
  return heard
}
