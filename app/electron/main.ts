import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, powerMonitor, shell, type MenuItemConstructorOptions } from 'electron'
import path from 'node:path'

import { createBridgeHandlers as createHandlers, NO_UPDATE_STATUS, type Deps, type Handler } from './bridge-handlers'
import { historyState, killAll, reapOrphanServe, resolveCodeburnPath, serveUsage, shutdownAll, spawnCli, spawnCliAction, startRecap, startServe, stopYield } from './cli'
import { MenubarCompanion, readDockEnabled, STARTUP_APPS_SETTINGS_URL } from './menubar'
import { MacMenubar, type InstallPhase } from './mac-menubar'
import { getQuota, quotaService } from './quota'
import { LimitHistory } from './quota/limit-history'
import { LimitWatch } from './quota/limit-watch'
import { Telemetry } from './telemetry'
import { autoUpdateSupported, createAutoUpdateChecker, releaseFeedOverride, type AutoUpdateChecker } from './auto-update'
import { createCompanionUpdater, type CompanionUpdater, type CompanionUpdateStatus } from './companion-update'
import { latestNews } from './news'
import { createUpdateChecker, type UpdateChecker, type UpdateStatus } from './updates'

// Initialized in bootstrap() once Electron paths exist; stays null under tests.
let telemetryInstance: Telemetry | null = null
// The once-per-launch + 24h update-availability checker. Null under tests.
let updateChecker: UpdateChecker | null = null
// Set instead of a link-only checker where the install can replace itself.
let autoUpdate: AutoUpdateChecker | null = null
// The bundled tray app and its Capacity Dock (Windows only). Null under tests.
let companion: MenubarCompanion | null = null
let macMenubar: MacMenubar | null = null
const limitWatch = new LimitWatch(disabled => getQuota({ disabled, background: true }))
let limitHistory: LimitHistory | null = null
// Brings the menubar app and the global CLI up to the desktop's version. Null under tests.
let companionUpdate: CompanionUpdater | null = null

export {
  appleLanguageFor, exportedPath, makeProgressReader, NO_COMPANION, NO_COMPANION_ACTION,
  readConfigCursorSync, readConfigLanguage, readProjectFilter, writeConfigCursorSync, writeConfigLanguage, writeProjectFilter,
} from './bridge-handlers'
export type { Envelope, ProjectFilter, TelemetryBridge } from './bridge-handlers'

type QuitTelemetry = Pick<Telemetry, 'trackClose' | 'flush'>
type BeforeQuitEvent = { preventDefault: () => void }
type QuitFlushDeps = {
  getTelemetry: () => QuitTelemetry | null
  killAll: () => void | Promise<void>
  timeoutMs?: number
}
type BeforeQuitDeps = QuitFlushDeps & { quit: () => void }

const QUIT_FLUSH_TIMEOUT_MS = 1500

/** Track app_close, flush telemetry and stop the CLI children, bounded by the timeout. Never rejects. */
export async function flushForQuit(deps: QuitFlushDeps): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    let childCleanup: Promise<unknown> = Promise.resolve()
    try { childCleanup = Promise.resolve(deps.killAll()).catch(() => undefined) } catch { /* child cleanup must not wedge quit */ }

    let telemetry: QuitTelemetry | null = null
    try { telemetry = deps.getTelemetry() } catch { /* telemetry lookup is best-effort */ }

    let flush: Promise<unknown> = Promise.resolve(false)
    if (telemetry) {
      try { telemetry.trackClose() } catch { /* flush the existing queue anyway */ }
      try { flush = Promise.resolve(telemetry.flush()) } catch { /* use the resolved fallback */ }
    }

    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, deps.timeoutMs ?? QUIT_FLUSH_TIMEOUT_MS)
    })
    await Promise.race([
      Promise.all([flush.catch(() => false), childCleanup]),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Intercept one quit pass, then allow the re-entrant pass after a bounded flush. */
export function createBeforeQuitHandler(deps: BeforeQuitDeps): (event: BeforeQuitEvent) => void {
  let flushStarted = false
  let allowQuit = false

  return event => {
    if (allowQuit) return
    try { event.preventDefault() } catch { /* keep the quit path moving */ }
    if (flushStarted) return
    flushStarted = true

    void flushForQuit(deps).finally(() => {
      allowQuit = true
      try { deps.quit() } catch { /* a throwing quit call must not reset the guard */ }
    })
  }
}

/**
 * The quit handler plus the flush an update install runs first. quitAndInstall quits through
 * before-quit, and a handler that defers that quit cancels it, so the install flushes up front
 * and every quit after that passes straight through.
 */
export function createQuitPath(deps: BeforeQuitDeps): {
  beforeQuit: (event: BeforeQuitEvent) => void
  beforeInstall: () => Promise<void>
  /** The install did not quit the app: the next quit flushes again. */
  cancelInstall: () => void
} {
  let installing = false
  const handler = createBeforeQuitHandler(deps)
  return {
    beforeQuit: event => { if (!installing) handler(event) },
    beforeInstall: async () => {
      await flushForQuit(deps)
      installing = true
    },
    cancelInstall: () => { installing = false },
  }
}

/** Passed by the menubar and the CLI engine to have this app update itself (design 2.1, step 4). */
export const UPDATE_FLAG = '--codeburn-update'

/** Check, then download; the download restarts into the update once it lands. Where this install
 *  cannot replace itself there is no checker, and the window's banner is all there is. */
export async function handOffUpdate(checker: Pick<AutoUpdateChecker, 'check' | 'download'> | null, onStatus: (status: UpdateStatus) => void): Promise<void> {
  if (!checker) return
  onStatus(await checker.check())
  await checker.download()
}

// IPC channel carrying cold-start scan-progress events to the splash.
export const PROGRESS_CHANNEL = 'codeburn:progress'
/** Named steps of a running menubar install, pushed while the card waits on one. */
export const MAC_MENUBAR_PROGRESS_CHANNEL = 'codeburn:macMenubarProgress'
// IPC channel pushing update-availability status to open windows (launch + 24h).
export const UPDATE_CHANNEL = 'codeburn:update'
export const COMPANION_UPDATE_CHANNEL = 'codeburn:companionUpdate'


function broadcastProgress(event: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(PROGRESS_CHANNEL, event)
  }
}

function broadcastUpdateStatus(status: UpdateStatus): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(UPDATE_CHANNEL, status)
  }
}

function broadcastCompanionUpdate(status: CompanionUpdateStatus): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(COMPANION_UPDATE_CHANNEL, status)
  }
}



export function createBridgeHandlers(deps: Deps = { spawnCli, spawnCliAction, startRecap, stopYield, resolveCodeburnPath, historyState, getQuota: options => { limitWatch.follow(options?.disabled); return getQuota(options) }, watchLimits: disabled => limitWatch.follow(disabled), getLimitHistory: async () => limitHistory?.read() ?? null, emitProgress: broadcastProgress, telemetry: telemetryInstance, getNews: async () => telemetryInstance?.canSend ? latestNews() : null, getUpdateStatus: () => updateChecker ? updateChecker.getStatus() : Promise.resolve(NO_UPDATE_STATUS), downloadUpdate: () => autoUpdate ? autoUpdate.download() : Promise.resolve(NO_UPDATE_STATUS), installUpdate: () => autoUpdate?.install(), companionUpdateStatus: () => companionUpdate?.status() ?? null, updateCompanions: () => companionUpdate?.run(), companion: companion, macMenubar: macMenubar, stateDir: app.getPath('userData'), appVersion: app.getVersion(), isOnBatteryPower: () => powerMonitor.isOnBatteryPower() }): Record<string, Handler> {
  return createHandlers(deps)
}

function registerHandlers(): void {
  const handlers = createBridgeHandlers()
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (_event, ...args) => handler(...args))
  }
  ipcMain.handle('codeburn:setTheme', (_event, theme: unknown) => {
    if (theme === 'light' || theme === 'dark' || theme === 'system') nativeTheme.themeSource = theme
    return { ok: true, value: undefined }
  })
  ipcMain.handle('codeburn:chooseDirectory', async () => {
    const res = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
    return { ok: true, value: res.canceled ? null : (res.filePaths[0] ?? null) }
  })
  ipcMain.handle('open-external', (_event, url: string) => {
    const allowed = externalUrlToOpen(url)
    return allowed === null ? undefined : shell.openExternal(allowed)
  })
}

/**
 * What the renderer may hand the shell, or null for anything else. The web is http(s) only.
 * The one exception is the Windows Settings page for startup apps, allowed by exact value:
 * on the Store route launch at login is the package's own startup task, so the tray pane
 * points at that page instead of offering a switch it cannot move (app/electron/menubar.ts).
 */
export function externalUrlToOpen(url: string, platform: string = process.platform): string | null {
  if (platform === 'win32' && url === STARTUP_APPS_SETTINGS_URL) return url
  try {
    const { protocol } = new URL(url)
    if (protocol === 'https:' || protocol === 'http:') return url
  } catch { /* malformed URL, refuse to open */ }
  return null
}

export function createApplicationMenuTemplate(isDev = Boolean(process.env.VITE_DEV_SERVER_URL)): MenuItemConstructorOptions[] {
  const template: MenuItemConstructorOptions[] = []

  if (process.platform === 'darwin') {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    })
  } else {
    template.push({
      label: 'File',
      submenu: [{ role: 'quit' }],
    })
  }

  template.push(
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(isDev ? [{ type: 'separator' as const }, { role: 'toggleDevTools' as const }] : []),
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'close' },
        ...(process.platform === 'darwin'
          ? [
              { type: 'separator' as const },
              { role: 'front' as const },
              { type: 'separator' as const },
              { role: 'window' as const },
            ]
          : []),
      ],
    },
  )

  return template
}

function installApplicationMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(createApplicationMenuTemplate()))
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e1013' : '#f5f6f8',
    // macOS: integrated title bar (traffic lights float over the sidebar), like
    // Linear/Hermes. Windows/Linux keep their native frame + window controls.
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    // There the menu shows with Alt; its shortcuts work without it.
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Keep Chromium's normal background throttling so minimizing/occluding the
      // window updates the Page Visibility API and pauses renderer animations.
      // Data intervals remain registered and use a visibility catch-up on return.
      backgroundThrottling: true,
    },
  })

  win.once('ready-to-show', () => win.show())

  // This window only ever renders the bundled renderer; block in-page navigation
  // and popups so a hijacked link can't turn it into a browser.
  win.webContents.on('will-navigate', event => event.preventDefault())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error(`Renderer failed to load (${errorCode}): ${errorDescription}`)
  })

  const devUrl = process.env.VITE_DEV_SERVER_URL
  if (devUrl) {
    win.loadURL(devUrl).catch(err => console.error('Failed to load dev server URL:', err))
  } else {
    win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html')).catch(err => console.error('Failed to load renderer:', err))
  }

  return win
}

/** Hands every answer of a service to the history, except for tools turned off. */
export function keepLimitHistory(folder: string): void {
  const history = limitHistory = new LimitHistory(path.join(folder, 'limit-history.json'))
  quotaService.onFresh = fresh => { void history.record(fresh.filter(one => !limitWatch.isOff(one.quota.provider))) }
}

function bootstrap(): void {
  process.on('unhandledRejection', reason => {
    console.error('Unhandled promise rejection in main process:', reason)
  })

  // Packaged builds ship their own version-matched CLI under resources/cli (the
  // afterPack hook copies it in). Point the resolver at the launch shim before
  // any handler spawns; cli.ts runs it with Electron-as-node. The shim, not
  // cli.js, is the entry — it corrects argv for commander under Electron. Unset
  // in dev, where the repo build is used instead.
  if (app.isPackaged) {
    process.env.CODEBURN_BUNDLED_CLI = path.join(process.resourcesPath, 'cli', 'dist', 'launch.js')
  }

  // A second launch focuses the running window instead of opening a rival one.
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }
  app.on('second-instance', (_event, argv) => {
    if (argv.includes(UPDATE_FLAG)) void handOffUpdate(autoUpdate, broadcastUpdateStatus)
    const [win] = BrowserWindow.getAllWindows()
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })

  const quitPath = createQuitPath({
    getTelemetry: () => telemetryInstance,
    killAll: shutdownAll,
    quit: () => app.quit(),
  })
  app.on('before-quit', quitPath.beforeQuit)

  void app.whenReady().then(() => {
    // Start the resident child early, but issue no artificial warm-up query:
    // the first real overview request is the single cache hydration and streams
    // its progress through serve. Every later panel reuses that parsed cache.
    // A crash leaves no one to close the previous child's stdin, so reap it
    // first — orphans hold FSEvents handles and a stale cache refresh lock.
    const servePidFile = path.join(app.getPath('userData'), 'serve.pid')
    reapOrphanServe(servePidFile)
    startServe(servePidFile)
    // Keep consented snapshots fresh even when the renderer is hidden or asleep.
    const running = new Set<string>()
    const scheduled = (job:'refresh'|'background'|'maintain') => {
      if (running.has(job)) return
      running.add(job)
      void spawnCli(['device-sync', job], { timeoutMs: job==='refresh'?240000:1800000 })
        .catch(()=>undefined).finally(()=>running.delete(job))
    }
    const first=setTimeout(()=>{scheduled('refresh');scheduled('background');scheduled('maintain')},45000)
    const syncTimer=setInterval(()=>{scheduled('refresh');scheduled('background')},300000)
    const scans=setInterval(()=>scheduled('maintain'),3600000)
    app.on('will-quit',()=>{clearTimeout(first);clearInterval(syncTimer);clearInterval(scans)})
    // Consent-gated anonymous telemetry (desktop only). Nothing transmits until
    // the onboarding consent screen is completed and the toggle is on; EU/EEA/
    // UK/CH installs default the toggle off. Dev builds never send.
    try {
      telemetryInstance = new Telemetry({
        stateDir: app.getPath('userData'),
        country: app.getLocaleCountryCode() || null,
        isPackaged: app.isPackaged,
        appVersion: app.getVersion(),
        getAppMetrics: () => app.getAppMetrics(),
        getServeUsage: serveUsage,
      })
      telemetryInstance.settleUpdate(app.getVersion())
      // completeOnboarding tracks the first app_open itself; only already-
      // onboarded installs record subsequent opens here. app_open carries the
      // Capacity Dock state (on/off/none) so dock adoption is measurable.
      if (telemetryInstance.status().onboarded) {
        const dockPref = readDockEnabled()
        telemetryInstance.track('app_open', { dock: dockPref === undefined ? 'none' : dockPref ? 'on' : 'off' })
      }
      setInterval(() => {
        telemetryInstance?.sampleResources()
        void telemetryInstance?.flush()
      }, 5 * 60_000)
    } catch (err) {
      console.error('telemetry init failed (continuing without):', err)
    }
    // The tray app and the Capacity Dock the desktop app carries on Windows. Constructed
    // before the handlers so the sidebar's switches have something to read, and installed in
    // the background so a `/passive` msiexec run never holds the first window back.
    companion = new MenubarCompanion({
      // Packaged: the real resources dir. Dev: null, unless CODEBURN_MENUBAR_RESOURCES points at
      // a packaged-style layout (a `menubar` dir under it, with CodeBurn.exe beside it), so the
      // tray install can be exercised without packaging. A dev convenience like CODEBURN_BIN and
      // CODEBURN_DEV_REPO_ROOT; the CLI still validates the staged path in full (menubar-installer.ts).
      resourcesPath: app.isPackaged ? process.resourcesPath : (process.env.CODEBURN_MENUBAR_RESOURCES ?? null),
      stateDir: app.getPath('userData'),
      // Electron sets this in an installed AppX package, which is the Store route.
      store: (process as NodeJS.Process & { windowsStore?: boolean }).windowsStore === true,
      platform: process.platform,
      env: process.env,
    })
    const trayBootstrapped = companion.bootstrap().catch(err => console.error('menubar bootstrap failed:', err))
    // No bootstrap: nothing is installed, moved or launched until the card asks.
    macMenubar = new MacMenubar({
      platform: process.platform,
      // Electron sets this only in a Mac App Store build, where downloading an executable is
      // against the rules, so the card offers the website instead of an Install button.
      mas: (process as NodeJS.Process & { mas?: boolean }).mas === true,
      runCli: spawnCliAction,
      // So the menubar this installs can find a codeburn without one on PATH: the launcher is
      // written into userData and recorded where the menubar looks first.
      execPath: process.execPath,
      bundledCli: process.env.CODEBURN_BUNDLED_CLI,
      stateDir: app.getPath('userData'),
      onPhase: (phase: InstallPhase) => {
        for (const win of BrowserWindow.getAllWindows()) win.webContents.send(MAC_MENUBAR_PROGRESS_CHANNEL, phase)
      },
    })
    keepLimitHistory(app.getPath('userData'))
    registerHandlers()
    // Power source, pushed to the renderer so the live cadence halves on
    // battery and restores on AC.
    const broadcastPower = () => {
      const onBattery = powerMonitor.isOnBatteryPower()
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('codeburn:power', onBattery)
      }
    }
    powerMonitor.on('on-battery', broadcastPower)
    powerMonitor.on('on-ac', broadcastPower)
    installApplicationMenu()
    // Seed the preload-readable app locale before any window loads. app.getLocale()
    // needs the ready state, so this runs inside bootstrap's whenReady.
    process.env.__CODEBURN_APP_LOCALE__ = app.getLocale()
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })

    // Update availability: check once at launch, then every 24h, pushing each
    // result to any open window. Signed mac builds and the AppImage download and
    // install on the reader's click; everything else gets a download link.
    // Errors are swallowed inside the checkers as a silent no-op.
    const windowsStore = (process as NodeJS.Process & { windowsStore?: boolean }).windowsStore === true
    if (autoUpdateSupported({
      platform: process.platform,
      isPackaged: app.isPackaged,
      mas: (process as NodeJS.Process & { mas?: boolean }).mas === true,
      windowsStore,
      appImage: process.env.APPIMAGE,
    })) {
      // Loaded only here: electron-updater picks a platform updater as soon as it is touched.
      const { autoUpdater } = require('electron-updater') as typeof import('electron-updater')
      // The end-to-end test's local feed; ignored unless it is on the allow-list.
      const feed = releaseFeedOverride(process.env.CODEBURN_RELEASE_BASE)
      if (feed) autoUpdater.setFeedURL({ provider: 'generic', url: feed })
      autoUpdate = createAutoUpdateChecker({
        updater: autoUpdater,
        currentVersion: app.getVersion(),
        onChange: broadcastUpdateStatus,
        onDownloadFail: (outcome, from, to) => telemetryInstance?.track('update_result', { from, to, outcome }),
        onInstall: (from, to) => telemetryInstance?.noteUpdateInstall(from, to),
        beforeQuit: quitPath.beforeInstall,
        // The app is still here: undo the quit flush so the CLI and serve work again.
        onInstallFail: () => {
          quitPath.cancelInstall()
          killAll()
          startServe(servePidFile)
        },
      })
      updateChecker = autoUpdate
    } else {
      updateChecker = createUpdateChecker({ currentVersion: app.getVersion(), storeManaged: windowsStore })
    }
    if (process.argv.includes(UPDATE_FLAG)) void handOffUpdate(autoUpdate, broadcastUpdateStatus)
    const runUpdateCheck = () => { void updateChecker?.check().then(broadcastUpdateStatus) }
    runUpdateCheck()
    setInterval(runUpdateCheck, 24 * 60 * 60 * 1000)

    // Companions follow the desktop. Packaged only: a dev build's CLI is the repo's, and its
    // version says nothing about what should be installed. Windows waits for the tray install
    // so msiexec and npm never run at once.
    companionUpdate = createCompanionUpdater({
      appVersion: app.getVersion(),
      platform: process.platform,
      stateDir: app.getPath('userData'),
      readMenubarVersion: async () => (macMenubar ? (await macMenubar.status()).version : null),
      runCli: spawnCliAction,
      onChange: broadcastCompanionUpdate,
      track: props => telemetryInstance?.track('update_result', props),
    })
    if (app.isPackaged) {
      setTimeout(() => { void trayBootstrapped.then(() => companionUpdate?.start()) }, 15_000)
      setInterval(() => { void companionUpdate?.check() }, 24 * 60 * 60 * 1000)
    }
  })

  app.on('window-all-closed', () => {
    stopYield()
    stopYield('lines')
    if (process.platform !== 'darwin') app.quit()
  })
}

if (!process.env.VITEST) bootstrap()
