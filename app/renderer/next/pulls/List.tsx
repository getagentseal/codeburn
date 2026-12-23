import { useEffect, useRef, useState } from 'react'

import { localeTag, t } from '../../i18n'
import { useWidth } from '../charts/Columns'
import { Segments } from '../frame/Segments'
import { Icon, type IconName } from '../icons'
import type { Ways } from '../overview/open'
import { useKept } from '../place'
import { One } from './One'
import { addsUp, costText, idsOf, isGuess, moneyText, otherWork, splitOf, stateOf, STATES, type Pull, type Pulls, type State } from './rules'
import { roundsText, stateText } from './words'

/** Beside the chosen one there is room for more. */
const FIRST = { beside: 14, alone: 9 }
/** The list and the chosen one side by side need this much. */
const BESIDE = 760
/** A title is never cut, so a longer name stays out of it. */
const NAME = 40
const ICONS: Record<State, IconName> = { merged: 'done', closed: 'closed', open: 'open', unknown: 'unknown' }

export function PullList({ pulls, chosen, onChoose, unpriced, ways }: {
  pulls: Pulls
  chosen: { url: string; from?: 'chart' } | null
  onChoose: (url: string | null) => void
  unpriced: readonly string[]
  ways: Ways
}) {
  const { rows } = pulls
  const box = useRef<HTMLElement>(null)
  const width = useWidth(box), beside = width === 0 || width >= BESIDE
  const first = beside ? FIRST.beside : FIRST.alone
  const [wanted, setWanted] = useKept<State | 'all'>('pulls', 'all')
  const [all, setAll] = useKept('pulls.all', false)

  // A chart can lead to one the list doesn't show.
  const led = chosen?.from === 'chart' ? rows.find(row => row.url === chosen.url) : undefined
  const [met, setMet] = useState(chosen)
  if (met !== chosen) {
    setMet(chosen)
    if (led && wanted !== 'all' && stateOf(led) !== wanted) setWanted('all')
    if (led && rows.indexOf(led) >= first) setAll(true)
  }

  const kinds = STATES.filter(state => rows.some(row => stateOf(row) === state))
  const state = wanted !== 'all' && kinds.includes(wanted) ? wanted : 'all'
  const list = state === 'all' ? rows : rows.filter(row => stateOf(row) === state)
  const one = list.find(row => row.url === chosen?.url) ?? (beside ? list[0]! : undefined)
  const shown = all ? list : list.slice(0, first)
  const idOf = idsOf(rows), known = rows.some(row => (splitOf(row)?.after ?? 0) > 0)

  useEffect(() => {
    const row = chosen && [...box.current!.querySelectorAll<HTMLElement>('[data-pull]')].find(element => element.dataset.pull === chosen.url)
    // One that closes further up takes the chosen one with it.
    if (row && (led || !beside)) row.scrollIntoView?.({ block: led && all ? 'center' : 'nearest' })
    // Beside a long list the details stay in view on their own.
    if (led) (beside ? box.current!.querySelector<HTMLElement>('h3') : row)?.focus({ preventScroll: all })
  }, [chosen])

  if (rows.length === 1) return <section ref={box} className="cb-tile cb-pulls-single"><One pull={rows[0]!} id={idOf(rows[0]!)} head lines={10} unpriced={unpriced} ways={ways} /></section>

  const details = (pull: Pull) => <One key={pull.url} pull={pull} id={idOf(pull)} head={beside} lines={beside && shown.length < 10 ? 6 : 10} unpriced={unpriced} ways={ways} />
  const top = rows[0]!, topId = idOf(top), name = `${topId.repo} ${topId.number}`.trim(), amount = costText(top).text
  // What only a link of the tool ties to it may be work on something else.
  const most = state === 'all' && top.cost > 0 && top.linkEvidence !== 'pr-link-only' && amount !== costText(rows[1]!).text && name.length <= NAME
  return (
    <section ref={box} className={`cb-tile cb-pulls-main${beside ? ' beside' : ''}${all ? ' long' : ''}`}>
      <div>
        <div className="cb-head">
          <h2>{most ? t(otherWork(top) > 0 ? 'next.pulls.list.top.around' : 'next.pulls.list.top', { name, amount }) : t('next.pulls.list.title')}</h2>
          {kinds.length > 1 && (
            <Segments
              look="small" label={t('next.pulls.show')} value={state} onChange={setWanted}
              options={[{ value: 'all' as const, label: t('next.pulls.show.all') }, ...kinds.map(value => ({ value, label: t(`next.pulls.show.${value}`) }))]}
            />
          )}
          <p className="cb-hint">{t(addsUp(pulls) ? 'next.pulls.list.hint' : 'next.pulls.list.hint.old')}</p>
        </div>
        <div className="cb-list cb-pulls-list" style={{ '--cols': `calc(var(--icon) + var(--in)) minmax(0, 1fr)${known ? ' max-content' : ''} max-content` }}>
          <p className="cb-cols"><span>{t('next.pulls.col.name')}</span>{known && <span className="r">{t('next.pulls.col.after')}</span>}<span className="r">{t('next.over.cost')}</span></p>
          {shown.map(pull => {
            const id = idOf(pull), cost = costText(pull), on = pull === one
            return [
              <button
                key={pull.url} type="button" className="cb-row" data-pull={pull.url} onClick={() => onChoose(on && !beside ? null : pull.url)}
                {...(beside ? { 'aria-pressed': on } : { 'aria-expanded': on })}
              >
                <Icon name={ICONS[stateOf(pull)]} />
                <span>
                  {pull.title ? <b className="cb-cut">{pull.title}</b> : <span className="cb-pulls-name"><b className="cb-cut">{id.repo}</b><b>{id.number}</b></span>}
                  <small>{pull.title && <span className="cb-pulls-id">{`${id.repo} ${id.number}`.trim()}</span>}{[stateText(pull), roundsText(pull)].filter(Boolean).join(', ')}</small>
                </span>
                {known && <After pull={pull} />}
                {cost.words ? <span className="r cb-sub">{cost.text}</span> : <b className="r">{cost.text}</b>}
              </button>,
              on && !beside && <div key="in" className="cb-pulls-in">{details(pull)}</div>,
            ]
          })}
        </div>
        {list.length > first && <p className="cb-further"><button type="button" className="cb-link" onClick={() => { setAll(!all); if (all && one && list.indexOf(one) >= first) onChoose(null) }}>{all ? t('next.pulls.fewer') : t('next.pulls.all', { count: list.length.toLocaleString(localeTag()) })}</button></p>}
      </div>
      {beside && one && details(one)}
    </section>
  )
}

/** What came after the first review. That no review was seen is not the same as nothing after it. */
function After({ pull }: { pull: Pull }) {
  const split = splitOf(pull), cost = costText(pull)
  if (cost.words) return <span className="r cb-sub">{cost.text}</span>
  if (split?.reviewed && split.after > 0) return <span className="r">{moneyText(split.after, isGuess(pull))}</span>
  return <span className="r cb-sub">{t(!split || (split.reviewed && pull.approx) ? 'next.pulls.after.unknown' : split.reviewed ? 'next.pulls.after.nothing' : 'next.pulls.after.unseen')}</span>
}
