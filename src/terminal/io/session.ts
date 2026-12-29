/// Takes the terminal over and gives it back exactly as it was, however the program ends.

import { once } from 'node:events'
import { patchStdoutForWindows } from '../../ink-win.js'

const ENTER = '\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[22;2t\x1b[2J'
const LEAVE = '\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[23;2t\x1b[0m\x1b[?1049l'
const MOUSE_ON = '\x1b[?1000h\x1b[?1003h\x1b[?1006h', MOUSE_OFF = '\x1b[?1006l\x1b[?1003l\x1b[?1000l'
const ASK_BACKGROUND = '\x1b]11;?\x07'

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
/// What a shell expects after each signal.
const EXIT_CODES: Record<typeof SIGNALS[number], number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }

export type Handlers = { onInput: (chunk: Buffer) => void; onResize: () => void; onSignal: (code: number) => void }

export class TerminalSession {
  private active = false
  private mouse = true
  private title = ''
  private readonly listeners: Array<() => void> = []

  constructor(private readonly handlers: Handlers, private readonly input = process.stdin, private readonly output = process.stdout) {}

  /// False while the shell or another program has the terminal.
  get isActive(): boolean { return this.active }

  get size(): { width: number; height: number } { return { width: this.output.columns || 80, height: this.output.rows || 24 } }

  start(): void {
    patchStdoutForWindows()
    const leave = (): void => this.leave(), resize = (): void => this.handlers.onResize()
    process.on('exit', leave)
    const gone = (): void => this.handlers.onSignal(EXIT_CODES.SIGHUP)
    this.input.on('data', this.handlers.onInput)
    this.input.on('end', gone)
    this.output.on('resize', resize)
    this.listeners.push(() => { process.off('exit', leave); this.input.off('data', this.handlers.onInput); this.input.off('end', gone); this.output.off('resize', resize) })
    for (const signal of SIGNALS) {
      const stop = (): void => this.handlers.onSignal(EXIT_CODES[signal])
      process.on(signal, stop)
      this.listeners.push(() => process.off(signal, stop))
    }
    this.enter()
    this.output.write(ASK_BACKGROUND)
  }

  stop(): void {
    this.leave()
    // Raw as well while a question of our own waited for its key.
    try { this.input.setRawMode(false) } catch { /* the terminal is already gone */ }
    for (const remove of this.listeners.splice(0)) remove()
  }

  /// Lets another program have the terminal until `run` is done.
  async lend(run: () => Promise<void>): Promise<void> {
    this.leave()
    try { await run() } finally { this.enter() }
  }

  /// Waits for one key after another program had the terminal. Raw, or Ctrl+D would end the input for good.
  async anyKey(): Promise<string> {
    this.input.setRawMode(true)
    this.input.resume()
    return String((await once(this.input, 'data'))[0])
  }

  /// Ctrl+Z: gives the terminal back to the shell until `fg`.
  suspend(resumed: () => void): void {
    if (process.platform === 'win32') return
    this.leave()
    // The whole group, or a wrapper such as npx would keep the shell waiting. The timer stands still while stopped,
    // and still brings the screen back where nothing can stop this program.
    process.kill(0, 'SIGTSTP')
    setTimeout(() => { this.enter(); resumed() }, 100)
  }

  setMouse(on: boolean): void {
    this.mouse = on
    this.output.write(on ? MOUSE_ON : MOUSE_OFF)
  }

  /// The title of the terminal tab.
  setTitle(title: string): void {
    if (title === this.title) return
    this.title = title
    this.output.write(`\x1b]2;${title.replace(/[\x00-\x1f\x7f-\x9f]/g, '')}\x07`)
  }

  private enter(): void {
    if (this.active) return
    this.active = true
    this.title = ''
    this.input.setRawMode(true)
    this.input.resume()
    this.output.write(ENTER + (this.mouse ? MOUSE_ON : ''))
  }

  private leave(): void {
    if (!this.active) return
    this.active = false
    // Off even when it was never on: a mouse left on would type nonsense into the shell.
    try { this.output.write(MOUSE_OFF + LEAVE); this.input.setRawMode(false) } catch { /* the terminal is already gone */ }
    this.input.pause()
  }
}
