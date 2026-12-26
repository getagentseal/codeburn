import { t } from '../i18n'
import { codeburn } from '../lib/ipc'
import { useDesign } from '../next/design'
import { Group } from '../next/frame/FilterMenu'
import { Dropdown } from './Dropdown'

/** The IDE's project scope: this workspace's projects, or every project. */
export function IdeScopePicker({ scope }: { scope: { workspace: boolean; label: string | null } }) {
  const next = useDesign() === 'next'
  if (!scope.label) return null
  const value = scope.workspace ? 'workspace' : 'all'
  const options = [
    { value: 'workspace', label: scope.label },
    { value: 'all', label: t('ide.scope.all') },
  ]
  const onChange = (value: string) => { void codeburn.setIdeScope?.(value === 'workspace') }
  if (next) return <Group label={t('ide.scope.ariaLabel')} value={value} choices={options} onChange={onChange} hint={t('ide.scope.footer')} />
  return (
    <Dropdown
      id="ide-scope"
      ariaLabel={t('ide.scope.ariaLabel')}
      value={value}
      options={options}
      onChange={onChange}
      width={160}
      footer={t('ide.scope.footer')}
    />
  )
}
