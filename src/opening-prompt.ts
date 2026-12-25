/// Text a tool puts in the user's place: commands, reminders, notices between sessions.
export const SYSTEM_PROMPT = /^\s*(<task-notification|<command-|<local-command|<system-reminder|<bash-|Another Claude session sent|\[Request interrupted|Caveat:)/
const NOT_TYPED = /^(<[a-z]+[-_]|# AGENTS\.md|This session is being continued from a previous conversation|Base directory for this skill:|Stop hook feedback)/i
const PASTED = /<pasted_content[^>]*>[\s\S]*?(?:<\/pasted_content[^>]*>|$)/g
const IMAGE = /\[Image:[^\]]*\]?/g

/// What somebody wrote in a prompt, without pasted text when there is more than that. Empty when nobody wrote it.
export function typedText(message: string): string {
  const seen = message.replace(IMAGE, ' ')
  const text = seen.replace(PASTED, ' ').trim() || seen.replace(/<\/?pasted_content[^>]*>/g, ' ').trim()
  return SYSTEM_PROMPT.test(text) || NOT_TYPED.test(text) ? '' : text
}
