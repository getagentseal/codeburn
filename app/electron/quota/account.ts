import { createHash } from 'node:crypto'

/** Tells one login from another without keeping who it is. Undefined when the login names nobody. */
export function accountMarker(...parts: unknown[]): string | undefined {
  const known = parts.filter((part): part is string => typeof part === 'string' && part.trim() !== '')
  return known.length > 0 ? createHash('sha256').update(JSON.stringify(known)).digest('hex').slice(0, 12) : undefined
}

/** The `sub` claim of a JWT, or null when it is absent or does not decode.
 * Defensive at every step: a malformed token is evidence of nothing, so it must
 * never itself read as a login mismatch. */
export function tokenSubject(token: unknown): string | null {
  if (typeof token !== 'string') return null
  const payload = token.split('.')[1]
  if (!payload) return null
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: unknown }
    return typeof claims.sub === 'string' && claims.sub ? claims.sub : null
  } catch {
    return null
  }
}
