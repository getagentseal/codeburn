import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, sep } from 'node:path'

const REMOTE = /^(nfs\d?|cifs|smb\w*|afpfs|afs|webdav|davfs\d?|ncpfs|9p|ceph|glusterfs|lustre|beegfs|fuse\.(sshfs|rclone|s3fs|gcsfuse|davfs\d?|glusterfs|ceph\S*|gvfsd-fuse|smbnetfs))$/i

/** Where something is mounted and of which kind it is, from the table of Linux or the output of `mount` on a Mac. */
export function mountsIn(table: string, system: string): Array<{ at: string; kind: string }> {
  return table.split('\n').flatMap(line => {
    const [, at, kind] = (system === 'darwin' ? / on (\/.*) \(([^,)]+)[,)]/ : /^\S+ (\S+) (\S+) /).exec(line) ?? []
    return at && kind ? [{ at: at.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8))), kind }] : []
  })
}

/** The kind of the mount a folder is in, when another machine holds it. */
export function remoteKind(folder: string, mounts: ReturnType<typeof mountsIn>): string | undefined {
  const holds = mounts.filter(({ at }) => folder === at || folder.startsWith(at.endsWith('/') ? at : at + '/')).sort((a, b) => a.at.length - b.at.length)
  // Of two mounts at one place the last one is seen.
  const kind = holds.at(-1)?.kind
  return kind && REMOTE.test(kind) ? kind : undefined
}

function look(path: string): string | undefined {
  let folder = dirname(path)
  while (!existsSync(folder) && folder !== dirname(folder)) folder = dirname(folder)
  if (process.platform === 'win32') return /^[\\/]{2}(?![?.][\\/])|^[\\/]{2}\?[\\/]UNC[\\/]/i.test(realpathSync.native(folder)) ? 'smb' : undefined
  const table = process.platform === 'darwin' ? execFileSync('/sbin/mount', { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })
    : existsSync('/proc/self/mounts') ? readFileSync('/proc/self/mounts', 'utf8') : ''
  return remoteKind(realpathSync(folder).split(sep).join('/'), mountsIn(table, process.platform))
}

/** The system did not say it. */
export const UNKNOWN = 'unknown'
const AGAIN_MS = 60_000
const known = new Map<string, { kind: string | undefined; until: number }>()

/** The database is not used on a network drive: the programs that share it need common memory beside the file, which only the
 * programs of one machine have. Two machines with one home folder would damage it. Undefined where the drive is this machine's own.
 * Where the system cannot say it now, nobody uses the database until it can: it is asked again after a minute. */
export function onNetworkDrive(path: string): string | undefined {
  let said = known.get(path)
  if (!said || performance.now() >= said.until) {
    try { said = { kind: look(path), until: Infinity } } catch { said = { kind: UNKNOWN, until: performance.now() + AGAIN_MS } }
    known.set(path, said)
  }
  return said.kind
}
/** For what is told the user, who need not hear of the second case. */
export function surelyOnNetworkDrive(path: string): string | undefined {
  const kind = onNetworkDrive(path)
  return kind === UNKNOWN ? undefined : kind
}
