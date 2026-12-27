import { formatCount, formatTokens } from '../lib/currency'
import { prettyDate } from '../lib/dates'
import { allStats } from '../lib/history'
import { t } from '../lib/i18n'
import { useMoney } from '../lib/money'
import type { MenubarPayload, ProjectEntry } from '../lib/payload'
import { isExactCount, sessionCount, shortSessionCount } from '../lib/session-count-label'
import { FigureRow, FoldRow, SmallHeading, callCount } from './parts'

/// The pulse and the statistics. Port of the same sections in mac/.../Views/HeatmapSection.swift.

export function Pulse({ current }: { current: MenubarPayload['current'] }) {
  const money = useMoney()
  const sessions = current.listedSessions ?? current.sessions
  const perEdit = (current.modelEfficiency ?? [])
    .flatMap(({ name, costPerEdit }) => (costPerEdit && costPerEdit > 0 ? [{ name, cost: costPerEdit }] : []))
    .sort((a, b) => a.cost - b.cost)
  const best = perEdit[0]
  const worst = perEdit[perEdit.length - 1]
  const price = (cost: number) => {
    const { rate, symbol } = money.currency
    return cost * rate < 0.01 ? `${symbol}${(cost * rate).toFixed(3)}` : money.short(cost)
  }
  return (
    <>
      <div className="rings">
        <ShareRing share={current.cacheHitPercent > 0 ? current.cacheHitPercent / 100 : null} label={t('Read from cache')} />
        <ShareRing share={current.oneShotRate} label={t('Right first time')} />
      </div>
      <FigureRow
        name={t('Cost per session')}
        value={isExactCount(current.sessionCountBasis) && sessions > 0 ? money.short(current.cost / sessions) : t('not known')}
      />
      {best && <FigureRow name={t('Cost per edit, best')} value={price(best.cost)} note={best.name} />}
      {best && worst.name !== best.name && <FigureRow name={t('Cost per edit, worst')} value={price(worst.cost)} note={worst.name} />}
    </>
  )
}

const RADIUS = 18

/// `share` is null when it is not known.
function ShareRing({ share, label }: { share: number | null; label: string }) {
  const length = 2 * Math.PI * RADIUS
  return (
    <div className="ring">
      <svg width="42" height="42" viewBox="-21 -21 42 42" aria-hidden="true">
        <circle r={RADIUS} />
        {share !== null && share > 0 && (
          <circle className="is-share" r={RADIUS} transform="rotate(-90)" strokeDasharray={`${Math.min(share, 1) * length} ${length}`} />
        )}
      </svg>
      <span>
        <b>{share === null ? t('not known') : `${(share * 100).toFixed(0)}%`}</b>
        {label}
      </span>
    </div>
  )
}

export function Stats({ payload }: { payload: MenubarPayload }) {
  const { full, short } = useMoney()
  const { current, history } = payload
  const stats = allStats(payload)
  const sessions = current.listedSessions ?? current.sessions
  const projects = (current.topProjects ?? []).slice(0, 3)
  const top = current.topSessions?.[0]
  const unknown = t('nothing yet')
  return (
    <>
      <FigureRow name={t('Favorite model')} value={stats.favoriteModel ?? unknown} isValueName />
      <FigureRow name={t('Active days this month')} value={t('%1$lld of %2$lld', stats.activeDaysThisMonth, stats.daysSoFarThisMonth)} />
      <FigureRow name={t('Most active day')} value={stats.peakDay ? prettyDate(stats.peakDay.date) : unknown} />
      {stats.peakDay && <FigureRow name={t('Cost on that day')} value={full(stats.peakDay.cost)} />}
      <FigureRow
        name={t('Sessions')}
        value={isExactCount(current.sessionCountBasis) ? formatCount(sessions) : sessionCount(sessions, current.sessionCountBasis)}
      />
      <FigureRow name={t('Calls')} value={formatCount(current.calls)} />
      {stats.trackedSpend !== null && (
        <FigureRow
          name={t('Tracked spend')}
          value={full(stats.trackedSpend)}
          note={history.daily.length === 1 ? t('1 day') : t('%lld days', history.daily.length)}
        />
      )}
      {projects.length > 0 && <SmallHeading>{t('Projects')}</SmallHeading>}
      {projects.map((project, index) => <ProjectRow key={index} project={project} />)}
      {top && top.cost > 0 && <FigureRow name={t('Most expensive session')} value={short(top.cost)} note={folderName(top.project)} />}
    </>
  )
}

function ProjectRow({ project }: { project: ProjectEntry }) {
  const { short } = useMoney()
  const sessions = project.sessionDetails ?? []
  const row = {
    name: folderName(project.name),
    value: short(project.cost),
    note: shortSessionCount(project.listedSessions ?? project.sessions, project.sessionCountBasis),
  }
  if (sessions.length === 0) return <FigureRow {...row} />
  return (
    <FoldRow {...row}>
      {sessions.slice(0, 5).map((session, index) => (
        <FigureRow
          key={index}
          name={(session.models ?? []).slice(0, 3).map(model => model.name).join(', ')}
          value={short(session.cost)}
          note={[callCount(session.calls), t('%@ in', formatTokens(session.inputTokens)), t('%@ out', formatTokens(session.outputTokens))].join(' · ')}
        />
      ))}
    </FoldRow>
  )
}

const folderName = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path
