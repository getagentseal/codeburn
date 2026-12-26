import { spawn, spawnSync } from 'child_process'
import { randomBytes } from 'crypto'
import { EventEmitter, once } from 'events'
import { readFile, writeFile } from 'fs/promises'
import { connect, createServer, type Socket } from 'net'
import { join } from 'path'
import { DatabaseSync } from 'node:sqlite'
import { createInterface } from 'readline'
import { setTimeout as sleep } from 'timers/promises'
import { describe, expect, it } from 'vitest'

import { joinSharedReader, sharedAddress, type SharedAddress } from '../src/shared-reader.js'
import { App, callsIn, codeburn, type Frame, HOLDING, isAlive, IS_WINDOWS, LIFETIME, made, readersByHand, TODAY, TSX, withMadeUpHistory } from './fixtures/shared-apps.js'

/// A reader of its own name, that no app looks for, so that a test can talk to it directly.
async function startReader(how: '--shared' | '--start' = '--shared'): Promise<{ address: SharedAddress; app: Socket; heard: Heard; isChild: boolean }> {
  const name = randomBytes(6).toString('hex'), folder = join(made.home, 'cache', 'reader')
  const path = IS_WINDOWS ? `\\\\.\\pipe\\codeburn-${name}` : join(folder, `${name}.sock`), child = codeburn(['serve', how, name])
  for (;;) {
    const secret = await readFile(join(folder, 'secret'), 'utf8').catch(() => ''), address = { name, path, folder, secret }
    const app = await joinSharedReader(address, true)
    if (typeof app === 'string') { await sleep(50); continue }
    const heard = listenTo(app), { pid } = await heard.until(({ ready }) => ready === true)
    readersByHand.push(pid!)
    return { address, app, heard, isChild: pid === child.pid }
  }
}

type Heard = { until: (isIt: (frame: Frame) => boolean) => Promise<Frame> }

/// What it says, line by line.
function listenTo(socket: Socket): Heard {
  const frames: Frame[] = [], news = new EventEmitter()
  createInterface({ input: socket }).on('error', () => {}).on('line', line => { frames.push(JSON.parse(line) as Frame); news.emit('frame') })
  return { until: async isIt => { for (;;) { const found = frames.find(isIt); if (found) return found; await once(news, 'frame') } } }
}

const question = (id: number): string => `${JSON.stringify({ id, args: TODAY })}\n`

/// What the desktop app does when it quits.
function endWithAllItStarted(pid: number): void {
  if (IS_WINDOWS) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'])
  else process.kill(-pid, 'SIGKILL')
}

describe('the shared reader in trouble', () => {
  withMadeUpHistory()

  it('starts again after one that was killed', async () => {
    const app = new App(HOLDING), killed = await app.reader()
    process.kill(killed, 'SIGKILL')
    expect(await app.ended).toBe(1)
    const next = new App(HOLDING)
    expect(await next.reader()).not.toBe(killed)
    expect(await next.reader()).not.toBe(next.child.pid)
    expect(callsIn(await next.ask(1, TODAY))).toBe(2)
  }, 60_000)

  it.skipIf(IS_WINDOWS)('is left alone when it says nothing, and answers its own apps again later', async () => {
    const first = new App(HOLDING), silent = await first.reader()
    // Not while it saves: whoever is stopped then keeps the others waiting, shared or not.
    await first.whole()
    await sleep(500)
    process.kill(silent, 'SIGSTOP')
    const app = new App({ ...HOLDING, CODEBURN_SERVE_GREETING_MS: '500' })
    expect(await app.reader()).toBe(app.child.pid)
    expect(callsIn(await app.ask(1, TODAY))).toBe(2)
    process.kill(silent, 'SIGCONT')
    expect(callsIn(await first.ask(1, TODAY))).toBe(2)
  }, 60_000)

  it('ends itself when it is stuck', async () => {
    const script = `import { endWhenStuck } from ${JSON.stringify(new URL('../src/shared-serve.ts', import.meta.url).href)}
      endWhenStuck(100, 5)
      await new Promise(resolve => setTimeout(resolve, 1500))
      console.log('moves')
      for (;;);`
    const child = spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
    let said = ''
    child.stdout.on('data', chunk => { said += String(chunk) })
    await once(child, 'exit')
    expect(said).toBe('moves\n')
  }, 60_000)

  it('stays for the others when the app that started it is ended with all it started', async () => {
    const desktop = new App(HOLDING), reader = await desktop.reader(), terminal = new App(HOLDING)
    expect(await terminal.reader()).toBe(reader)
    endWithAllItStarted(desktop.child.pid!)
    await desktop.ended
    await sleep(500)
    expect(callsIn(await terminal.ask(1, TODAY))).toBe(2)
    expect(isAlive(reader)).toBe(true)
  }, 60_000)

  it('stays for the others when an app is gone while its answers are on the way', async () => {
    const { address, app, heard } = await startReader()
    for (let i = 0; i < 3; i++) {
      const leaving = await joinSharedReader(address, true) as Socket
      leaving.on('error', () => {}).write(Array.from({ length: 200 }, (_, id) => question(id)).join(''))
      // Never read, so that much is still on the way.
      await sleep(400)
      leaving.destroy()
    }
    await sleep(300)
    app.write(question(1))
    expect(callsIn((await heard.until(({ id, ok }) => id === 1 && ok === true)).output!)).toBe(2)
  }, 60_000)

  it('gives nothing to one that cannot read the files of this person, whatever it sends', async () => {
    const { address, app, heard } = await startReader()
    for (const proof of [randomBytes(32).toString('hex'), { toString: 1 }, null]) {
      const stranger = connect(address.path), said: string[] = []
      createInterface({ input: stranger }).on('error', () => {}).on('line', line => said.push(line))
      stranger.on('error', () => {}).write(`${JSON.stringify({ hello: 'x', proof, isHolding: true })}\n${question(1)}`)
      await new Promise(resolve => stranger.on('close', resolve))
      expect(said.map(line => Object.keys(JSON.parse(line) as object))).toEqual([['challenge'], ['proof']])
    }
    app.write(question(1))
    expect((await heard.until(({ id, ok }) => id === 1 && ok !== undefined)).ok).toBe(true)
  }, 60_000)

  it('loses its place to nobody who has another secret, and not to one it hung up on', async () => {
    const app = new App(HOLDING), reader = await app.reader(), secret = join(made.home, 'cache', 'reader', 'secret'), right = await readFile(secret, 'utf8')
    await writeFile(secret, '0'.repeat(64))
    const alone = new App(HOLDING)
    expect(await alone.reader()).toBe(alone.child.pid)
    await writeFile(secret, right)
    expect(await new App(HOLDING).reader()).toBe(reader)

    const path = IS_WINDOWS ? `\\\\.\\pipe\\codeburn-${randomBytes(6).toString('hex')}` : join(made.home, 'up.sock')
    const server = createServer(socket => socket.destroy()).listen(path)
    await once(server, 'listening')
    expect(await joinSharedReader({ name: 'up', path, folder: made.home, secret: right }, true)).toBe('up')
    server.close()
  }, 60_000)

  it.skipIf(IS_WINDOWS)('does not hide that an answer is missing when it dies', async () => {
    const app = new App(HOLDING), reader = await app.reader()
    process.kill(reader, 'SIGSTOP')
    app.send(1, LIFETIME)
    const ended = app.close()
    await sleep(500)
    process.kill(reader, 'SIGKILL')
    expect(await ended).toBe(1)
  }, 60_000)

  it('can be started by hand, and by a program in between as on Windows', async () => {
    for (const how of ['--shared', '--start'] as const) {
      const { app, heard, isChild } = await startReader(how)
      expect(isChild).toBe(how === '--shared')
      app.write(question(1))
      expect(callsIn((await heard.until(({ id, ok }) => id === 1 && ok === true)).output!)).toBe(2)
    }
  }, 60_000)

  it('hangs up on an app that can read for itself rather than leave something out', async () => {
    const path = made.env['CODEBURN_COPILOT_SESSION_STORE_DB'] = join(made.home, 'session-store.db'), store = new DatabaseSync(path)
    store.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, created_at TEXT);
      CREATE TABLE assistant_usage_events (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER,
        output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER, created_at TEXT)`)
    const addCall = (): void => {
      store.prepare('INSERT INTO assistant_usage_events (session_id, model, input_tokens, output_tokens, created_at) VALUES (?, ?, 1000, 100, ?)')
        .run('two', 'claude-sonnet-4-5', new Date(Date.now() - 60_000).toISOString())
    }
    store.prepare('INSERT INTO sessions (id, cwd) VALUES (?, ?)').run('two', '/work/two')
    addCall()
    const { address, app, heard } = await startReader()
    await heard.until(({ history }) => typeof history?.from === 'number' && history.from < 2 * 86_400_000)
    const menubar = await joinSharedReader(address, false) as Socket, answers = listenTo(menubar)
    menubar.write(question(1))
    expect(callsIn((await answers.until(({ id, ok }) => id === 1 && ok === true)).output!)).toBe(3)
    // Longer than nobody looks again.
    await sleep(5500)
    addCall()
    store.exec('BEGIN EXCLUSIVE')
    await sleep(1500)
    menubar.write(question(2))
    await once(menubar, 'close')
    store.exec('ROLLBACK')
    store.close()
  }, 60_000)

  it('takes no name that leads out of its folder', async () => {
    expect(await sharedAddress('../other')).toBe(null)
  })
})
