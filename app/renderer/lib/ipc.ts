import { readSource, withSource } from '../../electron/answer-source'
import type { CliError, CodeburnBridge } from './types'

// The preload script (app/electron/preload.ts) exposes `window.codeburn` as the
// typed CodeburnBridge (methods resolve to CLI JSON or reject with a plain
// CliError).
declare global {
  interface Window {
    codeburn: CodeburnBridge
  }
}

/** Takes the payload out of a reply that says where it came from, and keeps that beside the payload (sourceOf).
 *  Any other reply is the payload. */
export function payloadOf<T>(reply: T): T {
  if (!reply || typeof reply !== 'object' || !('answer' in reply) || !('source' in reply)) return reply
  return withSource(reply.answer as T, readSource(reply))
}

function withoutFrames(bridge: CodeburnBridge | undefined): CodeburnBridge {
  if (!bridge) return bridge as unknown as CodeburnBridge
  return Object.fromEntries(Object.entries(bridge).map(([name, member]) => [
    name,
    name.startsWith('get') && typeof member === 'function'
      ? (...args: unknown[]) => Promise.resolve((member as (...args: unknown[]) => unknown)(...args)).then(payloadOf)
      : member,
  ])) as unknown as CodeburnBridge
}

/** The typed bridge. Import this instead of touching `window` directly. */
export const codeburn: CodeburnBridge = withoutFrames(window.codeburn)

/** Coerce anything thrown across the IPC boundary into a CliError shape. */
export function normalizeCliError(err: unknown): CliError {
  if (err && typeof err === 'object' && 'kind' in err && typeof (err as CliError).kind === 'string') {
    const e = err as CliError
    return { kind: e.kind, message: e.message ?? 'codeburn CLI error', ...(e.cold ? { cold: true as const } : {}), ...(e.stage ? { stage: e.stage } : {}) }
  }
  const message = err instanceof Error ? err.message : String(err)
  return { kind: 'nonzero', message }
}
