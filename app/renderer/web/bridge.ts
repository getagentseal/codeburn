import { t } from '../i18n'
import type { CodeburnBridge, ScanProgressEvent, UpdateStatus } from '../lib/types'
import { installScopedStorage } from '../vscode/bridge'
import { KEY_CALLS, KEY_HEADER, OLD_KEY, OPEN_CALLS, type Access, type Boot, type Envelope, type Line } from './calls'

/** Outside of the scoped storage: whatever projects the command is limited to, it is the same key. */
const KEY = 'codeburn.key'

const NO_UPDATE: UpdateStatus = { currentVersion: '', latestVersion: null, updateAvailable: false, tag: null }

const gone = () => ({ kind: 'nonzero', message: t('web.gone') })

async function* linesOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Line> {
  const reader = body.getReader(), decoder = new TextDecoder()
  let rest = ''
  for (;;) {
    const { done, value } = await reader.read()
    const lines = (rest + decoder.decode(value, { stream: !done })).split('\n')
    rest = done ? '' : lines.pop()!
    for (const line of lines) if (line) yield JSON.parse(line) as Line
    if (done) return
  }
}

/** Puts `window.codeburn` over the server in place, before any other module reads it. */
export async function installBridge(win: Window): Promise<void> {
  const boot = JSON.parse(win.document.getElementById('codeburn-boot')?.textContent ?? '{}') as Boot
  const storage = (() => { try { return win.localStorage } catch { return null } })()
  const given = new URLSearchParams(win.location.hash.slice(1))
  let key = given.get('key') ?? storage?.getItem(KEY) ?? null, project: string | null = null
  // The printed address in a tab that is open already changes nothing but this part.
  win.addEventListener('hashchange', () => { if (/^#(key|once)=/.test(win.location.hash)) win.location.reload() })

  const ask = (path: string, body: object): Promise<Response> => fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { [KEY_HEADER]: key } : {}) },
    body: JSON.stringify(body),
  }).catch(() => { throw gone() })

  const said = await ask('/api/access', { once: given.get('once') }).then(async answer => answer.ok ? await answer.json() as Access : null).catch(() => null)
  const granted: Access = said ?? { access: 'read', scope: { project: [], exclude: [] }, id: '' }
  if (granted.access === 'read') key = null
  else key = granted.key ?? key
  // Without an answer nothing is known of the key: it stays for the next try.
  if (said) {
    // Out of the address, where it would be copied and kept in bookmarks.
    if (win.location.hash) win.history.replaceState(win.history.state, '', win.location.pathname + win.location.search)
    try { if (key) storage?.setItem(KEY, key); else storage?.removeItem(KEY) } catch { /* it is asked for again */ }
  }
  installScopedStorage(win, `${granted.id}|${granted.access}|`)

  /** When the command was started again its key is another one, and this page only reads from now on. Any other 401 is
   *  from the login in front of the server. */
  const locked = async (response: Response): Promise<never> => {
    const answer = await response.json().catch(() => null) as Envelope | null
    if (!answer || answer.ok || answer.error?.kind !== OLD_KEY) throw { kind: 'nonzero', message: t('web.login') }
    storage?.removeItem(KEY)
    win.location.reload()
    return new Promise(() => {})
  }

  const progress = new Set<(event: ScanProgressEvent) => void>()
  const call = async (name: string, args: unknown[]): Promise<any> => {
    const response = await ask('/api/call', { call: name, args, project })
    if (response.status === 401) return locked(response)
    let answer: Envelope | undefined
    try {
      for await (const line of linesOf(response.body!)) {
        if ('progress' in line) for (const cb of progress) cb(line.progress as ScanProgressEvent)
        else answer = line
      }
    } catch { /* it ended in the middle */ }
    if (!answer) throw gone()
    if (!answer.ok) throw answer.error
    return answer.value
  }

  const download = async (format: string, provider: string): Promise<string> => {
    const response = await ask('/api/export', { format, provider })
    if (response.status === 401) return locked(response)
    if (!response.ok) throw ((await response.json()) as Extract<Envelope, { ok: false }>).error
    const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? 'codeburn'
    const url = URL.createObjectURL(await response.blob())
    Object.assign(win.document.createElement('a'), { href: url, download: name }).click()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
    return name
  }

  const none = async () => null
  win.codeburn = {
    ...Object.fromEntries([...OPEN_CALLS, ...KEY_CALLS].map(name => [name, (...args: unknown[]) => call(name, args)])),
    host: 'web',
    hostVersion: boot.version,
    access: granted.access,
    platform: boot.platform,
    arch: boot.arch,
    appLocale: win.navigator.language,
    web: {
      start: boot.start,
      scope: granted.scope,
      shareStart: always => call('shareStart', [always]),
      shareStop: () => call('shareStop', []),
      shareAnswer: (id, yes) => call('shareAnswer', [id, yes]),
      pair: device => call('pair', [device]),
      getContext: (provider, sessionId) => call('getContext', [provider, sessionId]),
      download,
    },
    ...(granted.scope.project.length ? {} : { setTransientProject: async (path: string | null) => { project = path } }),
    onProgress: cb => { progress.add(cb); return () => { progress.delete(cb) } },
    openExternal: async url => { win.open(url, '_blank', 'noopener') },
    chooseDirectory: none,
    getUpdateStatus: async () => NO_UPDATE,
    onUpdateStatus: () => () => {},
    telemetryStatus: none,
    setTelemetryEnabled: none,
    completeOnboarding: none,
    telemetryTrack: async () => true,
  } as Partial<CodeburnBridge> as CodeburnBridge
}
