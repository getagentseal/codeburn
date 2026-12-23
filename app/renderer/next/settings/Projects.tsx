import { useMemo, useState, type FormEvent, type ReactNode } from 'react'

import { clearPolledMemo, usePolled } from '../../hooks/usePolled'
import { t } from '../../i18n'
import { formatCount, isEstimatedCost, shortenProjectPath, toUsd } from '../../lib/format'
import { formatSessionCount } from '../../lib/session-count-label'
import { codeburn } from '../../lib/ipc'
import { projectHidePattern, projectNamedBy, projectPattern, projectVisible } from '../../lib/projectMatch'
import { reportMemoKey } from '../../lib/reportMemoKey'
import type { ProjectFilter, ProjectRow, ProjectsReport } from '../../lib/types'
import { placeNames } from '../compare/days'
import { Card } from '../overview/Card'
import { costText } from '../text'
import { Failure, Reading, Row, Switch, Unread, useChange } from './parts'

const NO_FILTER: ProjectFilter = { project: [], exclude: [] }
const FIRST = 25

export function ProjectsPart({ refreshToken, onConfigMutated }: { refreshToken: number; onConfigMutated?: () => void }) {
  const [nonce, setNonce] = useState(0)
  const [search, setSearch] = useState('')
  const [all, setAll] = useState(false)
  // Everything ever recorded, and read once: a saved name has to be checked
  // against all projects, and no switch here can change this list.
  const report = usePolled<ProjectsReport>(() => codeburn.getUnfilteredProjects(), [], { memoKey: reportMemoKey('projects', 'lifetime'), intervalMs: null })
  const saved = usePolled<ProjectFilter>(() => codeburn.getProjectFilter(), [refreshToken, nonce])
  const change = useChange()
  const [at, setAt] = useState<'list' | 'names'>('list')
  // Counts until the list has been read again: a second change must not be built on the one before.
  const [sent, setSent] = useState<{ filter: ProjectFilter; over: ProjectFilter | null } | null>(null)
  const filter = (sent?.over === saved.data ? sent?.filter : saved.data) ?? NO_FILTER
  const projects = useMemo(() => [...(report.data?.projects ?? [])].sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0)), [report.data])
  // A project that rounds to nothing is only listed when a saved name covers it, so that can be undone.
  const listed = projects.filter(project => Math.round((project.cost ?? 0) * 100) > 0 || [...filter.project, ...filter.exclude].some(name => projectNamedBy(project, name)))
  const needle = search.trim().toLowerCase()
  const found = needle ? listed.filter(project => project.name.toLowerCase().includes(needle) || project.path.toLowerCase().includes(needle)) : listed
  const shown = all ? found : found.slice(0, FIRST)
  const names = useMemo(() => placeNames(projects.map(project => project.path || project.name), shortenProjectPath), [projects])
  const hidden = projects.filter(project => !projectVisible(project, filter)).length
  const known = report.data && saved.data
  // How much of one project is estimated is not known, only how much of all.
  const sum = report.data?.overview, guess = !!sum && isEstimatedCost(sum.cost, sum.estimatedCost)

  const save = async (from: 'list' | 'names', next: ProjectFilter) => {
    setAt(from)
    const done = await change.run(t('settings.projects.saveError'), () => codeburn.setProjectFilter(next))
    if (done) { setSent({ filter: next, over: saved.data }); setNonce(value => value + 1); clearPolledMemo(); onConfigMutated?.() }
    return done
  }
  const show = (project: ProjectRow, visible: boolean) => {
    if (!visible) return save('list', { ...filter, exclude: [...filter.exclude, projectHidePattern(project)] })
    // A list of the only names to show would go on hiding it, so it is added there too.
    const missing = filter.project.length > 0 && !filter.project.some(name => projectNamedBy(project, name))
    return save('list', { project: missing ? [...filter.project, projectPattern(project)] : filter.project, exclude: filter.exclude.filter(name => !projectNamedBy(project, name)) })
  }

  return (
    <>
      <Card
        className="cb-settings-projects"
        title={!known || projects.length === 0 ? t('next.settings.at.projects') : hidden === 0 ? t('next.settings.projects.all') : t(hidden === 1 ? 'next.settings.projects.hidden.one' : 'next.settings.projects.hidden.other', { count: hidden.toLocaleString() })}
        hint={t('next.settings.projects.hint')}
        action={listed.length > 0 && <input type="search" className="cb-field cb-settings-search" aria-label={t('settings.projects.searchAriaLabel')} placeholder={t('settings.projects.searchAriaLabel')} value={search} onChange={event => { setSearch(event.target.value); setAll(false) }} />}
      >
        {report.error && !report.data ? <Unread error={report.error} onRetry={report.refresh} />
          : saved.error && !saved.data ? <Unread error={saved.error} onRetry={saved.refresh} />
          : !known ? <Reading />
          : listed.length === 0 ? <p className="cb-hint">{t('settings.projects.emptyNone')}</p>
          : found.length === 0 ? <p className="cb-hint">{t('settings.projects.emptySearch')}</p> : null}
        {at === 'list' && <Failure failed={change.failed} />}
        {known && filter.project.length > 0 && (
          <Row name={t('next.settings.projects.only')} hint={filter.project.join(', ')}>
            <button type="button" className="cb-button plain" disabled={change.busy} onClick={() => void save('list', { ...filter, project: [] })}>{t('next.settings.projects.showAll')}</button>
          </Row>
        )}
        {known && shown.map(project => {
          const path = projectPattern(project)
          const visible = projectVisible(project, filter)
          const name = project.temporary ? t('shell.project.temporary') : project.checkouts ? project.name : names.get(project.path || project.name)
          return (
            <Row key={path} off={!visible} name={<span className="cb-cut">{name}</span>} hint={<span className="cb-cut">{path}</span>}>
              <span className="cb-settings-amount">{costText(toUsd(project.cost), guess)}<small>{project.listedSessions === undefined ? formatCount(project.sessions, 'session') : formatSessionCount(project.listedSessions, project.sessionCountBasis)}</small></span>
              <Switch label={t('settings.projects.showAriaLabel', { pattern: path })} on={visible} disabled={change.busy} onChange={next => void show(project, next)} />
            </Row>
          )
        })}
        {known && needle && found.length > 0 && <p className="cb-hint cb-settings-foot">{t('settings.projects.countOf', { shown: found.length.toLocaleString(), total: listed.length.toLocaleString() })}</p>}
        {known && found.length > shown.length && <button type="button" className="cb-link cb-settings-foot" onClick={() => setAll(true)}>{t('next.settings.projects.rest', { count: found.length.toLocaleString() })}</button>}
      </Card>
      {known && <Names projects={projects} filter={filter} busy={change.busy} failure={at === 'names' && <Failure failed={change.failed} />} onSave={exclude => save('names', { ...filter, exclude })} />}
    </>
  )
}

/** The saved names that hide, also those which hide nothing any more. */
function Names({ projects, filter, busy, failure, onSave }: { projects: ProjectRow[]; filter: ProjectFilter; busy: boolean; failure: ReactNode; onSave: (exclude: string[]) => Promise<boolean> }) {
  const [typed, setTyped] = useState('')
  const [all, setAll] = useState(false)
  const name = typed.trim()
  const off = busy || !name || filter.exclude.includes(name)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!off && await onSave([...filter.exclude, name])) setTyped('')
  }
  const shown = all ? filter.exclude : filter.exclude.slice(0, FIRST)

  return (
    <Card title={t('next.settings.names.title')} hint={t('next.settings.names.hint')}>
      <form className="cb-settings-form" onSubmit={event => void submit(event)}>
        <input className="cb-field" aria-label={t('next.settings.names.label')} placeholder={t('next.settings.names.label')} spellCheck={false} value={typed} onChange={event => setTyped(event.target.value)} />
        <button type="submit" className="cb-button" disabled={off}>{t('settings.projects.hideButton')}</button>
      </form>
      {name && filter.exclude.includes(name) && <p className="cb-hint">{t('next.settings.names.there')}</p>}
      {failure}
      {shown.map(entry => {
        const count = projects.filter(project => projectNamedBy(project, entry)).length
        return (
          <Row key={entry} name={<span className="cb-cut">{entry.replace(/^=/, '')}</span>} hint={count === 0 ? t('next.settings.names.unused') : t(count === 1 ? 'next.settings.names.count.one' : 'next.settings.names.count.other', { count: count.toLocaleString() })}>
            <button type="button" className="cb-link" aria-label={t('next.filter.remove', { name: entry })} disabled={busy} onClick={() => void onSave(filter.exclude.filter(value => value !== entry))}>{t('next.settings.remove')}</button>
          </Row>
        )
      })}
      {filter.exclude.length > shown.length && <button type="button" className="cb-link cb-settings-foot" onClick={() => setAll(true)}>{t('next.settings.names.rest', { count: filter.exclude.length.toLocaleString() })}</button>}
    </Card>
  )
}
