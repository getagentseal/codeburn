import { t } from '../lib/i18n'
import { Button, CopyCommand, EmptyState } from './parts'

export type CliStatus = {
  found: boolean
  program: string
  version: string | null
  min_version: string
  compatible: boolean
  error: string | null
}

const INSTALL_COMMAND = 'npm install -g codeburn'

/// Shown instead of the figures when the CLI is missing or too old. This is what somebody new
/// sees first, so it says the one thing there is to do.
export function SetupState({ status, isChecking, onCheckAgain }: { status: CliStatus; isChecking: boolean; onCheckAgain: () => void }) {
  return (
    <EmptyState
      title={status.found ? t('Update the CodeBurn CLI') : t('Install the CodeBurn CLI')}
      actions={<Button isMain disabled={isChecking} onClick={onCheckAgain}>{isChecking ? t('Checking…') : t('Check again')}</Button>}
    >
      <p>
        {status.found
          ? t('This app needs codeburn %1$@ or newer. Version %2$@ was found.', status.min_version, status.version ?? '?')
          : t('CodeBurn reads everything with its command line tool, which is not installed on this PC yet.')}
      </p>
      <CopyCommand command={INSTALL_COMMAND} />
      <p>{t('It needs Node.js 22 or newer. Run it in a terminal, then check again. No restart needed.')}</p>
      {status.error && (
        <details>
          <summary>{t('Details')}</summary>
          <p>{status.error}</p>
          <p>{t('Looked for: %@', status.program)}</p>
        </details>
      )}
    </EmptyState>
  )
}
