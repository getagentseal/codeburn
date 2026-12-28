import type { ScanProgressEvent } from './parser.js'
import type { SharedReading } from './session-cache.js'

/// How many bytes of the session files are read, over all tools, and which tool it is on.
export class ReadingMeter {
  private readonly tools = new Map<string, { done: number; total: number }>()
  private tool: string | undefined
  private isElsewhere = false

  hear(event: ScanProgressEvent): void {
    if (event.kind === 'providers') {
      this.tools.clear()
      this.tool = undefined
      this.isElsewhere = event.isElsewhere === true
      for (const [tool, total] of Object.entries(event.bytes ?? {})) this.tools.set(tool, { done: 0, total })
    } else if (event.kind === 'tick' && event.bytes) this.tools.set(event.provider, event.bytes)
    else if (event.kind === 'provider') {
      this.tool = event.state === 'start' ? event.provider : undefined
      const tool = this.tools.get(event.provider)
      if (tool && event.state !== 'start') this.tools.set(event.provider, { done: tool.total, total: tool.total })
    }
  }

  get bytes(): { done: number; total: number } {
    return [...this.tools.values()].reduce((sum, { done, total }) => ({ done: sum.done + done, total: sum.total + total }), { done: 0, total: 0 })
  }

  get reading(): SharedReading & { isElsewhere?: true } {
    return { ...this.bytes, ...(this.tool && { tool: this.tool }), ...(this.isElsewhere && { isElsewhere: true as const }) }
  }
}
