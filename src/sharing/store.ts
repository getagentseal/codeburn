import { mkdir } from 'fs/promises'
import { join, dirname } from 'path'

import { getConfigFilePath } from '../config.js'
import { readWhole, writeWhole } from '../fs-utils.js'
import type { PairedPeer } from './pairing.js'

// A device this host can pull FROM: its address, the pinned server-cert
// fingerprint, and the token issued to us during pairing.
export type RemoteDevice = {
  name: string
  host: string
  port: number
  fingerprint: string
  token: string
  addedAt: number
}

// Sharing state lives next to the main config file.
export function getSharingDir(): string {
  return join(dirname(getConfigFilePath()), 'sharing')
}

// Throws when the file is there but cannot be read: whoever saves the list
// again would lose every pairing it still holds.
async function readJson<T>(path: string, fallback: T): Promise<T> {
  const text = await readWhole(path)
  try {
    return text === undefined ? fallback : JSON.parse(text) as T
  } catch {
    return fallback
  }
}

// These files hold bearer tokens, so they are owner-only (0600) like the TLS
// private key.
async function writeJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeWhole(path, JSON.stringify(data, null, 2))
}

// Peers allowed to pull from this device (the sharing side, used by ShareServer).
export function loadPeers(dir: string = getSharingDir()): Promise<PairedPeer[]> {
  return readJson(join(dir, 'paired-peers.json'), [] as PairedPeer[])
}
// Nobody waits for this one, so a refused save is told, not thrown. The sharing
// goes on with the list it has, and the next pairing saves all of it again.
export async function savePeers(peers: PairedPeer[], dir: string = getSharingDir()): Promise<void> {
  try {
    await writeJson(join(dir, 'paired-peers.json'), peers)
  } catch (err) {
    process.stderr.write(`codeburn: cannot save the paired computers (${err instanceof Error ? err.message : String(err)}); the new one may have to pair again after a restart\n`)
  }
}

// Devices this host pulls from (the host side, used by `codeburn devices`).
export function loadRemotes(dir: string = getSharingDir()): Promise<RemoteDevice[]> {
  return readJson(join(dir, 'remote-devices.json'), [] as RemoteDevice[])
}
export function saveRemotes(remotes: RemoteDevice[], dir: string = getSharingDir()): Promise<void> {
  return writeJson(join(dir, 'remote-devices.json'), remotes)
}

// Whether the dashboard should keep sharing on (opt-in always-live). Persisted
// so `codeburn web` resumes the chosen state on launch.
export async function loadShareAlways(dir: string = getSharingDir()): Promise<boolean> {
  const s = await readJson(join(dir, 'web-share.json'), { always: false } as { always?: boolean }).catch(() => null)
  return !!s?.always
}
export function saveShareAlways(always: boolean, dir: string = getSharingDir()): Promise<void> {
  return writeJson(join(dir, 'web-share.json'), { always })
}
