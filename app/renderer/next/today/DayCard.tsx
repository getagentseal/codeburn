import { useRef, type CSSProperties } from 'react'

import { t } from '../../i18n'
import { formatCount, formatMoney, isEstimatedCost } from '../../lib/format'
import { sessionFilters, type InvestigationFilters } from '../../lib/investigation'
import type { OverviewBlock } from '../../lib/types'
import { tipOn, useMarks, walkMarks } from '../charts/Tip'
import { useWidth } from '../charts/Columns'
import type { Check } from '../check'
import { Segments } from '../frame/Segments'
import { Card } from '../overview/Card'
import { useKept } from '../place'
import { resultOf, resultsOf, outcomeOf, type Outcome } from '../sessions/rows'
import { asOfText, clockText, costText, pastText, percentText } from '../text'
import { elsewhereOf, hoursOf, lanesOf, missingOf, rowsOf, workedOf, type Shown, type Worked } from './rules'
import { amountOf, counted, nameOf } from './words'

export type OnSession = (day: string, filters: InvestigationFilters, sessionId: string) => void

/** Opens the session on its own page. */
export const openSession = (day: string, { tool, id, key }: Worked, onSession: OnSession) => onSession(day, sessionFilters({ provider: tool, sessionId: id }), key)

const PROJECTS = 6
/** Pixels: the narrowest block, the space behind it, an hour with its name, and a name worth showing. */
const LEAST = 8
const GAP = 3
const HOUR_NAME = 50
const NAME = 72
/** A project with less of the day than this is no news. */
const MOST = 1 / 3
/** Less than this part of a day isn't worth a line. */
const LITTLE = 0.005

type Kind = 'running' | Outcome | 'unchecked'
const KINDS: readonly Kind[] = ['committed', 'running', 'reverted', 'notShipped', 'unclear', 'unchecked']

const tallOf = (lanes: number) => lanes <= 3 ? 24 : lanes <= 8 ? 14 : 8
const share = (part: number) => `${Math.round(part * 1e5) / 1e3}%`

/** A day hour by hour: a row for each project, a block for each session. */
export function DayCard({ day, shown, onShown, block: read, now, running, active, outcome, toolName, onSession }: {
  day: string
  shown: Shown
  /** Undefined where there is only this day. */
  onShown?: (shown: Shown) => void
  /** Null while it is read, undefined where the command line tool is too old for it. */
  block: OverviewBlock | 'failed' | null | undefined
  /** When the numbers of a day that isn't over are from. */
  now?: number
  /** Keys of the sessions that are active, and what that means. */
  running: ReadonlySet<string>
  active: string
  outcome: Check
  toolName: (id: string) => string
  onSession: OnSession
}) {
  const axis = useRef<HTMLDivElement>(null), marks = useRef<HTMLDivElement>(null)
  const width = useWidth(axis) || 700
  const [all, setAll] = useKept('day.all', false)
  useMarks(marks)

  const block = typeof read === 'object' ? read : null
  const { rows, untimed } = block ? rowsOf(workedOf(block), block.splits.project.rows) : { rows: [], untimed: [] }
  const hours = hoursOf(day, [...rows.flatMap(row => row.sessions.flatMap(session => session.at)), ...(now === undefined ? [] : [now])])
  const from = hours[0]!, to = hours.at(-1)!
  const X = (at: number) => (at - from) / (to - from) * width
  const every = [1, 2, 3, 4, 6, 12].find(step => width / (hours.length - 1) * step >= HOUR_NAME) ?? 12

  const results = resultsOf(outcome.report)
  const kindOf = (session: Worked): Kind => running.has(session.key) ? 'running' : outcomeOf(results, { project: session.folder, sessionId: session.id }) ?? 'unchecked'
  const textOf = (kind: Kind) => kind === 'running' ? active : t(kind === 'unchecked' ? 'next.sess.result.unchecked' : `next.over.result.${kind}`)
  const checked = () => t('next.today.day.checked', { time: pastText(outcome.at!, Date.now()) })
  const drawn = all ? rows : rows.slice(0, PROJECTS)
  const kinds = new Set(drawn.flatMap(row => row.sessions.map(kindOf)))
  const starts = !!block && !block.sessions.course

  const pick = onShown && <Segments look="small" label={t('next.today.day.which')} options={[{ value: 'yesterday', label: t('next.dates.yesterday') }, { value: 'today', label: t('next.period.today') }]} value={shown} onChange={onShown} />
  if (read === undefined) return <Card title={t('next.over.old.title')} hint={t('next.over.old.hint')} />
  if (read === 'failed') return <Card title={t('next.today.yesterday.failed')} hint={t('next.over.plans.again')} action={pick} />
  if (!block) return <Card title={t(`next.today.day.plain.${shown}`)} action={pick}><div className="cb-ghost" role="status" aria-label={t('next.over.loading')}><i /><i /><i /><i /></div></Card>
  const { total, sessions } = block, { missing, agree, whole } = missingOf(block), plain = t(`next.today.day.plain.${shown}`)
  const guess = isEstimatedCost(total.cost, (block.estimated ?? []).reduce((sum, [, cost]) => sum + cost, 0))
  const apart = Math.abs(missing) <= total.cost * LITTLE || whole ? null
    : missing > 0 ? t('next.breakdown.partial.here', { amount: costText(missing, guess) }) : t('next.today.day.again', { amount: costText(sessions.cost, guess) })
  if (!rows.length && !untimed.length) {
    return total.calls > 0 || total.cost > 0 ? <Card title={plain} hint={apart ?? t('next.breakdown.lost')} action={pick} />
      : <Card title={t(shown === 'today' ? 'next.today.nothing' : 'next.today.yesterday.nothing')} action={pick} />
  }

  const top = block.splits.project.rows[0], elsewhere = elsewhereOf(block)
  const only = block.splits.project.rows.length === 1 && !block.splits.project.others && total.cost - top!.cost < 0.01
  const title = agree && top?.name && top.cost >= total.cost * MOST
    ? t(`next.today.day.${only ? 'only' : 'most'}.${shown}`, { project: top.name, share: percentText(top.cost / total.cost) })
    : plain
  const also = !apart && elsewhere.cost > total.cost * LITTLE && counted('day.also', elsewhere.count, { project: elsewhere.name ?? '', amount: costText(elsewhere.cost, guess) })

  return (
    <Card title={title} hint={t(starts ? 'next.today.day.starts' : 'next.today.day.hint')} action={pick}>
      <div className="cb-today-day">
        <div ref={axis} className="cb-today-hours" aria-hidden="true">
          {hours.map((hour, i) => i % every === 0 && <span key={hour} style={{ '--x': share(X(hour) / width) }}>{clockText(new Date(hour))}</span>)}
        </div>
        <div className="cb-today-lines" aria-hidden="true">
          {hours.map((hour, i) => i % every === 0 && <i key={hour} style={{ '--x': share(X(hour) / width) }} />)}
          {now !== undefined && <i className="now" style={{ '--x': share(X(now) / width) }} />}
        </div>
        <div ref={marks} role="group" aria-label={title} onKeyDown={event => walkMarks(event)}>
          {drawn.map(row => {
            const spots = row.sessions.map(session => {
              const at = Math.min(X(session.at[0]!), width - LEAST)
              return { from: at, to: Math.max(at + LEAST, X(session.at.at(-1)!)) }
            })
            const lanes = lanesOf(spots, GAP), count = Math.max(...lanes) + 1, tall = tallOf(count)
            const sides: Array<'inside' | 'after' | 'before' | undefined> = []
            return (
              <div key={row.project ?? ''} className="cb-today-project">
                <div><b className={row.project ? 'cb-cut' : undefined}>{row.project ?? t('next.over.unknown')}</b><small>{row.cost > 0 ? `${isEstimatedCost(row.cost, row.estimated) ? '~' : ''}${formatMoney(row.cost)}` : ''}</small></div>
                <div style={{ '--lanes': count, '--tall': `${tall}px` }}>
                  {row.sessions.map((session, i) => {
                    const spot = spots[i]!, wide = spot.to - spot.from, kind = kindOf(session)
                    const next = spots.findIndex((_, other) => other > i && lanes[other] === lanes[i])
                    const until = now !== undefined && spot.to <= X(now) ? X(now) : width
                    const room = Math.min(until, next < 0 ? width : spots[next]!.from) - spot.to - 2 * GAP
                    const name = nameOf(session, toolName)
                    const begun = clockText(new Date(session.at[0]!)), ended = clockText(new Date(session.at.at(-1)!))
                    const pauses = session.at.length / 2 - 1
                    const commits = kind === 'committed' && results ? resultOf(results, { project: session.folder, sessionId: session.id })?.commitCount ?? 0 : 0
                    const amount = amountOf(session)
                    const note = [
                      begun === ended ? begun : t('next.dates.range', { from: begun, to: ended }), pauses > 0 && counted('day.pauses', pauses), session.model, session.prompts > 0 && formatCount(session.prompts, 'prompt'),
                      textOf(kind), commits > 0 && `${t('next.over.figures.commits')}: ${commits}`,
                    ].filter(Boolean).join(', ')
                    // The longest stretch holds the name, or the free space behind the block does.
                    const stretches = Array.from({ length: session.at.length / 2 }, (_, n) => ({ x: (X(session.at[2 * n]!) - spot.from) / wide, w: pauses ? (X(session.at[2 * n + 1]!) - X(session.at[2 * n]!)) / wide : 1 }))
                    const longest = stretches.reduce((a, b) => b.w > a.w ? b : a)
                    const last = spots.findLastIndex((_, other) => other < i && lanes[other] === lanes[i])
                    // Behind the one before it may stand that one's name.
                    const ahead = sides[last] === 'after' ? 0 : spot.from - (last < 0 ? 0 : spots[last]!.to) - 2 * GAP
                    const side = sides[i] = count > 3 ? undefined : longest.w * wide >= NAME && kind !== 'unclear' ? 'inside' : room >= NAME ? 'after' : ahead >= NAME ? 'before' : undefined
                    return (
                      <button
                        key={session.key} type="button" data-mark tabIndex={-1} className={`cb-today-block ${kind}`} aria-label={[row.project, name, amount, note].filter(Boolean).join(', ')} onClick={() => openSession(day, session, onSession)}
                        style={{ '--x': share(spot.from / width), '--w': share(wide / width), '--lane': lanes[i] }} {...tipOn(() => ({ name, amount, note }))}
                      >
                        {stretches.map((stretch, n) => <i key={n} className={kind === 'unclear' ? 'cb-hatch' : undefined} style={{ '--x': share(stretch.x), '--w': share(stretch.w) }} />)}
                        {side && <span className={side === 'inside' ? 'cb-cut' : `cb-cut ${side}`} style={(side === 'inside' ? { '--x': share(longest.x), '--w': share(longest.w) } : { maxWidth: side === 'after' ? room : ahead }) as CSSProperties}>{name}</span>}
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      </div>
      {rows.length > PROJECTS && <button type="button" className="cb-link cb-below" aria-expanded={all} onClick={() => setAll(!all)}>{all ? t('next.pulls.fewer') : t('next.today.day.all', { count: rows.length })}</button>}
      <ul className="cb-legend">
        {KINDS.filter(kind => kinds.has(kind)).map(kind => <li key={kind}><i className={kind === 'unclear' ? 'cb-dot cb-hatch cb-today-kind unclear' : `cb-dot cb-today-kind ${kind}`} />{textOf(kind)}</li>)}
        {now !== undefined && <li className="cb-sub"><i className="cb-today-tick" />{asOfText(now)}</li>}
        {results && (outcome.running || outcome.error) && <li className="cb-sub">{checked()}</li>}
        {results && <li className="cb-sub" role="status">{outcome.running ? t('next.over.result.running') : outcome.error ? t('next.over.result.failed') : checked()}</li>}
        {results && <li><button type="button" className="cb-link" onClick={outcome.running ? outcome.stop : outcome.request}>{t(outcome.running ? 'next.over.result.stop' : 'next.over.result.again')}</button></li>}
      </ul>
      {(untimed.length > 0 || sessions.list.length < sessions.count || apart || also) && (
        <p className="cb-hint cb-below">
          {[untimed.length > 0 && counted('day.untimed', untimed.length, { amount: costText(untimed.reduce((sum, session) => sum + session.cost, 0), untimed.some(session => session.estimated)) }), sessions.list.length < sessions.count && t('next.over.sessions.costliest', { count: sessions.list.length }), apart, also].filter(Boolean).join(' ')}
        </p>
      )}
      {!results && (
        <div className="cb-ask" role="status">
          <p><b>{t('next.over.result.ask')}</b> <span className="cb-sub">{t(outcome.running ? 'next.over.result.running' : outcome.error ? 'next.over.result.failed' : 'next.over.result.why')}</span></p>
          <button type="button" className="cb-button plain" onClick={outcome.running ? outcome.stop : outcome.request}>{t(outcome.running ? 'next.over.result.stop' : outcome.error ? 'next.over.result.again' : 'next.over.result.check')}</button>
        </div>
      )}
    </Card>
  )
}
