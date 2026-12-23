import { Fragment, useRef } from 'react'

import { ProviderLogo } from '../../components/ProviderLogo'
import { t } from '../../i18n'
import { localDateKey } from '../../lib/period'
import { tipOn, useMarks, walkMarks } from '../charts/Tip'
import { useWidth } from '../charts/Columns'
import { Segments } from '../frame/Segments'
import { limitName } from '../names'
import { Card } from '../overview/Card'
import type { PlanLook } from '../overview/plans'
import { lookText, plansTitle, REASONS } from '../overview/side'
import { useKept } from '../place'
import { clockText, dayTick, momentText, pastText, percentText } from '../text'
import { keyed, laneOf, marksOf, type Limit } from './rules'
import { inRow, roomOf, sentences } from './words'

const HOUR = 3_600_000
const SPANS = { day: 24 * HOUR, week: 7 * 24 * HOUR }
/** A plan shows this many limits and offers the others. */
const LIMITS = 4

/** The second line beside a limit: what is not in the first. */
function moreText({ look, plan }: Limit, now: number): string {
  if (look.passed) return ''
  if (look.rank === 1) return t('next.over.plans.resets', { when: momentText(look.resets!, now) })
  if (look.rank === 2) return t('next.plans.lane.lasts', { share: percentText(look.end) })
  if (look.rank === 0) return ''
  if (plan.old) return look.resets ? t('next.over.plans.resets', { when: momentText(look.resets, now) }) : ''
  return look.early ? t('next.plans.lane.early') : look.resets ? t('next.plans.lane.pace') : ''
}

/** Every plan with its limits over the next hours or days. */
export function Timeline({ plans, limits, silent, chosen, onChoose, now }: { plans: PlanLook[]; limits: Limit[]; /** Plans that report no limits. */ silent: string[]; chosen: string | undefined; onChoose: (key: string) => void; now: number }) {
  const [ahead, setAhead] = useKept<keyof typeof SPANS>('ahead', 'week')
  const [open, setOpen] = useKept<string[]>('lanes', [])
  const box = useRef<HTMLDivElement>(null), axis = useRef<HTMLDivElement>(null)
  useMarks(box)
  const span = SPANS[ahead], marks = marksOf(now, span)
  const names = marks.map(({ at, time }) => ({ at, text: ahead === 'day' ? clockText(new Date(time)) : dayTick(localDateKey(new Date(time))) }))
  const width = useWidth(axis)
  const step = width ? Math.max(1, Math.ceil(Math.max(...names.map(({ text }) => roomOf(text))) / (width / names.length))) : 1
  const lines = { backgroundImage: marks.map(() => 'linear-gradient(var(--rule), var(--rule))').join(), backgroundPosition: marks.map(({ at }) => `${at * 100}% 0`).join() }
  const drawn = limits.map(limit => laneOf(limit.look, now, span))
  const legend = [
    drawn.some(lane => lane.good) && { look: <i className="cb-plans-line soft" />, name: t('next.plans.legend.good') },
    drawn.some(lane => lane.gone) && { look: <i className="cb-plans-line gone" />, name: t('next.plans.legend.gone') },
    drawn.some(lane => lane.rest) && { look: <i className="cb-plans-line rest" />, name: t('next.plans.legend.rest') },
    drawn.some(lane => lane.reset !== undefined) && { look: <i className="cb-plans-reset" />, name: t('next.plans.legend.reset') },
  ].filter(entry => !!entry)

  return (
    <Card
      title={plansTitle(plans)} hint={limits.length ? t('next.plans.time.hint') : undefined}
      action={limits.length > 0 && <Segments look="small" label={t('next.plans.time.ahead')} options={[{ value: 'day', label: t('next.plans.time.day') }, { value: 'week', label: t('next.plans.time.week') }]} value={ahead} onChange={setAhead} />}
    >
      <div ref={box} className="cb-list cb-plans-time" role="group" aria-label={t('next.plans.time.label')} onKeyDown={event => walkMarks(event)}>
        {keyed(plans).map(({ key, plan }) => {
          const name = <><span className="cb-mark"><ProviderLogo provider={plan.id} /></span><b className="cb-cut">{plan.name}</b></>
          if (!plan.looks.length) return <div key={key} className="cb-row cb-plans-lane first none"><span className="who">{name}</span><span className="cb-sub">{t(plan.waiting ? 'next.over.plans.waiting' : plan.reason === 'unchecked' ? 'next.plans.lane.unchecked' : plan.row.connection === 'connected' ? 'next.plans.lane.none' : REASONS[plan.reason ?? 'failed'])}</span></div>
          const own = limits.filter(limit => limit.plan === plan), all = open.includes(key) || own.length <= LIMITS
          const shown = all ? own : own.filter((limit, i) => i < LIMITS - 1 || limit.key === chosen)
          return (
            <Fragment key={key}>
              {shown.map(limit => {
                const { look } = limit, lane = laneOf(look, now, span), words = lookText(look, now, plan), more = moreText(limit, now), alert = look.rank < 2
                const used = look.passed ? '' : percentText(look.used)
                return (
                  <button
                    key={limit.key} type="button" data-mark tabIndex={limit.key === chosen ? 0 : -1} aria-pressed={limit.key === chosen} className={limit.first ? 'cb-row cb-plans-lane first' : 'cb-row cb-plans-lane'} onClick={() => onChoose(limit.key)}
                    aria-label={[plan.name, limitName(look.name), used && t('next.plans.used', { share: used }), words, more].filter(Boolean).join(', ')}
                    {...tipOn(() => ({ name: `${plan.name}, ${limitName(look.name)}`, amount: used && t('next.plans.used', { share: used }), note: sentences([words, more, plan.readAt !== undefined && !plan.old && t('next.plans.read', { when: pastText(plan.readAt, now) })]) }))}
                  >
                    <span className="who">{limit.first && name}<small className="cb-cut">{limitName(look.name)}</small></span>
                    <span className="used">{used && <><span className={`cb-meter${look.rank === 0 ? ' over' : ''}`}><i style={{ '--v': `${look.used * 100}%` }} /></span><b className="cb-r">{used}</b></>}</span>
                    <span className="lane" style={lines}>
                      <span className="cb-ahead">
                        {lane.good !== undefined && lane.good > 0 && <i className="good" style={{ '--w': `${lane.good * 100}%` }} />}
                        {lane.rest !== undefined && <i className={lane.open ? 'rest open' : 'rest'} style={{ '--w': `${lane.rest * 100}%` }} />}
                        {lane.gone && <i className="gone" style={{ '--x': `${lane.gone[0] * 100}%`, '--w': `${(lane.gone[1] - lane.gone[0]) * 100}%` }} />}
                        {lane.out !== undefined && <i className="out" style={{ '--x': `${lane.out * 100}%` }} />}
                        {lane.reset !== undefined && <i className="reset" style={{ '--x': `${lane.reset * 100}%` }} />}
                      </span>
                    </span>
                    <span className="says"><span className={alert ? 'cb-alert' : undefined}>{words}</span>{more && <small>{more}</small>}</span>
                  </button>
                )
              })}
              {own.length > LIMITS && <div className="cb-plans-more"><button type="button" className="cb-link" aria-expanded={all} onClick={() => setOpen(before => all ? before.filter(other => other !== key) : [...before, key])}>{all ? t('next.plans.lane.less') : t('next.plans.lane.more', { count: own.length - shown.length })}</button></div>}
            </Fragment>
          )
        })}
        {limits.length > 0 && (
          <div className="cb-plans-axis" aria-hidden="true">
            <div ref={axis} className="cb-days">
              <span className="start" style={{ '--x': 0 }}>{t('next.plans.time.now')}</span>
              {names.map(({ at, text }, i) => i % step === 0 && at * width > roomOf(t('next.plans.time.now')) + roomOf(text) / 2 && (1 - at) * width > 18 && <span key={at} style={{ '--x': `${at * 100}%` }}>{text}</span>)}
            </div>
          </div>
        )}
      </div>
      {legend.length > 0 && <ul className="cb-legend">{legend.map(({ look, name }) => <li key={name}>{look}{name}</li>)}</ul>}
      {silent.length > 0 && <p className="cb-hint cb-foot">{t('next.plans.lane.silent', { names: inRow(silent) })}</p>}
    </Card>
  )
}
