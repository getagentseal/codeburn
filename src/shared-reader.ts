/// One process reads the history for every open app. Each app still starts its own `codeburn serve --stdio`, and that
/// child asks here first: is somebody holding the whole history already?
///
/// They find each other by a socket whose name stands for everything that changes an answer: the code, the person, the
/// settings and the time zone. Another version or other settings make another name, and so a reader of their own.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { homedir, hostname, userInfo } from 'node:os'
import { delimiter, isAbsolute, join, resolve as fullPath } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { getCodeburnCacheDir } from './cache-dir.js'
import { PROVIDER_ENV_VARS } from './provider-env.js'
import { cwdLingTaiHomes } from './providers/lingtai-homes.js'

/// Settings outside the table of the tools that change what is read or what it costs.
const OTHER_SETTINGS = [
  'BASH_MAX_OUTPUT_LENGTH', 'CODEBURN_ANTIGRAVITY_SETTINGS_PATH', 'CODEBURN_CACHE_SCOPE', 'CODEBURN_COPILOT_DISABLE_OTEL', 'CODEBURN_COPILOT_GLOBAL_STORAGE_DIR',
  'CODEBURN_COPILOT_JETBRAINS_DIR', 'CODEBURN_COPILOT_OTEL_DB', 'CODEBURN_COPILOT_SESSION_STATE_DIR', 'CODEBURN_COPILOT_SESSION_STORE_DB',
  'CODEBURN_COPILOT_WS_STORAGE_DIR', 'CODEBURN_CURSOR_SYNC', 'CODEBURN_FX_NO_FETCH', 'CODEBURN_PRICING_SNAPSHOT_ONLY',
  'CODEBURN_SUPPRESS_CACHE_WRITES', 'CODEBURN_TZ', 'CODEBURN_WSL',
]

export const SETTINGS: readonly string[] = [...new Set([...Object.values(PROVIDER_ENV_VARS).flat(), ...OTHER_SETTINGS])].sort()

/// macOS allows 104 bytes for the path of a socket, with a zero at its end, and Linux 108.
const LONGEST_PATH = 103

/// A reader at work answers a greeting within a moment. One that swaps, or a computer that just woke up, needs longer.
const GREETING_MS = Number(process.env['CODEBURN_SERVE_GREETING_MS']) || 25_000
const AFTER_WAKING_MS = 5_000
/// How long an app that can read for itself leaves a silent reader alone.
const LEAVE_ALONE_MS = 60_000
/// A reader gives a sign every ten seconds while an app waits for an answer.
export const SILENT_MS = 35_000

export type SharedAddress = { name: string; path: string; folder: string; secret: string }

/// The reader speaks first, the app answers with a greeting. Each `proof` is made from what the other one said, and only
/// someone who may read this person's files can make it.
export type Challenge = { challenge: string }
export type Greeting = { proof: string; hello: string; isHolding: boolean }
export type GreetingReply = { proof: string; isLater?: true }

/// The last line of an app that wants nothing more, but still the answers it asked for. The reader's last line is the same.
export const GOODBYE = '{"bye":true}'

/// Where the program was started matters only when a LingTai folder is beside or above it. The one at home is always read.
const nearbyFolders = (): string[] => cwdLingTaiHomes(process.cwd()).filter(folder => folder !== join(homedir(), '.lingtai') && existsSync(folder))

/// `../logs` in a setting is another folder wherever the program is started, and so is `\logs` on another drive.
const hasFolderFromHere = (): boolean => SETTINGS.some(setting =>
  /DIR|HOME|PATH|ROOT|DATA|_DB$/.test(setting) && process.env[setting]?.split(delimiter).some(folder => folder.trim() && (!isAbsolute(folder) || fullPath(folder) !== fullPath(homedir(), folder))))

/// Where the reader starts: at home, so that it keeps no other folder in use, unless what it finds depends on the place.
export const readerPlace = (): string => nearbyFolders().length || hasFolderFromHere() ? process.cwd() : homedir()

function codeVersion(): string {
  try { return createHash('sha1').update(readFileSync(new URL('./main.js', import.meta.url))).digest('hex') } catch { return new URL('.', import.meta.url).href }
}

const readerName = (folder: string): string => createHash('sha256').update(JSON.stringify([
  codeVersion(), homedir(), hostname(), userInfo().username, process.getuid?.(), folder, Intl.DateTimeFormat().resolvedOptions().timeZone,
  nearbyFolders(), hasFolderFromHere() && process.cwd(), SETTINGS.map(setting => process.env[setting] ?? null),
])).digest('hex').slice(0, 12)

/// Null where nothing can be shared, and everybody reads alone. A reader is told its name by whoever starts it.
export async function sharedAddress(givenName?: string): Promise<SharedAddress | null> {
  try {
    const folder = join(getCodeburnCacheDir(), 'reader'), name = givenName ?? readerName(folder)
    if (!/^[\w-]+$/.test(name)) return null
    const path = process.platform === 'win32' ? `\\\\.\\pipe\\codeburn-${name}` : join(folder, `${name}.sock`)
    if (Buffer.byteLength(path) > LONGEST_PATH) return null
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const { uid, mode } = await lstat(folder)
    if (process.getuid && (uid !== process.getuid() || (mode & 0o077) !== 0)) return null
    return { name, path, folder, secret: await secretIn(folder) }
  } catch { return null }
}

/// Made once by whoever needs it first.
async function secretIn(folder: string): Promise<string> {
  const path = join(folder, 'secret')
  await writeFile(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }).catch(() => {})
  for (let attempt = 0; attempt < 20; attempt++) {
    const secret = await readFile(path, 'utf8')
    if (secret.length === 64) return secret
    await sleep(10)
  }
  throw new Error(`${path} is broken`)
}

type Side = 'app' | 'reader'
export const proofOf = (address: SharedAddress, side: Side, said: string): string => createHmac('sha256', address.secret).update(`${side} ${said}`).digest('hex')

export function isProven(address: SharedAddress, side: Side, said: string, proof: unknown): boolean {
  if (typeof proof !== 'string') return false
  const expected = Buffer.from(proofOf(address, side, said)), given = Buffer.from(proof)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/// `nobody` is there, it hung `up`, it is a `stranger` that says nothing or cannot prove who it is, or it says `later`
/// because it has not read everything yet. Only the place of `nobody` may be taken, and nobody ends anybody else.
export type NotJoined = 'nobody' | 'up' | 'stranger' | 'later'

/// Joins the reader at this address. What the socket gives from then on are the frames of `codeburn serve`.
export function joinSharedReader(address: SharedAddress, isHolding: boolean): Promise<Socket | NotJoined> {
  return new Promise(resolve => {
    const socket = connect(address.path), hello = randomBytes(16).toString('hex')
    let head = Buffer.alloc(0), isConnected = false, isGreeted = false, timer = setTimeout(() => { timer = setTimeout(() => leave('stranger'), AFTER_WAKING_MS) }, GREETING_MS)
    const leave = (why: NotJoined): void => { clearTimeout(timer); socket.destroy(); resolve(why) }
    const isGone = (): void => leave(isConnected ? 'up' : 'nobody')
    const hear = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk])
      for (let end = head.indexOf('\n'); end >= 0; end = head.indexOf('\n')) {
        let said: Partial<Challenge & GreetingReply> | null = null
        try { said = JSON.parse(head.subarray(0, end).toString()) as Challenge | GreetingReply } catch { /* someone else's words */ }
        head = head.subarray(end + 1)
        if (!isGreeted && typeof said?.challenge === 'string') {
          isGreeted = true
          socket.write(`${JSON.stringify({ proof: proofOf(address, 'app', said.challenge), hello, isHolding } satisfies Greeting)}\n`)
          continue
        }
        if (!isGreeted || !isProven(address, 'reader', hello, said?.proof)) { leave('stranger'); return }
        if (said?.isLater) { leave('later'); return }
        clearTimeout(timer)
        socket.off('data', hear).off('close', isGone)
        socket.pause()
        if (head.length) socket.unshift(head)
        resolve(socket)
        return
      }
    }
    // Someone may be there although the call did not get through, for example when too many call at once.
    socket.on('error', ({ code }: NodeJS.ErrnoException) => { if (!isConnected && code !== 'ENOENT' && code !== 'ECONNREFUSED') leave('stranger') })
    socket.on('connect', () => { isConnected = true }).on('close', isGone).on('data', hear)
  })
}

type Frame = { id?: string | number | null; ok?: boolean }

/// For an app that reads only what a question needs, like the menu bar: while another app holds the whole history, the
/// answers come from there.
export class SharedAnswers {
  private address: Promise<SharedAddress | null> | undefined
  private socket: Socket | null = null
  private triesAgainAt = 0

  /// Asks and passes on what is said until the answer is there. False when nobody could answer.
  async ask(question: { id: string | number; args: string[] }, tell: (frame: Frame) => void): Promise<boolean> {
    const socket = this.socket?.destroyed === false ? this.socket : await this.join()
    if (!socket) return false
    return new Promise(resolve => {
      let rest = ''
      const hear = (chunk: string): void => {
        const lines = (rest + chunk).split('\n')
        rest = lines.pop()!
        for (const line of lines) {
          const frame = JSON.parse(line) as Frame
          if (frame.id !== question.id) continue
          tell(frame)
          if (frame.ok !== undefined) end(true)
        }
      }
      const isGone = (): void => end(false)
      const isSilent = (): void => { this.leaveAlone(); socket.destroy() }
      const end = (isAnswered: boolean): void => { socket.off('data', hear).off('close', isGone).setTimeout(0, isSilent); resolve(isAnswered) }
      socket.on('data', hear).on('close', isGone).setTimeout(SILENT_MS, isSilent).resume()
      socket.write(`${JSON.stringify(question)}\n`)
    })
  }

  private leaveAlone(): void { this.triesAgainAt = Date.now() + LEAVE_ALONE_MS }

  private async join(): Promise<Socket | null> {
    if (Date.now() < this.triesAgainAt) return null
    const address = await (this.address ??= sharedAddress())
    if (!address) return null
    const joined = await joinSharedReader(address, false)
    if (joined === 'stranger') this.leaveAlone()
    if (typeof joined === 'string') return null
    joined.setEncoding('utf8')
    return this.socket = joined
  }
}
