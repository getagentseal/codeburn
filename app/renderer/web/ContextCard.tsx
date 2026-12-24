import { useEffect, useState, type ReactNode } from 'react'

import { localeTag, t } from '../i18n'
import { codeburn } from '../lib/ipc'
import { isWebHost, mayChange } from '../lib/platform'
import type { SessionRow } from '../lib/types'
import { Segments } from '../next/frame/Segments'
import { Card } from '../next/overview/Card'
import { many, tokensText } from '../next/sessions/why'
import { percentText } from '../next/text'
import type { Context, ContextPart } from './calls'

const COLORS: Record<ContextPart | 'fixed', string> = {
  fixed: 'var(--series-4)', results: 'var(--series-1)', calls: 'var(--series-3)', replies: 'var(--series-2)',
  prompts: 'var(--series-5)', added: 'var(--series-rest)', summary: 'var(--accent-soft)',
}

type Look = 'now' | 'all'

/** What takes the room in a conversation, kind by kind. `otherwise` stands where that isn't known. */
export function ContextCard({ row: { provider, sessionId, calls }, otherwise }: { row: SessionRow; otherwise: ReactNode }) {
  const [context, setContext] = useState<Context | null>(null), [look, setLook] = useState<Look>('now')
  const can = isWebHost() && mayChange()
  useEffect(() => {
    if (!can) return
    let live = true
    codeburn.web!.getContext(provider, sessionId).then(next => { if (live) setContext(next) }, () => {})
    return () => { live = false }
    // More calls: the session has gone on.
  }, [can, provider, sessionId, calls])
  if (!context) return otherwise

  const { used, window, compactions, parts } = context
  const read = parts.reduce((sum, part) => sum + part.now, 0)
  // The files hold neither the instructions of the tool nor its list of tools: they are what is left of its own count.
  const kinds: Array<{ id: ContextPart | 'fixed'; count: number; tokens: number }> = [
    ...parts.map(part => ({ id: part.id, count: part.count, tokens: part[look] })),
    ...(look === 'now' && used !== null && used > read ? [{ id: 'fixed' as const, count: 0, tokens: used - read }] : []),
  ].filter(kind => kind.tokens > 0).sort((a, b) => b.tokens - a.tokens)
  const total = kinds.reduce((sum, kind) => sum + kind.tokens, 0)
  if (!total) return otherwise
  const now = used === null ? t('web.context.guess') : window ? t('next.sess.room.of', { used: tokensText(used), window: tokensText(window) }) : t('next.sess.room.held', { tokens: tokensText(used) })
  const whole = [t('web.context.since', { tokens: tokensText(total) }), compactions ? many('room.shortened', compactions) : ''].filter(Boolean).join('. ')
  return (
    <Card
      title={t('web.context')} hint={look === 'now' ? now : whole}
      action={<Segments look="small" label={t('web.context.which')} options={[{ value: 'now' as Look, label: t('web.context.now') }, { value: 'all' as Look, label: t('web.context.all') }]} value={look} onChange={setLook} />}
    >
      <ul className="cb-context">
        {kinds.map(({ id, count, tokens }) => (
          <li key={id}>
            <span className="cb-cut">{t(`web.context.${id}`)}</span><small className="cb-hint">{look === 'all' && count > 0 ? count.toLocaleString(localeTag()) : ''}</small>
            <b>{tokensText(tokens)}</b><small className="cb-hint">{percentText(tokens / total)}</small>
            <i aria-hidden="true" style={{ width: `${tokens / kinds[0]!.tokens * 100}%`, background: COLORS[id] }} />
          </li>
        ))}
      </ul>
      <p className="cb-hint cb-below">{t(look === 'now' && used !== null ? 'web.context.told' : 'web.context.guess')}</p>
    </Card>
  )
}
