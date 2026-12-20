import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') throw new Error('桌面版需要在 Windows 上构建')
const root = fileURLToPath(new URL('../', import.meta.url))
const framework = join(process.env.WINDIR, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
const dest = join(root, 'dist', 'NexCode')
const runtime = join(dest, 'runtime')
const exe = join(dest, 'NexCode.exe')
const test = process.argv.includes('--test')
const run = process.argv.includes('--run')
const args = process.argv.slice(2).filter(arg => !['--test', '--run'].includes(arg))

function command(program, params) {
  const result = spawnSync(program, params, { cwd: root, stdio: 'inherit', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(program + ' 执行失败')
}

mkdirSync(join(runtime, 'src'), { recursive: true })
mkdirSync(join(runtime, 'examples'), { recursive: true })
const license = join(runtime, 'LICENSE-node.txt')
const version = join(runtime, 'node-version.txt')
if (!existsSync(license) || !existsSync(version) || readFileSync(version, 'utf8') !== process.version) {
  command('curl.exe', ['--fail', '--silent', '--show-error', '--location', '--max-time', '45',
    'https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE', '--output', license])
  writeFileSync(version, process.version)
}
copyFileSync(process.execPath, join(runtime, 'node.exe'))
writeFileSync(join(runtime, 'package.json'), '{"private":true,"type":"module"}\n')
// An incremental desktop build must also retire the previously bundled entry point.
rmSync(join(runtime,'src','cli.js'), { force:true })
for (const name of ['agents', 'codex', 'workflow', 'coordinator', 'inbox', 'mem', 'memory-store', 'handoff', 'worktrees', 'runtime', 'demo', 'workspace', 'desktop',
  'store', 'runs', 'sessions', 'projects', 'host', 'ipc', 'cluster', 'accounts', 'quota', 'ledger', 'estimation', 'pool']) {
  copyFileSync(join(root, 'src', name + '.js'), join(runtime, 'src', name + '.js'))
}
copyFileSync(join(root, 'examples', 'review.json'), join(runtime, 'examples', 'review.json'))

const flags = [
  '/nologo', '/optimize+', '/codepage:65001', '/platform:x64',
  '/r:System.Web.Extensions.dll', '/r:System.Xaml.dll', '/r:System.Windows.Forms.dll',
  ...['WindowsBase', 'PresentationCore', 'PresentationFramework'].map(lib =>
    '/r:' + join(framework, 'WPF', lib + '.dll')),
  '/resource:' + join('desktop', 'Window.xaml') + ',NexCode.Window.xaml',
  join('desktop', 'Window.cs'), join('desktop', 'Expert.cs'), join('desktop', 'Inbox.cs'), join('desktop', 'Changes.cs'), join('desktop', 'Accounts.cs'), join('desktop','Budget.cs'), join('desktop', 'Runtime.cs')
]
const csc = join(framework, 'csc.exe')
command(csc, ['/target:winexe', '/out:' + exe, ...flags])
console.log(exe)
if (test) {
  const smoke = join(root, 'dist', 'Smoke.exe')
  command(csc, ['/target:exe', '/main:Smoke', '/out:' + smoke, ...flags, join('desktop', 'Smoke.cs')])
  const temp = mkdtempSync(join(tmpdir(), 'nexcode-smoke-'))
  try {
    command(smoke, [dest, temp])
  } finally {
    process.env.USERPROFILE = process.env.HOME = temp
    const { client } = await import('../src/ipc.js')
    const { stopTestHost } = await import('../support/isolated-host.js')
    for (const live of [true,false]) {
      if (!existsSync(join(temp,'.nexcode',live ? 'live' : 'demo','host.json'))) continue
      await stopTestHost(client({live}))
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
  }
}
if (run) {
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', cwd: root })
  child.unref()
}
