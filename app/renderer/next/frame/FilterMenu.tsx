import { useEffect, type KeyboardEvent, type ReactNode } from 'react'

import { ProviderLogo } from '../../components/ProviderLogo'
import { useProjectChoice, type TransientProject } from '../../components/ProjectScopePicker'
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

/** Whose work: one project, or, in place of that, that of the other computers too. */
export function ProjectMenu({ filters: { project, onProject, host, scope, scopeLocked, scopeElsewhere, onScope }, close }: { filters: Filters; close: () => void }) {
  const computers = !scopeElsewhere && onScope
  return (
    <div className="cb-groups one">
      {onProject ? <Projects bare={!computers} value={project} onSelect={next => { onProject(next); close() }} /> : host}
      {computers && (
        <Group
          label={t('next.filter.computers')}
          value={scope ?? 'local'}
          choices={[{ value: 'local', label: t('next.filter.thisComputer') }, ...(scopeLocked ? [] : [{ value: 'combined', label: t('next.filter.allComputers') }])]}
          onChange={value => { computers(value === 'combined' ? 'combined' : 'local'); close() }}
          hint={scopeLocked ? t('next.filter.computersLocked') : undefined}
        />
      )}
    </div>
  )
}

/** The tools, and beside them the accounts of the one that can have several. */
export function ToolMenu({ filters: { provider, providerOptions, onProvider, accounts, account, onAccount, accountInPart }, close }: { filters: Filters; close: () => void }) {
  const several = accounts && onAccount
  return (
    <div className={several ? 'cb-groups' : 'cb-groups one'}>
      <Group
        label={t('next.filter.tool')}
        bare={!several}
        value={provider}
        choices={providerOptions.map(({ value, label, muted }) => value === 'all'
          ? { value, label: t('next.filter.allTools') }
          : { value, label, icon: <ProviderLogo provider={value} />, note: muted ? t('next.filter.idle') : undefined })}
        onChange={next => { onProvider(next); close() }}
        autoFocus
      />
      {several && (
        <Group
          label={t('next.filter.account')}
          value={account ?? ''}
          choices={[{ value: '', label: t('next.filter.allAccounts') }, ...accounts.options.map(({ id, label }) => ({ value: id, label }))]}
          onChange={next => { onAccount(next); close() }}
          hint={accountInPart ? t('next.filter.accountHint') : undefined}
        />
      )}
    </div>
  )
}

function Projects({ bare, value, onSelect }: { bare: boolean; value: TransientProject | null; onSelect: (project: TransientProject | null) => void }) {
  const choice = useProjectChoice(value, onSelect, placeNames)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(choice.load, [])
  return (
    <Group
      bare={bare}
      label={t('shell.project.ariaLabel')}
      value={choice.value}
      choices={choice.list}
      onChange={choice.pick}
      hint={choice.footer}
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
export function Group({ label, bare, value, choices, onChange, hint, search, autoFocus }: {
  label: string
  /** The button of the menu already says it. */
  bare?: boolean
  value: string
  choices: Choice[]
  onChange: (value: string) => void
  hint?: string
  search?: ReactNode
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
    <div onKeyDown={onKeyDown}>
      {!bare && <h3>{label}</h3>}
      {search}
      <div className="cb-choices" role="radiogroup" aria-label={label}>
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
