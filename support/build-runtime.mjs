import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = join(root, 'dist', 'backend')
const sources = readdirSync(join(root, 'src')).filter(file => /\.[jt]s$/.test(file))
if (new Set(sources.map(file => file.slice(0, -3))).size !== sources.length) {
  throw new Error('同一模块存在两套源码，请移除旧实现')
}
// A removed source must not survive in tests or the portable runtime.
rmSync(output, { recursive: true, force: true })
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.runtime.json'],
  { cwd: root, stdio: 'inherit', windowsHide: true })
mkdirSync(join(output, 'examples'), { recursive: true })
copyFileSync(join(root, 'examples/review.json'), join(output, 'examples/review.json'))
