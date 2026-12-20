import { spawn } from 'node:child_process'
import { resolve } from 'node:path'

const child = spawn(resolve('dist/NexCode-Electron/NexCode.exe'), process.argv.slice(2), {
  stdio: 'ignore',
  detached: true
})
child.unref()
