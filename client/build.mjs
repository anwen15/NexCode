import { build } from 'vite'
import electron from 'electron'
import { bundleRuntime } from '../support/bundle-runtime.mjs'
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  writeFileSync,
  utimesSync,
  mkdtempSync,
  rmSync,
  renameSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { execFileSync } from 'node:child_process'

async function assemble(dest) {
  const app = join(dest, 'resources/app')
  mkdirSync(app, { recursive: true })
  bundleRuntime(dest)
  cpSync(dirname(electron), dest, {
    recursive: true,
    filter: (file) => !file.endsWith('default_app.asar') && file !== electron
  })
  copyFileSync(electron, join(dest, 'NexCode.exe'))
  utimesSync(join(dest, 'NexCode.exe'), new Date(), new Date())
  for (const file of ['main.cjs', 'preload.cjs']) copyFileSync(join('client', file), join(app, file))
  for (const library of ['react', 'react-dom', 'scheduler', 'lucide-react']) {
    copyFileSync(join('node_modules', library, 'LICENSE'), join(app, 'LICENSE-' + library + '.txt'))
  }
  writeFileSync(
    join(app, 'package.json'),
    JSON.stringify({ name: 'NexCode', main: 'main.cjs', version: process.env.npm_package_version })
  )
  await build({
    root: 'client',
    base: './',
    build: { outDir: join(app, 'ui'), emptyOutDir: true, target: 'es2023' }
  })
}

const dist = resolve('dist')
const name = 'NexCode-Electron'
if (process.argv.includes('--zip')) {
  // Keep files from earlier builds and local runs out of the portable package.
  mkdirSync(dist, { recursive: true })
  const staging = mkdtempSync(join(dist, 'release-'))
  const zip = name + '-win-x64.zip'
  try {
    await assemble(join(staging, name))
    execFileSync('tar.exe', ['-a', '-cf', zip, name], { cwd: staging, windowsHide: true })
    renameSync(join(staging, zip), join(dist, zip))
    console.log(join(dist, zip))
  } finally {
    rmSync(staging, { recursive: true, force: true, maxRetries: 4 })
  }
} else {
  await assemble(join(dist, name))
  console.log(join(dist, name, 'NexCode.exe'))
}
