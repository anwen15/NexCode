import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { client } from '../src/ipc.js'

// node --test runs each test file in an isolated process. Never point test clients at the user's host.
export function isolate(t) {
  const dir = mkdtempSync(join(tmpdir(), 'nexcode-host-'))
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = process.env.USERPROFILE = dir
  if (homedir() !== dir) throw new Error('未能隔离测试目录')
  t.after(async () => {
    for (const live of [false,true]) {
      if (!existsSync(join(dir, '.nexcode', live ? 'live' : 'demo', 'host.json'))) continue
      const send = client({ live })
      const { ownerId } = await send({ action:'hello' })
      await send({ action:'shutdown', ownerId })
    }
    await delay(80)
    for (const [key, value] of Object.entries(original)) {
      if (value == null) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive:true, force:true, maxRetries:5 })
  })
  return dir
}
