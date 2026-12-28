import {useMerged} from '../sync/reports'
import { Fragment, useEffect, useState, type ReactNode } from 'react'

import { CliErrorPanel } from '../../components/CliErrorPanel'
import { usePolled, type Polled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { estimatedPortion, isEstimatedCost } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import { ACT_SLOW_MS } from '../../lib/refreshCadence'
import type { DateRange, MenubarPayload, Period } from '../../lib/types'
import { pullRequestsMemoKey } from '../../sections/PullRequests'
import { useCheck } from '../check'
import { dayOf, shiftDays } from '../frame/dates'
import { Ghost, GhostLines, Page } from '../overview/Card'
import type { Ways } from '../overview/open'
import { Figures } from '../overview/Overview'
import { usePlanLooks } from '../overview/side'
import { comparedOf } from '../overview/story'
import { clockText, longDay } from '../text'
import { LiveCard, RoomCard, WaitingCard, YesterdayCard } from './cards'
import { DayCard, type OnSession } from './DayCard'
import { liveOf, workedOf, type Shown } from './rules'
import './today.css'

const SLOW = { slowMs: ACT_SLOW_MS }

export function TodayPage({ provider, overview, configSource, project, computers, ready, refreshToken, memoKey, toolName, onSession, onPulls, ways, picked, onPicked }: {
  provider: string
  overview: Polled<MenubarPayload>
  configSource: string | null
  /** The page shows one project. */
  project: boolean
  /** The other pages add up several computers, which this one can't. */
  computers: boolean
  ready: boolean
  refreshToken: number
  memoKey: (provider: string, period: Period, range: DateRange | null, configSource: string | null) => string
  toolName: (id: string) => string
  onSession: OnSession
  onPulls: () => void
  ways: Ways
  /** The day somebody chose to look at, and on which day they did. */
  picked: { on: string; shown: Shown } | null
  onPicked: (picked: { on: string; shown: Shown }) => void
}) {
  const { error } = overview
  const data = useMerged(overview.data,'today')
  const today = localDateKey(new Date()), yesterday = shiftDays(today, -1)
  const generated = Date.parse(data?.generated ?? ''), seconds = data?.liveSessions?.windowSeconds ?? 0
  useAgainAt(generated + seconds * 1000, dayOf(shiftDays(today, 1)).getTime())

  // Numbers of an older run can lack the day's sessions, and numbers read before midnight are yesterday's. Both are asked for once more.
  const [asked, setAsked] = useState<Record<string, MenubarPayload>>({})
  const key = overview.dataKey ?? '', idle = !overview.loading && !overview.switching
  const stale = !!data && data.overview?.total.from !== today
  const ask = stale && idle && !error && !asked[key]
  useEffect(() => {
    if (!ask) return
    setAsked(before => ({ ...before, [key]: data! }))
    overview.refresh()
  }, [ask])
  const coming = !data || (stale && !error && (!idle || ask || asked[key] === data))
  const block = coming ? undefined : data.overview
  const day = coming ? today : block?.total.from ?? localDateKey(new Date(data.generated))
  // Those of another day are not today's, however recent they are.
  const unread = day !== today

  // Without the block nobody knows whether there was a day before this one.
  const first = block?.firstDay
  const before = !coming && (block ? !!first && first < today : true)
  const range = { from: yesterday, to: yesterday }
  const pastKey = memoKey(provider, 'today', range, configSource)
  const pastPolled = usePolled<MenubarPayload>(() => codeburn.getOverview('today', provider, range, configSource ?? undefined, undefined, undefined, false, true), [pastKey, refreshToken], { enabled: ready && before, memoKey: pastKey, cadence: SLOW })
  const past = useMerged(pastPolled.dataKey === pastKey ? pastPolled.data : null,'today',range)

  // One pull request can have sessions of several tools and accounts.
  const whole = provider === 'all' && !configSource
  const pullsKey = pullRequestsMemoKey(memoKey('all', '30days', null, null))
  const pullsPolled = usePolled<MenubarPayload>(() => codeburn.getOverview('30days', 'all', undefined, undefined, true, undefined, true, true), [pullsKey, refreshToken], { enabled: ready && !coming && whole && (!before || !!past || !!pastPolled.error), memoKey: pullsKey, cadence: SLOW })
  const recentPulls = useMerged(pullsPolled.dataKey === pullsKey ? pullsPolled.data : null,'30days')
  const pulls = recentPulls ? recentPulls.current.pullRequests?.rows ?? [] : null

  const plans = usePlanLooks(new Set(Object.keys(data?.current.providers ?? {})), refreshToken)
  const outcomes = { today: useCheck('today', provider), yesterday: useCheck('today', provider, range) }

  if (!data && error) return <CliErrorPanel error={error} subject={t('common.subject.usage')} />

  const room = plans === null ? <Ghost label={t('next.over.plans.loading')} /> : plans.length > 0 && <RoomCard plans={plans} ways={ways} />
  const loading = t('next.over.loading')
  if (coming) {
    return (
      <Page>
        <header><GhostLines count={2} /></header>
        <Ghost label={loading} />
        <Columns cards={[<Ghost label={loading} />, room]} />
      </Page>
    )
  }

  const { current } = data
  const cost = block?.total.cost ?? current.cost
  const nothing = !unread && !!block && block.total.calls === 0 && cost <= 0
  const reading = nothing && data.hydration?.complete === false
  const filtered = project || provider !== 'all' || !!configSource
  const worked = block ? workedOf(block) : []
  const minutes = Math.round(seconds / 60), then = Date.now() - generated > seconds * 1000 ? clockText(new Date(generated)) : null
  const live = liveOf(data.liveSessions?.sessions ?? [], worked, { provider, account: configSource, project })
  // Before the first session of the day, the day to look at is yesterday.
  const shown: Shown = unread ? 'yesterday' : !before ? 'today' : (picked?.on === today ? picked.shown : null) ?? (nothing && past?.overview?.total.calls ? 'yesterday' : 'today')
  const pastUsed = !!past && (past.overview?.total.calls ?? past.current.calls) > 0
  const waiting = whole && (pulls === null || pulls.length > 0) && <WaitingCard rows={pulls} failed={!!pullsPolled.error} onAll={onPulls} />

  return (
    <Page guess={isEstimatedCost(cost, estimatedPortion(current))}>
      <header>
        {unread ? <p className="cb-lead">{t('next.today.unread', { day: longDay(day) })}</p> : nothing
          ? <p className="cb-lead">{t(reading ? 'next.over.loading' : !first ? 'next.over.nothing.ever' : filtered ? 'next.over.nothing.filtered' : 'next.today.nothing')}</p>
          : <Figures data={data} block={block} compared={block ? comparedOf(block, 'today', null) : null} cost={cost} when="" combined={undefined} check={configSource ? null : outcomes.today} few />}
        {computers && <p className="cb-hint">{t('next.pulls.here')}</p>}
      </header>
      {((!nothing && !unread) || pastUsed) && (
        <DayCard
          key={shown} shown={shown} day={shown === 'today' ? today : yesterday} onShown={before && !unread ? shown => onPicked({ on: today, shown }) : undefined}
          block={shown === 'today' ? block : past ? past.overview : pastPolled.error ? 'failed' : null} now={shown === 'today' ? generated : undefined}
          running={new Set(shown === 'today' ? live.flatMap(session => session.worked?.key ?? []) : [])} active={then === null ? t('next.today.live.legend', { minutes }) : t('next.today.live.then.legend', { time: then })} outcome={outcomes[shown]} toolName={toolName} onSession={onSession}
        />
      )}
      <Columns cards={[
        !unread && <LiveCard block={data.liveSessions} sessions={live} minutes={minutes} then={then} provider={provider} today={today} toolName={toolName} onSession={onSession} />,
        room,
        before && <YesterdayCard day={yesterday} data={past} failed={!!pastPolled.error} outcome={outcomes.yesterday} account={!!configSource} above={shown === 'yesterday' && pastUsed} toolName={toolName} onSession={onSession} />,
        waiting,
      ]} />
    </Page>
  )
}

const LOOK_MS = 20_000

/** Draws the page again when one of these times has passed: without new numbers nothing else does. A single timer would stand still while the computer sleeps. */
function useAgainAt(...times: number[]) {
  const [, again] = useState(0)
  const next = Math.min(...times.filter(time => time > Date.now()))
  useEffect(() => {
    const timer = setInterval(() => { if (Date.now() >= next) again(count => count + 1) }, LOOK_MS)
    return () => clearInterval(timer)
  }, [next])
}

/** Two columns that fill in turns, so a card that isn't there leaves no hole. */
function Columns({ cards }: { cards: ReactNode[] }) {
  const all = cards.filter(Boolean)
  return <div className="cb-halves">{[0, 1].map(column => <div key={column}>{all.map((card, i) => i % 2 === column && <Fragment key={i}>{card}</Fragment>)}</div>)}</div>
}
