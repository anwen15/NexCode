import { failure } from './domain.js'
import type { Connection, Request, Response } from './protocol.js'
import { randomUUID } from 'node:crypto'
import { connect, createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from './host.js'
import { prepareCodexPath } from './codex-cli.js'
import { registerProject, projectCommand } from './projects.js'

const apiVersion = 19
const idleMs = 60000
const desktopIdleMs = 5000
const sweepMs = 1000
export class WaitingForHost extends Error {
  readonly code = 'OLD_HOST'
  readonly retryMs: number
  constructor(version: number) {
    super(`Host 协议 v${version}，当前客户端 v${apiVersion}。`)
    // v17 resets its idle timer only on authenticated commands. Earlier versions
    // may reset on connect, so leave them a full idle interval between probes.
    this.retryMs = version >= 17 ? 1500 : 66000
  }
}
const registry = (live:boolean) => join(homedir(), '.nexcode', live ? 'live' : 'demo')
const pipe = (dir:string, id:string) => process.platform === 'win32' ? `\\\\.\\pipe\\nexcode-${id}` : join(dir, 'host.sock')

function exchange<T>(endpoint: {id:string;token:string}, payload: {command:Request;root:string;desktop:boolean}, live: boolean) {
  return new Promise<T>((resolve, reject) => {
    const socket = connect(pipe(registry(live), endpoint.id))
    let text = '', connected = false, submitted = false
    socket.setTimeout(30000, () => socket.destroy(new Error('Host 响应超时，请查询原回执')))
    socket.on('error', error => {
      if (!connected && ['ECONNREFUSED','ENOENT'].includes(failure(error).code??'')) Object.assign(error,{unavailable:true})
      if (submitted) Object.assign(error,{unknown:true})
      reject(error)
    })
    socket.on('close', () => reject(Object.assign(new Error('Host 连接中断，请先核对原请求'), { unknown: submitted })))
    socket.once('connect', () => { connected = true })
    socket.setEncoding('utf8')
    socket.on('data', part => {
      text += part
      let index
      while ((index = text.indexOf('\n')) !== -1) {
        const line = text.slice(0, index)
        text = text.slice(index+1)
        try {
          const packet = JSON.parse(line)
          if (!submitted) {
            if (!packet.hello || packet.hello !== endpoint.id || packet.live !== live) {
              throw new Error('Host 身份或运行模式不匹配，已拒绝连接。请核对客户端和主机。')
            }
            if (packet.apiVersion !== apiVersion) {
              if (!Number.isSafeInteger(packet.apiVersion) || packet.apiVersion < 1) throw new Error('Host 协议版本无效')
              if (packet.apiVersion < apiVersion) throw new WaitingForHost(packet.apiVersion)
              throw new Error(`Host 协议 v${packet.apiVersion}，当前客户端 v${apiVersion}。请打开新版 NexCode 客户端。`)
            }
            submitted = true
            socket.write(JSON.stringify({ apiVersion, live, token: endpoint.token, ...payload }) + '\n')
          } else {
            socket.end()
            if (packet.error) reject(new Error(packet.error))
            else resolve(packet.value)
          }
        } catch (error) { socket.destroy(); reject(error) }
      }
    })
  })
}

export function client({ live = false, root = process.cwd(), desktop = false } = {}):Connection {
  const dir = registry(live)
  return async <C extends Request>(command:C) => {
    let started = false
    for (let i = 0; i < 100; ++i) {
      let descriptor
      try {
        descriptor = JSON.parse(readFileSync(join(dir, 'host.json'), 'utf8'))
      } catch (cause) {
        const error = failure(cause)
        if (error.code !== 'ENOENT') throw error
      }
      if (descriptor) {
        try { return await exchange<Response<C>>(descriptor, { root, command, desktop }, live) }
        catch (cause) { if (!failure(cause).unavailable) throw cause }
      }
      if (!started) {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), live ? 'live' : 'demo'], {
          cwd: homedir(), stdio: 'ignore', detached: true, windowsHide: true
        })
        child.unref()
        started = true
      }
      await delay(60)
    }
    throw new Error('Host 未就绪，请检查调度权、数据库版本和本机目录权限')
  }
}

export function serve(live: boolean, host: RuntimeHost) {
  const dir = registry(live)
  const id = host.db.ownerId
  const token = randomUUID()
  const endpoint = pipe(dir, id)
  if (process.platform !== 'win32') rmSync(endpoint, { force:true })
  let idleAfter = Date.now() + idleMs
  let connections = 0
  const server = createServer(socket => {
    connections++
    socket.once('close', () => { connections-- })
    socket.setTimeout(30000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.setEncoding('utf8')
    socket.write(JSON.stringify({ hello:id, apiVersion, live }) + '\n')
    let data = ''
    socket.on('data', async part => {
      data += part
      if (data.length > 4 * 1024 * 1024) return socket.destroy()
      if (!data.includes('\n')) return
      socket.removeAllListeners('data')
      try {
        const msg = JSON.parse(data)
        if (msg.apiVersion !== apiVersion || msg.live !== live || msg.token !== token) throw new Error('主机连接校验失败')
        const cmd: Request = msg.command
        if (!cmd || typeof cmd.action !== 'string') throw new Error('无效主机命令')
        // Each open desktop bridge polls at least once a second. CLI commands
        // keep their longer reuse window. Version probes never extend either one.
        idleAfter = Date.now() + (msg.desktop === true ? desktopIdleMs : idleMs)
        switch (cmd.action) {
          case 'projects':
          case 'preview':
          case 'import':
          case 'archive':
          case 'restore':
          case 'relocate':
            return socket.end(JSON.stringify({ value:projectCommand(host.db,cmd) }) + '\n')
        }
        const project = registerProject(host.db, msg.root, cmd.projectId)
        let value
        if (cmd.action === 'hello') value = { ownerId:id, pid:process.pid, project, live, apiVersion }
        else if (cmd.action === 'shutdown') {
          if (cmd.ownerId !== id || host.active.size || host.delegations.busy || host.preflight.busy || host.scheduled || host.db.get("SELECT 1 FROM claims WHERE uncertain=0")) {
            throw new Error('主机持有资源或目标已变更')
          }
          clearInterval(timer)
          server.close(() => host.close())
          value = { stopping:true }
        }
        else if (cmd.action === 'state' && cmd.ownerId === id && cmd.revision === host.db.revision) value = null
        else if (cmd.action === 'desktop.submit') {
          if (cmd.message.instance !== id) throw new Error('Host 已重启，请核对目标后重新提交')
          const result = await host.submit(project,cmd.message,true)
          value = { ...result, state: host.state(project, result.id, cmd.plan) }
        } else if (cmd.action==='submit') value=await host.submit(project,cmd,true)
        else if (cmd.action==='resume') value=await host.resume(project,cmd)
        else value = await host.command(project, cmd)
        socket.end(JSON.stringify({ value }) + '\n')
      } catch (cause) { socket.end(JSON.stringify({ error:failure(cause).message }) + '\n') }
    })
  })
  server.listen(endpoint, () => {
    const tmp = join(dir, id + '.tmp')
    writeFileSync(tmp, JSON.stringify({ id, token }), { mode:0o600 })
    renameSync(tmp, join(dir, 'host.json'))
  })
  // Keep executing after the last client disconnects. Idle hosts can be rediscovered on demand.
  const timer = setInterval(() => {
    host.checkAccountClients()
    if (Date.now() < idleAfter || connections || host.hasBackgroundWork ||
        host.db.get("SELECT 1 FROM claims WHERE kind='account' AND uncertain=0")) return
    clearInterval(timer)
    server.close(() => {
      // The database lock still belongs to this host until close() returns.
      try { rmSync(join(dir,'host.json'),{force:true}) }
      finally { host.close() }
    })
  }, sweepMs)
  return server
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!['live','demo'].includes(process.argv[2])) throw new Error('无效主机模式')
  const live = process.argv[2] === 'live'
  if (live) await prepareCodexPath()
  serve(live, new RuntimeHost({ dir: registry(live), live, onFatal: error => { console.error(error); process.exit(1) } }))
}
