import { localeTag, t } from '../../i18n'
import { formatCompact, formatCount, formatMoney } from '../../lib/format'
import { trackEvent } from '../../lib/track'
import type { OptimizeJsonReport } from '../../lib/types'
import { en } from '../../i18n/catalog'
import { Card } from '../overview/Card'
import { useKept } from '../place'
import { percentText, shortDay } from '../text'
import { dayKey, projectOf } from '../sessions/rows'
import { fineMoney, single } from '../sessions/why'
import { CopyText } from './CopyText'
import type { SessionWays } from './Optimize'
import { type Finding, firstOf, foundIn, groupsOf, sized, stepText } from './story'

const SHOWN = 6

const own = (kind: 'name' | 'why', finding: Finding) => `next.optimize.${kind}.${finding.id}`
/** A finding this version of the app has no words for keeps those of the command line tool. */
export const findingName = (id: string | null, other: string) => `next.optimize.name.${id}` in en ? t(`next.optimize.name.${id}`) : other
export const guess = (amount: number) => amount < 0.005 ? fineMoney(amount) : `~${formatMoney(amount)}`
/** Without a price there are only tokens to save. */
const sizeText = (finding: Finding) => finding.estimatedSavingsUSD > 0 ? guess(finding.estimatedSavingsUSD) : finding.tokensSaved > 0 ? t('next.optimize.tokens', { tokens: formatCompact(finding.tokensSaved) }) : ''

export function Findings({ report, sessions }: { report: OptimizeJsonReport; sessions: SessionWays }) {
  const { findings, summary } = report
  const groups = groupsOf(findings)
  const [chosen, setChosen] = useKept<string | null>('finding', null)
  const finding = findings.find(one => one.id === chosen) ?? groups[0]?.findings[0]
  if (!finding) return <Card className="cb-optimize-alone" title={t('next.optimize.finds.none')} hint={t('next.optimize.finds.none.hint', { sessions: formatCount(summary.sessions, 'session') })} />
  return (
    <Card title={t(single(findings.length) ? 'next.optimize.finds.one' : 'next.optimize.finds.other', { count: findings.length.toLocaleString(localeTag()) })} hint={findings.length > 1 && t('next.optimize.finds.hint')}>
      <div className="cb-optimize-finds">
        <div className="cb-list" style={{ '--cols': 'minmax(0, 1fr) max-content' }}>
          {groups.map(group => (
            <div key={group.id} className="cb-optimize-group" role="group" aria-label={t(`next.optimize.class.${group.id}`)}>
              <p className="cb-cols"><span>{t(`next.optimize.class.${group.id}`)}</span></p>
              {group.findings.map(one => (
                <button key={one.id} type="button" className="cb-row" aria-pressed={one === finding} onClick={() => setChosen(one.id)}>
                  <span><b>{findingName(one.id, one.title)}</b><small>{weightText(one, summary.periodCostUSD)}</small></span>
                  <b className="r">{sizeText(one)}</b>
                </button>
              ))}
            </div>
          ))}
        </div>
        <Detail key={finding.id} finding={finding} sessions={sessions} />
      </div>
    </Card>
  )
}

function weightText(finding: Finding, cost: number): string {
  const better = finding.trend === 'improving' ? '.better' : ''
  if (!sized(finding)) return t(`next.optimize.unsized${better}`)
  const share = cost > 0 ? finding.estimatedSavingsUSD / cost : 0
  if (!share) return better && t('next.optimize.better')
  return share < 0.01 ? t(`next.optimize.little${better}`) : t(`next.optimize.weight${better}`, { share: percentText(share) })
}

function Detail({ finding, sessions }: { finding: Finding; sessions: SessionWays }) {
  const { fix } = finding
  const [all, setAll] = useKept(`finding.${finding.id}.all`, false)
  const found = foundIn(finding, sessions.listed), shown = all ? found : firstOf(found, SHOWN)
  const known = own('why', finding) in en
  const sent = (finding.sessions ?? []).length, unsent = (finding.sessionCount ?? 0) - sent
  const rest = finding.estimatedSavingsUSD - found.reduce((sum, one) => sum + one.saves, 0)
  const step = fix.type === 'paste' ? fix.destination ?? 'manual' : fix.type
  const report = <p className="cb-hint" lang="en">{finding.explanation}</p>
  return (
    <section className="cb-optimize-detail" aria-label={findingName(finding.id, finding.title)}>
      <h3 className="cb-h">{findingName(finding.id, finding.title)}</h3>
      {known && <p className="cb-hint">{t(own('why', finding))}</p>}
      {sized(finding) && <>
        <p className="cb-optimize-amount"><b>{sizeText(finding)}</b> <span className="cb-sub">{finding.estimatedSavingsUSD > 0 && finding.tokensSaved > 0 ? t('next.optimize.could.tokens', { tokens: formatCompact(finding.tokensSaved) }) : t('next.optimize.could')}</span></p>
        <p className="cb-hint">{t(`next.optimize.basis.${finding.basis}`)}</p>
      </>}
      {!found.length && report}
      <div className="cb-optimize-step">
        <p><b>{t(`next.optimize.step.${step}`)}</b></p>
        {fix.type === 'file-content' && <p><code>{fix.path}</code></p>}
        {step !== 'claude-md' && step !== 'session-opener' && <p className="cb-hint" lang="en">{fix.label.replace(/:$/, '')}</p>}
        <div className="cb-code">
          <pre lang="en">{stepText(finding)}</pre>
          <CopyText look="button" label={t('next.sess.copy.short')} text={stepText(finding)} onCopied={() => trackEvent('optimize_apply', { kind: finding.id, fixType: fix.type })} />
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
                <span className="r">{saves > 0 ? guess(saves) : ''}</span>
              </Row>
            )
          })}
        </div>
        {(shown.length < found.length || unsent > 0) && (
          <p className="cb-hint cb-optimize-rest">
            {shown.length < found.length
              ? <button type="button" className="cb-link" onClick={() => setAll(true)}>{t('next.optimize.more', { count: (found.length - shown.length).toLocaleString(localeTag()) })}</button>
              : t(single(unsent) ? 'next.optimize.where.rest.one' : 'next.optimize.where.rest.other', { count: unsent.toLocaleString(localeTag()), amount: guess(rest) })}
          </p>
        )}
        <details className="cb-more"><summary>{t('next.optimize.report')}</summary><p lang="en">{finding.title}</p>{report}</details>
      </>}
    </section>
  )
}
