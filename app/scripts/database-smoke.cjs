// Runs the desktop app's reads and screens on made-up logs in an empty home, as
// a new install starts, in a window that is never shown. Checks that each answer
// says the right source, that no read fails, and that the source line at the
// foot changes nothing around it. At the end `codeburn doctor` must say that the
// logs gave the same for every answer of the database.
//
//   npm --prefix .. run build:cli && npm run build && npm run smoke:database
//
// --stand-in lets scripts/source-stand-in.cjs name the source, for a CLI that
// does not yet. --cli=<file> takes another build of the CLI. --keep keeps the home.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { delimiter, join } = require('node:path')

const cliPath = process.argv.find(arg => arg.startsWith('--cli='))?.slice('--cli='.length) ?? join(__dirname, '../../dist/cli.js')
const standIn = process.argv.includes('--stand-in')
const LANGUAGES = ['en', 'fr', 'ja', 'ko', 'zh-CN', 'zh-TW']
const FILL_TIMEOUT_MS = 120_000
/** The build inlines the smallest font files and the page refuses them. Not a read. */
const KNOWN = /^Loading the font 'data:/

/** Two models in two projects over nine days, so every screen has rows. */
function writeLogs(home) {
  for (const [project, model] of [['alpha', 'claude-sonnet-4-5'], ['beta', 'claude-opus-4-5']]) {
    const dir = join(home, '.claude/projects', `-synthetic-${project}`)
    fs.mkdirSync(dir, { recursive: true })
    for (let ago = 0; ago < 9; ago++) {
      const at = new Date(Date.now() - ago * 86_400_000 - 60_000)
      const sessionId = `${project}-${ago}`
      const row = { sessionId, cwd: `/synthetic/${project}` }
      fs.writeFileSync(join(dir, `${sessionId}.jsonl`), [
        { ...row, uuid: `${sessionId}-u`, timestamp: at.toISOString(), type: 'user', message: { role: 'user', content: 'Fix the parser' } },
        { ...row, uuid: `${sessionId}-a`, timestamp: new Date(+at + 1000).toISOString(), type: 'assistant',
          message: { role: 'assistant', type: 'message', id: `msg-${sessionId}`, model,
            content: [{ type: 'tool_use', id: `t-${sessionId}`, name: 'Edit', input: { file_path: '/synthetic/a.ts' } }],
            usage: { input_tokens: 1000 + ago, output_tokens: 500 } } },
      ].map(line => JSON.stringify(line)).join('\n') + '\n')
    }
  }
}

function launch() {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'codeburn-database-smoke-')))
  try {
    const home = join(base, 'home')
    const bin = join(base, 'bin')
    for (const dir of [home, bin]) fs.mkdirSync(dir, { recursive: true })
    fs.symlinkSync(process.execPath, join(bin, process.platform === 'win32' ? 'node.exe' : 'node'))
    writeLogs(home)
    const said = join(base, 'source')
    fs.writeFileSync(said, 'logs')
    // Nothing of the caller's setup reaches the run, so no variable of the database either.
    const env = {
      PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      HOME: home, USERPROFILE: home, CFFIXED_USER_HOME: home, TMPDIR: base, TMP: base, TEMP: base,
      APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local'),
      XDG_CACHE_HOME: join(home, '.cache'), XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
      CODEBURN_BIN: standIn ? join(__dirname, 'source-stand-in.cjs') : cliPath,
      CODEBURN_TELEMETRY: '0', CODEBURN_CURSOR_SYNC: '0', CODEBURN_FX_NO_FETCH: '1', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_WSL: 'off',
      LANG: 'en_US.UTF-8', __CODEBURN_APP_LOCALE__: 'en-US',
      CODEBURN_SMOKE_REPORT: join(base, 'report.json'),
      ...(standIn ? {} : { CODEBURN_DB_CHECK: 'on' }),
      ...(standIn ? { CODEBURN_SMOKE_CLI: cliPath, CODEBURN_SMOKE_SOURCE: said } : {}),
      ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    }
    const run = spawnSync(require('electron'), [__filename, ...(standIn ? ['--stand-in'] : [])], { cwd: base, env, stdio: ['ignore', 'ignore', 'pipe'], timeout: 300_000, encoding: 'utf8' })
    if (!fs.existsSync(env.CODEBURN_SMOKE_REPORT)) throw Error(`The app gave no report (exit ${run.status}, ${run.signal}).\n${run.stderr.slice(-2000)}`)
    const report = JSON.parse(fs.readFileSync(env.CODEBURN_SMOKE_REPORT, 'utf8'))
    for (const row of report.checks) console.log(`${row.pass ? 'pass' : 'FAIL'}  ${row.check}: ${row.got}`)
    const failed = report.checks.filter(row => !row.pass).length
    console.log(`${report.checks.length - failed} of ${report.checks.length} checks passed`)
    if (failed || run.status !== 0) process.exitCode = 1
  } finally {
    if (process.argv.includes('--keep')) console.log(`kept ${base}`)
    else fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 })
  }
}

const day = ago => {
  const at = new Date(Date.now() - ago * 86_400_000)
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`
}

/** Every read the app has, with the source it must name. `null`: answered by a process of its own, which has no frame. */
function reads(models) {
  const pair = [models[0].model, models[1].model]
  const week = ['week', 'all']
  const ranges = [{ from: day(8), to: day(5) }, { from: day(4), to: day(0) }, 'all']
  return [
    ['Models', 'database', 'getModels', ['today', 'all', false]],
    ['Models', 'database', 'getModels', [...week, false]],
    ['Models, own days', 'database', 'getModels', [...week, false, { from: day(6), to: day(1) }]],
    ['Models by task', 'database', 'getModels', [...week, true]],
    ['Audit', 'database', 'getAudit', week],
    ['Compare, choices', 'database', 'getCompareModels', week],
    ['Compare', 'database', 'getCompare', [...week, ...pair]],
    ['Plans', 'database', 'getPlans', ['week']],
    ...['today', 'week', '30days', 'month', 'all', 'lifetime'].map(period => ['Overview', 'logs', 'getOverview', [period, 'all']]),
    ['Pull requests', 'logs', 'getOverview', [...week, undefined, null, false, 'local', true]],
    ['Timeline', 'logs', 'getTimeline', week],
    ['Sessions', 'logs', 'getSessions', week],
    ['Sessions, contributions', 'logs', 'getSessionsContributions', week],
    ['Compare, cohort choices', 'logs', 'getCompareCohortModels', week],
    ['Compare, cohorts', 'logs', 'getCompareCohort', [...week, ...pair]],
    ['Spend', 'logs', 'getSpendFlow', week],
    ['Spend, branches', 'logs', 'getBranchSpend', week],
    ['Optimize', 'logs', 'getOptimizeReport', week],
    ['Project list', 'logs', 'getUnfilteredProjects', []],
    ['Compare periods', null, 'getPeriodCompare', ranges],
    ['Compare periods, sessions', null, 'getPeriodCompareSessions', [...ranges, 'model', pair[0]]],
    ['Yield', null, 'getYield', week],
    ['Applied fixes', null, 'getActReport', []],
  ]
}

/** In the page: opens a screen, waits for its figures and gives back the line at the foot. */
async function readScreen({ section, lens, wait, say, not, chord }) {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (what, ms = 10_000) => {
    for (const end = performance.now() + ms; performance.now() < end; await pause(30)) {
      const found = what()
      if (found) return found
    }
    return null
  }
  const nav = await until(() => document.querySelectorAll('.sb .ni')[section])
  if (!nav) return { error: 'no navigation' }
  nav.click()
  if (lens !== undefined) (await until(() => document.querySelectorAll('.body .panel-controls [role=tab], .body .cmp-picker [role=tab]')[lens]))?.click()
  if (!await until(() => document.querySelector(wait))) return { error: `no ${wait}` }
  const label = () => document.querySelector('.refresh-mark')?.previousElementSibling
  if (say) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', [chord]: true, bubbles: true }))
    await until(() => label()?.textContent.startsWith(say) && label().textContent !== not, 8000)
  }
  await until(() => document.querySelector('.refresh-mark') && !document.querySelector('.refresh-mark.spinning'))
  await until(() => !/…$/.test(label().textContent), 3000)
  const box = node => { const { x, y, width, height } = node.getBoundingClientRect(); return [x, y, width, height].map(value => Math.round(value * 100) / 100) }
  const style = node => { const s = getComputedStyle(node); return [s.fontFamily, s.fontSize, s.fontWeight, s.lineHeight, s.color, s.backgroundColor, s.borderWidth, s.padding, s.opacity].join('; ') }
  const text = label()
  const hint = document.querySelector('.hint')
  const range = document.createRange()
  range.selectNodeContents(text)
  const neighbour = text.closest('.r').previousElementSibling?.getBoundingClientRect().right ?? hint.getBoundingClientRect().left
  return {
    text: text.textContent, title: text.getAttribute('title'), style: style(text),
    lines: new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size,
    height: box(text)[3], hint: box(hint), icon: box(document.querySelector('.refresh-mark')), body: box(document.querySelector('.ct')),
    gap: Math.round(text.getBoundingClientRect().left - neighbour), overflow: hint.scrollWidth - hint.clientWidth,
    failed: Boolean(document.querySelector('.stale-banner, .body p[style*="var(--bad)"]')),
  }
}

const SCREENS = [
  ['Overview', 'logs', { section: 0, wait: '.ov-hero-figures' }],
  ['Sessions', 'logs', { section: 1, wait: '.session-row' }],
  ['Pull requests', 'logs', { section: 2, wait: '.body' }],
  ['Spend', 'logs', { section: 3, wait: '.spend-chart-panel' }],
  ['Models', 'database', { section: 4, wait: '.body table tbody tr' }],
  ['Models by task', 'database', { section: 4, lens: 1, wait: '.models-by-task tbody tr' }],
  ['Audit', 'database', { section: 4, lens: 2, wait: '.audit-table tbody tr' }],
  ['Optimize', 'logs', { section: 5, wait: '.body' }],
  ['Compare', 'database', { section: 6, wait: '.cmp-metric' }],
  ['Compare, cohorts', 'logs', { section: 6, lens: 1, wait: '.cmp-metric' }],
  ['Plans', 'database', { section: 8, wait: '.body' }],
]

async function run(app, checks) {
  const { BrowserWindow, ipcMain, session } = require('electron')
  const { createBridgeHandlers } = require('../dist/electron/bridge-handlers.js')
  const cli = require('../dist/electron/cli.js')
  const { en, ...others } = await words()
  const check = (name, expected, got) => checks.push({ check: name, expected, got: String(got), pass: String(got) === String(expected) })
  const same = (name, before, now) => check(name, 'as before', JSON.stringify(before) === JSON.stringify(now) ? 'as before' : `${JSON.stringify(before)} became ${JSON.stringify(now)}`)
  const say = source => { if (standIn) fs.writeFileSync(process.env.CODEBURN_SMOKE_SOURCE, source) }
  const failures = []
  let requests = 0

  await app.whenReady()
  session.defaultSession.webRequest.onBeforeRequest((request, done) => done({ cancel: !/^(file|data|blob):/.test(request.url) }))
  cli.startServe()
  const handlers = createBridgeHandlers({
    spawnCli: cli.spawnCli, spawnCliAction: cli.spawnCliAction, stopYield: cli.stopYield, resolveCodeburnPath: () => process.env.CODEBURN_BIN,
    getQuota: async () => [], stateDir: process.env.HOME,
  })
  const call = async (name, args) => {
    requests++
    const reply = await handlers[`codeburn:${name}`](...args)
    if (!reply?.ok) failures.push(`${name}: ${reply?.error?.kind} ${reply?.error?.message}`)
    return reply
  }

  // A new install: the logs answer first, the database as soon as it is filled.
  await call('getOverview', ['week', 'all'])
  const first = await call('getModels', ['week', 'all', false])
  check('the first Models answer names a source', true, first.source === 'database' || (first.source === 'logs' && Boolean(first.reason)))
  say('database')
  const filled = async after => {
    const began = Date.now()
    let reply
    do {
      if (reply) await new Promise(resolve => setTimeout(resolve, 250))
      reply = await call('getModels', ['week', 'all', false])
    } while (reply.source !== 'database' && Date.now() - began < FILL_TIMEOUT_MS)
    check(`the database answers after ${after} (${((Date.now() - began) / 1000).toFixed(1)} s)`, 'database', reply.source ?? 'no frame')
  }
  await filled('the first fill')

  const models = (await call('getCompareModels', ['week', 'all'])).value ?? []
  check('models to compare', 2, models.length)
  if (models.length < 2) return failures
  for (const time of ['first', 'again']) for (const [view, expected, name, args] of reads(models)) {
    const reply = await call(name, args)
    check(`${view} ${args.find(arg => /^(today|week|30days|month|all|lifetime)$/.test(arg)) ?? ''} ${time}`.replace(/  +/g, ' '), expected ?? 'no frame', reply.ok ? reply.source ?? 'no frame' : 'failed')
    if (reply.source && !(Math.abs(Date.now() - Date.parse(reply.asOf)) < 10 * 60_000)) failures.push(`${name}: asOf ${reply.asOf}`)
  }

  let page = null
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (event.sender !== page) return { ok: false, error: { kind: 'nonzero', message: 'closed' } }
      requests++
      const reply = await handler(...args)
      if (!reply?.ok && reply?.error?.kind !== 'superseded') failures.push(`${channel}: ${reply?.error?.message}`)
      return reply
    })
  }
  const open = async (width, height, language) => {
    await handlers['codeburn:setLanguage'](language)
    const win = new BrowserWindow({ width, height, useContentSize: true, show: false, webPreferences: {
      preload: join(__dirname, '../dist/electron/preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } })
    page = win.webContents
    page.on('console-message', event => { if (event.level === 'error' && !KNOWN.test(event.message)) failures.push(`page: ${event.message.slice(0, 300)}`) })
    page.setWindowOpenHandler(() => ({ action: 'deny' }))
    await win.loadFile(join(__dirname, '../dist/renderer/index.html'))
    return win
  }
  const look = (win, screen) => win.webContents.executeJavaScript(`(${readScreen})(${JSON.stringify({ ...screen, chord: process.platform === 'darwin' ? 'metaKey' : 'ctrlKey' })})`)

  // Answers of before a changed setting can no longer be checked after it.
  if (!standIn) await checked()
  // A changed setting brings the logs back until the database has caught up.
  await handlers['codeburn:setLanguage']('en')
  await filled('a changed setting')

  // The words, on every screen. The same line with and without a source, at the smallest and the usual size.
  const win = await open(1200, 820, 'en')
  for (const [view, source, screen] of SCREENS) {
    const seen = await look(win, screen)
    check(`${view} says`, `${en[source]} · as of`, seen.text?.replace(/( · as of).*/, '$1') ?? seen.error)
    check(`${view} shows no failure`, false, seen.failed)
  }
  win.destroy()
  if (standIn) {
    for (const [language, width] of [...LANGUAGES.map(language => [language, 900]), ['en', 1200], ['fr', 1200]]) {
      const { logs, database } = language === 'en' ? en : others[language]
      say('none')
      const win = await open(width, 700, language)
      const models = SCREENS.find(([view]) => view === 'Models')[2]
      const plain = await look(win, models)
      say('logs')
      const fromLogs = await look(win, { ...models, say: logs })
      say('database')
      const fromDatabase = await look(win, { ...models, say: database })
      // The longest line: a day other than today.
      const old = new Date(Date.now() - 3 * 86_400_000).toISOString()
      say(`database ${old}`)
      const older = await look(win, { ...models, say: database, not: fromDatabase.text })
      const at = `${language} at ${width}`
      check(`${at}: an older server names none`, false, [logs, database].some(word => plain.text.startsWith(word)))
      check(`${at}: words`, `${logs}, ${database}`, `${fromLogs.text.split(' · ')[0]}, ${fromDatabase.text.split(' · ')[0]}`)
      check(`${at}: the reason only beside the logs`, 'true, null', `${Boolean(fromLogs.title)}, ${fromDatabase.title}`)
      for (const [name, seen] of [['logs', fromLogs], ['database', fromDatabase], ['another day', older]]) {
        same(`${at}, ${name}: type, colour and box`, plain.style, seen.style)
        check(`${at}, ${name}: lines, height`, `1, ${plain.height}`, `${seen.lines}, ${seen.height}`)
        same(`${at}, ${name}: the strip, the refresh mark and the page around it`, [plain.hint, plain.icon, plain.body], [seen.hint, seen.icon, seen.body])
        check(`${at}, ${name}: room beside "${seen.text}"`, true, seen.gap >= 14 && seen.overflow <= 0)
      }
      win.destroy()
    }
  }
  page = null
  if (!standIn) await doctor(check)
  checks.push({ check: `errors in ${requests} reads`, expected: '0', got: failures.length ? failures.slice(0, 5).join(' | ') : '0', pass: failures.length === 0 })
}

const askDoctor = () => JSON.parse(spawnSync(join(process.env.PATH.split(delimiter)[0], 'node'), [process.env.CODEBURN_BIN, 'doctor', '--json'], { encoding: 'utf8', maxBuffer: 1e8 }).stdout).database

/** Waits until every answer of the database was worked out from the logs too: one at a time, and only while nobody asks. The counts are
 *  written every ten seconds. */
async function checked() {
  let report = askDoctor()
  for (const end = Date.now() + 180_000; Date.now() < end;) {
    await new Promise(resolve => setTimeout(resolve, 12_000))
    const before = report.answers.database
    report = askDoctor()
    const { compared, different, skipped } = report.check
    if (report.answers.database === before && compared + different + skipped.logs + skipped.kept + skipped.other >= before) break
  }
  return report
}

/** What `codeburn doctor` says of the database at the end. */
async function doctor(check) {
  const report = await checked()
  check('doctor: the database', 'ready', report.state)
  check('doctor: its worker runs', true, report.running)
  check('doctor: sessions, and those without a log', '18, 0', `${report.sessions}, ${report.kept}`)
  check(`doctor: answers from the database (${report.answers.database})`, true, report.answers.database > 20)
  check(`doctor: reasons of the logs are words of the list (${JSON.stringify(report.reasons)})`, true, Object.keys(report.reasons).every(word => require('../dist/electron/telemetry.js').DATABASE_REASONS.includes(word)))
  check('doctor: checked answers that gave something else', JSON.stringify([]), JSON.stringify(report.differences))
  check(`doctor: answers checked (${JSON.stringify(report.check)})`, true, report.check.compared > 20 && report.check.different === 0)
  check('doctor: failures and stops of the worker, files set aside', '0, 0, 0', [report.worker.deaths, report.worker.stops, report.setAside.length].join(', '))
}

/** The words of the source line per language, as the catalogs have them. */
async function words() {
  const text = fs.readFileSync(join(__dirname, '../renderer/i18n/catalogs/shell.ts'), 'utf8')
  const of = source => [...text.matchAll(new RegExp(`'shell\\.source\\.${source}': '([^']+)'`, 'g'))].map(match => match[1])
  const [logs, database] = [of('logs'), of('database')]
  return Object.fromEntries(LANGUAGES.map((language, index) => [language, { logs: logs[index], database: database[index] }]))
}

async function main() {
  const { app } = require('electron')
  // No window, no Dock icon, no focus taken.
  app.setActivationPolicy?.('prohibited')
  app.commandLine.appendSwitch('disable-background-networking')
  app.commandLine.appendSwitch('disable-component-update')
  app.setPath('userData', join(process.env.HOME, 'profile'))
  app.setPath('crashDumps', process.env.HOME)
  app.on('window-all-closed', () => {})
  const checks = []
  try {
    await run(app, checks)
  } catch (error) {
    checks.push({ check: 'the run', expected: 'finished', got: String(error?.stack ?? error), pass: false })
  } finally {
    await require('../dist/electron/cli.js').shutdownAll()
    fs.writeFileSync(process.env.CODEBURN_SMOKE_REPORT, JSON.stringify({ checks }))
    app.exit(0)
  }
}

if (process.versions.electron) main()
else launch()
