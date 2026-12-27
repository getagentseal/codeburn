import { codeburn } from '../lib/ipc'
import { Icon } from './icons'

/** A link that leaves the app. */
export function Outside({ url, children }: { url: string; children: string }) {
  return <button type="button" className="cb-link" onClick={() => { void codeburn.openExternal?.(url) }}>{children}<Icon name="outside" /></button>
}
