const { app, BrowserWindow, ipcMain, dialog, Menu, session, nativeTheme } = require('electron')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { dirname, join, resolve } = require('node:path')
const { existsSync, readFileSync, writeFileSync, renameSync } = require('node:fs')
const { pathToFileURL } = require('node:url')

const home = dirname(process.execPath)
const runtime = join(home, 'runtime')
const page = pathToFileURL(join(__dirname, 'ui/index.html')).href
const clients = new Map()
const allowed = new Set([
  'submit',
  'select',
  'archive',
  'restore',
  'account',
  'cancelLogin',
  'memory.set',
  'inbox.respond',
  'changes.merge',
  'changes.cleanup',
  'quota.confirm',
  'cancel',
  'resume'
])
function source(event) {
  if (event.senderFrame !== event.sender.mainFrame || event.senderFrame?.url !== page) return
  return clients.get(event.sender)
}

// Appearance is local to the desktop profile and never goes through the Runtime.
const backgrounds = {
  paper: ['#ffffff', '#14201f'],
  graphite: ['#ffffff', '#181818'],
  slate: ['#f8faff', '#151c29']
}
const appearanceFile = join(app.getPath('userData'), 'appearance.json')
let appearance = { mode: 'light', palette: 'paper', accent: 'auto' }
let appearanceError = ''

function validateAppearance(value) {
  if (
    !value ||
    !['light', 'dark', 'system'].includes(value.mode) ||
    typeof value.palette !== 'string' ||
    !Object.hasOwn(backgrounds, value.palette) ||
    !['auto', 'teal', 'blue', 'violet', 'amber', 'rose'].includes(value.accent)
  ) return null
  return { mode: value.mode, palette: value.palette, accent: value.accent }
}

function titleBar() {
  const dark = nativeTheme.shouldUseDarkColors
  return {
    color: backgrounds[appearance.palette][dark ? 1 : 0],
    symbolColor: dark ? '#d7dddd' : '#48525c',
    height: 42
  }
}

function syncWindows() {
  const bar = titleBar()
  for (const { window } of clients.values()) {
    if (window.isDestroyed()) continue
    window.setBackgroundColor(bar.color)
    window.setTitleBarOverlay(bar)
    window.webContents.send('appearance:changed', appearance, appearanceError)
  }
}

ipcMain.on('appearance:ready', (event) => {
  if (source(event)) event.sender.send('appearance:changed', appearance, appearanceError)
})
ipcMain.handle('appearance:set', (event, value) => {
  const next = validateAppearance(value)
  if (!source(event) || !next) return '无法应用此配色。'
  try {
    const temp = appearanceFile + '.' + process.pid + '.tmp'
    writeFileSync(temp, JSON.stringify(next))
    renameSync(temp, appearanceFile)
  } catch {
    return '无法保存外观，请检查本机应用数据目录的写入权限。'
  }
  appearance = next
  appearanceError = ''
  nativeTheme.themeSource = next.mode
  syncWindows()
  return ''
})

function open(project, live, plan, initialView) {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 840,
    minHeight: 600,
    show: false,
    backgroundColor: titleBar().color,
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBar(),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: !app.isPackaged
    }
  })
  const web = window.webContents
  const client = { window, project, live, plan, initialView }
  clients.set(web, client)
  web.setWindowOpenHandler(() => ({ action: 'deny' }))
  web.on('will-navigate', (e) => e.preventDefault())
  web.on('render-process-gone', () => window.close())
  window.once('closed', () => {
    clients.delete(web)
    client.child?.stdin.end()
  })
  window.once('ready-to-show', () => window.show())
  window.loadURL(page)
}

ipcMain.on('ready', (event) => {
  const client = source(event)
  if (!client) return
  client.child?.stdin.end()
  const { project, live, plan } = client
  const args = [join(runtime, 'src/desktop.js')]
  if (live) args.push('--live')
  if (plan) args.push('--plan', plan)
  const env = { ...process.env }
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE']) delete env[key]
  const child = (client.child = spawn(join(runtime, 'node.exe'), args, {
    cwd: project,
    env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore']
  }))
  let ended = false
  function send(packet) {
    if (client.child !== child || event.sender.isDestroyed() || ended) return
    if (packet.fatal) ended = true
    if (packet.state && client.initialView) {
      packet.initialView = client.initialView
      client.initialView = undefined
    }
    event.sender.send('snapshot', packet)
  }
  child.on('error', (error) => send({ fatal: '无法启动本地 Runtime · ' + error.message }))
  child.stdin.on('error', () => send({ fatal: '本地 Runtime 通信中断，请重新打开窗口。' }))
  child.on('close', () => send({ fatal: '本地 Runtime 已退出，请重新打开窗口。' }))
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    try {
      send(JSON.parse(line))
    } catch {
      send({ fatal: '无法读取本地 Runtime 的回复。' })
    }
  })
})

ipcMain.on('command', (event, msg) => {
  const client = source(event)
  if (!client) return
  if (msg?.action === 'repository.add') {
    if (!client.live || !client.repository || client.repository !== msg.path)
      return event.sender.send('snapshot', { error: '请重新选择协作仓库。' })
    client.repository = null
  } else if (!allowed.has(msg?.action)) return
  if (!client.child?.stdin.writable) return event.sender.send('snapshot', { fatal: '本地 Runtime 已断开。' })
  client.child.stdin.write(JSON.stringify(msg) + '\n')
})

ipcMain.handle('choose', async (event, kind) => {
  const client = source(event)
  if (!client || !['project', 'mode', 'accounts', 'plan', 'repository'].includes(kind)) return
  const { window, live, project, plan } = client
  if (kind === 'mode' && live) return open(project, false, plan)
  const file = kind === 'plan'
  const result = await dialog.showOpenDialog(window, {
    title: file
      ? '选择受信任的协作计划'
      : kind === 'mode' || kind === 'accounts'
        ? '选择受信任的项目并进入 Codex 模式'
        : '选择受信任的项目目录',
    defaultPath: project,
    properties: [file ? 'openFile' : 'openDirectory'],
    filters: file ? [{ name: '协作计划', extensions: ['json'] }] : []
  })
  if (result.canceled || window.isDestroyed()) return
  const path = result.filePaths[0]
  if (kind === 'repository') {
    client.repository = path
    return path
  }
  open(
    file ? project : path,
    kind === 'mode' || kind === 'accounts' || live,
    file ? path : plan,
    file ? 'plan' : kind === 'accounts' ? 'accounts' : undefined
  )
})

app.whenReady().then(() => {
  try {
    const saved = validateAppearance(JSON.parse(readFileSync(appearanceFile, 'utf8')))
    if (!saved) throw new Error('Invalid appearance')
    appearance = saved
  } catch (error) {
    if (error.code !== 'ENOENT') appearanceError = '无法读取已保存的外观，已使用纸白。请选择配色重新保存。'
  }
  nativeTheme.themeSource = appearance.mode
  nativeTheme.on('updated', () => {
    if (appearance.mode === 'system') syncWindows()
  })
  Menu.setApplicationMenu(null)
  session.defaultSession.setPermissionRequestHandler((_web, _permission, reply) => reply(false))
  session.defaultSession.setPermissionCheckHandler(() => false)
  const argv = process.argv.slice(1)
  const param = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
  const root = resolve(home, '../..')
  const cwd = process.cwd()
  const project = resolve(
    param('--project') || (cwd === home && existsSync(join(root, 'src/desktop.ts')) ? root : cwd)
  )
  const initialView = argv.includes('--accounts')
    ? 'accounts'
    : argv.includes('--review-plan')
      ? 'plan'
      : undefined
  open(project, argv.includes('--live'), param('--plan') ? resolve(param('--plan')) : undefined, initialView)
})
app.on('window-all-closed', () => app.quit())
