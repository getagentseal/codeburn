import { useRef, useState } from 'react'

import { cliErrorDisplay, CliErrorPanel } from '../../components/CliErrorPanel'
import { usePolled } from '../../hooks/usePolled'
import { localeTag, t } from '../../i18n'
import { toUsd } from '../../lib/format'
import { codeburn } from '../../lib/ipc'
import { motionClass } from '../../lib/motion'
import { localDateKey } from '../../lib/period'
import { mayChange } from '../../lib/platform'
import { readDisabledProviders, writeDisabledProviders } from '../../lib/providers'
import { reportMemoKey } from '../../lib/reportMemoKey'
import { trackEvent } from '../../lib/track'
import type { ActionResult, Period, PlanProvider, ProviderName, QuotaProvider, StatusJson } from '../../lib/types'
import { planSummaries, useStableQuota } from '../../sections/Plans'
import { FigureList, type Figure } from '../Figures'
import { Bar } from '../frame/Bar'
import { limitName } from '../names'
import { Card, Ghost, Page } from '../overview/Card'
import { planLooks, type PlanLook } from '../overview/plans'
import { useLimitHistory } from '../overview/side'
import { useChange } from '../settings/parts'
import { momentText, monthName, pastText, percentText } from '../text'
import { Connections } from './Connections'
import { Detail } from './Detail'
import { BudgetsCard, WorthCard } from './Money'
import './plans.css'
import { priceKey, readPrices, writePrices } from './prices'
import { drawnOf, limitsOf, restOf, shortOf, worthOf, type Short, type Worth } from './rules'
import { Timeline } from './Timeline'
import { inRow, sentences, shownText } from './words'
import { Again, Stale } from '../notices/Trouble'
import { useKept } from '../place'

const HOUR = 3_600_000

export type PlansProps = { period: Period; refreshToken?: number; userRefreshToken?: number; onConfigMutated?: () => void; ready?: boolean }

export function PlansPage({ period, refreshToken = 0, userRefreshToken = 0, onConfigMutated, ready = true }: PlansProps) {
  const [disabled, setDisabled] = useState(readDisabledProviders)
  const [typed, setTyped] = useState(readPrices)
  const [chosen, setChosen] = useKept<string | undefined>('plan', undefined)
  // A login is read again only when somebody asks for it: that can bring up a question of the system.
  const [asked, setAsked] = useState(0)
  const lastAsked = useRef(`${userRefreshToken}:${asked}`)
  const key = `quota|${[...disabled].sort().join(',')}`
  const polled = usePolled<QuotaProvider[]>(() => {
    const now = `${userRefreshToken}:${asked}`, force = now !== lastAsked.current
    lastAsked.current = now
    return codeburn.getQuota(force, disabled)
  }, [refreshToken, userRefreshToken, asked, key], { memoKey: key })
  const stable = useLast(useStableQuota(polled.data), polled.error, key)
  const read = useLimitHistory(stable, refreshToken), history = useLast(read ?? null, read === null, key) ?? read
  const amounts = usePolled<StatusJson>(() => codeburn.getPlans(period), [period, refreshToken], { enabled: ready, memoKey: reportMemoKey('plans', period) })
  const status = useLast(amounts.data, amounts.error, period), busy = !amounts.data

  const readAgain = () => setAsked(value => value + 1)
  const budget = useChange(), plan = useChange()
  const save = async ({ run }: typeof plan, write: () => Promise<ActionResult>) => {
    const done = await run(t('next.plans.unsaved'), write)
    if (done) { amounts.refresh(); onConfigMutated?.() }
    return done
  }
  const setPlan = (which: typeof plan, id: string, tool: PlanProvider, monthlyUsd?: number) => {
    trackEvent('plan_set', { provider: tool, plan: id })
    return save(which, () => codeburn.setPlan(id, tool, monthlyUsd))
  }
  const onSwitch = (tool: ProviderName, on: boolean) => {
    const next = on ? disabled.filter(other => other !== tool) : [...disabled, tool]
    writeDisabledProviders(next)
    setDisabled(next)
  }
  const onPrice = (row: Worth, amount: number | null) => {
    const next = { ...readPrices() }, name = priceKey(row.id, row.label)
    if (amount === null) delete next[name]
    else next[name] = { amount, currency: status!.currency }
    writePrices(next)
    setTyped(next)
  }

  const now = Date.now()
  const quota = stable?.filter(row => !disabled.includes(row.provider)) ?? null
  const reading = !quota && !polled.error || (!!quota && history === undefined)
  const used = new Set([...Object.keys(status?.month.tools ?? {}), ...(status ? planSummaries(status) : []).map(plan => plan.provider as string)])
  const plans = quota && history !== undefined ? planLooks(quota, used, now, history) : []
  const limits = limitsOf(plans, history ?? null)
  const worth = worthOf(plans, status, typed, now)
  const older = !!status && !status.month.tools
  const limit = limits.find(one => one.key === chosen) ?? limits[0]
  const paid = worth.length > 0 && !!status
  // With only a few rows of work, what the plans did stands beside the budgets, and the limit has the row for itself.
  const few = paid && drawnOf(worth).length < 3, beside = (on: unknown) => on ? 'three' as const : undefined
  const figures = figuresOf(plans, shortOf(plans, limits), worth, status, now)
  const last = Math.max(0, ...plans.map(plan => plan.readAt ?? 0))

  if (!quota && !status && polled.error && amounts.error) return <><Bar title={t('shell.nav.plans')} /><div className="body"><CliErrorPanel error={polled.error} /></div></>
  return (
    <>
      <Bar title={t('shell.nav.plans')} sub={last ? t('next.plans.read', { when: pastText(last, now) }) : undefined} />
      <div className={motionClass('body', 'section-fade')}>
        <Page>
          {figures.length > 0 && <header><FigureList figures={figures} />{amounts.error && status && <Stale error={amounts.error} />}</header>}
          {reading ? <Ghost label={t('next.over.plans.loading')} /> : !quota ? !mayChange() ? <Card title={t('web.plans')} hint={t('web.plans.hint')} /> : <Card title={t('next.over.plans.failed')} hint={t('next.over.plans.again')} action={<Again onAgain={readAgain} />} />
            : plans.length > 0 && <Timeline plans={plans} limits={limits} silent={worth.filter(row => row.added).map(row => row.name)} chosen={limit?.key} onChoose={setChosen} now={now} />}
          {limit && <Detail key={limit.key} limit={limit} kept={history !== null} wide={beside(paid && !few)} now={now} />}
          {paid && <WorthCard rows={worth} wide={beside(few || limit)} older={older} />}
          {!mayChange() ? null : status ? <BudgetsCard status={status} busy={busy} wide={beside(few)} failed={budget.failed} onSet={(tool, amount) => setPlan(budget, 'custom', tool, Number(toUsd(amount).toFixed(4)))} onRemove={tool => void save(budget, () => codeburn.resetPlan(tool))} />
            : amounts.error ? <Card title={t('next.plans.money.failed')} hint={cliErrorDisplay(amounts.error).message} action={<Again onAgain={amounts.refresh} />} /> : <Ghost label={t('next.plans.money.loading')} />}
          {quota && !reading && mayChange() && (
            <Connections
              plans={plans} rest={restOf(plans).filter(tool => !disabled.includes(tool)).flatMap(tool => quota.find(row => row.provider === tool) ?? [])} off={disabled}
              worth={worth} currency={status?.currency ?? null} reading={polled.loading && asked > 0} now={now} busy={busy} failed={plan.failed} onRead={readAgain} onSwitch={onSwitch} onPrice={onPrice} onRemove={tool => void save(plan, () => codeburn.resetPlan(tool))} onAdd={(id, tool) => setPlan(plan, id, tool)}
            />
          )}
        </Page>
      </div>
    </>
  )
}

/** A change on this page empties what was read. It stays until it is read again, so the cards and the keyboard keep their place. */
function useLast<T>(value: T | null, error: unknown, key: string): T | null {
  const last = useRef<{ key: string; value: T }>(null)
  if (value !== null) last.current = { key, value }
  return value ?? (!error && last.current?.key === key ? last.current.value : null)
}

const NAMES = 3
const listText = (names: string[]) => names.length > NAMES ? t('next.plans.names', { names: inRow(names.slice(0, NAMES)), count: names.length - NAMES }) : inRow(names)

/** Whole hours or days, "19 hours". */
function longText(ms: number): string {
  const [n, unit] = ms < HOUR ? [Math.max(1, Math.round(ms / 60_000)), 'minute'] : ms < 48 * HOUR ? [Math.round(ms / HOUR), 'hour'] : [Math.round(ms / 24 / HOUR), 'day']
  return n.toLocaleString(localeTag(), { style: 'unit', unit: unit as string, unitDisplay: 'long' })
}

export function figuresOf(plans: PlanLook[], { counts, short, first, next }: Short, worth: Worth[], status: StatusJson | null, now: number): Figure[] {
  const figures: Figure[] = []
  const { all, unknown } = counts
  const only = plans.length === 1 ? plans[0].looks[0] : undefined
  if (only && !only.passed) figures.push({ name: t('next.plans.figures.used'), value: percentText(only.used), note: `${plans[0].name}, ${only.name}` })
  else if (all) {
    const cant = unknown ? t(unknown === 1 ? 'next.plans.figures.cant.one' : 'next.plans.figures.cant.other', { count: unknown }) : ''
    figures.push({
      name: t('next.plans.figures.short'), value: short.length ? t('next.plans.figures.of', { count: short.length, all }) : t(unknown === all ? 'next.plans.figures.unknown' : 'next.plans.figures.none'),
      note: sentences([short.length > 0 && listText(short.map(plan => plan.name)), cant || (!short.length && t('next.plans.figures.pace'))]),
    })
  }
  if (first) {
    const { look, plan } = first, name = `${plan.name}, ${limitName(look.name)}`
    figures.push(look.rank === 1
      ? { name: t('next.plans.figures.first'), value: momentText(look.at!, now), note: t('next.plans.figures.before', { name, time: longText(look.resets! - look.at!) }) }
      : { name: t(look.at === null ? 'next.over.plans.usedUp' : 'next.plans.figures.until'), value: look.at === null ? percentText(1) : momentText(look.at, now), note: name })
  }
  if (all) figures.push(next ? { name: t('next.plans.figures.next'), value: momentText(next.look.resets!, now), note: `${next.plan.name}, ${limitName(next.look.name)}` } : { name: t('next.plans.figures.next'), value: t('next.over.unknown'), note: t('next.plans.figures.noReset') })
  if (!status || !worth.length) return figures

  const paid = worth.filter(row => row.missing !== 'joined'), known = paid.filter(row => row.price), listed = known.filter(row => row.price!.from).length, bare = paid.length - known.length
  figures.push({
    name: t('next.plans.figures.pay'), value: known.length ? shownText(known.reduce((sum, row) => sum + row.price!.amount, 0)) : t('next.plans.price.none'),
    note: sentences([
      known.length ? t(known.length === 1 ? 'next.plans.figures.pay.one' : 'next.plans.figures.pay.other', { count: known.length }) : t('next.plans.figures.pay.none'),
      listed ? listed === known.length ? t('next.plans.figures.pay.list') : t('next.plans.figures.pay.some', { count: listed }) : undefined,
      bare && known.length ? t('next.plans.figures.pay.bare', { count: bare }) : undefined,
    ]),
  })
  const did = paid.filter((row, i) => row.work && paid.findIndex(other => other.id === row.id) === i)
  if (did.length && (status.month.tools || paid.every(row => row.work))) {
    const month = localDateKey(new Date(now)).slice(0, 8) + '01'
    figures.push({
      name: t('next.plans.legend.work'), value: `${did.some(row => row.work!.estimated) ? '~' : ''}${shownText(did.reduce((sum, row) => sum + row.work!.cost, 0))}`,
      note: did.every(row => row.work!.since === month) ? t('next.plans.figures.month', { month: monthName(month) }) : t('next.plans.figures.renewed'),
    })
  }
  return figures
}
