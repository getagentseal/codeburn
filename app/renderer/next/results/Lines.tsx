import { History } from '../sync/History'
import { useRemote } from '../sync/native'
import { useRef, useState, type ReactNode } from 'react'

import { cliErrorDisplay } from '../../components/CliErrorPanel'
import { t } from '../../i18n'
import type { LinesReport } from '../../lib/types'
import { axisWidth, Grid, useWidth } from '../charts/Columns'
import { hideTip, tipOn, useMarks, walkMarks } from '../charts/Tip'
import type { LinesCheck } from '../check'
import { CheckButton } from '../Checked'
import { Card, Ghost } from '../overview/Card'
import { useKept } from '../place'
import { inRow, sentences } from '../plans/words'
import { asOfText, monthMarks, monthName, percentText } from '../text'
import { apart, leftOutOf, mostChanged, noneOf, strataOf, surenessOf, type Layer, type Strata } from './rules'
import { counted, countTicks, whole } from './words'

/** Of the lines that sessions committed, how many main still has. */
export function LinesCard(check: LinesCheck) {
  const reports = useRemote()
  return <History reports={reports} kind="git" local={action => <LocalLines check={check} action={action} />} />
}

function LocalLines({check,action}: {check:LinesCheck;action?:ReactNode}) {
  const { report, at, old, looking, running, error, request, stop } = check
  if (looking && !running && !action) return <Ghost label={t('next.over.loading')} />
  const strata = report && strataOf(report)
  const asks = running
    ? running.share === null ? t('next.results.lines.finding') : t('next.results.lines.reading', { share: percentText(running.share) })
    : error && (error.message.includes('unknown command') ? t('next.over.old.hint') : t('next.optimize.ship.failed', { reason: cliErrorDisplay(error).message }))
  const status = asks && <p className="cb-hint cb-below" role="status">{asks}</p>
  const meter = running?.share != null && <span className="cb-meter" aria-hidden="true"><i style={{ '--v': `${running.share * 100}%` }} /></span>

  if (!report) {
    const button = <button type="button" className="cb-button plain" onClick={running ? stop : request}>{t(running ? 'next.over.result.stop' : error ? 'next.over.result.again' : 'next.results.lines.check')}</button>
    return <Card className="cb-results-ask" title={t('next.results.lines.ask')} hint={t('next.results.lines.why')} action={action ?? button}>{action && button}{status}{meter}</Card>
  }
  const since = <><li className="cb-sub">{asOfText(at)}</li>{old && <li className="cb-sub">{t('next.results.lines.since')}</li>}<li><CheckButton check={check} /></li></>
  if (!strata) {
    const none = noneOf(report)
    return (
      <Card action={action} title={t(`next.results.lines.${none}`)} hint={t('next.results.lines.covers')}>
        <ul className="cb-legend">{since}</ul>
        {status}{meter}
        <Terms report={report} />
      </Card>
    )
  }
  const one = strata.layers.length === 1 ? strata.layers[0]! : null, most = one ? null : mostChanged(strata, Date.now()), name = t('next.results.lines.title')
  return (
    <Card action={action}
      title={one ? t('next.results.lines.one', { month: monthName(one.month) }) : most ? t('next.results.lines.most', { month: monthName(most.month), share: percentText(most.left / most.added) }) : name}
      hint={one ? t('next.results.lines.one.hint') : sentences([!!most && name, t('next.results.lines.hint')])}
    >
      {one ? <Bar layer={one}>{since}</Bar> : <><Layers strata={strata} label={name} /><ul className="cb-legend">{since}</ul></>}
      {status}{meter}
      <Terms report={report} />
    </Card>
  )
}

const HEIGHT = 260, GAP = 19
const shade = (i: number, count: number) => `color-mix(in oklab, var(--accent) ${100 - (count > 1 ? i / (count - 1) : 0) * 72}%, var(--tile))`

function Layers({ strata, label }: { strata: Strata; label: string }) {
  const { layers, at, from, days } = strata
  const names = useRef<HTMLUListElement>(null), axis = useRef<HTMLDivElement>(null)
  const [on, setOn] = useState<number | null>(null)
  useMarks(names)
  const ticks = countTicks(strata.top), top = ticks.at(-1)!.at || 1, up = (count: number) => count / top * HEIGHT
  const edge = (layer: Layer, side: 'low' | 'high') => layer[side].map((count, i) => `${(at[layer.from + i]! * 1000).toFixed(1)},${(HEIGHT - up(count)).toFixed(1)}`)
  const places = apart(layers.map(({ low, high }) => (up(low.at(-1)!) + up(high.at(-1)!)) / 2), GAP, HEIGHT)
  const tips = layers.map((layer, i) => tipOn(() => ({
    name: monthName(layer.month), amount: percentText(layer.left / layer.added),
    lines: [{ name: t('next.results.lines.left'), amount: whole(layer.left), color: shade(i, layers.length) }, { name: t('next.results.lines.gone'), amount: whole(layer.added - layer.left), color: 'var(--series-rest)' }],
    note: counted('lines.of', layer.commits, { lines: whole(layer.added) }),
  })))
  // The tip of a layer stands beside its name: the layer itself goes on to the edge of the window.
  const show = (i: number) => { setOn(i); tips[i]!.onPointerEnter({ currentTarget: names.current!.children[i]! }) }
  const hide = () => { setOn(null); hideTip() }
  return (
    <div className={layers.some(({ left, added }) => left > 0 && left / added < 0.01) ? 'cb-results-strata words' : 'cb-results-strata'} style={{ '--h': `${HEIGHT}px` }}>
      <div className="cb-chart" style={{ '--axis': `${axisWidth(ticks)}px` }}>
        <Grid ticks={ticks} />
        <div className="cb-plane">
          <svg viewBox={`0 0 1000 ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
            {layers.map((layer, i) => <path key={layer.month} className={on !== null && on !== i ? 'dim' : undefined} d={`M${edge(layer, 'high').join(' ')} ${edge(layer, 'low').reverse().join(' ')}Z`} style={{ '--c': shade(i, layers.length) }} onPointerEnter={() => show(i)} onPointerLeave={hide} />)}
          </svg>
        </div>
        <div ref={axis} className="cb-days" aria-hidden="true">{monthMarks(from, days, Math.max(2, useWidth(axis) / 44)).map(mark => <span key={mark.at} className="start" style={{ '--x': `${mark.at * 100}%` }}>{mark.text}</span>)}</div>
      </div>
      <ul ref={names} role="group" aria-label={label} onKeyDown={event => walkMarks(event)}>
        {layers.map((layer, i) => {
          const share = percentText(layer.left / layer.added)
          return (
            <li
              key={layer.month} data-mark role="img" tabIndex={i ? -1 : 0} style={{ '--y': `${places[i]}px` }}
              aria-label={`${monthName(layer.month)}, ${share}, ${t('next.results.lines.there', { left: whole(layer.left), all: whole(layer.added) })}`}
              {...tips[i]} onPointerEnter={() => show(i)} onPointerLeave={hide} onFocus={event => { setOn(i); tips[i]!.onFocus(event) }} onBlur={hide}
            ><b>{monthName(layer.month, 'short')}</b>{share}</li>
          )
        })}
      </ul>
    </div>
  )
}

/** With one month there is no course yet: what is left, and what is not. */
function Bar({ layer: { added, left }, children }: { layer: Layer; children: ReactNode }) {
  const parts = [{ id: 'left', count: left, color: 'var(--accent)' }, { id: 'gone', count: added - left, color: 'var(--series-rest)' }].filter(({ count }) => count > 0)
  return (
    <>
      <span className="cb-share big" aria-hidden="true">{parts.map(({ id, count, color }) => <i key={id} style={{ '--v': `${count / added * 100}%`, '--c': color }} />)}</span>
      <ul className="cb-legend">{parts.map(({ id, count, color }) => <li key={id}><i className="cb-dot" style={{ '--c': color }} />{t(`next.results.lines.${id}`)}<span className="cb-sub">{whole(count)}, {percentText(count / added)}</span></li>)}{children}</ul>
    </>
  )
}

/** What the numbers are made of, and what is in none of them. */
function Terms({ report }: { report: LinesReport }) {
  const [open, setOpen] = useKept('left', false)
  const { commits, repositories, notOnMain } = report, sure = surenessOf(report), left = leftOutOf(report), some = commits > 0 || notOnMain.added > 0
  return (some || left.length > 0) && (
    <div className="cb-results-made">
      {some && <dl className="cb-terms">
        {commits > 0 && <div><dt>{t('next.results.lines.from')}</dt><dd>{t('next.results.lines.in', { commits: counted('commits', commits), projects: counted('projects', repositories) })}</dd></div>}
        {sure.length > 0 && <div><dt>{t('next.optimize.ship.sure')}</dt><dd>{sentences([inRow(sure.map(({ id, share }) => t(`next.optimize.sure.${id}.share`, { share: percentText(share) }))), sure.some(({ id, share }) => id === 'inferred' && share > 0.5) && t('next.results.lines.unsure')])}</dd></div>}
        {notOnMain.added > 0 && <div><dt>{t('next.results.lines.notMain')}</dt><dd>{t('next.results.lines.apart', { lines: counted('linesIn', notOnMain.added), commits: counted('commits', notOnMain.commits) })}</dd></div>}
      </dl>}
      {left.length > 0 && (
        <details className="cb-more" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
          <summary>{t('next.results.left')}</summary>
          <p className="cb-hint">{t('next.results.left.hint')}</p>
          <ul className="cb-hint">{left.map(({ id, count }) => <li key={id}>{counted(`left.${id}`, count)}</li>)}</ul>
        </details>
      )}
    </div>
  )
}
