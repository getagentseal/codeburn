import type { CSSProperties } from 'react'

import { t } from '../../i18n'
import { formatMoney } from '../../lib/format'
import { findingName, findingWhy, guess } from '../optimize/Findings'
import { Card } from '../overview/Card'
import { OUTCOME_COLORS } from '../overview/cards'
import { hourText, percentText } from '../text'
import { COLORS } from '../today/DayCard'
import '../today/today.css'

// Two cards of the app with made-up numbers, for somebody who has none yet. They always say so.

type Block = { from: number; to: number; kind: 'committed' | 'running' | 'notShipped'; name?: string; after?: boolean }
const FROM = 9, NOW = 17.6, TO = 18
const DAY: Array<{ project: string; cost: number; blocks: Block[] }> = [
  { project: 'website', cost: 24.1, blocks: [{ from: 9.4, to: 11.9, kind: 'committed', name: 'login' }, { from: 13, to: 16.2, kind: 'committed', name: 'checkout' }] },
  { project: 'mobile', cost: 9.8, blocks: [{ from: 10.4, to: 11.2, kind: 'notShipped', name: 'menu', after: true }, { from: 15.1, to: NOW, kind: 'running', name: 'tests' }] },
  { project: 'docs', cost: 3.2, blocks: [{ from: 12.2, to: 12.8, kind: 'committed', name: 'guide', after: true }] },
]
const DAY_COST = DAY.reduce((sum, { cost }) => sum + cost, 0)
const at = (hour: number) => `${(hour - FROM) / (TO - FROM) * 100}%`

const Tag = () => <span className="cb-tag">{t('next.first.example')}</span>

/** A day as the page Today draws it. */
export function DayExample() {
  const title = t('next.today.day.most.today', { project: DAY[0]!.project, share: percentText(DAY[0]!.cost / DAY_COST) })
  const hours = Array.from({ length: (TO - FROM - 1) / 2 + 1 }, (_, i) => FROM + 1 + 2 * i)
  const kinds = [['committed', t('next.over.result.committed')], ['running', t('next.today.live.legend', { minutes: 10 })], ['notShipped', t('next.over.result.notShipped')]] as const
  return (
    <div className="cb-first-example" role="img" aria-label={`${t('next.first.example')}: ${title}`}>
      <Card title={title} action={<Tag />}>
        <div className="cb-today-day">
          <div className="cb-today-hours">{hours.map(hour => <span key={hour} style={{ '--x': at(hour) }}>{hourText(hour)}</span>)}</div>
          <div className="cb-today-lines">{hours.map(hour => <i key={hour} style={{ '--x': at(hour) }} />)}<i className="now" style={{ '--x': at(NOW) }} /></div>
          {DAY.map(({ project, cost, blocks }) => (
            <div key={project} className="cb-today-project">
              <div><b className="cb-cut">{project}</b><small>{formatMoney(cost)}</small></div>
              <div style={{ '--lanes': 1, '--tall': '24px' }}>
                {blocks.map(({ from, to, kind, name, after }) => (
                  <div key={from} className={`cb-today-block ${kind}`} style={{ '--c': COLORS[kind], '--x': at(from), '--w': `${(to - from) / (TO - FROM) * 100}%`, '--lane': 0, '--at': from - FROM } as CSSProperties}>
                    <i style={{ '--x': '0%', '--w': '100%' }} />
                    {name && <span className={after ? 'after' : 'cb-cut'} style={after ? undefined : { '--x': '0%', '--w': '100%' }}>{t(`next.first.example.${name}`)}</span>}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        <ul className="cb-legend">{kinds.map(([kind, text]) => <li key={kind}><i className={`cb-dot ${kind}`} style={{ '--c': COLORS[kind] }} />{text}</li>)}</ul>
      </Card>
    </div>
  )
}

const RESULTS = [['committed', 268.4], ['notShipped', 61.9], ['reverted', 22.6], ['unclear', 25.1]] as const
const RESULTS_COST = RESULTS.reduce((sum, [, cost]) => sum + cost, 0)
const SAVINGS = [['one-hour-cache-unused', 26.4], ['low-worth-sessions', 11.8]] as const

/** What the cost went into, and what would have cost less. */
export function ChangeExample() {
  const title = t('next.over.flow.committed', { share: percentText(RESULTS[0][1] / RESULTS_COST) })
  return (
    <div className="cb-first-example" role="img" aria-label={`${t('next.first.example')}: ${title}`}>
      <Card title={title} action={<Tag />}>
        <span className="cb-share big">{RESULTS.map(([id, cost]) => <i key={id} className={id === 'unclear' ? 'cb-hatch' : undefined} style={{ '--v': `${cost / RESULTS_COST * 100}%`, '--c': OUTCOME_COLORS[id] }} />)}</span>
        <ul className="cb-legend">{RESULTS.map(([id, cost]) => <li key={id}><i className={id === 'unclear' ? 'cb-dot cb-hatch' : 'cb-dot'} style={{ '--c': OUTCOME_COLORS[id] }} />{t(`next.over.result.${id}`)}<span className="cb-sub">{formatMoney(cost)}</span></li>)}</ul>
        <ul className="cb-saving">{SAVINGS.map(([id, cost]) => <li key={id}><b>{guess(cost)}</b><div><p>{findingName(id, '')}</p><p>{findingWhy(id, '')}</p></div></li>)}</ul>
      </Card>
    </div>
  )
}
