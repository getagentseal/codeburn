import type { AnswerSource } from '../../electron/answer-source'
import { t } from '../i18n'
import { asOfLabel } from './format'

/** "Database · as of 14:03" for the small line about the time of the data. */
export function sourceLabel({ source, asOf }: AnswerSource): string {
  return `${t(`shell.source.${source}`)} · ${asOfLabel(asOf)}`
}

/** Why the logs answered, as a sentence for the tooltip. A word this build does not know gets the general one. */
export function sourceReason({ reason }: AnswerSource): string | undefined {
  if (!reason) return undefined
  const key = `shell.source.reason.${reason}`
  const sentence = t(key)
  return sentence === key ? t('shell.source.reason.other') : sentence
}
