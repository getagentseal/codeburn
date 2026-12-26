import type { CSSProperties, ReactNode } from 'react'

import { formatShortCount, formatTokens, isEstimatedCost } from '../lib/currency'
import { t } from '../lib/i18n'
import { useMoney } from '../lib/money'
import type { MenubarPayload, Model } from '../lib/payload'
import { FigureRow, Middle, QuietNote, SmallHeading, callCount } from './parts'

/// What the money went to: activities, models, pull requests and tools. Port of the sections of
/// the same names in mac/.../Views.

type Current = MenubarPayload['current']

/// A name on a bar that shows its share of the largest one.
const BarName = ({ name, share }: { name: string; share: number }) => (
  <span className="bar-name">
    <i style={{ width: `${Math.min(Math.max(share, 0), 1) * 100}%` }} />
    <Middle text={name} />
  </span>
)

export function Activities({ current }: { current: Current }) {
  const { short } = useMoney()
  const highest = Math.max(0.01, ...current.topActivities.map(activity => activity.cost))
  return (
    <table className="activities">
      <thead>
        <tr><td /><th scope="col">{t('Cost')}</th><th scope="col">{t('Turns')}</th><th scope="col">{t('1-shot')}</th></tr>
      </thead>
      <tbody>
        {current.topActivities.map(activity => (
          <tr key={activity.name}>
            <th scope="row"><BarName name={activity.name} share={activity.cost / highest} /></th>
            <td className="is-cost">{short(activity.cost)}</td>
            <td>{formatShortCount(activity.turns)}</td>
            <td>{activity.oneShotRate == null ? '-' : `${Math.round(activity.oneShotRate * 100)}%`}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

const MODEL_COLORS = ['--accent', '--accent-second', '--accent-third', '--sub', '--mute']
const modelColor = (index: number): CSSProperties => ({ background: `var(${MODEL_COLORS[index] ?? '--rest'})` })

export function Models({ current }: { current: Current }) {
  const { short } = useMoney()
  const { topModels: models, cacheHitPercent, unpricedModels: unpriced = [] } = current
  const isEstimated = (model: Model) => isEstimatedCost(model.cost, model.estimatedCostUSD, short(model.cost))
  const total = models.reduce((sum, model) => sum + model.cost, 0)
  const input = formatTokens(current.inputTokens)
  const output = formatTokens(current.outputTokens)
  const unpricedTokens = formatTokens(unpriced.reduce((sum, model) => sum + model.tokens, 0), 1)
  return (
    <>
      {total > 0 && (
        <div className="model-split" aria-hidden="true">
          {models.map((model, index) => <i key={model.name} style={{ ...modelColor(index), flexGrow: model.cost / total }} />)}
        </div>
      )}
      <div className="model-rows">
        {models.map((model, index) => (
          <div key={model.name} className="model-row">
            <i style={modelColor(index)} />
            <div>
              <div className="figure-row-line">
                <Middle text={model.name} className="figure-row-name" />
                <span className="figure-row-value">{isEstimated(model) ? '~' : ''}{short(model.cost)}</span>
              </div>
              <div className="model-detail">
                <span>{tokenCounts(model)}</span>
                <span>{callCount(model.calls)}</span>
              </div>
              {(model.savingsUSD ?? 0) > 0 && <div className="model-detail">{t('%@ saved by running locally', short(model.savingsUSD!))}</div>}
            </div>
          </div>
        ))}
      </div>
      <div className="model-notes">
        <QuietNote>
          {cacheHitPercent > 0
            ? t('%1$@ in · %2$@ out · %3$@%% read from cache', input, output, cacheHitPercent.toFixed(0))
            : t('%1$@ in · %2$@ out', input, output)}
        </QuietNote>
        {models.some(isEstimated) && <QuietNote>{t('~ estimated cost (priced from estimated tokens)')}</QuietNote>}
        {unpriced.length > 0 && (
          <div title={unpriced.map(model => model.model).join('\n')}>
            <QuietNote>
              {unpriced.length === 1
                ? t('1 model unpriced, counted at $0 · %@ tokens', unpricedTokens)
                : t('%1$lld models unpriced, counted at $0 · %2$@ tokens', unpriced.length, unpricedTokens)}
            </QuietNote>
          </div>
        )}
      </div>
    </>
  )
}

/// Empty when the CLI is too old to send counts for each model.
function tokenCounts({ inputTokens, outputTokens, cacheReadTokens }: Model): string {
  const counts = [inputTokens, outputTokens, cacheReadTokens]
  if (counts.every(count => count === undefined)) return ''
  return t('%1$@ in · %2$@ out · %3$@ cache', ...counts.map(count => (count === undefined ? t('not known') : formatTokens(count, 1))))
}

export function PullRequests({ current }: { current: Current }) {
  const { short } = useMoney()
  return (current.pullRequests?.rows ?? []).slice(0, 10).map(row => <FigureRow key={row.url} name={row.label} value={short(row.cost)} />)
}

export function Tooling({ current }: { current: Current }) {
  const { short } = useMoney()
  const uses = new Map<string, { uses: number; cost: number }>()
  const add = (name: string, count: number, cost: number) => {
    const sum = uses.get(name) ?? { uses: 0, cost: 0 }
    uses.set(name, { uses: sum.uses + count, cost: sum.cost + cost })
  }
  for (const skill of current.skills ?? []) add(skill.name, skill.turns, skill.cost)
  for (const agent of current.subagents ?? []) add(agent.name, agent.calls, agent.cost)
  const skillsAndAgents = [...uses].sort(([a, one], [b, other]) => other.cost - one.cost || a.localeCompare(b))
  return (
    <div className="tooling">
      <CountRows title={t('Tools')} rows={current.tools} />
      {skillsAndAgents.length > 0 && <SmallHeading>{t('Skills and agents')}</SmallHeading>}
      {skillsAndAgents.map(([name, row]) => (
        <FigureRow key={name} name={name} value={short(row.cost)} note={row.uses === 1 ? t('1 use') : t('%@ uses', formatShortCount(row.uses))} />
      ))}
      <CountRows title={t('MCP servers')} rows={current.mcpServers} />
    </div>
  )
}

function CountRows({ title, rows = [] }: { title: string; rows?: Array<{ name: string; calls: number }> }): ReactNode {
  if (rows.length === 0) return null
  const highest = Math.max(1, ...rows.map(row => row.calls))
  return (
    <>
      <SmallHeading>{title}</SmallHeading>
      {rows.map(row => (
        <div key={row.name} className="count-row">
          <BarName name={row.name} share={row.calls / highest} />
          <span>{formatShortCount(row.calls)}</span>
        </div>
      ))}
    </>
  )
}
