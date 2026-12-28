import { existsSync, readdirSync, readFileSync } from 'fs'
import { appendFile, mkdir } from 'fs/promises'
import { join } from 'path'
import { setTimeout as sleep } from 'timers/promises'
import { describe, expect, it, vi } from 'vitest'

import { GOODBYE, SETTINGS } from '../src/shared-reader.js'
import { App, callsIn, gone, HOLDING, IS_WINDOWS, LIFETIME, made, reply, ROOT, TODAY, withMadeUpHistory } from './fixtures/shared-apps.js'

describe('one reader for every open app', () => {
  withMadeUpHistory()

  it('is shared by two apps, also when they start at the same moment, and keeps their questions apart', async () => {
    const [desktop, terminal] = [new App(HOLDING), new App({ ...HOLDING, LANG: 'de_DE.UTF-8' })]
    expect(await desktop.reader()).toBe(await terminal.reader())
    // What says that the history is held comes first.
    expect(desktop.frames[0]).toHaveProperty('history')
    const [calls, sessions] = await Promise.all([desktop.ask(1, TODAY), terminal.ask(1, LIFETIME)])
    expect(callsIn(calls)).toBe(2)
    expect(JSON.parse(sessions)).toHaveLength(1)
    await Promise.all([desktop.whole(), terminal.whole()])
  }, 60_000)

  it('stays for the app that is left, and ends when nobody needs it', async () => {
    const desktop = new App(HOLDING), reader = await desktop.reader(), terminal = new App(HOLDING)
    expect(await terminal.reader()).toBe(reader)
    expect(await desktop.close()).toBe(0)
    // Longer than it stays without an app.
    await sleep(4000)
    expect(callsIn(await terminal.ask(1, TODAY))).toBe(2)
    terminal.send(2, LIFETIME)
    expect(await terminal.close()).toBe(0)
    expect(terminal.frames.some(({ id, ok }) => id === 2 && ok)).toBe(true)
    await gone(reader)
    expect(readdirSync(join(made.home, 'cache', 'reader'))).toEqual(['secret'])
  }, 60_000)

  it('answers an app that keeps nothing, which reads for itself again when the reader is gone', async () => {
    const desktop = new App(HOLDING), menubar = new App()
    await desktop.whole()
    const reader = await desktop.reader()
    const held = await desktop.ask(1, TODAY)
    expect(await menubar.ask(1, TODAY)).toBe(held)
    // The same answer, not only an equal one.
    const { generation } = await desktop.answer(1)
    expect(generation).toBeDefined()
    expect((await menubar.answer(1)).generation).toEqual(generation)
    process.kill(reader, 'SIGKILL')
    expect(await desktop.ended).toBe(1)
    await appendFile(made.session, reply(3))
    expect(callsIn(await menubar.ask(2, TODAY))).toBe(3)
  }, 60_000)

  it('is not kept for an app that keeps nothing', async () => {
    const menubar = new App()
    await menubar.reader()
    await menubar.ask(1, TODAY)
    const desktop = new App(HOLDING)
    await desktop.whole()
    const reader = await desktop.reader()
    expect(reader).not.toBe(await menubar.reader())
    await menubar.ask(2, TODAY)
    await desktop.close()
    await gone(reader)
    expect(callsIn(await menubar.ask(3, TODAY))).toBe(2)
  }, 60_000)

  it('keeps separate sharing profiles on separate readers', async () => {
    const one = new App({ ...HOLDING, CODEBURN_SHARING_DIR: join(made.home, 'sharing-a') })
    const other = new App({ ...HOLDING, CODEBURN_SHARING_DIR: join(made.home, 'sharing-b') })
    expect(await one.reader()).not.toBe(await other.reader())
  }, 60_000)

  it('is another one with other settings', async () => {
    const elsewhere = join(made.home, 'elsewhere')
    const [one, other] = [new App(HOLDING), new App({ ...HOLDING, CLAUDE_CONFIG_DIR: elsewhere })]
    expect(new Set([await one.reader(), await other.reader(), one.child.pid, other.child.pid]).size).toBe(4)
    expect(callsIn(await one.ask(1, TODAY))).toBe(2)
    expect(callsIn(await other.ask(1, TODAY))).toBe(0)
  }, 60_000)

  it.skipIf(IS_WINDOWS)('leaves the app a reader of its own where others could listen, or where the path is too long', async () => {
    const open = join(made.home, 'open'), long = join(made.home, 'l'.repeat(90))
    await mkdir(join(open, 'reader'), { recursive: true, mode: 0o755 })
    for (const folder of [open, long]) {
      const app = new App({ ...HOLDING, CODEBURN_CACHE_DIR: folder })
      expect(await app.reader()).toBe(app.child.pid)
      expect(callsIn(await app.ask(1, TODAY))).toBe(2)
      expect(await app.close()).toBe(0)
    }
  }, 60_000)

  it('answers an app that keeps nothing from what is held, and has what is new for its next question', async () => {
    const desktop = new App(HOLDING), menubar = new App()
    await desktop.whole()
    expect(callsIn(await menubar.ask(1, TODAY))).toBe(2)
    await appendFile(made.session, reply(3))
    let id = 1
    await vi.waitFor(async () => expect(callsIn(await menubar.ask(++id, TODAY))).toBe(3), { timeout: 40_000, interval: 1000 })
  }, 60_000)

  it('finds a folder that a setting names from where the app was started', async () => {
    const work = join(made.home, 'work'), fromHere = { ...HOLDING, CLAUDE_CONFIG_DIR: join('..', '.claude'), CODEBURN_CACHE_DIR: join('..', 'cache') }
    await mkdir(work)
    const [one, other] = [new App(fromHere, work), new App(fromHere, work)]
    expect(await one.reader()).toBe(await other.reader())
    expect(await one.reader()).not.toBe(one.child.pid)
    expect(callsIn(await one.ask(1, TODAY))).toBe(2)
  }, 60_000)
})

describe('what the shared reader depends on', () => {
  // Read in a session, a price or a total, and the reader needs a name of its own. Anything else belongs here.
  const CHANGES_NO_ANSWER = new Set([
    'CODEBURN_DASH_DIR', 'CODEBURN_FORCE_MACOS_MAJOR', 'CODEBURN_PARSE_BURST_MS', 'CODEBURN_PARSE_WORKERS',
    'CODEBURN_PEER_TIMEOUT_MS', 'CODEBURN_PLUGIN_DEV', 'CODEBURN_PROGRESS', 'CODEBURN_RELEASE_BASE', 'CODEBURN_SERVE_DRAIN_MS', 'CODEBURN_SERVE_FILL_DELAY_MS',
    'CODEBURN_SERVE_GREETING_MS', 'CODEBURN_SERVE_HOLD', 'CODEBURN_SERVE_MAX_RSS_MB', 'CODEBURN_SYNC_TOKEN_STORE', 'CODEBURN_VERBOSE',
    'COLORFGBG', 'COLUMNS', 'GEMINI_OAUTH_CLIENT_ID', 'GEMINI_OAUTH_CLIENT_SECRET', 'HTTPS_PROXY', 'HTTP_PROXY', 'INK_SCREEN_READER', 'LANG', 'LC_ALL', 'LC_CTYPE',
    'NODE_ENV', 'NODE_OPTIONS', 'NO_COLOR', 'NO_PROXY', 'PATH', 'SHELL', 'TERM', 'TERM_PROGRAM', 'TZ', 'USER', 'WT_SESSION', 'XDG_CACHE_HOME', 'ZAI_API_KEY', 'ZCODE_DATA_DIR',
  ])

  it('knows every setting that the source reads', () => {
    const read = new Set<string>()
    for (const file of readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' }).filter(name => /\.tsx?$/.test(name))) {
      for (const [, dotted, quoted] of readFileSync(join(ROOT, 'src', file), 'utf8').matchAll(/\benv(?:\.([A-Z][A-Z0-9_]+)|\[['"]([A-Z][A-Z0-9_]+)['"]\])/g)) read.add((dotted ?? quoted)!)
    }
    expect(read.size).toBeGreaterThan(50)
    expect([...read].filter(name => !SETTINGS.includes(name) && !CHANGES_NO_ANSWER.has(name))).toEqual([])
    expect(SETTINGS.filter(name => CHANGES_NO_ANSWER.has(name))).toEqual([])
  })

  it('is packed with every app', () => {
    for (const script of ['app/scripts/stage-cli.mjs', 'vscode/scripts/stage-cli.mjs']) {
      const text = readFileSync(join(ROOT, script), 'utf8')
      expect(text).toContain("'serve-door.js'")
      expect(text).toContain("process.argv[2] === 'serve' ? './serve-door.js' : './main.js'")
    }
    expect(existsSync(join(ROOT, 'src', 'serve-door.ts'))).toBe(true)
    // The line an app ends with must not look like a question.
    expect(JSON.parse(GOODBYE)).not.toHaveProperty('id')
  })
})
