/// Asks CodeBurn for its JSON. A resident `codeburn serve` child does the reading, so the screen never waits for
/// a file; what `serve` does not answer runs once as a command of its own.

import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

type Pending = { resolve: (output: string) => void; reject: (error: Error) => void }

/// The command that started this process, so both always run the same CodeBurn.
export function ownCommand(): { bin: string; args: string[] } {
  return { bin: process.execPath, args: [...process.execArgv, process.argv[1]!] }
}

export class Server {
  private child: ChildProcess | null = null
  private readonly pending = new Map<number, Pending>()
  private lastId = 0

  constructor(private readonly command = ownCommand()) {}

  ask(args: string[]): Promise<string> {
    const child = this.child ?? this.start()
    return new Promise((resolve, reject) => {
      this.pending.set(++this.lastId, { resolve, reject })
      child.stdin!.write(`${JSON.stringify({ id: this.lastId, args })}\n`)
    })
  }

  /// Runs a command that `serve` does not answer and gives back what it printed.
  once(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.command.bin, [...this.command.args, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      const out: Buffer[] = [], errors: Buffer[] = []
      child.stdout.on('data', chunk => out.push(chunk))
      child.stderr.on('data', chunk => errors.push(chunk))
      child.on('error', reject)
      child.on('close', code => code === 0 ? resolve(Buffer.concat(out).toString()) : reject(new Error(lastLine(Buffer.concat(errors).toString()) || `codeburn ${args[0]} ended with ${code}`)))
    })
  }

  /// Lets the child finish saving what it read; it ends by itself once nobody listens.
  close(): void {
    this.child?.stdin?.end()
    this.child?.stdout?.destroy()
    this.child?.unref()
    this.child = null
  }

  private start(): ChildProcess {
    const child = spawn(this.command.bin, [...this.command.args, 'serve', '--stdio'], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env, CODEBURN_SERVE_PROGRESSIVE: '1' },
    })
    this.child = child
    const lost = (error: Error): void => {
      if (this.child === child) this.child = null
      for (const waiting of this.pending.values()) waiting.reject(error)
      this.pending.clear()
    }
    child.on('error', lost)
    child.on('exit', code => lost(new Error(`codeburn serve ended with ${code ?? 'a signal'}`)))
    child.stdin.on('error', lost)
    createInterface({ input: child.stdout }).on('line', line => this.answer(line))
    return child
  }

  private answer(line: string): void {
    let message: { id?: number; ok?: boolean; output?: string; error?: string }
    try { message = JSON.parse(line) } catch { return }
    if (message.ok === undefined || message.id === undefined) return
    const waiting = this.pending.get(message.id)
    this.pending.delete(message.id)
    if (message.ok && message.output !== undefined) waiting?.resolve(message.output)
    else waiting?.reject(new Error(message.error ?? 'no answer'))
  }
}

const lastLine = (text: string): string => text.trim().split('\n').at(-1) ?? ''
