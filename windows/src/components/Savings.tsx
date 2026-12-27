import { formatTokens } from '../lib/currency'
import { t } from '../lib/i18n'
import { useMoney } from '../lib/money'
import type { MenubarPayload } from '../lib/payload'
import { signals, tokensWorth } from '../lib/savings'
import { CheckRingIcon, Glyph, WarningIcon } from './Icons'
import { FigureRow, FoldRow, LeadFigure, QuietNote, SmallHeading } from './parts'

/// What could have cost less, and what already goes well. Port of
/// mac/.../Views/FindingsSection.swift.
export function Savings({ payload, onAllFindings }: { payload: MenubarPayload; onAllFindings: () => void }) {
  const money = useMoney()
  const { optimize, current } = payload
  const { retryTax: retry, routingWaste: routing } = current
  const seen = (retry?.totalUSD ?? 0) + (routing?.totalSavingsUSD ?? 0)
  const isCounted = optimize.savingsUSD > 0
  const hasFindings = isCounted || optimize.topFindings.length > 0
  const { wins, risks } = signals(payload, money.currency)
  const share = (amount: number) => (current.cost > 0 ? `${Math.round(amount / current.cost * 100)}%` : null)
  const seenShare = share(seen)
  return (
    <>
      {isCounted && (
        <LeadFigure
          label={t('Possible savings')}
          value={money.full(optimize.savingsUSD)}
          note={t('about %@ tokens', formatTokens(tokensWorth(optimize.savingsUSD)))}
        />
      )}
      {!hasFindings && seen > 0 && (
        <LeadFigure label={t('Possible savings')} value={money.full(seen)} note={seenShare && t('%@ of spend', seenShare)} />
      )}
      <div className="findings">
        {[...optimize.topFindings].sort((a, b) => b.savingsUSD - a.savingsUSD).slice(0, 3).map((finding, index) => (
          <FigureRow key={index} name={finding.title} value={finding.savingsUSD >= 0.005 ? money.short(finding.savingsUSD) : ''} />
        ))}
        {hasFindings && seen > 0 && <SmallHeading>{isCounted ? t('Also seen, not counted above') : t('Seen in this period')}</SmallHeading>}
        {retry && retry.totalUSD > 0 && (
          <FoldRow name={t('Paid twice for retries')} value={money.short(retry.totalUSD)} note={share(retry.totalUSD)}>
            <QuietNote>{t('Retries: %1$lld · edits retried: %2$lld', retry.retries, retry.editTurns)}</QuietNote>
            {retry.byModel.map(model => (
              <FigureRow
                key={model.name}
                name={model.name}
                value={money.short(model.taxUSD)}
                note={model.retriesPerEdit == null ? null : t('%@ retries per edit', model.retriesPerEdit.toFixed(1))}
              />
            ))}
          </FoldRow>
        )}
        {routing && routing.totalSavingsUSD > 0 && (
          <FoldRow name={t('A cheaper model would do')} value={money.short(routing.totalSavingsUSD)} note={share(routing.totalSavingsUSD)}>
            {routing.baselineModel && (
              <QuietNote>{t('compared with %1$@ at %2$@ per edit', routing.baselineModel, money.plain(routing.baselineCostPerEdit))}</QuietNote>
            )}
            {routing.byModel.map(model => (
              <FigureRow key={model.name} name={model.name} value={money.short(model.savingsUSD)} note={t('%@ per edit', money.plain(model.costPerEdit))} />
            ))}
          </FoldRow>
        )}
      </div>
      {risks.length > 0 && <SmallHeading>{t('Worth a look')}</SmallHeading>}
      {risks.map(text => <p key={text} className="signal"><WarningIcon size={13} filled={false} className="is-warning" />{text}</p>)}
      {wins.length > 0 && <SmallHeading>{t('Going well')}</SmallHeading>}
      {wins.map(text => <p key={text} className="signal"><CheckRingIcon size={13} />{text}</p>)}
      <button type="button" className="findings-link" onClick={onAllFindings}>{t('All findings')}<Glyph name="outside" size={13} /></button>
    </>
  )
}
