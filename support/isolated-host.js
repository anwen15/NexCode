import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { client } from '../dist/backend/src/ipc.js'

// The shutdown receipt precedes SQLite close and release of the Windows working directory.
export async function stopTestHost(send) {
  const {ownerId,pid}=await send({action:'hello'})
  await send({action:'shutdown',ownerId})
  for (let i=0;i<150;i++) {
    try { process.kill(pid,0) }
    catch (error) {
      if (error.code==='ESRCH') return
      throw error
    }
    await delay(20)
  }
  throw new Error('测试主机尚未退出')
}

// node --test runs each test file in an isolated process. Never point test clients at the user's host.
export function isolate(t) {
  const dir = mkdtempSync(join(tmpdir(), 'nexcode-host-'))
  const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = process.env.USERPROFILE = dir
  if (homedir() !== dir) throw new Error('未能隔离测试目录')
  t.after(async () => {
    for (const live of [false,true]) {
      if (!existsSync(join(dir, '.nexcode', live ? 'live' : 'demo', 'host.json'))) continue
      await stopTestHost(client({live}))
    }
    for (const [key, value] of Object.entries(original)) {
      if (value == null) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive:true, force:true, maxRetries:5 })
  })
  return dir
}
