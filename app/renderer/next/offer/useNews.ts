import { useEffect, useState } from 'react'

import { readDismissed, writeDismissed } from '../../components/UpdateBanner'
import { localeTag } from '../../i18n'
import { codeburn } from '../../lib/ipc'
import { trackEvent } from '../../lib/track'
import type { News } from '../../lib/types'

/** The ids of all messages that were shown, and that were followed or closed: none of those comes back. */
const SHOWN_KEY = 'codeburn.newsShown'
const CLOSED_KEY = 'codeburn.newsClosed'
const HOUR_MS = 60 * 60 * 1000

export type Message = {
  id: string
  title: string
  text?: string
  button: string
  image?: string
  /** It is on screen. */
  shown: () => void
  open: () => void
  close: () => void
}

const idsIn = (key: string) => readDismissed(key)?.split(' ') ?? []

/** The message for everyone, until it is followed or closed. The server is asked once a day (electron/news.ts). */
export function useNews(): Message | null {
  const [news, setNews] = useState<News | null>(null)
  useEffect(() => {
    const read = () => { void codeburn.getNews?.().then(setNews, () => {}) }
    read()
    const timer = setInterval(read, HOUR_MS)
    return () => clearInterval(timer)
  }, [])
  if (!news || idsIn(CLOSED_KEY).includes(news.id)) return null

  const said = (words: News['title']) => words[localeTag()] ?? words.en
  const keep = (key: string, step: 'shown' | 'clicked' | 'closed') => {
    if (idsIn(key).includes(news.id)) return
    writeDismissed(key, [...idsIn(key), news.id].join(' '))
    trackEvent('news', { id: news.id, step })
  }
  const finish = (step: 'clicked' | 'closed') => { keep(CLOSED_KEY, step); setNews(null) }
  return {
    id: news.id, title: said(news.title), text: news.text && said(news.text), button: said(news.button), image: news.image,
    shown: () => keep(SHOWN_KEY, 'shown'),
    open: () => { void codeburn.openExternal(news.url); finish('clicked') },
    close: () => finish('closed'),
  }
}
