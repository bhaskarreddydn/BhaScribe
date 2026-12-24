import { app, BrowserWindow, shell, ipcMain } from 'electron'
import { join } from 'path'
import fs from 'fs'
import { execFileSync } from 'child_process'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import dotenv from 'dotenv'
import { createTray, destroyTray } from './tray'
import { registerHotkeys, unregisterHotkeys } from './hotkeys'
import { registerAudioIPC } from './ipc/audio.ipc'
import { registerSettingsIPC } from './ipc/settings.ipc'
import { registerHistoryIPC, pruneOldHistory } from './ipc/history.ipc'
import { registerSnippetsIPC } from './ipc/snippets.ipc'
import { registerVocabularyIPC } from './ipc/vocabulary.ipc'
import { registerWindowIPC, setWindowRefs } from './ipc/window.ipc'
import { DatabaseService } from './services/DatabaseService'
import { ensureValidApiKey, registerApiKeyIPC } from './services/ApiKeyService'
import { logger } from './logger'
import { getSettingsStore } from './store'

// Load environment variables from .env
dotenv.config()

let dashboardWindow: BrowserWindow | null = null
let overlayWindow: BrowserWindow | null = null
let commandPaletteWindow: BrowserWindow | null = null
let isQuitting = false

// The app was renamed from VoxScribe to BhaScribe, which changes Electron's
// userData directory. Copy the old settings and history across once so the
// user keeps their API key, preferences and dictation history.
const OLD_APP_DATA_DIRS = ['VoxScribe', 'voxscribe-windows']
// [source file name, target file name]
const FILES_TO_MIGRATE: Array<[string, string]> = [
  ['voxscribe-settings.json', 'bhascribe-settings.json'],
  ['voxscribe.db', 'bhascribe.db']
]

function migrateFile(sourceDir: string, sourceName: string, targetDir: string, targetName: string): void {
  const source = join(sourceDir, sourceName)
  const target = join(targetDir, targetName)
  if (fs.existsSync(source) && !fs.existsSync(target)) {
    fs.copyFileSync(source, target)
    logger.info(`[App] Migrated ${sourceName} -> ${targetName} from ${sourceDir}`)
  }
}

function migrateUserData(): void {
  try {
    const appData = app.getPath('appData')
    const newDir = app.getPath('userData')
    fs.mkdirSync(newDir, { recursive: true })

    for (const oldName of OLD_APP_DATA_DIRS) {
      const oldDir = join(appData, oldName)
      if (oldDir === newDir || !fs.existsSync(oldDir)) continue
      for (const [sourceName, targetName] of FILES_TO_MIGRATE) {
        migrateFile(oldDir, sourceName, newDir, targetName)
      }
    }

    // Rename files left behind in the current folder by earlier builds.
    for (const [sourceName, targetName] of FILES_TO_MIGRATE) {
      migrateFile(newDir, sourceName, newDir, targetName)
    }
  } catch (err: any) {
    logger.error(`[App] User data migration failed: ${err.message}`)
  }
}

function shouldStartHidden(): boolean {
  return process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAsHidden
}

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

function deleteRunEntry(name: string): void {
  execFileSync('reg', ['delete', RUN_KEY, '/v', name, '/f'], { windowsHide: true, stdio: 'ignore' })
  logger.info(`[App] Removed stale startup entry: ${name}`)
}

/**
 * Remove startup entries left behind by development runs or the old app id:
 * - Electron dev binary (node_modules\electron\dist\electron.exe) launches
 *   the generic Electron window at login.
 * - com.voxscribe.windows was BhaScribe's earlier app id.
 */
function cleanupStaleStartupEntries(): void {
  try {
    const output = execFileSync('reg', ['query', RUN_KEY], { encoding: 'utf8', windowsHide: true })
    for (const line of output.split(/\r?\n/)) {
      const match = line.match(/^\s{4}(.+?)\s{2,}(REG_\w+)\s{2,}(.*)$/)
      if (!match) continue
      const name = match[1]
      const value = (match[3] || '').toLowerCase()
      const isDevElectron = value.includes('node_modules\\electron\\dist\\electron.exe')
      const isOldAppId =
        name.toLowerCase() === 'com.voxscribe.windows' && value.includes('bhascribe.exe')
      if (isDevElectron || isOldAppId) {
        deleteRunEntry(name)
      }
    }
  } catch {
    // reg query exits non-zero when there are no entries; nothing to clean.
  }
}

function createDashboardWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 800,
    minHeight: 600,
    show: false,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#0f0f14',
    icon: join(__dirname, '../../resources/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  win.on('ready-to-show', () => {
    if (!shouldStartHidden()) {
      win.show()
    } else {
      logger.info('[App] Dashboard window started hidden')
    }
  })

  win.on('close', (e) => {
    if (isQuitting) {
      return
    }
    // Hide instead of closing so the app stays in tray
    e.preventDefault()
    win.hide()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

function createOverlayWindow(): BrowserWindow {
  const winWidth = 400
  const winHeight = 220

  const win = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    show: false,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false, // Don't steal focus from target window
    hasShadow: false,
    type: 'toolbar',
    icon: join(__dirname, '../../resources/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  // Set highest always-on-top level and enable visibility on all workspaces (including fullscreen)
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })

  // Restore the window if it gets minimized (e.g. via Win+D / Show Desktop)
  win.on('minimize', () => {
    logger.info('[Overlay] Overlay window minimized, restoring it')
    win.restore()
  })

  // Centered at the bottom-middle of the primary display
  const { screen } = require('electron')
  const { width, height } = screen.getPrimaryDisplay().workAreaSize
  const x = Math.round((width - winWidth) / 2)
  const y = Math.round(height - winHeight - 20) // 20px above the taskbar/bottom area
  win.setPosition(x, y)

  // Make the overlay window click-through (but forward mouse events so renderer can detect hovers)
  win.setIgnoreMouseEvents(true, { forward: true })

  // Prevent overlay window from holding focus (safety fallback on Windows)
  win.on('focus', () => {
    logger.info('[Overlay] Overlay window gained focus, blurring it to restore focus to active application')
    win.blur()
  })

  // Center overlay if screen metrics/resolution change
  screen.on('display-metrics-changed', () => {
    if (!win.isDestroyed()) {
      const primaryDisplay = screen.getPrimaryDisplay()
      const { width: currentWidth, height: currentHeight } = primaryDisplay.workAreaSize
      const targetX = Math.round((currentWidth - winWidth) / 2)
      const targetY = Math.round(currentHeight - winHeight - 20)
      win.setPosition(targetX, targetY)
      logger.info(`[Overlay] Centered overlay on screen metrics change: (${targetX}, ${targetY})`)
    }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/overlay.html`)
  } else {
    win.loadFile(join(__dirname, '../renderer/overlay.html'))
  }

  return win
}

function createCommandPaletteWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 600,
    height: 400,
    show: false,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    center: true,
    resizable: false,
    icon: join(__dirname, '../../resources/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}/command-palette.html`)
  } else {
    win.loadFile(join(__dirname, '../renderer/command-palette.html'))
  }

  return win
}

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  logger.info('[App] Another instance is already running. Quitting.')
  app.quit()
} else {
  app.on('second-instance', (_event, commandLine) => {
    // A duplicate login launch must not pop the dashboard window.
    if (commandLine.includes('--hidden')) return
    if (dashboardWindow && !dashboardWindow.isDestroyed()) {
      if (dashboardWindow.isMinimized()) {
        dashboardWindow.restore()
      }
      dashboardWindow.show()
      dashboardWindow.focus()
    }
  })

  app.whenReady().then(async () => {
    // Copy data from the old app name before anything reads settings or the database
    migrateUserData()

    // BhaScribe's own app id: the old VoxScribe install is ignored and left
    // untouched; only BhaScribe versions upgrade each other.
    electronApp.setAppUserModelId('com.bhascribe.windows')

    // Sync login item settings with launchOnStartup setting.
    // Never touch startup entries in development: app.getPath('exe') there is
    // the bare Electron binary, which would open the default Electron window.
    cleanupStaleStartupEntries()
    if (!app.isPackaged) {
      logger.info('[App] Skipping login item sync in development')
    } else {
      try {
        const store = getSettingsStore()
        const launchOnStartup = store.get('launchOnStartup')
        app.setLoginItemSettings({
          openAtLogin: !!launchOnStartup,
          path: app.getPath('exe'),
          args: launchOnStartup ? ['--hidden'] : []
        })
        logger.info(`[App] Synced login item settings: ${launchOnStartup}`)
      } catch (err: any) {
        logger.error(`[App] Failed to sync login item settings: ${err.message}`)
      }
    }

    // Open DevTools with F12, ignore default shortcuts in dev
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    // Initialize database FIRST (async, sql.js)
    try {
      await DatabaseService.getInstance().initialize()
      logger.info('[App] Database initialized')
    } catch (err: any) {
      logger.error(`[App] Database initialization failed: ${err.message}`)
    }

    // Register API key IPC handlers
    registerApiKeyIPC()

    // Ensure valid API Key exists before proceeding
    await ensureValidApiKey()

    // Create windows
    dashboardWindow = createDashboardWindow()
    overlayWindow = createOverlayWindow()
    commandPaletteWindow = createCommandPaletteWindow()

    // Show the overlay window inactive immediately so the idle dot is visible
    if (overlayWindow) {
      overlayWindow.showInactive()
    }

    // Wire window refs for IPC
    setWindowRefs(dashboardWindow, overlayWindow, commandPaletteWindow)

    // Create system tray
    createTray(dashboardWindow)

    // Register all IPC handlers
    registerAudioIPC()
    registerSettingsIPC()
    registerHistoryIPC()
    registerSnippetsIPC()
    registerVocabularyIPC()
    registerWindowIPC()

    // Register global hotkeys
    registerHotkeys()

    // Prune old history on startup
    pruneOldHistory()

    logger.info('✅ BhaScribe Windows started successfully')
    logger.info(`📝 Hold Ctrl+Win to start dictating`)
  })

  app.on('window-all-closed', () => {
    // On Windows, keep app running in tray
    if (process.platform !== 'darwin') {
      // Don't quit — stay in tray
    }
  })

  app.on('before-quit', () => {
    isQuitting = true
  })

  app.on('will-quit', () => {
    unregisterHotkeys()
    destroyTray()
    logger.info('[App] Shutting down')
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      dashboardWindow = createDashboardWindow()
    }
  })
}
