import { _electron as electron } from 'playwright-core'
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { client } from '../dist/backend/src/ipc.js'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { seedHistory, stopTestHost } from '../support/isolated-host.js'

const dir = mkdtempSync(join(tmpdir(), 'nexcode-electron-'))
process.env.USERPROFILE = process.env.HOME = dir
process.env.CODEX_HOME = join(dir, '.codex')
mkdirSync(process.env.CODEX_HOME)
writeFileSync(join(process.env.CODEX_HOME, 'auth.json'), '{"fixture":"synthetic-only"}')
assert.equal(homedir(), dir)
const portable = process.argv.includes('--zip')
const exe = resolve(portable ? dir : 'dist','NexCode-Electron/NexCode.exe')
const errors = []
const send = client({ live: true })
let app, page
async function launch(flags = []) {
  app = await electron.launch({
    executablePath: exe,
    args: [
      '--user-data-dir=' + join(dir, 'profile'),
      '--project',
      process.cwd(),
      ...flags
    ],
    env: { ...process.env, APPDATA: dir, LOCALAPPDATA: dir },
    timeout: 15000
  })
  page = await app.firstWindow({ timeout: 12000 })
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text())
  })
  await page.locator('.navigation').waitFor()
  assert.ok(existsSync(join(dir, '.nexcode', 'live', 'host.json')), 'isolated host')
  assert.equal(await page.getByText('离线演示', { exact:true }).count(), 0)
  assert.equal(await page.getByRole('button',{name:/打开离线演示|打开 Codex 模式/}).count(), 0)
}
async function startFixtureHost() {
  const fixture = fork(resolve('support/smoke-host.mjs'), [], { windowsHide:true })
  await Promise.race([
    once(fixture, 'message'),
    once(fixture, 'exit').then(() => { throw new Error('隔离测试主机启动失败') })
  ])
  assert.equal((await send({ action:'hello' })).pid, fixture.pid)
}
async function chooseRoles(handoff = false) {
  for (const [i, role] of (await page.locator('.role').all()).entries()) {
    await role.locator('select').selectOption({ label: i === 1 ? 'beta' : 'alpha' })
    if (handoff) {
      await role.locator('summary').click()
      await role.locator('input[type=number]').first().fill('10')
    }
  }
}
const btn = (name) => page.getByRole('button', { name, exact: true })
const click = (name) => btn(name).click()
const shot = async (name) => {
  await page.waitForTimeout(240)
  await page.screenshot({ path: 'dist/electron-' + name + '.png', scale: 'css' })
}
const paneOrder = () => page.locator('.pane').evaluateAll((items) => items.map((el) => el.dataset.pane))
async function railPositions() {
  const buttons = await page.locator('.activity-rail button').evaluateAll((items) =>
    items.map((button) => {
      const { x, y, width, height } = button.getBoundingClientRect()
      return { label: button.getAttribute('aria-label'), center: x + width / 2, y, bottom: y + height }
    })
  )
  assert.equal(buttons.length, 9)
  assert.ok(buttons.every((item, i) => item.center === buttons[0].center && (!i || item.y >= buttons[i - 1].bottom)))
  assert.ok(buttons.at(-1).bottom <= await page.evaluate(() => innerHeight))
  return buttons
}
const resize = (width, height) =>
  app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height])

async function checkAppearance() {
  const profile = await app.evaluate(({ app }) => app.getPath('userData'))
  assert.equal(resolve(profile), join(dir, 'profile'))
  const root = page.locator('html')
  const pick = async (label) => {
    await click(label)
    await page.getByRole('button', { name: label, exact: true, pressed: true }).waitFor()
  }
  assert.equal(await root.getAttribute('data-palette'), 'paper')
  await inputForPage().fill('换色保留草稿')
  await click('设置')
  await pick('中性石墨')
  await shot('appearance')
  await click('关闭')
  await shot('graphite-light')
  await page.keyboard.press('Control+,')
  await pick('深色')
  await shot('appearance-dark')
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  assert.equal(await inputForPage().inputValue(), '换色保留草稿')
  assert.equal(await root.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(24, 24, 24)')
  await shot('graphite-dark')
  const rail = await railPositions()
  const project = page.locator('.folder')
  await project.click()
  await page.locator('.tree').waitFor({ state: 'hidden' })
  assert.deepEqual(await railPositions(), rail)
  await shot('graphite-folded')
  await project.click()
  await click('切换会话列表')
  await page.locator('#session-drawer').waitFor({ state: 'hidden' })
  assert.deepEqual(await railPositions(), rail)
  await click('切换会话列表')
  assert.deepEqual(await railPositions(), rail)
  await app.evaluate(({ dialog }, cwd) => {
    const original = dialog.showOpenDialog
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original
      return { canceled: false, filePaths: [cwd] }
    }
  }, process.cwd())
  const opened = app.waitForEvent('window')
  await click('打开其他项目')
  const other = await opened
  await other.locator('html[data-mode=dark][data-palette=graphite]').waitFor({ timeout: 6000 })
  await click('专家模式')
  assert.deepEqual(await railPositions(), rail)
  await shot('graphite-solo')
  await click('切换会话列表')
  await page.locator('#session-drawer').waitFor()
  assert.deepEqual(await railPositions(), rail)
  await click('切换会话列表')
  await click('Worker 1')
  await click('Worker 2')
  await click('设置')
  await pick('雾蓝')
  await pick('紫罗兰')
  await other.locator('html[data-palette=slate][data-accent=violet]').waitFor({ timeout: 6000 })
  await other.close()
  await click('关闭')
  assert.deepEqual(await paneOrder(), ['root', 'architecture', 'testing'])
  assert.equal(await inputForPage().isEditable(), false)
  await shot('slate-dark')
  const saved = { mode: 'dark', palette: 'slate', accent: 'violet' }
  assert.ok(await page.evaluate(v => window.nex.setAppearance({ ...v, palette: 'invalid' }), saved))
  assert.deepEqual(JSON.parse(readFileSync(join(profile, 'appearance.json'), 'utf8')), saved)
  await app.close()
  await launch()
  await page.getByText('已交付', { exact: true }).first().waitFor()
  assert.equal(await page.locator('html').getAttribute('data-palette'), 'slate')
  assert.equal(await page.locator('html').getAttribute('data-accent'), 'violet')
  assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'dark')
  await click('设置')
  await pick('跟随系统')
  assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'system')
  await click('恢复默认')
  await page.locator('html[data-mode=light][data-palette=paper][data-accent=auto]').waitFor()
  await click('关闭')
  console.log('Appearance OK: themes, draft, panes, persistence, system, reset')
}

async function checkImports(live) {
  const files = ['work.json', 'personal.json'].map(name => join(dir, name))
  for (const path of files) writeFileSync(path, '{"fixture":"synthetic-only"}')
  await app.evaluate(({ dialog }, filePaths) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths })
    let first = true
    dialog.showMessageBox = async (_, options) => {
      const cancel = first || options.detail.includes('浏览器')
      first = false
      return { response: cancel ? 0 : 1 }
    }
  }, files)
  await btn('导入本机登录').waitFor()
  await click('选择登录文件')
  const first = page.getByLabel('账号别名 1')
  assert.equal(await first.inputValue(), 'work')
  await first.fill('personal')
  assert.equal(await btn('确认导入 · 2').isEnabled(), false)
  await first.fill('work')
  await shot('import')
  await click('确认导入 · 2')
  await page.getByText('已取消添加。').waitFor()
  assert.equal(await first.inputValue(), 'work')
  await click('确认导入 · 2')
  await page.getByText('已添加 0 / 2 个账号', { exact: true }).waitFor()
  assert.equal(await page.locator('.import-results li').count(), 2)
  assert.equal((await page.locator('body').innerText()).includes('synthetic-only'), false)
  await click('导入本机登录')
  await click('确认导入 · 1')
  await page.getByText('已添加 0 / 1 个账号', { exact: true }).waitFor()
  await page.evaluate(() => window.nex.command({action:'account.import',source:'files',
    accounts:['forged'],ids:['fake-id'],filePaths:['fake.json']}))
  await page.getByText('文件选择已失效，请重新选择。').waitFor()
  await click('批量授权')
  await page.locator('#batch-aliases').fill('alpha\nbeta')
  await click('依次授权 · 2')
  await page.getByText('已取消添加。').waitFor()
  await click('收起')
  const cockpit = join(dir, '.cockpit_tools')
  mkdirSync(cockpit)
  const accounts = ['alpha','beta','gamma'].map(id => ({id,email:id+'@example.test'}))
  writeFileSync(join(cockpit,'codex_accounts.json'), JSON.stringify({ accounts }))
  const exported = join(dir, 'cockpit-export.json')
  writeFileSync(exported, JSON.stringify(accounts.map(row => ({ ...row, tokens:{access_token:'synthetic-only'} }))))
  await app.evaluate(({dialog},path) => {
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[path]})
  },exported)
  await click('Cockpit Tools')
  await click('读取本机账号')
  const second = page.getByRole('checkbox', {name:/b\*\*\*@example.test/})
  await second.waitFor()
  assert.equal(await second.isChecked(),false)
  await second.check()
  await page.getByLabel('账号别名 2').fill('work-team')
  assert.equal(await btn('确认导入 · 1').isEnabled(),true)
  assert.equal((await page.locator('body').innerText()).includes('beta@example.test'),false)
  await click('选择导出文件')
  await page.getByText('导出文件 · 已选 0 / 3').waitFor()
  await click('全选')
  await second.uncheck()
  await page.getByLabel('账号别名 1').fill('work-team')
  await page.getByLabel('账号别名 3').fill('personal')
  await shot('cockpit')
  assert.equal((await page.locator('body').innerText()).includes('synthetic-only'),false)
  // An export replaced after preview must fail before starting the CLI.
  writeFileSync(exported, '[]')
  await click('确认导入 · 2')
  await page.getByText('已添加 0 / 2 个账号', { exact: true }).waitFor()
  assert.equal(await page.locator('.import-results li[data-status=failed]').count(), 2)
  assert.deepEqual(await live({ action: 'accounts' }), [])
}

// Exercise real-mode presentation with synthetic data. Never authorize accounts or dispatch real work.
async function checkAccountForm(live) {
  const plan = JSON.parse(readFileSync('examples/review.json', 'utf8'))
  const state = await live({ action: 'state', plan })
  assert.equal(state.managedAccounts.length, 0)
  state.accounts = ['work', 'personal']
  state.poolVersion = 'fixture'
  state.managedAccounts = state.accounts.map((account, index) => ({
    account,
    accountId: 'fixture-' + index,
    bindingVersion: 1,
    poolWeight: index + 1,
    sharedWith: [],
    health: 'signed-in',
    occupancy: 'idle',
    state: 'enabled',
    identityVerified: true,
    quota: {
      checkedAt: Date.now(),
      status: 'observed',
      inventory: { models: null, servers: null },
      buckets: [
        {
          limitId: 'codex',
          windows: [
            {
              type: 'primary',
              windowDurationMins: 300,
              usedPercent: 32,
              resetsAt: Date.now() / 1000 + 3600,
              balance: { available: 55, reserved: 9, pending: 4 }
            },
            {
              type: 'secondary',
              windowDurationMins: 10080,
              usedPercent: 53,
              resetsAt: Date.now() / 1000 + 86400,
              balance: { available: 41, reserved: 5, pending: 1 }
            }
          ]
        }
      ]
    }
  }))
  const render = (snapshot = state) =>
    app.evaluate(
      ({ BrowserWindow }, snapshot) =>
        BrowserWindow.getAllWindows()[0].webContents.send('snapshot', { state: snapshot }),
      snapshot
    )
  const cards = page.locator('.account-card')
  const first = cards.first()
  await render()
  await first.getByText('可用', { exact: true }).waitFor()
  assert.equal(await cards.locator('details').count(), 0)
  assert.doesNotMatch(await first.innerText(), /账号详情|模型与 MCP|检查登录|停用|退出登录|绑定版本/)
  const weight = first.getByRole('spinbutton', { name: '权重' })
  const saveWeight = first.getByRole('button', { name: '保存' })
  assert.equal(await weight.inputValue(), '1')
  assert.equal(await saveWeight.count(), 0)
  for (const value of ['', '0', '1.5', '101']) {
    await weight.fill(value)
    assert.equal(await saveWeight.isEnabled(), false)
  }
  await weight.fill('100')
  assert.equal(await saveWeight.isEnabled(), true)
  assert.equal(await cards.last().getByRole('spinbutton', { name: '权重' }).inputValue(), '2')
  await weight.fill('1')
  const outsidePool = structuredClone(state)
  outsidePool.managedAccounts[0].poolWeight = 0
  await render(outsidePool)
  await first.getByRole('button', { name:'加入项目池' }).waitFor()
  assert.equal(await first.getByRole('button', { name:'移出项目池' }).count(), 0)
  await render()
  await first.getByRole('button', { name:'移出项目池' }).waitFor()
  assert.deepEqual(
    await page.locator('.quota progress').evaluateAll((els) => els.map((el) => el.value)),
    [68, 47, 68, 47]
  )
  await shot('accounts')
  const limits = structuredClone(state)
  const [short, weekly] = limits.managedAccounts.map(a => a.quota)
  short.blocked = weekly.blocked = true
  short.buckets[0].windows[0].usedPercent = 100
  short.buckets[0].windows[1].usedPercent = 91
  weekly.buckets[0].windows[0].usedPercent = 64
  weekly.buckets[0].windows[1].usedPercent = 100
  await render(limits)
  await first.getByText('剩余 0%', { exact: true }).waitFor()
  assert.deepEqual(await cards.locator('progress').evaluateAll(els => els.map(el => el.value)), [0, 9, 36, 0])
  assert.equal(await cards.getByText(/重置$/).count(), 4)
  assert.equal(await cards.locator('.account-issue').count(), 0)
  assert.equal(await first.getByRole('button', { name: '刷新额度' }).isEnabled(), true)
  await shot('quota-limits')
  const failed = structuredClone(state)
  failed.accounts = ['personal']
  const [work, personal] = failed.managedAccounts
  work.health = 'unknown'
  work.identityVerified = false
  personal.quota.unavailable = true
  personal.quota.observedAt = Date.now() - 86400_000
  await render(failed)
  await first.getByText('授权已失效', { exact: true }).waitFor()
  await first.getByRole('button', { name: '重新检查登录' }).waitFor()
  assert.deepEqual(await cards.locator('.account-state').allTextContents(), ['不可用', '可用'])
  assert.doesNotMatch(await page.getByRole('dialog').innerText(), /待核实|待验证|已启用|上次剩余|已核实身份/)
  assert.equal(await first.locator('progress').count(), 2)
  assert.equal(await cards.last().locator('progress').count(), 0)
  await cards.last().getByText(/暂时无法读取额度/).waitFor()
  await shot('account-status')
  await click('关闭')
  await click('设置')
  await click('深色')
  await click('关闭')
  await click('账号管理')
  await first.getByText('不可用', { exact: true }).waitFor()
  assert.equal(await weight.isEnabled(), false)
  assert.doesNotMatch(await cards.last().innerText(), /账号详情|绑定版本|共享执行位置|上次获取额度|上次剩余/)
  await shot('account-status-dark')
  await render(limits)
  await first.getByText('剩余 9%', { exact: true }).waitFor()
  await shot('quota-limits-dark')
  short.buckets[0].windows[1].usedPercent = 100
  await render(limits)
  await first.getByText('剩余 0%', { exact: true }).nth(1).waitFor()
  await click('添加账号')
  await btn('登录 Codex').waitFor()
  await click('收起')
  for (const [patch, reason, action] of [
    [{ health: 'signed-out', state: 'disabled' }, '授权已失效', '重新登录'],
    [{ health: 'changed', state: 'disabled' }, '登录身份已变化', '重新登录'],
    [{ state: 'disabled' }, '账号已停用', '启用账号'],
    [{ occupancy: 'uncertain' }, '上次任务中断'],
    [{ occupancy: 'account' }, '正在更改账号设置']
  ]) {
    const fixture = structuredClone(state)
    Object.assign(fixture.managedAccounts[0], patch)
    await render(fixture)
    await first.getByText(reason, { exact: false }).waitFor()
    assert.equal(await first.locator('.account-state').innerText(), '不可用')
    if (action) await first.getByRole('button', { name: action }).waitFor()
  }
  await click('关闭')
  await click('设置')
  await click('恢复默认')
  await click('关闭')
  await render()
  await click('账号管理')
  // Intercept only quota reads for the two synthetic cards. No real CLI or account is involved.
  await app.evaluate(({ ipcMain }) => {
    const handlers = ipcMain.listeners('command')
    ipcMain.removeAllListeners('command')
    globalThis.quotaReads = []
    ipcMain.on('command', (event, msg) => {
      if (msg.action === 'account' && msg.operation === 'refresh') globalThis.quotaReads.push(msg)
      else handlers.forEach(handler => handler(event, msg))
    })
    globalThis.restoreCommands = () => {
      ipcMain.removeAllListeners('command')
      handlers.forEach(handler => ipcMain.on('command', handler))
    }
  })
  const reads = () => app.evaluate(() => globalThis.quotaReads)
  const finish = (error) => app.evaluate(({ BrowserWindow }, error) => {
    const { requestId } = globalThis.quotaReads.at(-1)
    BrowserWindow.getAllWindows()[0].webContents.send('snapshot', { quotaResult: { requestId, error } })
  }, error)
  const q = state.managedAccounts[0].quota
  q.checkedAt = Date.now() - 6 * 60_000
  q.buckets[0].windows[0].resetsAt = Date.now() / 1000 - 5
  q.expired = true
  await render()
  await first.getByText('刷新中…').waitFor()
  assert.equal(await btn('取消操作').count(), 0)
  assert.equal(await btn('刷新额度').isEnabled(), true)
  await render()
  assert.deepEqual((await reads()).map(m => m.account), ['work'])
  await finish('服务暂不可用，请稍后重试。')
  await first.getByText('服务暂不可用，请稍后重试。').waitFor()
  assert.equal(await first.locator('progress').count(), 1)
  await first.getByText('剩余 47%').waitFor()
  await shot('quota-retry')
  assert.doesNotMatch(await first.innerText(), /上次剩余|68%/)
  await first.getByRole('button', { name: '刷新额度' }).click()
  await first.getByText('刷新中…').waitFor()
  const requests = await reads()
  assert.deepEqual(requests.map(m => [m.accountId, m.bindingVersion]), [['fixture-0', 1], ['fixture-0', 1]])
  assert.notEqual(requests[0].requestId, requests[1].requestId)
  // The simulated observation precedes the renderer's completion timestamp.
  q.checkedAt = Date.now() - 1000
  q.expired = false
  Object.assign(q.buckets[0].windows[0], { usedPercent: 15, resetsAt: Date.now() / 1000 + 3600 })
  await render()
  await finish()
  await first.getByText(/额度已更新/).waitFor()
  await first.getByText('剩余 85%').waitFor()
  const recheck = structuredClone(state)
  recheck.accounts = ['personal']
  Object.assign(recheck.managedAccounts[0], { health:'unknown', canRecheck:true, identityVerified:false })
  await render(recheck)
  await first.getByText('正在检查登录…').waitFor()
  assert.equal((await reads()).at(-1).account, 'work')
  assert.doesNotMatch(await first.innerText(), /授权已失效/)
  await render()
  await finish()
  await first.getByText('可用', { exact:true }).waitFor()
  await app.evaluate(() => globalThis.restoreCommands())
  await click('关闭')
  await checkComposerPickers(state, render)
  await click('新建协作')
  await inputForPage().fill('检查项目实现与测试覆盖')
  assert.equal(await btn('发送').isEnabled(), false)
  const choices = page.locator('.role select')
  assert.equal(await choices.count(), 3)
  assert.deepEqual(state.acp.bindings, [])
  assert.equal(await page.getByText('Claude Code · ACP 暂不可用', { exact: false }).count(), 0)
  assert.equal(await choices.locator('option').filter({ hasText: 'ACP' }).count(), 0)
  state.acp.bindings = [{ account: 'work', accountId: 'isolated', bindingVersion: 1 }]
  delete state.acp.reason
  await render()
  await choices.first().selectOption({ label: 'Claude Code · ACP · work · 只读' })
  assert.equal(await page.locator('.role').first().locator('input[type=number]').count(), 0)
  await page.getByText('仅返回文本报告', { exact: false }).waitFor()
  await shot('acp')
  for (const choice of await choices.all()) await choice.selectOption({ label: 'work' })
  await choices.nth(1).selectOption({ label: '自动分配 · 项目账号池' })
  await page.locator('.role').first().locator('summary').click()
  const fields = page.locator('.role').first().locator('input[type=number]')
  await fields.nth(0).fill('100')
  await fields.nth(2).fill('3')
  assert.equal(await btn('发送').isEnabled(), false)
  await fields.nth(0).fill('12')
  await fields.nth(1).fill('4')
  assert.equal(await btn('发送').isEnabled(), true)
  await choices.first().selectOption({ label: 'personal' })
  await choices.first().selectOption({ label: 'work' })
  assert.equal(await fields.nth(0).inputValue(), '12')
  await click('总 Agent 自主协作')
  await click('固定计划')
  assert.equal(await page.locator('.role').first().locator('input[type=number]').first().inputValue(), '12')
  await shot('budget')
  state.poolVersion = 'changed'
  await render()
  await page.getByText('账号绑定或项目池已变化', { exact: false }).first().waitFor()
  assert.equal(await btn('发送').isEnabled(), false)
  assert.equal(await fields.nth(0).inputValue(), '12')
  await click('总 Agent 自主协作')
  assert.equal(await choices.count(), 2)
  assert.equal(await choices.first().locator('option').count(), 3)
  assert.equal(await choices.last().locator('option').count(), 4)
  assert.equal((await live({ action: 'runs' })).length, 0)
}
async function checkComposerPickers(state, render) {
  const inventory = state.managedAccounts[0].quota.inventory
  inventory.models = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']
  await render()
  const option = name => page.getByRole('menuitemradio', { name })
  const menu = page.getByRole('menu')
  const draft = '梳理项目结构'
  await inputForPage().fill(draft)
  await click('对话账号')
  await option(/^work/).click()
  await click('对话账号')
  await shot('account-picker')
  const accountBox = await menu.boundingBox()
  assert.ok(accountBox.x > 0 && accountBox.y > 0 &&
    accountBox.y + accountBox.height <= (await btn('对话账号').boundingBox()).y)
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })
  await btn('对话模型').press('ArrowDown')
  await option(/^默认模型/).waitFor()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.equal(await btn('对话模型').innerText(), 'GPT-6.3 Astra')
  const restricted = structuredClone(state)
  const windows = restricted.managedAccounts[0].quota.buckets[0].windows
  windows[0].usedPercent = 100
  windows[1].usedPercent = 91
  await render(restricted)
  await click('对话账号')
  await option(/^work.*5 小时 0%.*周额度 9%/).waitFor()
  assert.equal(await btn('发送').isEnabled(), true)
  await option(/^personal/).click()
  restricted.managedAccounts[0].quota.blocked = true
  await render(restricted)
  await click('对话账号')
  await option(/^work/).click()
  await page.locator('.composer-quota').getByText(/5 小时额度已用尽.*重置/).waitFor()
  assert.equal(await btn('发送').isEnabled(), false)
  assert.equal(await inputForPage().isEditable(), true)
  await inputForPage().press('Enter')
  assert.equal(await inputForPage().inputValue(), draft)
  await shot('composer-quota')
  windows[1].usedPercent = 100
  await render(restricted)
  await page.locator('.composer-quota').getByText(/5 小时额度已用尽.*周额度已用尽/).waitFor()
  await render()
  await btn('对话模型').waitFor()
  assert.equal(await btn('发送').isEnabled(), true)
  await click('对话账号')
  await option(/^personal/).click()
  assert.equal(await btn('对话模型').innerText(), '默认模型')
  await click('对话模型')
  await page.getByText(/未获取到其他模型/).waitFor()
  await inputForPage().click()
  await menu.waitFor({ state: 'hidden' })
  await click('对话账号')
  await option(/^work/).click()
  await click('设置')
  await click('深色')
  await click('关闭')
  await resize(860, 620)
  await click('对话模型')
  await shot('model-picker-dark')
  assert.equal(await option('GPT-6.3 Astra').getAttribute('aria-checked'), 'true')
  const bounds = await menu.boundingBox()
  assert.ok(bounds.y > 0 && bounds.x >= 0 && bounds.x + bounds.width <= 860 &&
    bounds.y + bounds.height <= (await btn('对话模型').boundingBox()).y)
  await page.keyboard.press('Escape')
  inventory.models = ['gpt-6.2-sol']
  await render()
  await page.getByText(/当前账号已无法使用所选模型/).waitFor()
  assert.equal(await btn('发送').isEnabled(), false)
  await click('对话模型')
  await option(/^默认模型/).click()
  assert.equal(await inputForPage().inputValue(), draft)
  assert.equal(await btn('发送').isEnabled(), true)
  await resize(1440, 900)
  await click('设置')
  await click('恢复默认')
  await click('关闭')
}

// Seed actual uncertain claims in the isolated demo database. The packaged bridge
// and Host must resolve them after restart, without a second execution.
async function checkExecutionRecovery() {
  await stopTestHost(send)
  const adapter = { manageAccount() {}, execute() { throw Object.assign(new Error('fixture'), { code: 'EXECUTION_UNCERTAIN' }) } }
  const host = new RuntimeHost({ dir: join(dir, '.nexcode', 'demo'), resolveAgent: () => adapter })
  const plan = { tasks: [{ id: 'testing', account: 'fixture', prompt: 'test' }] }
  let run, chat
  try {
    const project = registerProject(host.db, process.cwd())
    run = host.submit(project, { kind: 'run', plan, text: '核对中断的测试任务', requestId: 'stop-run' }).id
    chat = host.submit(project, { kind: 'chat', account: 'other', text: '核对中断的对话', requestId: 'stop-chat' }).id
    for (let i = 0; i < 200 && (host.active.size || host.scheduled); i++) await new Promise(r => setTimeout(r, 10))
    assert.equal(host.db.get('SELECT count(*) n FROM claims WHERE uncertain=1').n, 2)
  } finally { host.close() }
  await startFixtureHost()
  await launch()
  for (const [id, title, kind] of [[run, '核对中断的测试任务', 'dispatch'], [chat, '核对中断的对话', 'turn']]) {
    await page.locator('.navigation').getByText(title, { exact: true }).first().click()
    await click('待处理 1')
    const submit = btn('确认停止并解除占用')
    const evidence = page.getByLabel('停止依据', { exact: true })
    await evidence.waitFor()
    assert.equal(await evidence.inputValue(), '')
    await evidence.fill('离线演示已核实进程退出，工具已停止')
    assert.equal(await submit.isEnabled(), false)
    await page.getByLabel('已核实原执行和工具全部停止').check()
    await shot('recovery-' + kind)
    await submit.click()
    await submit.waitFor({ state: 'hidden' })
    const { session } = await send({ action: 'state', id, plan })
    assert.equal(session.recovery, undefined)
    assert.equal(kind === 'turn' ? session.turnStatus : session.tasks[0].status, 'failed')
  }
  assert.equal((await send({ action: 'claims' })).length, 0)
  await app.close()
  await stopTestHost(send)
}

try {
  if (portable) {
    execFileSync('tar.exe',['-xf',resolve('dist/NexCode-Electron-win-x64.zip'),'-C',dir],{windowsHide:true})
    assert.ok(existsSync(exe))
  }
  // Test the unmodified desktop entry and production bridge before starting any fixture.
  await launch()
  assert.equal((await send({action:'hello'})).live,true)
  assert.equal((await send({action:'history'})).length,0)
  assert.equal((await send({action:'runs'})).length,0)
  assert.ok(!existsSync(join(dir,'.nexcode/demo')))
  await page.getByText('暂无会话').waitFor()
  await inputForPage().fill('没有可用账号时不能发送')
  assert.equal(await btn('发送').isEnabled(),false)
  await inputForPage().fill('')
  await shot('first-launch')
  await click('对话账号')
  await btn('登录 Codex').waitFor()
  await stopTestHost(send)
  await app.close()
  console.log('Live cold start OK: no automatic task or demo workspace')
  await startFixtureHost()
  await seedHistory(send)
  const { ownerId } = await send({ action: 'hello' })
  await launch()
  await page.getByText('已交付', { exact: true }).first().waitFor()
  await shot('home')
  await checkAppearance()
  assert.equal(await page.locator('.file-list').count(), 0)
  await click('Worker 2')
  assert.equal(await inputForPage().isEditable(), false)
  assert.equal(await page.locator('[data-pane=testing]').count(), 1)
  await click('暂停动画')
  await click('恢复动画')
  await page.locator('.chief').click()
  assert.equal(await page.locator('[data-pane=root]').count(), 1)
  console.log('Packaged NexCode connected')
  await page.keyboard.press('Control+k')
  const search = page.getByPlaceholder('搜索会话或当前 Worker')
  await search.fill('不存在的会话-0001')
  await page.getByText('没有匹配的会话').waitFor()
  await shot('search-empty')
  await click('清除搜索')
  await search.waitFor({ state: 'hidden' })
  await click('搜索会话')
  await search.press('Escape')
  await search.waitFor({ state: 'hidden' })
  await click('回顾交接')
  await page.locator('.branch.on').first().waitFor()
  await click('停止回顾')
  assert.equal(await page.locator('.branch.on').count(), 0)
  await click('查看任务')
  await page.getByLabel('任务', { exact: true }).selectOption('testing')
  await page.getByText('派发记录', { exact: true }).waitFor()
  await page.locator('.dependency').getByRole('button', { name: '结果汇总' }).click()
  assert.equal(await page.getByLabel('任务', { exact: true }).inputValue(), 'lead')
  await page.getByText('输入报告 · 测试审查', { exact: false }).click()
  await page.locator('.details details[open]').getByText('模拟报告 testing (beta)', { exact: true }).waitFor()
  await shot('details')
  await click('agent集群')
  const input = page.getByRole('textbox', { name: '消息' })
  await input.fill('保留主会话草稿')
  await click('专家模式')
  await shot('solo')
  const composerWidth = await page.locator('.composer').evaluate(el => el.clientWidth)
  assert.ok(composerWidth <= 738)
  assert.ok(await page.locator('.pane article').evaluate((el) => {
    const style = getComputedStyle(el)
    const article = el.getBoundingClientRect()
    const box = document.querySelector('.composer').getBoundingClientRect()
    return Math.abs(article.left + parseFloat(style.paddingLeft) - box.left) <= 5
  }))
  assert.ok(await page.locator('.navigation').evaluate((el) => el.offsetWidth <= 50))
  await page.keyboard.press('Control+k')
  await search.waitFor()
  await search.press('Escape')
  await click('切换会话列表')
  assert.deepEqual(await paneOrder(), ['root'])
  await click('Worker 1')
  await click('上下文 2')
  await click('Worker 1')
  assert.deepEqual(await paneOrder(), ['root', 'architecture', 'testing'])
  assert.equal(await input.isEditable(), false)
  await page.locator('.pane').nth(1).locator('.grip').dragTo(page.locator('.pane').last().locator('.grip'))
  assert.deepEqual(await paneOrder(), ['root', 'testing', 'architecture'])
  await page.locator('.pane').last().locator('.grip').press('Alt+ArrowLeft')
  assert.deepEqual(await paneOrder(), ['root', 'architecture', 'testing'])
  const height = await page.locator('.pane.selected .thread').evaluate((el) => el.clientHeight)
  console.log('Expert message viewport:', height, 'px')
  assert.ok(height >= 535, '专家模式消息高度 ' + height)
  await resize(840, 600)
  const narrowRail = await railPositions()
  await click('切换会话列表')
  assert.deepEqual(await railPositions(), narrowRail)
  await shot('compact-expanded')
  await click('切换会话列表')
  await shot('compact')
  assert.ok(await page.locator('footer').evaluate((el) => el.getBoundingClientRect().right <= innerWidth + 1))
  assert.ok(await page.locator('.cluster').evaluate((el) => el.getBoundingClientRect().right <= innerWidth))
  assert.ok(
    await page.locator('.branch').evaluateAll((branches) =>
      branches.every((b) => {
        const a = b.querySelector('.slot').getBoundingClientRect(),
          c = b.querySelector('.bot').getBoundingClientRect()
        return Math.abs(a.left + a.width / 2 - c.left - c.width / 2) < 1 && a.bottom < c.top
      })
    )
  )
  assert.ok(await page.locator('.conversations').evaluate((el) => el.scrollWidth > el.clientWidth))
  await click('Worker 2')
  await page.locator('.conversations').evaluate((el) => { el.scrollLeft = 0 })
  await click('Worker 2')
  await page.waitForFunction(() => {
    const row = document.querySelector('.conversations')
    return row.querySelector('.selected').getBoundingClientRect().right <= row.getBoundingClientRect().right + 1
  })
  for (let i = 0; i < 3; i++) await page.locator('.pane header .icon').first().click()
  assert.equal(await input.count(), 0)
  await shot('no-panes')
  await click('打开总 Agent 窗口')
  assert.equal(await input.inputValue(), '保留主会话草稿')
  await click('退出专家模式')
  await resize(1440, 900)
  await page.locator('.commands .solid').click()
  await shot('new-chat')
  await click('对话账号')
  await page.getByRole('menuitemradio', { name: /^alpha/ }).click()
  await input.fill('中文离线测试')
  await click('发送')
  await page.locator('.thread .author').waitFor()
  await page.getByText(/离线演示收到/).last().waitFor()
  const chatPlan = JSON.parse(readFileSync('examples/review.json', 'utf8'))
  const chatHistory = await send({ action: 'state', plan: chatPlan })
  const chatId = chatHistory.sessions.find(s => s.title === '中文离线测试').id
  const chat = await send({ action: 'state', plan: chatPlan, id: chatId })
  assert.equal(chat.session.account, 'alpha')
  const renderChat = () => app.evaluate(({ BrowserWindow }, state) =>
    BrowserWindow.getAllWindows()[0].webContents.send('snapshot', { state }), chat)
  await input.fill('账号恢复后继续')
  chat.accounts = chat.accounts.filter(a => a !== 'alpha')
  await renderChat()
  await page.getByText('账号 alpha 不可用', { exact: false }).waitFor()
  assert.equal(await btn('发送').isEnabled(), false)
  chat.accounts.push('alpha')
  chat.session.bindingExpired = true
  await renderChat()
  await page.getByText(/此会话的授权已失效/).waitFor()
  assert.equal(await btn('发送').isEnabled(), false)
  delete chat.session.bindingExpired
  await renderChat()
  await page.locator('.composer .account-issue').waitFor({ state:'hidden' })
  assert.equal(await input.inputValue(), '账号恢复后继续')
  assert.equal(await btn('发送').isEnabled(), true)
  Object.assign(chat.managedAccounts.find(a => a.account === 'alpha').quota, {
    blocked: true, buckets: [{ limitId: 'codex', windows: [
      { type: 'primary', windowDurationMins: 300, usedPercent: 64, resetsAt: Date.now() / 1000 + 3600 },
      { type: 'secondary', windowDurationMins: 10080, usedPercent: 100, resetsAt: Date.now() / 1000 + 86400 }
    ] }]
  })
  await renderChat()
  await page.locator('.composer-quota').getByText(/周额度已用尽.*重置/).waitFor()
  assert.equal(await btn('发送').isEnabled(), false)
  await click('对话账号')
  await page.getByRole('menuitemradio', { name:/^beta/ }).waitFor()
  assert.equal(await page.getByRole('menuitemradio', { name:/^alpha.*36%.*0%/ }).getAttribute('aria-checked'), 'true')
  await shot('chat-account-switch')
  await page.getByRole('menuitem', { name: '管理账号' }).click()
  await page.getByRole('region',{name:'alpha'}).getByText('当前账号').waitFor()
  await shot('chat-account-manager')
  await page.getByRole('region',{name:'beta'}).getByRole('button',{name:'切换至此账号'}).click()
  assert.equal(await btn('对话账号').innerText(), 'beta')
  assert.equal(await input.inputValue(), '账号恢复后继续')
  assert.equal(await btn('发送').isEnabled(), true)
  await page.evaluate(() => {
    window.confirm = text => { window.sharePrompt = text; return false }
  })
  await click('发送')
  assert.match(await page.evaluate(()=>window.sharePrompt),/beta.*历史/)
  assert.equal(await input.inputValue(), '账号恢复后继续')
  assert.equal((await send({action:'state',plan:chatPlan,id:chatId})).session.account,'alpha')
  await page.evaluate(() => { window.confirm = () => true })
  await click('发送')
  await page.locator('.thread .author').filter({hasText:'Codex · beta'}).waitFor()
  await page.evaluate(() => { delete window.confirm; delete window.sharePrompt })
  const switched = await send({action:'state',plan:chatPlan,id:chatId})
  assert.equal(switched.session.sessionId, chat.session.sessionId)
  assert.equal(switched.sessions.length, chat.sessions.length)
  assert.equal(switched.session.account, 'beta')
  assert.equal(await input.inputValue(), '')
  await shot('chat-account-switched')
  await click('新建协作')
  await shot('new-plan')
  await chooseRoles()
  await input.fill('核对结算流程与重复支付的处理')
  await click('发送')
  await click('专家模式')
  await click('Worker 1')
  await click('Worker 2')
  await click('人工介入')
  await input.fill('请补充并发测试')
  await input.press('Escape')
  assert.equal(await input.isEditable(), false)
  await click('人工介入')
  await page.locator('[data-pane=testing] header .icon').click()
  assert.deepEqual(await paneOrder(), ['root', 'architecture'])
  assert.equal(await input.inputValue(), '')
  await click('Worker 2')
  assert.equal(await input.inputValue(), '请补充并发测试')
  assert.equal(await input.isEditable(), false)
  await click('人工介入')
  await click('发送')
  await page.getByText('离线演示已收到补充要求。').waitFor()
  await shot('expert')
  assert.equal(await page.locator('[data-pane=architecture]').getByText('请补充并发测试').count(), 0)
  await app.close()
  await launch()
  assert.equal((await send({ action: 'hello' })).ownerId, ownerId)
  await page.getByText('核对结算流程与重复支付的处理', { exact: true }).first().waitFor()
  await page.locator('.tree button').nth(1).click()
  assert.equal(await btn('人工介入').isEnabled(), true)
  await page.getByText('请补充并发测试', { exact: false }).first().waitFor()
  await shot('worker')
  await page.getByTitle('返回主会话').click()
  assert.equal(await btn('人工介入').count(), 0)
  await click('新建协作')
  await click('总 Agent 自主协作')
  await page.getByLabel('每批追加任务先由我确认').check()
  await page.getByLabel(/允许项目池连续接替/).check()
  await chooseRoles(true)
  await inputForPage().fill('检查实现和测试覆盖情况')
  await click('发送')
  await btn('待处理 1').click({ timeout: 45000 })
  await shot('inbox')
  await click('批准只读任务')
  await page.getByText('离线演示完成。', { exact: false }).first().waitFor({ timeout: 15000 })
  assert.equal(await btn('待处理 1').count(), 0)
  const reviewPlan = JSON.parse(readFileSync('examples/review.json', 'utf8'))
  const history = await send({ action: 'state', plan: reviewPlan })
  const reviewRun = history.sessions.find((s) => s.title === '检查实现和测试覆盖情况')
  const reviewView = await send({ action: 'state', plan: reviewPlan, id: reviewRun.id })
  const renderReview = () => app.evaluate(
    ({ BrowserWindow }, state) => BrowserWindow.getAllWindows()[0].webContents.send('snapshot', { state }),
    reviewView
  )
  reviewView.session.delegations = [{
    id: 'offline', revision: 1, taskId: 'coverage', service: 'loopback', state: 'input-required', pending: 'input',
    reserved: 3, charged: null, deadline: Date.now() + 60000, expiresAt: Date.now() + 120000, canQuery: true, canCancel: true
  }]
  await renderReview()
  await click('待处理 1')
  await btn('确认继续复核').waitFor()
  await btn('查询原任务').waitFor()
  await btn('申请取消复核').waitFor()
  await shot('a2a')
  Object.assign(reviewView.session.delegations[0], {
    state: 'unauthorized', revision: 2, pending: 'auth', canRebind: true, authorizationRequired: true,
    canQuery: false, canCancel: false
  })
  await renderReview()
  await btn('绑定新授权').waitFor()
  assert.equal(await btn('查询原任务').count(), 0)
  Object.assign(reviewView.session.delegations[0], {
    state: 'evidence', revision: 3, pending: 'review', canRebind: false, authorizationRequired: false,
    canReview: true, canDiscard: true, canReconcile: true
  })
  await renderReview()
  await btn('查看留存报告').waitFor()
  assert.equal(await btn('验收复核报告').count(), 0)
  await shot('a2a-review')
  Object.assign(reviewView.session.delegations[0], {
    state: 'candidate', revision: 4, pending: 'review', canAccept: true, canReview: false,
    canQuery: false, canCancel: false, report: '离线复核候选'
  })
  await renderReview()
  await btn('验收复核报告').waitFor()
  await btn('弃用报告').waitFor()
  await btn('核对最终费用').waitFor()
  assert.equal(await btn('确认继续复核').count(), 0)
  delete reviewView.session.delegations
  await renderReview()
  await btn('待处理 1').waitFor({ state: 'hidden' })
  await click('查看任务')
  await page.getByLabel('任务', { exact: true }).selectOption('coverage')
  await page.locator('.details').getByText('共享进度 v', { exact: false }).waitFor()
  await shot('handoff')
  await click('agent集群')
  await click('核对项目记忆候选')
  assert.equal(await page.getByPlaceholder('规则主题').inputValue(), '核查流程')
  await click('确认保存')
  await click('取消')
  await click('确认保存')
  await click('共享此规则')
  const memory = page.getByRole('dialog')
  await memory.waitFor({ state: 'hidden' })
  await click('项目记忆')
  await memory.locator('select').selectOption('核查流程')
  assert.match(await memory.locator('option:checked').innerText(), /已生效/)
  await click('撤销规则')
  await click('确认撤销')
  await memory.waitFor({ state: 'hidden' })
  await click('项目记忆')
  await memory.locator('select').selectOption('核查流程')
  assert.match(await memory.locator('option:checked').innerText(), /已撤销/)
  await click('关闭')
  await click('账号管理')
  await page.getByRole('dialog').waitFor()
  await click('关闭')
  await click('新建协作')
  await click('总 Agent 自主协作')
  await page.getByLabel('隔离开发 · 仅允许写入指定文件').check()
  await page.getByPlaceholder('main:src/index.js').fill('main:src/example.txt\nmain:test/example.txt')
  await chooseRoles()
  await inputForPage().fill('生成独立样例改动并复核')
  await click('发送')
  await page.getByText('隔离开发 · 复核通过 2 / 2', { exact: true }).waitFor({ timeout: 35000 })
  await page.locator('.file-list button').first().waitFor()
  const lanes = page.locator('.branches-scroll')
  assert.equal(await lanes.locator('.branch').count(), 4)
  assert.ok(await lanes.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await shot('files')
  await resize(840, 600)
  await page.locator('.compact-nav').waitFor()
  assert.ok(await lanes.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  await click('Worker 1')
  await page.locator('.inline-patch pre .added').first().waitFor()
  assert.equal(await page.locator('.inline-patch summary .added').first().innerText(), '+1')
  await shot('patch')
  await click('设置')
  await click('深色')
  await page.locator('html[data-mode=dark]').waitFor()
  await click('关闭')
  await shot('patch-dark')
  await click('设置')
  await click('恢复默认')
  await page.locator('html[data-mode=light]').waitFor()
  await click('关闭')
  await page.locator('.chief').click()
  await resize(1440, 900)
  await page.locator('.file-list button').first().click()
  await btn('确认合入当前仓库…').waitFor()
  await click('关闭')
  await page.getByText('差异与审批 · main', { exact: true }).click()
  await btn('确认合入当前仓库…').waitFor()
  await page.getByText('NexCode sample', { exact: false }).first().waitFor()
  await shot('changes')
  await click('确认合入当前仓库…')
  await click('取消')
  await page.getByRole('dialog').getByText('待核对 · 复核通过', { exact: false }).waitFor()
  await click('确认合入当前仓库…')
  await click('合入此版本')
  await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 20000 })
  await click('差异与审批 · main')
  await click('确认清理工作区…')
  await click('清理已合入的工作区')
  await page.getByRole('dialog').waitFor({ state: 'hidden', timeout: 20000 })
  await page.locator('.card .row').filter({ hasText: '已清理' }).first().waitFor()
  await app.close()
  await launch(['--plan', resolve('examples/review.json'), '--review-plan'])
  await page.getByText('核对协作计划', { exact: true }).waitFor()
  await app.close()
  await checkExecutionRecovery()
  const live = client({ live: true })
  await live({ action: 'hello' })
  await launch(['--accounts'])
  assert.equal(await btn('发送').isEnabled(), false)
  await page.getByLabel('对话账号').waitFor()
  await btn('登录 Codex').waitFor()
  assert.equal((await live({ action: 'runs' })).length, 0)
  await checkImports(live)
  await app.close()
  await launch(['--accounts'])
  await checkAccountForm(live)
  assert.deepEqual(errors, [])
  console.log(
    'Electron smoke passed: history, drag, keyboard, drafts, steering, reconnect, approvals, demo merge/cleanup, accounts, imports, pool budgets, memory'
  )
} catch (error) {
  if (page && !page.isClosed()) {
    console.log((await page.locator('body').innerText()).slice(-600), errors)
    await shot('failure')
  }
  throw error
} finally {
  await app?.close()
  for (const live of [false, true]) {
    if (!existsSync(join(dir, '.nexcode', live ? 'live' : 'demo', 'host.json'))) continue
    const send = client({ live })
    for (let i = 0; i < 45; i++) {
      try {
        await stopTestHost(send)
        break
      } catch (error) {
        if (!error.message.includes('持有资源') || i === 44) throw error
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    }
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
}
function inputForPage() {
  return page.getByRole('textbox', { name: '消息' })
}
