import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { client } from '../src/ipc.js'
import { isolate } from '../support/isolated-host.js'

test('启动时仅对同一身份和模式的旧 Host 等待，握手失败不发送请求，关闭窗口即退出等待', {timeout:10000}, async t => {
  const dir = join(isolate(t), '.nexcode', 'demo')
  mkdirSync(dir, {recursive:true})
  const id = randomUUID()
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\nexcode-' + id : join(dir, 'host.sock')
  const descriptor = join(dir, 'host.json')
  const hello = {hello:id, live:false, apiVersion:2}
  let received = false
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    socket.on('data', () => { received = true })
    socket.write(JSON.stringify(hello) + '\n')
  })
  server.listen(endpoint)
  await once(server,'listening')
  writeFileSync(descriptor, JSON.stringify({id, token:randomUUID()}))
  try {
    const read = () => client()({action:'state'})
    hello.live = true
    await assert.rejects(read, /身份或运行模式/)
    hello.live = false
    hello.hello = randomUUID()
    await assert.rejects(read, /身份或运行模式/)
    hello.hello = id
    hello.apiVersion = 999
    await assert.rejects(read, /新版 NexCode/)
    hello.apiVersion = 2
    const child = spawn(process.execPath, ['src/desktop.js'], {windowsHide:true, timeout:5000})
    const exit = once(child, 'exit')
    const [line] = await once(child.stdout, 'data')
    assert.match(JSON.parse(line).waitingForHost, /协议 v2，/)
    child.stdin.end()
    assert.deepEqual(await exit, [0,null])
    assert.equal(received,false)
  } finally {
    unlinkSync(descriptor)
    server.close()
  }
})

test('客户端演示通过桌面管道收到完整 JSON，汇总包含两份审查报告', t => {
  isolate(t)
  const { status, stdout, stderr } = spawnSync(process.execPath, ['src/desktop.js'], {
    encoding: 'utf8', input:''
  })
  assert.equal(status, 0, stderr)
  const {state} = JSON.parse(stdout)
  assert.equal(state.live,false)
  const results=state.session.tasks
  assert.deepEqual(results.map(result => result.id), ['architecture', 'testing', 'lead'])
  for (const result of results) {
    assert.equal(result.status, 'completed')
    assert.ok(result.dispatchId)
  }
  const [architecture, testing, lead] = results
  assert.equal(architecture.output, '模拟报告 architecture (alpha)')
  assert.equal(testing.output, '模拟报告 testing (beta)')
  assert.equal(lead.output, `模拟汇总：${architecture.output}、${testing.output}`)
})

test('桌面管道登记第二仓库，保留主仓库并拒绝旧策略', {timeout:15000},async t=>{
  const path=join(isolate(t),'secondary')
  mkdirSync(path)
  const git=(...args)=>assert.equal(spawnSync('git',['-c','user.name=Test','-c','user.email=test@localhost',...args],{cwd:path,windowsHide:true}).status,0)
  git('init','-b','main')
  git('commit','--allow-empty','-m','test')
  const child=spawn(process.execPath,['src/desktop.js','--live'],{windowsHide:true,timeout:12000})
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const next=async()=>JSON.parse((await lines.next()).value)
  try {
    const {state}=await next()
    const command={action:'repository.add',projectId:state.projectId,instance:state.instance,
      expectedPolicyVersion:state.policyVersion,requestId:randomUUID(),repo:'repo2',path}
    child.stdin.write(JSON.stringify(command)+'\n')
    const reply=await next()
    assert.deepEqual(reply.state.repositories.map(r=>r.id),['main','repo2'])
    assert.equal(reply.state.policyVersion,state.policyVersion+1)
    child.stdin.write(JSON.stringify({...command,requestId:randomUUID()})+'\n')
    assert.match((await next()).error,/重新核对/)
  } finally {
    child.stdin.end()
    if (child.exitCode===null) await once(child,'exit')
  }
})
