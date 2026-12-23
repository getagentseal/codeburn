/// The running program: takes input, keeps the state and the data, and draws a frame when something changed.

import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { type CoreTimes, coreTimes, readComputer } from './data/computer.js'
import { emptyData, FINDINGS_KEY, needs, type Scope, scopeArgs, toolsOf } from './data/data.js'
import type { SessionView } from './data/period.js'
import { newerPlans, planViews, readPlansFrom, storedPlans, withToolsInUse } from './data/plans.js'
import { ownCommand, Server } from './data/server.js'
import { Store } from './data/store.js'
import type { Screen } from './draw/screen.js'
import { dayKey } from './draw/numbers.js'
import { createTheme, type Theme } from './draw/theme.js'
import { clickAt, frame, shownState } from './frame.js'
import { characters, type Choices, colorDepth, lookFromEnv, saveChoices, savedChoices } from './io/colors.js'
import { type Input, InputParser } from './io/input.js'
import { Painter } from './io/paint.js'
import { TerminalSession } from './io/session.js'
import { actionFor } from './keys.js'
import { detailsWidth, sessionBeside } from './pages/sessions.js'
import { isSmall, listedSessions, scopeWords, sessionByKey, WIDTH } from './panels/context.js'
import { type Action, type Effect, initialState, type PeriodId, reduce, type State } from './state.js'

const SECOND = 1000, COMPUTER_EVERY = 2 * SECOND, PLANS_EVERY = 60 * SECOND
/// How long the terminal gets to name its background color before the first frame.
const BACKGROUND_WAIT = 120
/// Moving through a list with the keys does not read every session on the way.
const LOOK_WAIT = 300
/// This long without a new size, and the window has the one it was pulled to.
const RESIZE_ENDS = 200
const INTERRUPTED = 130

export type Start = { period: PeriodId; scope: Scope }

export class App {
  private state: State
  private readonly server = new Server()
  private store: Store
  /// What was read about all tools, and about each one that was chosen.
  private readonly stores = new Map<string, Store>()
  private readonly parser = new InputParser()
  private readonly terminal: TerminalSession
  private readonly painter: Painter
  private readonly depth = colorDepth()
  private readonly chars = characters()
  private background: string | null = null
  private screen: Screen | null = null
  private drawnFrom: unknown[] = []
  private readonly timers: NodeJS.Timeout[] = []
  private unfinished: NodeJS.Timeout | undefined
  private resizing: NodeJS.Timeout | undefined
  private isDrawing = false
  private isReady = false
  private isBlocked = false
  private isLent = false
  /// The program that has the terminal while it is lent.
  private guest: ChildProcess | null = null
  private isReadingComputer = false
  private isReadingLimits = false
  private limitsReadAt: Date | null = null
  private today = dayKey(new Date())
  private cores: CoreTimes = coreTimes()
  private mouseOn = true
  private looked: { id: string; at: number } | null = null

  constructor(private readonly start: Start, choices: Choices) {
    this.state = initialState({ period: start.period, ...choices })
    this.store = this.storeOf(start.scope.provider)
    this.terminal = new TerminalSession({
      onInput: chunk => this.receive(chunk),
      onResize: () => this.resized(),
      // Ctrl+C is meant for the program that has the terminal. Everything else means both.
      onSignal: code => { if (!this.guest || code !== INTERRUPTED) this.quit(code) },
    })
    this.painter = new Painter(text => {
      if (process.stdout.write(text)) return
      this.isBlocked = true
      process.stdout.once('drain', () => { this.isBlocked = false; this.draw() })
    })
  }

  private storeOf(provider: string): Store {
    let store = this.stores.get(provider)
    if (!store) {
      store = new Store(this.server, emptyData({ ...this.start.scope, provider }), () => { this.refresh(); this.draw() })
      this.stores.set(provider, store)
    }
    return store
  }

  /// The plans and this computer are the same for every tool.
  private showTool(tool: string): void {
    const { data } = this.store, { plans, computer, money, firstDay } = data
    this.store = this.storeOf(tool)
    this.store.set({ plans, computer, ...(this.store.data.periods.today ? {} : { money, firstDay }), tools: data.scope.provider === 'all' ? toolsOf(data) : data.tools })
  }

  static async open(start: Start): Promise<void> {
    const app = new App(start, await savedChoices())
    app.run()
    // Ends in `quit`, together with the process.
    await new Promise(() => {})
  }

  private run(): void {
    this.terminal.start()
    process.on('uncaughtException', error => this.fail(error))
    process.on('unhandledRejection', error => this.fail(error))
    const ready = (): void => { this.isReady = true; this.draw() }
    if (this.depth === 'none' || this.depth === '16') ready()
    else setTimeout(ready, BACKGROUND_WAIT)
    void this.readStoredPlans()
    this.refresh()
    this.timers.push(
      setInterval(() => { this.refresh(); this.draw() }, SECOND),
      setInterval(() => void this.watchComputer(), COMPUTER_EVERY),
      setInterval(() => void this.readStoredPlans(), PLANS_EVERY),
    )
  }

  private resized(): void {
    this.state = { ...this.state, message: '', mouse: null }
    this.painter.forget()
    this.refresh()
    this.draw()
    clearTimeout(this.resizing)
    this.resizing = setTimeout(() => { this.painter.wipe(); this.draw() }, RESIZE_ENDS)
  }

  private receive(chunk: Buffer): void {
    if (this.isLent) return
    clearTimeout(this.unfinished)
    this.handle(this.parser.feed(chunk))
    if (this.parser.wait !== null) this.unfinished = setTimeout(() => this.handle(this.parser.settle()), this.parser.wait)
  }

  private handle(inputs: Input[]): void {
    for (const input of inputs) {
      if (input.kind === 'background') { this.background = input.color; this.painter.forget(); this.draw(); continue }
      if (input.kind === 'key' && input.key === 'suspend') { this.terminal.suspend(() => { this.painter.forget(); this.draw() }); continue }
      if (input.kind === 'key' && input.key === 'redraw') { this.painter.forget(); this.draw(); continue }
      if (input.kind === 'key' && input.key === 'interrupt') { this.quit(INTERRUPTED); return }
      // Several keys can come at once, and each acts on what the one before it changed.
      const screen = this.frame(), action = actionFor(input, shownState(this.state, screen.width, screen.height), screen, this.store.data)
      if (action) this.act(action)
    }
  }

  private act(action: Action): void {
    const { theme, unit, hidden } = this.state
    this.state = reduce(this.state, action)
    if (this.state.theme !== theme || this.state.unit !== unit || this.state.hidden !== hidden) saveChoices(this.state).catch(() => this.say('Your choice could not be saved.'))
    // First, because another tool needs other data.
    if (action.do === 'effect') this.runEffect(action.effect)
    // The mouse moves often, and needs no other data.
    if (action.do !== 'point') this.refresh()
    this.draw()
  }

  private say(message: string): void { this.act({ do: 'say', message }) }

  private runEffect(effect: Effect): void {
    switch (effect.run) {
      case 'quit': return this.quit(0)
      case 'readLimits': return void this.readLimits()
      case 'applyFix': return void this.applyFix(effect.finding)
      case 'showTool': return this.showTool(effect.tool)
      case 'toggleMouse':
        this.mouseOn = !this.mouseOn
        this.terminal.setMouse(this.mouseOn)
        this.state = { ...this.state, mouse: null }
        return this.say(this.mouseOn ? 'Mouse on.' : 'Mouse off: now it selects text as usual.')
    }
  }

  private async readLimits(): Promise<void> {
    if (this.isReadingLimits) return
    this.isReadingLimits = true
    this.say('Asking your tools for the limits...')
    try {
      const report = JSON.parse(await this.server.once(['quota', '--format', 'json'])), now = new Date(), plans = await readPlansFrom(report, now)
      this.limitsReadAt = now
      this.store.set({ plans })
      this.say(plans.some(plan => !plan.away) ? 'Limits read.' : 'No tool with a plan is signed in and open on this computer.')
    } catch (error) {
      this.say(`The limits could not be read: ${error instanceof Error ? error.message : String(error)}`)
    } finally { this.isReadingLimits = false }
  }

  /// `optimize --apply` shows the change and asks. It needs the terminal to itself for that.
  private async applyFix(finding: string): Promise<void> {
    if (this.isLent) return
    this.isLent = true
    await this.terminal.lend(async () => {
      const { bin, args } = ownCommand()
      const guest = this.guest = spawn(bin, [...args, 'optimize', '--apply', '--only', finding, '--period', '30days', ...scopeArgs(this.store.data.scope)], { stdio: 'inherit' })
      await Promise.race([once(guest, 'close'), once(guest, 'error').then(([error]) => process.stdout.write(`\n  ${String(error)}\n`))])
      this.guest = null
      process.stdout.write('\n  Press any key to go back.')
      if (await this.terminal.anyKey() === '\x03') this.quit(INTERRUPTED)
    })
    this.isLent = false
    this.painter.forget()
    this.store.forget(FINDINGS_KEY)
    this.refresh()
    this.draw()
  }

  private async readStoredPlans(): Promise<void> {
    const stored = await storedPlans().catch(() => [])
    this.store.set({ plans: newerPlans(this.store.data.plans, stored, this.limitsReadAt) })
  }

  private async watchComputer(): Promise<void> {
    const { width, height } = this.terminal.size
    if (this.isReadingComputer || this.isLent || !(this.state.page === 'live' || isSmall(width, height))) return
    this.isReadingComputer = true
    const { view, times } = await readComputer(this.cores)
    this.cores = times
    this.isReadingComputer = false
    this.store.set({ computer: view })
  }

  /// Asks for whatever the frame on screen lacks.
  private refresh(): void {
    if (this.isLent) return
    const { width, height } = this.terminal.size, { data } = this.store, state = shownState(this.state, width, height), now = new Date()
    // Every period ends today, so at midnight each of them is another one.
    if (this.today !== dayKey(now)) { this.today = dayKey(now); for (const store of this.stores.values()) store.forget() }
    this.store.update(needs(state, data, { small: isSmall(width, height), session: this.sessionLookedAt(state, width), now }))
  }

  private sessionLookedAt(state: State, width: number): SessionView | null {
    const { data } = this.store, open = state.overlay
    const session = open?.kind === 'session' ? sessionByKey({ state, data }, open.key) : state.page === 'sessions' && detailsWidth(width) ? sessionBeside(state, listedSessions({ state, data })) : null
    if (!session) { this.looked = null; return null }
    if (this.looked?.id !== session.id) {
      this.looked = { id: session.id, at: Date.now() }
      setTimeout(() => this.refresh(), LOOK_WAIT)
    }
    return Date.now() - this.looked.at >= LOOK_WAIT ? session : null
  }

  private draw(): void {
    if (this.isDrawing || !this.isReady) return
    this.isDrawing = true
    setImmediate(() => {
      this.isDrawing = false
      if (!this.terminal.isActive || this.isBlocked) return
      this.painter.draw(this.frame())
      this.terminal.setTitle(this.title())
    })
  }

  /// The same frame again for the next key, as long as nothing it was drawn from has changed.
  private frame(): Screen {
    const now = new Date(), { data } = this.store, { width, height } = this.terminal.size
    const from = [this.state, data, width, height, this.background, this.mouseOn, Math.floor(now.getTime() / SECOND)]
    if (this.screen && from.every((value, i) => value === this.drawnFrom[i])) return this.screen
    this.drawnFrom = from
    return this.screen = frame(this.state, data, { width, height, theme: this.theme(), chars: this.chars, now, plans: planViews(withToolsInUse(data.plans, data.periods.month), now), mouse: this.mouseOn })
  }

  /// A color set shows itself while the mouse or the keys are on its name.
  private theme(): Theme {
    const isChoosing = this.state.overlay?.kind === 'menu' && this.state.overlay.menu === 'theme'
    const pointed = isChoosing && this.screen ? clickAt(this.screen, this.state)?.action : undefined
    const id = pointed?.do === 'theme' ? pointed.theme : this.state.theme, look = lookFromEnv()
    // Not knowing the background, the terminal's own colors are the only ones sure to be readable on it.
    const depth = this.depth === 'none' || this.depth === '16' || this.background || look ? this.depth : '16'
    return createTheme(id, depth, this.background ?? (look === 'light' ? '#ffffff' : null))
  }

  private title(): string {
    const { data } = this.store, today = data.periods.today, part = scopeWords({ data })
    return today ? `CodeBurn: ${today.atLeast ? `${this.chars.atLeast} ` : ''}${data.money.full(today.cost)} today${part && `, ${part}`}` : 'CodeBurn'
  }

  private quit(code: number): void {
    for (const timer of this.timers) clearInterval(timer)
    this.guest?.kill()
    this.terminal.stop()
    this.server.close()
    process.exit(code)
  }

  private fail(error: unknown): void {
    this.guest?.kill()
    this.terminal.stop()
    this.server.close()
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    process.exit(1)
  }
}
