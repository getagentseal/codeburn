import { localeTag, t } from '../../i18n'
import { formatCompact, formatCount, formatMoney } from '../../lib/format'
import { trackEvent } from '../../lib/track'
import type { OptimizeJsonReport } from '../../lib/types'
import { en } from '../../i18n/catalog'
import { useBeside } from '../Beside'
import { Copy } from '../Copy'
import { More, useCut } from '../More'
import { Card } from '../overview/Card'
import { useKept } from '../place'
import { Row } from '../settings/parts'
import { percentText, shortDay } from '../text'
import { dayKey, projectOf } from '../sessions/rows'
import { fineMoney, single } from '../sessions/why'
import type { SessionWays } from './Optimize'
import { type Finding, foundIn, groupsOf, sized, smallOf, stepText } from './story'

const SHOWN = 6

/** A finding this version of the app has no words for keeps those of the command line tool. */
const inWords = (kind: 'name' | 'why') => (id: string | null | undefined, other: string) => `next.optimize.${kind}.${id}` in en ? t(`next.optimize.${kind}.${id}`) : other
export const findingName = inWords('name'), findingWhy = inWords('why')
export const guess = (amount: number) => amount < 0.005 ? fineMoney(amount) : `~${formatMoney(amount)}`
/** Without a price there are only tokens to save. */
const sizeText = (finding: Finding) => finding.estimatedSavingsUSD > 0 ? guess(finding.estimatedSavingsUSD) : finding.tokensSaved > 0 ? t('next.optimize.tokens', { tokens: formatCompact(finding.tokensSaved) }) : ''

export function Findings({ report, sessions }: { report: OptimizeJsonReport; sessions: SessionWays }) {
  const { findings, summary } = report
  const [chosen, setChosen] = useKept<string | null>('finding', null)
  const [all, setAll] = useKept('findings.all', false)
  const small = smallOf(findings), whole = all || small.some(one => one.id === chosen), groups = groupsOf(whole ? findings : findings.filter(one => !small.includes(one)))
  const [box, beside] = useBeside(chosen ?? undefined)
  const finding = findings.find(one => one.id === chosen) ?? (beside ? groups[0]?.findings[0] : undefined)
  if (!findings.length) return <Card title={t('next.optimize.finds.none')} hint={t('next.optimize.finds.none.hint', { sessions: formatCount(summary.sessions, 'session') })} />
  return (
    <section ref={box} className={beside ? 'cb-tile cb-beside cb-optimize-finds' : 'cb-tile'}>
      <div>
        <div className="cb-head"><div><h2>{t(single(findings.length) ? 'next.optimize.finds.one' : 'next.optimize.finds.other', { count: findings.length.toLocaleString(localeTag()) })}</h2>{findings.length > 1 && <p className="cb-hint">{t('next.optimize.finds.hint')}</p>}</div></div>
        <div className="cb-list" style={{ '--cols': 'minmax(0, 1fr) max-content' }}>
          {groups.map(group => (
            <div key={group.id} className="cb-optimize-group" role="group" aria-label={t(`next.optimize.class.${group.id}`)}>
              <p className="cb-cols"><span>{t(`next.optimize.class.${group.id}`)}</span></p>
              {group.findings.map(one => {
                const weight = weightText(one, summary.periodCostUSD), on = one === finding
                return [
                  <button key={one.id} type="button" className="cb-row" {...{ [beside ? 'aria-pressed' : 'aria-expanded']: on }} onClick={() => setChosen(on && !beside ? null : one.id)}>
                    <span><b>{findingName(one.id, one.title)}</b>{weight && <small>{weight}</small>}</span>
                    <b className="r">{sizeText(one)}</b>
                  </button>,
                  on && !beside && <div key="in" className="cb-in"><Detail finding={one} sessions={sessions} /></div>,
                ]
              })}
            </div>
          ))}
        </div>
        {small.length > 0 && <More count={findings.length} all={whole} onAll={next => { setAll(next); if (small.some(one => one.id === chosen)) setChosen(null) }} />}
      </div>
      {beside && finding && <Detail key={finding.id} finding={finding} sessions={sessions} head />}
    </section>
  )
}

function weightText(finding: Finding, cost: number): string {
  const better = finding.trend === 'improving' ? '.better' : ''
  if (!sized(finding)) return t(`next.optimize.unsized${better}`)
  const share = cost > 0 ? finding.estimatedSavingsUSD / cost : 0
  // Under one percent the amount alone says enough.
  if (share < 0.01) return better && t('next.optimize.better')
  return t(`next.optimize.weight${better}`, { share: percentText(share) })
}

function Detail({ finding, sessions, head }: { finding: Finding; sessions: SessionWays; /** Not needed right under its row. */ head?: boolean }) {
  const { fix } = finding
  const found = foundIn(finding, sessions.listed), [shown, more] = useCut(`finding.${finding.id}.all`, found, SHOWN)
  const why = findingWhy(finding.id, '')
  const sent = (finding.sessions ?? []).length, unsent = (finding.sessionCount ?? 0) - sent
  const rest = finding.estimatedSavingsUSD - found.reduce((sum, one) => sum + one.saves, 0)
  const step = fix.type === 'paste' ? fix.destination ?? 'manual' : fix.type
  const report = <p className="cb-hint" lang="en">{finding.explanation}</p>
  return (
    <section className="cb-one cb-optimize-detail" aria-label={findingName(finding.id, finding.title)}>
      {head && <h3 className="cb-h">{findingName(finding.id, finding.title)}</h3>}
      {why && <p className="cb-hint">{why}</p>}
      {sized(finding) && <>
        <p className="cb-amount"><b>{sizeText(finding)}</b> <span className="cb-sub">{finding.estimatedSavingsUSD > 0 && finding.tokensSaved > 0 ? t('next.optimize.could.tokens', { tokens: formatCompact(finding.tokensSaved) }) : t('next.optimize.could')}</span></p>
        <p className="cb-hint">{t(`next.optimize.basis.${finding.basis}`)}</p>
      </>}
      {!found.length && report}
      <div className="cb-optimize-step">
        <p><b>{t(`next.optimize.step.${step}`)}</b></p>
        {fix.type === 'file-content' && <p><code>{fix.path}</code></p>}
        {step !== 'claude-md' && step !== 'session-opener' && <p className="cb-hint" lang="en">{fix.label.replace(/:$/, '')}</p>}
        <div className="cb-code">
          <pre lang="en">{stepText(finding)}</pre>
          <Copy look="button" label={t('next.sess.copy.short')} text={() => stepText(finding)} onCopied={() => trackEvent('optimize_apply', { kind: finding.id, fixType: fix.type })} />
        </div>
        {(step === 'command' || step === 'file-content' || step === 'claude-md' || step === 'shell-config') && <p className="cb-hint">{t(step === 'command' ? 'next.optimize.step.safe.command' : 'next.optimize.step.safe.file')}</p>}
        {finding.class === 'fix' && <p className="cb-hint">{t('next.optimize.step.apply')}</p>}
      </div>
      {found.length > 0 && <>
        <div className="cb-list" style={{ '--cols': 'minmax(0, 1fr) max-content' }}>
          <p className="cb-cols"><span>{t('next.optimize.where')}</span><span className="r">{t('next.optimize.where.could')}</span></p>
          {sessions.reading ? <div className="cb-ghost" role="status" aria-label={t('next.over.loading')}><i /><i /></div> : shown.map(({ key, project, sessionId, row, saves }) => {
            const day = row && dayKey(row.startedAt), Row = row ? 'button' : 'div'
            return (
              <Row key={key} className="cb-row" {...(row ? { type: 'button' as const, onClick: () => sessions.open(row) } : {})}>
                <span><b className="cb-cut">{row ? sessions.nameOf(row) : sessions.unnamed}</b><small className="cb-cut">{row ? [projectOf(row), day && shortDay(day)].filter(Boolean).join(', ') : `${project}/${sessionId}`}</small></span>
                <b className="r">{saves > 0 ? guess(saves) : ''}</b>
              </Row>
            )
          })}
        </div>
        {more}
        {unsent > 0 && shown.length === found.length && <p className="cb-hint cb-below">{t(single(unsent) ? 'next.optimize.where.rest.one' : 'next.optimize.where.rest.other', { count: unsent.toLocaleString(localeTag()), amount: guess(rest) })}</p>}
        <details className="cb-more"><summary>{t('next.optimize.report')}</summary><p lang="en">{finding.title}</p>{report}</details>
      </>}
    </section>
  )
}
