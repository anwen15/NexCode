const { app, BrowserWindow, ipcMain, dialog, Menu, session, nativeTheme } = require('electron')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const { basename, dirname, join, resolve } = require('node:path')
const { randomUUID } = require('node:crypto')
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
  'delegation.control',
  'execution.resolve',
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
  client.authFiles = null
  client.cockpit = null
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

ipcMain.on('command', async (event, msg) => {
  const client = source(event)
  if (!client) return
  if (msg?.action === 'account.detect') {
    if (!client.live) return
    msg = { action: msg.action, instance: msg.instance }
  } else if (msg?.action === 'account.import') {
    const { accounts, source: kind, instance, ids } = msg
    const reject = (accountResult) => event.sender.send('snapshot', { accountResult, accountFailed: true })
    if (!client.live || client.confirming || !['local', 'files', 'browser', 'cockpit'].includes(kind) ||
        !Array.isArray(accounts) || !accounts.length || accounts.length > 20 ||
        accounts.some(a => typeof a !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(a)) ||
        new Set(accounts).size !== accounts.length || (kind === 'local' && accounts.length !== 1))
      return reject('请核对导入方式与账号别名。')
    let filePaths, cockpit
    if (kind === 'files' || kind === 'cockpit') {
      const files = kind === 'cockpit' ? client.cockpit : client.authFiles
      if (!files || !Array.isArray(ids) || ids.length !== accounts.length || new Set(ids).size !== ids.length ||
          ids.some(id => !files.has(id))) return reject('文件选择已失效，请重新选择。')
      if (kind === 'cockpit') cockpit = ids.map(id => files.get(id))
      else filePaths = ids.map(id => files.get(id))
    }
    const child = client.child
    client.confirming = true
    try {
      const detail = kind === 'browser'
        ? '将逐个打开浏览器，请核对每次授权的身份。'
        : '登录文件含敏感凭据。将复制到当前 Windows 用户的独立账号目录，由 Codex 使用和刷新。原文件保留，两份登录状态可能互相影响。仅导入你有权使用的账号。'
      const lines = accounts.map((a, i) => kind === 'browser' ? a :
        (cockpit ? cockpit[i].name : filePaths ? filePaths[i] : '本机 Codex · auth.json') + '  →  ' + a)
      const result = await dialog.showMessageBox(client.window, {
        type: 'question', title: 'NexCode', message: '确认添加 ' + accounts.length + ' 个 Codex 账号？',
        detail: detail + '\n\n' + lines.join('\n'), buttons: ['取消', '确认添加'], defaultId: 0, cancelId: 0
      })
      if (client.window.isDestroyed() || child !== client.child) return
      if (result.response !== 1) return reject('已取消添加。')
      if (kind === 'files') client.authFiles = null
      if (kind === 'cockpit') client.cockpit = null
    } catch {
      if (!client.window.isDestroyed()) reject('无法确认导入，请重试。')
      return
    } finally { client.confirming = false }
    msg = { action: 'account.import', source: kind, instance, accounts, filePaths, ids, cockpit }
  } else if (msg?.action === 'repository.add') {
    if (!client.live || !client.repository || client.repository !== msg.path)
      return event.sender.send('snapshot', { error: '请重新选择协作仓库。' })
    client.repository = null
  } else if (!allowed.has(msg?.action)) return
  if (!client.child?.stdin.writable) return event.sender.send('snapshot', { fatal: '本地 Runtime 已断开。' })
  client.child.stdin.write(JSON.stringify(msg) + '\n')
})

ipcMain.handle('choose', async (event, kind) => {
  const client = source(event)
  if (client?.live && !client.confirming && (kind === 'cockpitLocal' || kind === 'cockpitExport')) {
    const child = client.child
    const local = kind === 'cockpitLocal'
    let path
    if (local) {
      const answer = await dialog.showMessageBox(client.window, {
        type: 'question', title: 'Cockpit Tools', message: '读取本机 Cockpit Tools 的 Codex 账号列表？',
        detail: '预览只读取账号索引并显示脱敏名称。勾选并再次确认后才读取对应的登录文件。',
        buttons: ['取消', '读取列表'], defaultId: 0, cancelId: 0
      })
      if (answer.response !== 1) return
    } else {
      const result = await dialog.showOpenDialog(client.window, {
        title: '选择 Cockpit Tools 导出的 Codex 账号 JSON', properties: ['openFile'],
        filters: [{ name: 'Cockpit Tools', extensions: ['json'] }]
      })
      if (result.canceled || !result.filePaths[0]) return
      path = result.filePaths[0]
    }
    if (client.window.isDestroyed() || client.child !== child) return
    try {
      const { previewCockpit } = await import(pathToFileURL(join(runtime, 'src/login-files.js')).href)
      const rows = previewCockpit(path)
      client.cockpit = new Map(rows.map(row => [row.id, row]))
      return rows.map(({ id, name }) => ({ id, name }))
    } catch {
      return []
    }
  }
  if (client?.live && kind === 'authFiles' && !client.confirming) {
    const child = client.child
    const result = await dialog.showOpenDialog(client.window, {
      title: '选择 Codex 登录文件（可多选）', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Codex 登录文件', extensions: ['json'] }]
    })
    if (result.canceled || client.window.isDestroyed() || client.child !== child) return
    if (result.filePaths.length > 20) return []
    client.authFiles = new Map(result.filePaths.map(path => [randomUUID(), path]))
    return [...client.authFiles].map(([id, path]) => ({ id, name: basename(path) }))
  }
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
