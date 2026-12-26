/// Asks CodeBurn for its JSON. A resident `codeburn serve` child does the reading, so the screen never waits for
/// a file; what `serve` does not answer runs once as a command of its own.

import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

import type { HistoryState } from '../../held-history.js'

type Pending = { resolve: (output: string) => void; reject: (error: Error) => void }

/// How long to wait for a sign of life. A `serve` at work gives one every few seconds, except while it reads a large
/// history for its first answer. A command of its own says nothing until it is done.
const PATIENCE = { first: 600_000, silence: 45_000, command: 120_000, grace: 15_000 }

/// Ends a process whose time is up. After sleep or Ctrl+Z the time is up at once, while its answer is still waiting to
/// be read or needs a little longer, so there is a second, shorter wait. Gives back how to call it off.
function endAfter(child: ChildProcess, ms: number, grace: number): () => void {
  let timer = setTimeout(() => { timer = setTimeout(() => child.kill('SIGKILL'), grace) }, ms)
  return () => clearTimeout(timer)
}

/// The command that started this process, so both always run the same CodeBurn.
export function ownCommand(): { bin: string; args: string[] } {
  return { bin: process.execPath, args: [...process.execArgv, process.argv[1]!] }
}

export class Server {
  private child: ChildProcess | null = null
  private readonly pending = new Map<number, Pending>()
  private readonly commands = new Set<ChildProcess>()
  private lastId = 0
  private hasAnswered = false
  /// Whether the child told how far its history is read.
  private isHeld = false
  private lastWord = 0
  private stopWaiting = (): void => {}
  /// Hears how far the reading of the history is.
  onHistory = (_: HistoryState): void => {}

  constructor(private readonly command = ownCommand(), private readonly patience = PATIENCE) {}

  ask(args: string[]): Promise<string> {
    const child = this.child ?? this.start()
    return new Promise((resolve, reject) => {
      this.pending.set(++this.lastId, { resolve, reject })
      this.expectWord()
      child.stdin!.write(`${JSON.stringify({ id: this.lastId, args })}\n`)
    })
  }

  /// Runs a command that `serve` does not answer and gives back what it printed.
  once(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.command.bin, [...this.command.args, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }), stopWaiting = endAfter(child, this.patience.command, this.patience.grace)
      this.commands.add(child)
      const out: Buffer[] = [], errors: Buffer[] = []
      child.stdout.on('data', chunk => out.push(chunk))
      child.stderr.on('data', chunk => errors.push(chunk))
      child.on('error', reject)
      child.on('close', code => {
        stopWaiting()
        this.commands.delete(child)
        if (code === 0) resolve(Buffer.concat(out).toString())
        else reject(new Error(code === null ? 'it took too long' : lastLine(Buffer.concat(errors).toString()) || `codeburn ${args[0]} ended with ${code}`))
      })
    })
  }

  /// Lets the child finish saving what it read; it ends by itself once nobody listens. The other commands only read.
  close(): void {
    this.stopWaiting()
    for (const child of this.commands) child.kill('SIGKILL')
    // Nobody would be there to end one that hangs.
    if (this.pending.size && Date.now() - this.lastWord > this.patience.silence) this.child?.kill('SIGKILL')
    this.child?.stdin?.end()
    this.child?.stdout?.destroy()
    this.child?.unref()
    this.child = null
  }

  private start(): ChildProcess {
    const child = spawn(this.command.bin, [...this.command.args, 'serve', '--stdio'], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, CODEBURN_SERVE_HOLD: '1', CODEBURN_PROGRESS: '1' },
      // Whoever closes the window ends everything in it, and what was read is not saved yet.
      detached: process.platform !== 'win32',
    })
    this.child = child
    this.hasAnswered = this.isHeld = false
    const lost = (error: Error): void => {
      if (this.child !== child) return
      this.child = null
      this.stopWaiting()
      for (const waiting of this.pending.values()) waiting.reject(error)
      this.pending.clear()
    }
    child.on('error', lost)
    child.on('exit', code => lost(new Error(code === null ? 'it stopped answering' : `codeburn serve ended with ${code}`)))
    child.stdin.on('error', lost)
    createInterface({ input: child.stdout }).on('line', line => this.answer(line))
    return child
  }

  /// Starts waiting anew for a sign of life, as long as something was asked.
  private expectWord(): void {
    this.stopWaiting()
    this.lastWord = Date.now()
    if (this.pending.size && this.child) this.stopWaiting = endAfter(this.child, this.hasAnswered ? this.patience.silence : this.patience.first, this.patience.grace)
  }

  private answer(line: string): void {
    let message: { id?: number; ok?: boolean; output?: string; error?: string; history?: HistoryState; ready?: boolean }
    try { message = JSON.parse(line) } catch { return }
    const waiting = message.id === undefined ? undefined : this.pending.get(message.id)
    if (message.ok !== undefined && message.id !== undefined) this.pending.delete(message.id)
    this.hasAnswered ||= message.ok === true
    this.expectWord()
    this.isHeld ||= message.history !== undefined
    // Another version of CodeBurn, which reads what each question needs.
    if (message.ready && !this.isHeld) this.onHistory({ from: -Infinity, version: 0, reading: null, isFirstTime: false })
    if (message.history) this.onHistory(message.history)
    if (message.ok === undefined) return
    if (message.ok && message.output !== undefined) waiting?.resolve(message.output)
    else waiting?.reject(new Error(message.error ?? 'no answer'))
  }
}

const lastLine = (text: string): string => text.trim().split('\n').at(-1) ?? ''
