import { useMemo } from 'react'

import { ProviderLogo } from '../../components/ProviderLogo'
import { useOptimizeSnapshot } from '../../hooks/useOptimizeSnapshot'
import { usePolled } from '../../hooks/usePolled'
import { localeTag, t } from '../../i18n'
import { formatCount, formatMoney, isEstimatedCost } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { readDisabledProviders } from '../../lib/providers'
import { ACT_SLOW_MS } from '../../lib/refreshCadence'
import { reportMemoKey } from '../../lib/reportMemoKey'
import type { ActReportJson, CombinedUsage, DailyHistoryEntry, LimitCourse, OptimizeBlock, Period, QuotaProvider, StatusJson } from '../../lib/types'
import { useStableQuota } from '../../sections/Plans'
import { limitName } from '../names'
import { Again } from '../notices/Trouble'
import { findingName, findingWhy, guess } from '../optimize/Findings'
import { chooseAhead } from '../place'
import { worthTitle } from '../plans/Money'
import { readPrices } from '../plans/prices'
import { wonOf, worthOf } from '../plans/rules'
import { asOfText, costText, momentText, monthName, pastText, percentText, shortDay, useCostText } from '../text'
import { Card, Ghost } from './Card'
import type { Ways } from './open'
import { planCounts, planLooks, type Look, type PlanLook } from './plans'
import { monthCourse } from './story'

// --- plans ---

/** What is kept of the limits. Null where nothing is, undefined until it is read. */
export function useLimitHistory(quota: QuotaProvider[] | null, refreshToken: number): LimitCourse[] | null | undefined {
  const readAt = Math.max(0, ...(quota ?? []).map(plan => plan.readAt ?? 0))
  const kept = !!codeburn.getLimitHistory
  const { data, error } = usePolled(() => codeburn.getLimitHistory!().then(courses => ({ courses })), [refreshToken, readAt], { enabled: kept, memoKey: 'limit-history', cadence: { slowMs: ACT_SLOW_MS } })
  return !kept || (error && !data) ? null : data?.courses
}

/** Null while the limits are read, empty for someone without a plan, or when nobody looks. */
export function usePlanLooks(usedTools: ReadonlySet<string>, refreshToken: number, enabled = true): PlanLook[] | 'failed' | null {
  const disabled = readDisabledProviders()
  const key = `quota|${[...disabled].sort().join(',')}`
  const polled = usePolled<QuotaProvider[]>(() => codeburn.getQuota(false, disabled), [refreshToken, key], { enabled, memoKey: key })
  const quota = useStableQuota(polled.data)
  const history = useLimitHistory(quota, refreshToken)
  if (!enabled) return []
  if (!quota) return polled.error ? 'failed' : null
  return history === undefined ? null : planLooks(quota, usedTools, Date.now(), history)
}

export function plansTitle(plans: PlanLook[]): string {
  const { all, gone, early, unknown } = planCounts(plans)
  if (unknown === all && plans.some(plan => plan.looks[0]?.early)) return t('next.over.plans.tooEarly')
  if (all === 1) return t(gone ? 'next.over.plans.oneGone' : early ? 'next.over.plans.oneEarly' : unknown ? 'next.over.plans.oneUnknown' : 'next.over.plans.oneLasts')
  if (unknown === all) return t('next.over.plans.allUnknown')
  const more = unknown ? t('next.over.plans.unknown', { count: unknown }) : ''
  if (gone && early) return t('next.over.plans.goneAndEarly', { gone, early, all }) + more
  if (gone) return t(gone === 1 ? 'next.over.plans.gone.one' : 'next.over.plans.gone.other', { count: gone, all }) + more
  if (early) return t(early === 1 ? 'next.over.plans.early.one' : 'next.over.plans.early.other', { count: early, all }) + more
  return t('next.over.plans.last') + more
}

export function lookText(look: Look, now: number, plan: Pick<PlanLook, 'old' | 'readAt'>): string {
  if (look.passed) return t('next.over.plans.passed')
  if (plan.old && look.rank) return plan.readAt === undefined ? t('next.over.plans.old') : t('next.over.plans.since', { when: pastText(plan.readAt, now) })
  if (look.at === null) return look.rank === 0 ? t('next.over.plans.usedUp') : t('next.over.plans.noReset')
  return t(look.rank === 0 ? 'next.over.plans.usedUntil' : look.rank === 1 ? 'next.over.plans.runsOut' : 'next.over.plans.resets', { when: momentText(look.at, now) })
}

export const REASONS = { unchecked: 'next.over.plans.unchecked', denied: 'next.over.plans.denied', failed: 'next.over.plans.failed' }
/** So few plans have room for all their limits. */
const ROOMY = 2

export function PlansCard({ plans, ways }: { plans: PlanLook[] | 'failed'; ways: Ways }) {
  const now = Date.now()
  const all = <button type="button" className="cb-link" onClick={() => ways.go('plans')}>{t('next.over.seeAll')}</button>
  if (plans === 'failed') return <Card className="behind fill" title={t('next.over.plans.failed')} hint={t('next.over.plans.again')} action={<Again />} />
  const read = plans.some(plan => plan.looks.length > 0)
  return (
    <Card className="behind fill" title={plansTitle(plans)} hint={read && t('next.over.plans.hint')} action={all}>
      <ul className="cb-scroll">
        {plans.map(plan => {
          const looks = plans.length <= ROOMY ? plan.looks : plan.looks.slice(0, 1)
          const first = looks[0]
          return (
            <li key={plan.id} className="cb-plan">
              <span className="cb-mark"><ProviderLogo provider={plan.id} /></span>
              <div>
                <b className="cb-cut">{plan.name}</b>
                <small className={first?.rank === 1 || first?.rank === 0 ? 'alert' : undefined}>{first ? lookText(first, now, plan) : t(plan.waiting ? 'next.over.plans.waiting' : REASONS[plan.reason ?? 'failed'])}</small>
              </div>
              {first && !first.passed && <b>{percentText(first.used)}</b>}
              {looks.map((look, i) => (
                <div key={`${look.name}${i}`} className="limit">
                  <span className={look.rank === 0 ? 'cb-meter over' : look.rank === 1 ? 'cb-meter alert' : 'cb-meter'} role="img" aria-label={look.passed ? `${limitName(look.name)}, ${t('next.over.plans.passed')}` : t('next.over.plans.meter', { limit: limitName(look.name), used: percentText(look.used) })}>
                    <i className="later" style={{ '--v': `${Math.min(1, look.end) * 100}%` }} /><i style={{ '--v': `${look.used * 100}%` }} />
                  </span>
                  <small className="cb-cut">{i && !look.passed ? `${limitName(look.name)}, ${percentText(look.used)}` : limitName(look.name)}</small>
                </div>
              ))}
            </li>
          )
        })}
      </ul>
    </Card>
  )
}

// --- what could be saved ---

const WAYS = 3
const SHORT = 200

/** As many whole sentences as fit in a few lines. */
function shortened(text: string): string {
  const [first, ...more] = text.split(/(?<=[.!?]) (?=[A-Z])/)
  let kept = first
  for (const next of more) {
    if (kept.length + next.length >= SHORT) break
    kept += ` ${next}`
  }
  return kept
}

const why = ({ id, explanation = '' }: OptimizeBlock['topFindings'][number]) => findingWhy(id, shortened(explanation))

export function SavingsCard({ snapshot, localSavings, refreshToken, enabled, ways }: {
  snapshot: ReturnType<typeof useOptimizeSnapshot>
  /** What models on this computer kept off the bill. */
  localSavings: number
  refreshToken: number
  enabled: boolean
  ways: Ways
}) {
  const act = usePolled<ActReportJson>(() => codeburn.getActReport(), [refreshToken], { enabled, memoKey: 'overview-act', cadence: { slowMs: ACT_SLOW_MS } })
  const saved = act.data?.totals?.realizedCostUSD ?? 0
  const { data, loading, error } = snapshot
  if (!data && (loading || !enabled)) return <Ghost label={t('next.over.save.loading')} />
  const found = data?.optimize
  const top = [...found?.topFindings ?? []].sort((a, b) => b.savingsUSD - a.savingsUSD).slice(0, WAYS)
  const more = found && found.findingCount > top.length
  // What a finding saves is not always known.
  const free = top.length > 0 && top[0]!.savingsUSD < 0.005
  const hint = !found ? '' : [more ? t('next.over.save.some', { shown: top.length, all: found.findingCount }) : top.length && !free ? t('next.over.save.all') : '', asOfText(data?.computedAt)].filter(Boolean).join(', ')
  return (
    <Card
      className="fill" title={!found ? t(error ? 'next.over.save.failed' : 'next.over.save.unknown') : !top.length ? t('next.over.save.none') : free ? t('next.over.save.all') : t('next.over.save.title', { amount: guess(top[0]!.savingsUSD) })} hint={hint}
      action={<button type="button" className="cb-link" onClick={() => { if (top[0]?.id) chooseAhead('finding', top[0].id); ways.go('optimize') }}>{t('next.over.save.how')}</button>}
    >
      {top.length > 0 && (
        <ul className="cb-saving">
          {top.map((finding, i) => (
            <li key={i}><b>{finding.savingsUSD >= 0.005 ? guess(finding.savingsUSD) : ''}</b><div><p>{findingName(finding.id, finding.title)}</p>{why(finding) && <p>{why(finding)}</p>}</div></li>
          ))}
        </ul>
      )}
      {(saved >= 0.005 || localSavings >= 0.005) && (
        <p className="cb-hint cb-foot">{[saved >= 0.005 && t('next.over.save.applied', { amount: formatMoney(saved) }), localSavings >= 0.005 && t('next.over.save.local', { amount: formatMoney(localSavings) })].filter(Boolean).join(' ')}</p>
      )}
    </Card>
  )
}

// --- this month ---

const COURSE_HEIGHT = 104
const COURSE_TOP = 96

export function MonthCard({ daily, read, firstDay, period, refreshToken, enabled, whole, plans }: {
  daily: Array<Pick<DailyHistoryEntry, 'date' | 'cost' | 'calls'> & Partial<DailyHistoryEntry>>
  /** When these days were read. The ones since then are not known yet, and no zero. */
  read: string
  firstDay: string | null
  period: Period
  refreshToken: number
  enabled: boolean
  /** Nothing is filtered, so the work can be held against what the plans cost. */
  whole: boolean
  /** Null while they are read, when they can't be, or when nobody wants to see them here. */
  plans: PlanLook[] | null
}) {
  const course = useMemo(() => monthCourse(daily, firstDay, new Date(read)), [daily, firstDay, read])
  const status = usePolled<StatusJson>(() => codeburn.getPlans(period), [period, refreshToken], { enabled: enabled && whole, memoKey: reportMemoKey('plans', period), cadence: { slowMs: ACT_SLOW_MS } })
  const month = monthName(`${course.month}-01`)
  // What each tool cost this month says how much is estimated, where nothing is filtered.
  const known = whole ? status.data?.month?.tools : undefined
  const money = useCostText(), guess = known && isEstimatedCost(status.data!.month.cost, Object.values(known).reduce((sum, tool) => sum + (tool.excludedFromTotal ? 0 : tool.estimated ?? 0), 0))
  // Models on this computer cost nothing, which is not the same as an unknown price.
  const used = daily.filter(day => day.date.startsWith(course.month) && day.calls > 0), free = used.some(day => (day.savingsUSD ?? 0) > 0)
  const lastMonth = shiftName(course.month)
  const max = Math.max(course.end, course.before?.at(-1) ?? 0, 0.01)
  const x = (day: number) => day / (course.days - 1) * 300
  const y = (sum: number) => COURSE_HEIGHT - sum / max * COURSE_TOP
  const line = (sums: number[]) => sums.slice(0, course.days).map((sum, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(sum).toFixed(1)}`).join('')
  const today = course.now.length - 1
  const gap = course.beforeByNow ? course.soFar / course.beforeByNow - 1 : null
  const last = today === course.days - 1, ahead = !last && course.basis > 0
  const hint = course.soFar < 0.005 ? '' : [
    t('next.over.month.soFar', { amount: money(course.soFar, guess) }),
    gap === null ? '' : Math.abs(gap) < 0.03 ? t('next.over.month.same', { month: lastMonth }) : gap >= 9 ? t('next.over.month.times', { times: Math.round(gap + 1), month: lastMonth }) : t(gap > 0 ? 'next.over.month.more' : 'next.over.month.less', { share: percentText(Math.abs(gap)), month: lastMonth }),
  ].filter(Boolean).join(' ')
  return (
    <Card className="fill" title={course.soFar < 0.005 && !free ? t(used.length > 0 ? 'next.over.month.unpriced' : 'next.over.month.nothing', { month }) : !ahead || course.soFar < 0.005 ? t('next.over.month.done', { amount: money(course.soFar, guess, true), month }) : t('next.over.month.title', { amount: money(course.end, guess, true), month })} hint={hint}>
      {(course.soFar >= 0.005 || course.before) && <>
        <div className="cb-course" role="img" aria-label={hint}>
          <svg viewBox={`0 0 300 ${COURSE_HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
            {course.before && <path d={line(course.before)} style={{ '--c': 'var(--series-4)' }} />}
            <path d={line(course.now)} style={{ '--c': 'var(--accent)' }} />
            {ahead && course.soFar >= 0.005 && <path className="ahead" d={`M${x(today).toFixed(1)} ${y(course.soFar).toFixed(1)}L300 ${y(course.end).toFixed(1)}`} style={{ '--c': 'var(--accent)' }} />}
          </svg>
          <i style={{ '--x': `${x(today) / 3}%`, '--y': `${course.soFar / max * COURSE_TOP / COURSE_HEIGHT * 100}%` }} />
        </div>
        <div className="cb-under" aria-hidden="true"><span>{shortDay(`${course.month}-01`)}</span><span>{shortDay(`${course.month}-${String(course.days).padStart(2, '0')}`)}</span></div>
        <ul className="cb-legend">
          <li><i className="cb-dot" style={{ '--c': 'var(--accent)' }} />{month}</li>
          {course.before && <li><i className="cb-dot" style={{ '--c': 'var(--series-4)' }} />{lastMonth}</li>}
          {ahead && course.soFar >= 0.005 && <li><i className="cb-stroke dashed" />{t('next.over.month.pace', { count: course.basis })}</li>}
          {course.uneven && <li className="cb-sub">{t('next.over.month.uneven')}</li>}
        </ul>
      </>}
      {whole && plans && status.data?.month && <PlanWork plans={plans} status={status.data} />}
    </Card>
  )
}

const shiftName = (month: string) => {
  const [year, number] = month.split('-').map(Number)
  return new Date(year, number - 2, 1).toLocaleDateString(localeTag(), { month: 'long' })
}

function PlanWork({ plans, status }: { plans: PlanLook[]; status: StatusJson }) {
  const rows = worthOf(plans, status, readPrices(), Date.now())
  return wonOf(rows).all.length > 0 && <p className="cb-hint cb-foot">{worthTitle(rows)}</p>
}

// --- all computers ---

export function ComputersCard({ usage }: { usage: CombinedUsage }) {
  const total = usage.combined.cost
  const rows = [...usage.perDevice].sort((a, b) => Number(!!a.error) - Number(!!b.error) || b.cost - a.cost)
  return (
    <Card title={t('next.over.computers.title')} hint={t(usage.chart ? 'next.over.computers.hint' : 'next.over.computers.alone')}>
      <div className="cb-list fold" style={{ '--cols': 'minmax(0, 1.4fr) minmax(60px, 1fr) max-content max-content', '--fold': 'minmax(0, 1fr) max-content', '--pic': '1 / -2' }}>
        {rows.map(device => (
          <div key={device.id} className="cb-row">
            <span className="cb-named"><b className="cb-cut">{device.name}</b>{device.cachedAt && <span className="cb-tag">↺ {new Date(device.cachedAt).toLocaleString()}</span>}{device.local && <span className="cb-tag">{t('next.filter.thisComputer')}</span>}</span>
            {device.error
              ? <span className="cb-sub" style={{ gridColumn: '2 / -1' }}>{t('next.over.computers.away')}</span>
              : <>
                  <span className="cb-meter pic" aria-hidden="true"><i style={{ '--v': `${total > 0 ? device.cost / total * 100 : 0}%` }} /></span>
                  <span className="cb-sub under">{device.cachedAt ? '—' : formatCount(device.listedSessions ?? device.sessions, 'session')}</span>
                  <b className="r">{costText(device.cost, isEstimatedCost(device.cost, device.estimatedCostUSD))}</b>
                </>}
          </div>
        ))}
      </div>
    </Card>
  )
}

