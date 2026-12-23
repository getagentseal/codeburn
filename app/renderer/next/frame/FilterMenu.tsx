import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react'

import { ProviderLogo } from '../../components/ProviderLogo'
import { projectsLoaded, useProjectChoice, type TransientProject } from '../../components/ProjectScopePicker'
import type { ProviderOption } from '../../components/ProviderPop'
import { t } from '../../i18n'
import type { ClaudeConfigSelector, Scope } from '../../lib/types'
import { placeNames } from '../compare/days'

/** What the numbers are limited to besides their dates, and how to change it. */
export type Filters = {
  provider: string
  providerOptions: ProviderOption[]
  onProvider: (provider: string) => void
  /** The account and the computers are absent on a page that doesn't follow them. */
  accounts?: ClaudeConfigSelector
  account?: string | null
  onAccount?: (id: string) => void
  accountInPart?: boolean
  project: TransientProject | null
  /** Absent in an editor, which scopes to its own workspace. */
  onProject?: (project: TransientProject | null) => void
  scope?: Scope
  /** Paired computers can't be filtered by project. */
  scopeLocked?: boolean
  onScope?: (scope: Scope) => void
  /** The page only knows this computer: all of them can be turned off here, not on. */
  scopeElsewhere?: boolean
  /** The editor's own scope control. */
  host?: ReactNode
}

type Choice = { value: string; label: string; icon?: ReactNode; note?: string; title?: string }

export function FilterMenu({ filters }: { filters: Filters }) {
  const { accounts, onAccount, onProject, onScope, host } = filters
  // Turned off, the choice stays until the menu is closed: the focus is on it.
  const [on] = useState(filters.scope === 'combined')
  const computers = !filters.scopeElsewhere || on ? onScope : undefined
  const second = (accounts && onAccount) || computers || host
  return (
    <div className="cb-groups">
      <Group
        label={t('next.filter.tool')}
        value={filters.provider}
        choices={filters.providerOptions.map(({ value, label, muted }) => value === 'all'
          ? { value, label: t('next.filter.allTools') }
          : { value, label, icon: <ProviderLogo provider={value} />, note: muted ? t('next.filter.idle') : undefined })}
        onChange={filters.onProvider}
        wide={!second}
        autoFocus
      />
      {second && <div>
        {accounts && onAccount && (
          <Group
            label={t('next.filter.account')}
            value={filters.account ?? ''}
            choices={[{ value: '', label: t('next.filter.allAccounts') }, ...accounts.options.map(({ id, label }) => ({ value: id, label }))]}
            onChange={onAccount}
            hint={filters.accountInPart ? t('next.filter.accountHint') : undefined}
          />
        )}
        {computers && (
          <Group
            label={t('next.filter.computers')}
            value={filters.scope ?? 'local'}
            choices={[{ value: 'local', label: t('next.filter.thisComputer') }, ...(filters.scopeLocked ? [] : [{ value: 'combined', label: t('next.filter.allComputers') }])]}
            onChange={value => computers(value === 'combined' ? 'combined' : 'local')}
            hint={filters.scopeLocked ? t('next.filter.computersLocked') : undefined}
          />
        )}
        {host}
      </div>}
      {onProject && <Projects value={filters.project} onSelect={onProject} />}
    </div>
  )
}

function Projects({ value, onSelect }: { value: TransientProject | null; onSelect: (project: TransientProject | null) => void }) {
  const choice = useProjectChoice(value, onSelect, placeNames)
  // Every other choice would wait behind this read, so it starts when someone turns to the projects.
  const ask = () => { if (!choice.asked || choice.failed) choice.load() }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (projectsLoaded()) choice.load() }, [])
  return (
    <Group
      wide
      onReach={ask}
      label={t('shell.project.ariaLabel')}
      value={choice.value}
      choices={choice.list}
      onChange={choice.pick}
      hint={choice.asked ? choice.footer : t('next.filter.projectsAsk')}
      search={
        <input
          className="cb-field"
          type="search"
          placeholder={t('shell.project.search')}
          aria-label={t('shell.project.search')}
          value={choice.query}
          onChange={event => choice.setQuery(event.target.value)}
        />
      }
    />
  )
}

/** Exactly one is on. The arrow keys move inside it, Tab goes on to the next.
 *  From its search field, down goes to the first one and Enter chooses it. */
export function Group({ label, value, choices, onChange, onReach, hint, search, wide, autoFocus }: {
  label: string
  value: string
  choices: Choice[]
  onChange: (value: string) => void
  /** The pointer or the focus comes to it. */
  onReach?: () => void
  hint?: string
  search?: ReactNode
  wide?: boolean
  autoFocus?: boolean
}) {
  const reachable = choices.some(choice => choice.value === value) ? value : choices[0]?.value
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>('[role=radio]')]
    const at = all.indexOf(event.target as HTMLElement)
    if (event.key === 'Enter' && at < 0 && choices[0]) {
      event.preventDefault()
      onChange(choices[0].value)
      return
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' && at >= 0 ? -1 : 0
    if (!step) return
    event.preventDefault()
    all[(at + step + all.length) % all.length]?.focus()
  }
  return (
    <div className={wide ? 'wide' : undefined} onKeyDown={onKeyDown} onPointerEnter={onReach} onFocus={onReach}>
      <h3>{label}</h3>
      {search}
      <div className="list" role="radiogroup" aria-label={label}>
        {choices.map(choice => (
          <button
            key={choice.value}
            type="button"
            className="cb-option"
            role="radio"
            aria-checked={choice.value === value}
            tabIndex={choice.value === reachable ? 0 : -1}
            data-autofocus={autoFocus && choice.value === reachable ? '' : undefined}
            title={choice.title}
            onClick={() => onChange(choice.value)}
          >
            {choice.icon}
            <span className="cb-cut">{choice.label}</span>
            {choice.note && <em>{choice.note}</em>}
          </button>
        ))}
      </div>
      {hint && <p className="cb-hint">{hint}</p>}
    </div>
  )
}
