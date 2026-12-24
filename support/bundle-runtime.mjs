import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const modules = [
  'domain',
  'artifacts',
  'authority',
  'execution',
  'preflight',
  'repository-probe',
  'agents',
  'acp',
  'a2a',
  'delegations',
  'external-cli',
  'codex-cli',
  'codex',
  'workflow',
  'coordinator',
  'inbox',
  'mem',
  'memory-store',
  'handoff',
  'worktrees',
  'demo',
  'workspace',
  'desktop',
  'store',
  'runs',
  'sessions',
  'projects',
  'host',
  'ipc',
  'cluster',
  'accounts',
  'account-import',
  'login-files',
  'quota',
  'ledger',
  'estimation',
  'pool'
]

// The bridge and Host use standalone Node, independently of Electron's embedded runtime.
export function bundleRuntime(destination) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请在 Windows x64 上构建客户端')
  const runtime = join(destination, 'runtime')
  rmSync(join(runtime, 'src'), { recursive: true, force: true })
  mkdirSync(join(runtime, 'src'), { recursive: true })
  mkdirSync(join(runtime, 'examples'), { recursive: true })
  const license = join(runtime, 'LICENSE-node.txt')
  const version = join(runtime, 'node-version.txt')
  const current = existsSync(version) && readFileSync(version, 'utf8') === process.version
  if (!current || !existsSync(license)) {
    // A clean ZIP staging directory can reuse the matching license from a local build.
    const cached = join(root, 'dist', 'NexCode-Electron', 'runtime')
    const cachedVersion = join(cached, 'node-version.txt')
    const cachedLicense = join(cached, 'LICENSE-node.txt')
    const canReuse =
      existsSync(cachedVersion) &&
      readFileSync(cachedVersion, 'utf8') === process.version &&
      existsSync(cachedLicense)
    const text = canReuse ? readFileSync(cachedLicense) : execFileSync(
      'curl.exe',
      [
        '--fail',
        '--silent',
        '--show-error',
        '--location',
        '--retry',
        '2',
        '--max-time',
        '45',
        'https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE'
      ],
      { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
    )
    if (!text.toString('utf8').includes('Node.js is licensed')) throw new Error('没有找到有效的 Node.js 许可证')
    writeFileSync(license, text)
  }
  const node = join(runtime, 'node.exe')
  if (!current || !existsSync(node)) copyFileSync(process.execPath, node)
  writeFileSync(version, process.version)
  writeFileSync(join(runtime, 'package.json'), '{"private":true,"type":"module"}\n')
  for (const name of modules) copyFileSync(join(root, 'dist', 'backend', 'src', name + '.js'), join(runtime, 'src', name + '.js'))
  copyFileSync(join(root, 'examples', 'review.json'), join(runtime, 'examples', 'review.json'))
}
