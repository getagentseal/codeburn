// Runs the real agy runner under plain node (bundled, no tsx in between) against a fake program
// that ignores the stop signal and starts a sleeping grandchild holding the output pipe.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

const FAKE = `#!/bin/sh
trap '' TERM INT HUP
here=$(dirname "$0")
sleep 60 &
echo $! > "$here/grandchild"
echo $$ > "$here/child"
wait
`
// Prints its answer and exits at once, leaving a background program holding the output pipe.
const EXITS_EARLY = `#!/bin/sh
here=$(dirname "$0")
sleep 60 &
echo $! > "$here/grandchild"
echo '{"status":"SUCCESS"}'
exit 0
`
const PARENT = `import { runAgyUsage } from './runner.mjs'
const [file, stopAfterMs, killAfterMs] = process.argv.slice(2)
const run = await runAgyUsage(file, { PATH: '/usr/bin:/bin' }, { stopAfterMs: Number(stopAfterMs), killAfterMs: Number(killAfterMs) })
process.stdout.write(JSON.stringify(run))
`
// Stops itself the moment agy has started, before runAgyUsage returns to the event loop.
const STOPS_AT_START = `import { writeFileSync } from 'node:fs'
import { runAgyUsage } from './runner.mjs'
const [file, sig] = process.argv.slice(2)
await runAgyUsage(file, { PATH: '/usr/bin:/bin' }, { stopAfterMs: 60_000, killAfterMs: 300 }, pid => { writeFileSync(file + '.pid', String(pid)); process.kill(process.pid, sig) })
`

// Reports the process listeners left behind when the start callback throws.
const THROWS_AT_START = `import { writeFileSync } from 'node:fs'
import { runAgyUsage } from './runner.mjs'
const [file] = process.argv.slice(2)
let message = ''
await runAgyUsage(file, { PATH: '/usr/bin:/bin' }, { stopAfterMs: 60_000, killAfterMs: 300 }, pid => { writeFileSync(file + '.pid', String(pid)); throw new Error('recorder failed') }).catch(error => { message = error.message })
const counts = ['SIGTERM', 'SIGINT', 'SIGHUP', 'exit'].map(name => process.listenerCount(name))
process.stdout.write(JSON.stringify({ message, counts }))
process.exit(0)
`

let root: string
const started: number[] = []

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (check()) return true
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return check()
}

function readPid(file: string): number {
  const pid = Number(readFileSync(file, 'utf8').trim())
  started.push(pid)
  return pid
}

function startParent(dir: string, stopAfterMs: number, killAfterMs: number, fake = 'agy'): { parent: ChildProcess; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }> } {
  mkdirSync(dir)
  copyFileSync(join(root, fake), join(dir, 'agy'))
  execFileSync('chmod', ['755', join(dir, 'agy')])
  const parent = spawn(process.execPath, [join(root, 'parent.mjs'), join(dir, 'agy'), String(stopAfterMs), String(killAfterMs)], { env: { ...process.env, HOME: dir }, stdio: ['ignore', 'pipe', 'inherit'] })
  started.push(parent.pid!)
  let stdout = ''
  parent.stdout!.on('data', chunk => { stdout += chunk })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string }>(resolve => {
    parent.on('exit', (code, signal) => resolve({ code, signal, stdout }))
  })
  return { parent, exited }
}

describe.skipIf(process.platform === 'win32')('agy never outlives the run', () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'codeburn-agy-runner-'))
    execFileSync(join(process.cwd(), 'node_modules', '.bin', 'esbuild'), [
      join(process.cwd(), 'src', 'quota', 'antigravity.ts'), '--bundle', '--platform=node', '--format=esm', '--log-level=warning', `--outfile=${join(root, 'runner.mjs')}`,
    ])
    writeFileSync(join(root, 'agy'), FAKE, { mode: 0o755 })
    writeFileSync(join(root, 'exits-early'), EXITS_EARLY, { mode: 0o755 })
    writeFileSync(join(root, 'parent.mjs'), PARENT)
    writeFileSync(join(root, 'stops-at-start.mjs'), STOPS_AT_START)
    writeFileSync(join(root, 'throws-at-start.mjs'), THROWS_AT_START)
  })

  afterEach(() => {
    for (const pid of started.splice(0)) {
      try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    }
  })

  afterAll(() => { rmSync(root, { recursive: true, force: true }) })

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s to CodeBurn ends agy and its grandchild, and CodeBurn exits from the signal', async sig => {
    const dir = join(root, sig)
    const { parent, exited } = startParent(dir, 60_000, 300)
    expect(await waitFor(() => existsSync(join(dir, 'child')) && existsSync(join(dir, 'grandchild')), 5_000)).toBe(true)
    const child = readPid(join(dir, 'child'))
    const grandchild = readPid(join(dir, 'grandchild'))
    parent.kill(sig)
    expect((await exited).signal).toBe(sig)
    expect(await waitFor(() => !alive(child) && !alive(grandchild), 5_000)).toBe(true)
  }, 15_000)

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s sent twice ends agy and its grandchild at once, and CodeBurn exits from the signal', async sig => {
    const dir = join(root, `twice-${sig}`)
    const { parent, exited } = startParent(dir, 60_000, 5_000)
    expect(await waitFor(() => existsSync(join(dir, 'child')) && existsSync(join(dir, 'grandchild')), 5_000)).toBe(true)
    const child = readPid(join(dir, 'child'))
    const grandchild = readPid(join(dir, 'grandchild'))
    parent.kill(sig)
    await new Promise(resolve => setTimeout(resolve, 100))
    parent.kill(sig)
    expect((await exited).signal).toBe(sig)
    expect(await waitFor(() => !alive(child) && !alive(grandchild), 3_000)).toBe(true)
  }, 15_000)

  // What the desktop app does when it quits: asks once, then kills CodeBurn 750 ms later, too late for it to end agy.
  it('a CodeBurn killed 750 ms after it was asked to stop has already ended an agy that ignores the request', async () => {
    const dir = join(root, 'app-quit')
    const { parent, exited } = startParent(dir, 10_000, 2_000)
    expect(await waitFor(() => existsSync(join(dir, 'child')) && existsSync(join(dir, 'grandchild')), 5_000)).toBe(true)
    const child = readPid(join(dir, 'child'))
    const grandchild = readPid(join(dir, 'grandchild'))
    parent.kill('SIGTERM')
    const killer = setTimeout(() => parent.kill('SIGKILL'), 750)
    expect((await exited).signal).toBe('SIGTERM')
    clearTimeout(killer)
    expect(await waitFor(() => !alive(child) && !alive(grandchild), 1_000)).toBe(true)
  }, 15_000)

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s arriving as agy starts still ends agy and everything in its group', async sig => {
    const dir = join(root, `at-start-${sig}`)
    mkdirSync(dir)
    copyFileSync(join(root, 'agy'), join(dir, 'agy'))
    const parent = spawn(process.execPath, [join(root, 'stops-at-start.mjs'), join(dir, 'agy'), sig], { env: { ...process.env, HOME: dir }, stdio: 'ignore' })
    started.push(parent.pid!)
    const exited = new Promise<NodeJS.Signals | null>(resolve => { parent.on('exit', (_code, signal) => resolve(signal)) })
    expect(await exited).toBe(sig)
    const group = Number(readFileSync(join(dir, 'agy.pid'), 'utf8'))
    started.push(-group)
    expect(await waitFor(() => !alive(-group), 5_000)).toBe(true)
  }, 15_000)

  it('a start callback that throws still ends agy and its group, and leaves no listeners', async () => {
    const dir = join(root, 'throws-at-start')
    mkdirSync(dir)
    copyFileSync(join(root, 'agy'), join(dir, 'agy'))
    const parent = spawn(process.execPath, [join(root, 'throws-at-start.mjs'), join(dir, 'agy')], { env: { ...process.env, HOME: dir }, stdio: ['ignore', 'pipe', 'inherit'] })
    started.push(parent.pid!)
    let stdout = ''
    parent.stdout!.on('data', chunk => { stdout += chunk })
    await new Promise(resolve => parent.on('exit', resolve))
    const group = Number(readFileSync(join(dir, 'agy.pid'), 'utf8'))
    started.push(-group)
    expect(JSON.parse(stdout)).toEqual({ message: 'recorder failed', counts: [0, 0, 0, 0] })
    expect(await waitFor(() => !alive(-group), 5_000)).toBe(true)
  }, 15_000)

  it('an agy that answers and exits is read at once, though a background program holds the pipe, and that program is ended', async () => {
    const dir = join(root, 'answered')
    const begun = Date.now()
    const { exited } = startParent(dir, 5_000, 300, 'exits-early')
    const result = await exited
    expect(Date.now() - begun).toBeLessThan(4_000)
    const run = JSON.parse(result.stdout)
    expect(run).toMatchObject({ timedOut: false, code: 0 })
    expect(JSON.parse(run.stdout)).toEqual({ status: 'SUCCESS' })
    const grandchild = readPid(join(dir, 'grandchild'))
    expect(await waitFor(() => !alive(grandchild), 5_000)).toBe(true)
  }, 15_000)

  it('a timeout with a grandchild holding the pipe leaves nothing behind', async () => {
    const dir = join(root, 'timeout')
    const { exited } = startParent(dir, 500, 300)
    expect(await waitFor(() => existsSync(join(dir, 'child')) && existsSync(join(dir, 'grandchild')), 5_000)).toBe(true)
    const child = readPid(join(dir, 'child'))
    const grandchild = readPid(join(dir, 'grandchild'))
    const result = await exited
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).timedOut).toBe(true)
    expect(await waitFor(() => !alive(child) && !alive(grandchild), 5_000)).toBe(true)
  }, 15_000)
})

// On Windows the fake is node itself: `node usage --json` runs usage.js from the folder agy starts in, the home folder.
// The grandchild is detached because node otherwise ends its own children when it is ended.
const WINDOWS_FAKE = `const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit', detached: true, windowsHide: true })
writeFileSync(join(__dirname, 'grandchild'), String(grandchild.pid))
writeFileSync(join(__dirname, 'child'), String(process.pid))
setTimeout(() => {}, 60000)
`
const WINDOWS_PARENT = `import { pathToFileURL } from 'node:url'
const [runner, stopAfterMs, killAfterMs] = process.argv.slice(2)
const { runAgyUsage } = await import(pathToFileURL(runner).href)
const run = await runAgyUsage(process.execPath, { SystemRoot: process.env.SystemRoot }, { stopAfterMs: Number(stopAfterMs), killAfterMs: Number(killAfterMs) })
process.stdout.write(JSON.stringify(run))
`

describe.runIf(process.platform === 'win32')('agy never outlives the run on Windows', () => {
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'codeburn-agy-runner-'))
    execFileSync(process.execPath, [
      join(process.cwd(), 'node_modules', 'esbuild', 'bin', 'esbuild'),
      join(process.cwd(), 'src', 'quota', 'antigravity.ts'), '--bundle', '--platform=node', '--format=esm', '--log-level=warning', `--outfile=${join(root, 'runner.mjs')}`,
    ])
    writeFileSync(join(root, 'parent.mjs'), WINDOWS_PARENT)
  })

  afterEach(() => {
    for (const pid of started.splice(0)) {
      try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
    }
  })

  afterAll(() => { rmSync(root, { recursive: true, force: true }) })

  it('a timeout with a grandchild holding the pipe leaves nothing behind', async () => {
    const dir = join(root, 'timeout')
    mkdirSync(dir)
    writeFileSync(join(dir, 'usage.js'), WINDOWS_FAKE)
    const parent = spawn(process.execPath, [join(root, 'parent.mjs'), join(root, 'runner.mjs'), '500', '300'], { env: { ...process.env, USERPROFILE: dir }, stdio: ['ignore', 'pipe', 'inherit'] })
    started.push(parent.pid!)
    let stdout = ''
    parent.stdout!.on('data', chunk => { stdout += chunk })
    const exited = new Promise<number | null>(resolve => { parent.on('exit', code => resolve(code)) })
    expect(await waitFor(() => existsSync(join(dir, 'child')) && existsSync(join(dir, 'grandchild')), 10_000)).toBe(true)
    const child = readPid(join(dir, 'child'))
    const grandchild = readPid(join(dir, 'grandchild'))
    expect(await exited).toBe(0)
    expect(JSON.parse(stdout).timedOut).toBe(true)
    expect(await waitFor(() => !alive(child) && !alive(grandchild), 5_000)).toBe(true)
  }, 30_000)
})
