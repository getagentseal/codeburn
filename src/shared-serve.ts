/// The one process that holds the history for every open app: `codeburn serve`, with a socket where the app would be.
/// It is there as long as an app wants the whole history. One that only asks now and then does not keep it.

import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { createInterface, type Interface } from 'node:readline'
import { Worker } from 'node:worker_threads'

import type { Command } from 'commander'

import { withLock } from './act/journal.js'
import type { HistoryState } from './held-history.js'
import { PROGRESS_LINE_PREFIX } from './parser.js'
import { requestIdOf, runServe, SERVE_HOLD_ENV, type ServeApp, type ServeHost, type ServeTransport } from './serve.js'
import { type Challenge, GOODBYE, type Greeting, type GreetingReply, isProven, joinSharedReader, proofOf, type SharedAddress, sharedAddress } from './shared-reader.js'

/// An app that starts its child again is back within a second.
const LAST_APP_MS = 3_000
/// The one that started this process is on its way.
const FIRST_APP_MS = 15_000
const GREETING_MS = 10_000
/// Apps take ten seconds and more of silence for a sign that something hangs.
const BEAT_MS = 10_000
/// A quarter of an hour without an answer or a word on the history: it hangs, and the next start will do better. Beats
/// and not time, because a computer sleeps too.
const MOST_SILENT_BEATS = 90
/// An app that stopped reading its answers must not fill the memory of all the others.
const MOST_UNREAD_BYTES = 256 * 1024 * 1024
const STILL_THERE = `${PROGRESS_LINE_PREFIX}${JSON.stringify({ kind: 'keepalive' })}\n`

type App = ServeApp & { socket: Socket; isHolding: boolean; isLeaving: boolean; asked: Set<string | number> }

function send(socket: Socket, frame: unknown): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`)
  if (socket.writableLength > MOST_UNREAD_BYTES) socket.destroy()
}

class SharedTransport implements ServeTransport {
  private readonly apps = new Set<App>()
  private openWith!: (host: ServeHost) => void
  /// Whoever calls earlier waits.
  private readonly host = new Promise<ServeHost>(resolve => { this.openWith = resolve })
  private history: { history: HistoryState } | undefined
  private isOver = false
  private ending: NodeJS.Timeout | undefined
  private silentBeats = 0
  private close = (): void => {}
  readonly closed = new Promise<void>(resolve => { this.close = resolve })
  // While a question is answered `process.exit` only ends the question.
  private readonly exit = process.exit.bind(process)

  constructor(private readonly address: SharedAddress, private readonly server: Server) {
    server.on('connection', socket => this.greet(socket))
    setInterval(() => this.beat(), BEAT_MS).unref()
  }

  open(host: ServeHost): void {
    this.openWith(host)
    this.endWithoutApps(FIRST_APP_MS)
  }

  tell(frame: { history: HistoryState }): void {
    this.silentBeats = 0
    this.history = frame
    for (const app of this.apps) if (app.isHolding) app.write(frame)
  }

  private greet(socket: Socket): void {
    const challenge = randomBytes(16).toString('hex'), tooLate = setTimeout(() => socket.destroy(), GREETING_MS)
    socket.on('error', () => {}).on('close', () => clearTimeout(tooLate))
    // What goes wrong with the socket comes up here too, and would end this process.
    const lines = createInterface({ input: socket, crlfDelay: Infinity }).on('error', () => socket.destroy())
    lines.once('line', line => {
      clearTimeout(tooLate)
      this.welcome(socket, lines, line, challenge).catch(() => socket.destroy())
    })
    send(socket, { challenge } satisfies Challenge)
  }

  private async welcome(socket: Socket, lines: Interface, line: string, challenge: string): Promise<void> {
    const { hello, proof, isHolding } = JSON.parse(line) as Greeting, host = await this.host
    // An app that keeps nothing can read for itself, so it gets nothing that is not complete.
    const isWelcome = (): boolean => isHolding || host.isWhole()
    if (this.isOver || socket.destroyed || !isWelcome()) { socket.destroy(); return }
    send(socket, { proof: proofOf(this.address, 'reader', hello) } satisfies GreetingReply)
    // Whoever has another secret finds that out from the proof above.
    if (!isProven(this.address, 'app', challenge, proof)) { socket.destroySoon(); return }
    const app: App = {
      socket, isHolding, isLeaving: false, asked: new Set(), isGone: () => socket.destroyed,
      write: frame => {
        const { id, ok } = frame as { id?: string | number; ok?: boolean }
        if (ok !== undefined && !isWelcome()) socket.destroy()
        send(socket, frame)
        if (ok === undefined || id === undefined) return
        this.silentBeats = 0
        app.asked.delete(id)
        this.dismiss(app)
      },
    }
    this.apps.add(app)
    socket.on('close', () => { this.apps.delete(app); this.endWithoutApps() })
    lines.on('line', line => this.hear(app, line, host))
    if (!isHolding) return
    clearTimeout(this.ending)
    host.joined()
    // What it is told first says that the history is held here, so `ready` comes after it.
    app.write(this.history)
    app.write({ ready: true, pid: process.pid })
  }

  private hear(app: App, line: string, host: ServeHost): void {
    if (app.isLeaving) return
    if (line === GOODBYE) {
      app.isLeaving = true
      this.dismiss(app)
      this.endWithoutApps()
      return
    }
    const id = requestIdOf(line)
    if (id !== null) {
      // What somebody who left had waited for does not count.
      if (![...this.apps].some(({ asked }) => asked.size)) this.silentBeats = 0
      app.asked.add(id)
    }
    if (app.isHolding || host.isRecent()) host.take(line, app)
    // It is not told of news, so its question waits for them when what is held is old.
    else void host.catchUp().then(() => host.take(line, app))
  }

  /// Once it has every answer it asked for.
  private dismiss(app: App): void {
    if (app.isLeaving && app.asked.size === 0) app.socket.end(`${GOODBYE}\n`)
  }

  private endWithoutApps(afterMs = LAST_APP_MS): void {
    if (this.isOver || [...this.apps].some(app => app.isHolding && (!app.isLeaving || app.asked.size > 0))) return
    clearTimeout(this.ending)
    this.ending = setTimeout(() => {
      this.isOver = true
      this.server.close()
      this.close()
    }, afterMs)
  }

  private beat(): void {
    const waiting = [...this.apps].filter(({ asked }) => asked.size)
    this.silentBeats = waiting.length ? this.silentBeats + 1 : 0
    if (this.silentBeats > MOST_SILENT_BEATS) this.exit(1)
    for (const app of waiting) for (const id of app.asked) app.write({ id, progress: STILL_THERE })
  }
}

const listen = (server: Server, path: string): Promise<boolean> => new Promise(resolve => {
  server.once('error', () => resolve(false)).listen(path, () => resolve(true))
})

/// False when another process has the address already.
async function takeAddress(server: Server, address: SharedAddress): Promise<boolean> {
  const { path, folder } = address
  // A process that was killed leaves its socket behind. One at a time, so that nobody removes a new one.
  return process.platform === 'win32' ? await listen(server, path) : await withLock(folder, async () => {
    if (await joinSharedReader(address, false) !== 'nobody') return false
    await rm(path, { force: true })
    return listen(server, path)
  }).catch(() => false)
}

/// No app watches over this process, so a second thread looks whether the first one still moves. It counts looks and not
/// time, like the beats.
export function endWhenStuck(lookEveryMs = 30_000, mostLooks = 10): void {
  const moves = new Int32Array(new SharedArrayBuffer(4))
  setInterval(() => Atomics.add(moves, 0, 1), lookEveryMs / 2).unref()
  new Worker(`
    const { moves, lookEveryMs, mostLooks } = require('node:worker_threads').workerData
    let last = -1, looks = 0
    setInterval(() => {
      const now = Atomics.load(moves, 0)
      looks = now === last ? looks + 1 : 0
      last = now
      if (looks >= mostLooks) process.kill(process.pid, 'SIGKILL')
    }, lookEveryMs)
  `, { eval: true, execArgv: [], workerData: { moves, lookEveryMs, mostLooks } }).unref()
}

export async function runSharedServe(buildProgram: () => Command, name?: string): Promise<void> {
  process.env[SERVE_HOLD_ENV] = process.env['CODEBURN_PROGRESS'] = '1'
  const address = await sharedAddress(name)
  if (!address) throw new Error('no place for a shared reader')
  const server = createServer(), transport = new SharedTransport(address, server)
  if (!await takeAddress(server, address)) return
  endWhenStuck()
  await runServe(buildProgram, transport)
}
