import { ProviderLogo } from '../../components/ProviderLogo'
import { localeTag, t } from '../../i18n'
import { estimatedPortion, formatCount, isEstimatedCost } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { localDateKey } from '../../lib/period'
import type { MenubarPayload } from '../../lib/types'
import type { Check } from '../check'
import { limitName } from '../names'
import { Card, Ghost } from '../overview/Card'
import type { Ways } from '../overview/open'
import type { PlanLook } from '../overview/plans'
import { lookText, plansTitle, REASONS } from '../overview/side'
import { comparedOf, shippedOf, trendOf } from '../overview/story'
import { useKept } from '../place'
import { idsOf, timeText, type Pull } from '../pulls/rules'
import { stateText } from '../pulls/words'
import { outcomeOf, resultsOf } from '../sessions/rows'
import { ahead, asOfText, clockText, costText, helpersText, longDay, momentText, pastText, percentText } from '../text'
import { openSession, type OnSession } from './DayCard'
import { dearOf, decidingOf, missingOf, roomsOf, waitingOf, workedOf, type liveOf, type Worked } from './rules'
import { amountOf, counted, nameOf } from './words'

// --- what runs now ---

const LIVE = 5
const TOOLS: Record<string, string> = { claude: 'Claude Code', kimicode: 'Kimi Code' }

export function LiveCard({ block, sessions, minutes, then, provider, today, toolName, onSession }: {
  block: MenubarPayload['liveSessions']
  sessions: ReturnType<typeof liveOf>
  minutes: number
  /** The time of numbers too old to say what runs now. */
  then: string | null
  provider: string
  today: string
  toolName: (id: string) => string
  onSession: OnSession
}) {
  const [all, setAll] = useKept('live.all', false)
  if (!block) return <Card title={t('next.today.live.unknown')} />
  const { tools } = block
  if (tools && provider !== 'all' && !tools.includes(provider)) return <Card title={t('next.today.live.unseen', { tool: toolName(provider) })} />
  // Chinese puts no space between its "and" and a Latin name.
  const names = new Intl.ListFormat(localeTag()).format(tools?.map(tool => TOOLS[tool] ?? toolName(tool)) ?? []).replace(/\b和\b/, ' 和 ')
  const hint = tools ? t('next.today.live.tools', { names }) : t('next.today.live.some')
  const title = then === null
    ? sessions.length ? counted('live.title', sessions.length, { minutes }) : t('next.today.live.none', { minutes })
    : sessions.length ? counted('live.then', sessions.length, { time: then }) : t('next.today.live.then.none', { time: then })
  return (
    <Card title={title} hint={hint}>
      {sessions.length > 0 && (
        <div className="cb-list fold" style={{ '--cols': 'max-content minmax(0, 1fr) minmax(90px, 24%) max-content', '--fold': 'max-content minmax(0, 1fr) max-content', '--pic': '2 / -1' }}>
          {sessions.slice(0, all ? undefined : LIVE).map(session => {
            const { live, worked } = session
            const dear = then === null ? dearOf(session, today) : null, old = localDateKey(new Date(live.startedAt)) !== today
            // A copied or synced file is younger than what is in it.
            const began = Math.min(Date.parse(live.startedAt), worked?.at[0] ?? Infinity)
            const full = live.contextTokens !== null && live.contextWindow ? Math.min(1, live.contextTokens / live.contextWindow) : null
            const project = worked?.project ?? live.project
            const inside = (
              <>
                <span className="cb-mark"><ProviderLogo provider={live.provider} /></span>
                <span className="cb-today-name">
                  <b className="cb-cut">{nameOf(worked ?? { id: live.id, tool: live.provider, project }, toolName)}</b>
                  <small className="cb-cut">{[worked?.title && project, old && t('next.today.live.began', { when: pastText(began, Date.now()) }), t('next.today.live.last', { time: clockText(new Date(live.lastActivityAt)) })].filter(Boolean).join(', ')}</small>
                </span>
                <span className="pic">{full !== null && <><span className="cb-meter"><i style={{ '--v': `${full * 100}%` }} /></span><small>{t('next.today.live.context', { share: percentText(full) })}</small></>}</span>
                <span className="r">{worked && <b>{amountOf(worked)}</b>}<small>{old ? worked && worked.cost > 0 && t('next.today.live.part') : t('next.today.live.since', { time: clockText(new Date(began)) })}</small></span>
                {dear && <small className="cb-today-dear">{t('next.today.live.dear', { then: costText(dear[0], !!worked?.estimated), now: costText(dear[1], !!worked?.estimated) })}</small>}
              </>
            )
            return worked
              ? <button key={live.id} type="button" className="cb-row" onClick={() => openSession(today, worked, onSession)}>{inside}</button>
              : <div key={live.id} className="cb-row">{inside}</div>
          })}
        </div>
      )}
      {sessions.length > LIVE && <button type="button" className="cb-link cb-below" aria-expanded={all} onClick={() => setAll(!all)}>{all ? t('next.pulls.fewer') : t('next.pulls.all', { count: sessions.length })}</button>}
    </Card>
  )
}

// --- which plan has room ---

export function RoomCard({ plans, ways }: { plans: PlanLook[] | 'failed'; ways: Ways }) {
  const now = Date.now()
  const all = <button type="button" className="cb-link" onClick={() => ways.go('plans')}>{t('next.over.seeAll')}</button>
  if (plans === 'failed') return <Card title={t('next.over.plans.failed')} hint={t('next.over.plans.again')} action={all} />
  const { rows, out, alone, best, all: told } = roomsOf(plans), short = rows.some(({ plan }) => (decidingOf(plan)?.rank ?? 3) < 2)
  return (
    <Card title={out ? t(`next.today.room.${alone ? 'out' : 'first'}`, { name: out.name, when: momentText(decidingOf(out)!.at!, now) }) : best && !short ? t(`next.today.room.${told ? 'best' : 'some'}`, { name: best.name }) : plansTitle(plans)} hint={rows.some(({ room }) => room !== null) && t('next.today.room.hint')} action={all}>
      <ul>
        {rows.map(({ plan, room }) => {
          const look = decidingOf(plan)
          return (
            <li key={plan.id} className="cb-plan">
              <span className="cb-mark"><ProviderLogo provider={plan.id} /></span>
              <div>
                <b className="cb-cut">{plan.name}</b>
                <small className={look && look.rank < 2 ? 'alert' : undefined}>{look ? lookText(look, now, plan) : t(plan.waiting ? 'next.over.plans.waiting' : REASONS[plan.reason ?? 'failed'])}</small>
              </div>
              {look && !look.passed && <div className="cb-r"><b>{room === null ? t('next.plans.used', { share: percentText(look.used) }) : t('next.today.room.spare', { share: percentText(room) })}</b><small>{limitName(look.name)}</small></div>}
            </li>
          )
        })}
      </ul>
    </Card>
  )
}

// --- yesterday ---

const COSTLIEST = 3
const UNDONE = 2

export function YesterdayCard({ day, data, failed, outcome, account, toolName, onSession }: {
  day: string
  /** Null until it is read. */
  data: MenubarPayload | null
  failed: boolean
  outcome: Check
  /** The commits are those of all accounts, so with one chosen nothing is said about them. */
  account: boolean
  toolName: (id: string) => string
  onSession: OnSession
}) {
  if (!data) return failed ? <Card title={t('next.today.yesterday.failed')} hint={t('next.over.plans.again')} /> : <Ghost label={t('next.over.loading')} />
  const { overview: block, current } = data
  const cost = block?.total.cost ?? current.cost, count = block?.total.listedSessions ?? block?.total.sessions ?? current.sessions, helpers = block?.total.listedSessions === undefined ? 0 : block.sessions.helpers, calls = block?.total.calls ?? current.calls
  if (calls === 0 && cost <= 0) return <Card title={t('next.today.yesterday.nothing')} hint={longDay(day)} />

  const compared = block ? comparedOf(block, 'today', { from: day, to: day }) : null, guess = isEstimatedCost(cost, estimatedPortion(current))
  // Without a price there is nothing to hold against the day before.
  const trend = compared && cost > 0 && trendOf(cost, compared.before.cost)
  const than = trend && t(`next.over.figures.cost.${trend.kind}`, { by: trend.kind === 'times' ? Math.round(trend.by) : percentText(trend.by), than: t('next.over.than.dayBefore'), before: costText(compared.before.cost, guess) })
  const worked = block ? workedOf(block) : []
  const results = resultsOf(outcome.report), shipped = outcome.report && shippedOf(outcome.report)
  const became = (session: Worked) => outcomeOf(results, { project: session.folder, sessionId: session.id })
  const top = worked.slice(0, COSTLIEST).filter(session => session.cost > 0)
  const { missing, agree } = block ? missingOf(block) : { missing: 0, agree: true }
  const partOf = ({ cost: own, project }: Worked, first: boolean) => count > 1 && agree
    ? t(`next.today.yesterday.${first && own > missing && ahead(top, amountOf) ? 'costliest' : 'share'}`, { share: percentText(own / Math.max(cost, cost - missing)) }) : project ?? ''
  const line = (session: Worked, share: string) => (
    <li key={session.key}>
      <b>{amountOf(session)}</b>
      <div><button type="button" className="cb-named" onClick={() => openSession(day, session, onSession)}><b className="cb-cut">{nameOf(session, toolName)}</b></button><p className="cb-hint">{[share, became(session) && t(`next.over.result.${became(session)}`)].filter(Boolean).join(', ')}</p></div>
    </li>
  )
  return (
    <Card title={cost > 0 && count === 0 ? t('next.today.yesterday.cost', { amount: costText(cost, guess) }) : cost > 0 ? t('next.today.yesterday.title', { amount: costText(cost, guess), sessions: formatCount(count, 'session') }) : t('next.today.yesterday.plain', { sessions: formatCount(count, 'session') })} hint={<>{than || (cost > 0 && t('next.today.yesterday.prices'))}{helpers > 0 && <><br />{helpersText(helpers)}</>}</>}>
      <ul className="cb-saving">
        {top.map((session, i) => line(session, partOf(session, i === 0)))}
        {worked.filter(session => !top.includes(session) && became(session) === 'reverted').slice(0, UNDONE).map(session => line(session, ''))}
        {shipped && !account && (
          <li>
            <b>{shipped.commits.toLocaleString(localeTag())}</b>
            <div><p>{t('next.over.figures.commits')}</p>{shipped.perCommit !== null && <p>{t('next.over.figures.perCommit', { amount: costText(shipped.perCommit, guess) })}</p>}{outcome.old && <p className="cb-hint">{asOfText(outcome.at)}</p>}</div>
          </li>
        )}
      </ul>
      {!shipped && !account && (
        <p className="cb-today-ask" role="status">
          {t('next.over.figures.commits')}
          <span className="cb-sub">{t(outcome.running ? 'next.over.result.running' : outcome.error ? 'next.over.result.failed' : outcome.report ? 'next.over.result.none' : 'next.sess.result.unchecked')}</span>
          <button type="button" className="cb-link" onClick={outcome.running ? outcome.stop : outcome.request}>{t(outcome.running ? 'next.over.result.stop' : outcome.error || outcome.report ? 'next.over.result.again' : 'next.over.result.check')}</button>
        </p>
      )}
    </Card>
  )
}

// --- what waits ---

const WAITING = 3

export function WaitingCard({ rows, failed, onAll }: { rows: Pull[] | null; failed: boolean; onAll: () => void }) {
  if (!rows) return failed ? <Card title={t('next.today.pulls.failed')} hint={t('next.over.plans.again')} /> : <Ghost label={t('next.pulls.loading')} />
  const ids = idsOf(rows), waiting = waitingOf(rows)
  return (
    <Card title={waiting.length ? counted('pulls', waiting.length) : t('next.today.pulls.none')} hint={t(waiting.length ? 'next.today.pulls.hint' : 'next.today.pulls.where')} action={<button type="button" className="cb-link" onClick={onAll}>{t('next.over.seeAll')}</button>}>
      {waiting.length > 0 && (
        <div className="cb-list" style={{ '--cols': 'minmax(0, 1fr) max-content' }}>
          {waiting.slice(0, WAITING).map(pull => {
            const { repo, number } = ids(pull), id = `${repo} ${number}`.trim(), more = [pull.title && id, pull.state === 'draft' && stateText(pull)].filter(Boolean).join(', '), opened = Date.parse(pull.openedAt ?? '')
            return (
              <button key={pull.url} type="button" className="cb-row" title={t(pull.url.startsWith('https://github.com/') ? 'next.pulls.one.github' : 'next.pulls.one.browser')} onClick={() => void codeburn.openExternal(pull.url)}>
                <span className="cb-today-name"><b className="cb-cut">{pull.title ?? id}</b>{more && <small className="cb-cut">{more}</small>}</span>
                <span className="r cb-sub">{!Number.isNaN(opened) && t('next.today.pulls.age', { time: timeText(Date.now() - opened) })}</span>
              </button>
            )
          })}
        </div>
      )}
    </Card>
  )
}
