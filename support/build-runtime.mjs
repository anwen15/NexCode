import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = join(root, 'dist', 'backend')
const legacy = readdirSync(join(root, 'src'), { recursive: true }).filter(file => /\.[cm]?js$/.test(file))
if (legacy.length) throw new Error('后端源码只允许 TypeScript，请移除 ' + legacy.join(', '))
// A removed source must not survive in tests or the portable runtime.
rmSync(output, { recursive: true, force: true })
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.runtime.json'],
  { cwd: root, stdio: 'inherit', windowsHide: true })
mkdirSync(join(output, 'examples'), { recursive: true })
copyFileSync(join(root, 'examples/review.json'), join(output, 'examples/review.json'))
