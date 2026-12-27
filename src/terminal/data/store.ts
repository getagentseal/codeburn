/// Keeps the data current: asks one question at a time, the most urgent first, and keeps old answers on screen until
/// new ones are there.

import type { Data, Need } from './data.js'

type Asker = { ask: (args: string[]) => Promise<string>; once: (args: string[]) => Promise<string> }
type Asked = { at: number; took: number; failed: boolean; version?: number }

const RETRY_AFTER = 30_000
/// Reading again takes at most a tenth of the time, however long the history is.
const REST_AFTER_ANSWER = 10

export class Store {
  private asked = new Map<string, Asked>()
  private readonly busy = { server: false, alone: false }

  constructor(private readonly asker: Asker, public data: Data, private readonly changed: () => void, private readonly clock: () => number = Date.now) {}

  /// Starts what is due. Safe to call at any time.
  update(needs: Need[]): void {
    for (const lane of ['server', 'alone'] as const) {
      if (this.busy[lane]) continue
      const next = needs.find(need => (need.alone ? 'alone' : 'server') === lane && this.isDue(need))
      if (next) void this.fetch(next, lane)
    }
  }

  /// Makes one answer old, or all of them, so that they are asked for again. An answer still on its way is old already.
  forget(key?: string): void { this.asked = new Map(key === undefined ? [] : [...this.asked].filter(([other]) => other !== key)) }

  set(change: Partial<Data>): void {
    this.data = { ...this.data, ...change }
    this.changed()
  }

  private isDue({ key, maxAge, version }: Need): boolean {
    const last = this.asked.get(key)
    if (!last || (!last.failed && version !== undefined && version !== last.version)) return true
    return this.clock() - last.at >= (last.failed ? RETRY_AFTER : Math.max(maxAge, last.took * REST_AFTER_ANSWER))
  }

  private async fetch(need: Need, lane: 'server' | 'alone'): Promise<void> {
    this.busy[lane] = true
    const { asked } = this, started = this.clock(), { [need.key]: _, ...failures } = this.data.failures
    let change: Partial<Data>, failed = false
    try {
      const output = await (need.alone ? this.asker.once(need.args) : this.asker.ask(need.args))
      change = { ...need.take(this.data, JSON.parse(output), new Date(this.clock())), failures }
    } catch (error) {
      failed = true
      change = { failures: { ...failures, [need.key]: error instanceof Error ? error.message : String(error) } }
    }
    const now = this.clock()
    asked.set(need.key, { at: now, took: now - started, failed, version: need.version })
    this.busy[lane] = false
    this.set(change)
  }
}
