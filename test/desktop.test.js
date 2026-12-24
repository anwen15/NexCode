import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { client } from '../dist/backend/src/ipc.js'
import { isolate, seedHistory } from '../support/isolated-host.js'

test('启动时仅对同一身份和模式的旧 Host 等待，握手失败不发送请求，关闭窗口即退出等待', {timeout:10000}, async t => {
  const dir = join(isolate(t), '.nexcode', 'live')
  mkdirSync(dir, {recursive:true})
  const id = randomUUID()
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\nexcode-' + id : join(dir, 'host.sock')
  const descriptor = join(dir, 'host.json')
  const hello = {hello:id, live:true, apiVersion:2}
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
    const read = () => client({live:true})({action:'state'})
    hello.live = false
    await assert.rejects(read, /身份或运行模式/)
    hello.live = true
    hello.hello = randomUUID()
    await assert.rejects(read, /身份或运行模式/)
    hello.hello = id
    hello.apiVersion = 999
    await assert.rejects(read, /新版 NexCode/)
    hello.apiVersion = 2
    const child = spawn(process.execPath, ['dist/backend/src/desktop.js'], {windowsHide:true, timeout:5000})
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

test('v17 退出后已打开的窗口自动连接新版，不向旧主机投递任何命令', {timeout:15000}, async t=>{
  const dir = join(isolate(t), '.nexcode', 'live')
  mkdirSync(dir, {recursive:true})
  const id = randomUUID()
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\nexcode-' + id : join(dir, 'host.sock')
  let received = false
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    socket.on('data', () => { received = true })
    socket.write(JSON.stringify({hello:id, live:true, apiVersion:17}) + '\n')
  })
  server.listen(endpoint)
  await once(server,'listening')
  writeFileSync(join(dir,'host.json'), JSON.stringify({id,token:randomUUID()}))
  const child=spawn(process.execPath,['dist/backend/src/desktop.js'],{windowsHide:true,timeout:12000})
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const exit=once(child,'exit')
  try {
    assert.match(JSON.parse((await lines.next()).value).waitingForHost,/协议 v17，/)
    await new Promise(resolve=>server.close(resolve))
    const {state}=JSON.parse((await lines.next()).value)
    assert.notEqual(state.instance,id)
    assert.equal(state.live,true)
    assert.equal(received,false)
  } finally {
    if (server.listening) server.close()
    child.stdin.end()
    await exit
  }
})

test('关闭最后一个桌面窗口后空闲主机退出，其他窗口和账号操作可延长运行', {timeout:35000},async t=>{
  const dir = isolate(t)
  const descriptor = join(dir,'.nexcode','live','host.json')
  const open = async () => {
    const child = spawn(process.execPath,['dist/backend/src/desktop.js'],{windowsHide:true})
    const exit = once(child,'exit')
    t.after(()=>child.stdin.end())
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
    const {state} = JSON.parse((await lines.next()).value)
    return {owner:state.instance,close:async()=>{ child.stdin.end(); await exit }}
  }
  const first = await open()
  const second = await open()
  assert.equal(first.owner,second.owner)
  await first.close()
  await delay(6500)
  const send = client({live:true,desktop:true})
  const {ownerId,pid} = await send({action:'hello'})
  assert.equal(ownerId,second.owner)
  await second.close()
  const {holder}=await send({action:'account.acquire',account:'fixture',pid:process.pid})
  try {
    await delay(6500)
    assert.equal((await send({action:'hello'})).ownerId,ownerId)
  } finally { await send({action:'account.release',holder}) }
  for (let i=0;i<85 && existsSync(descriptor);i++) await delay(100)
  assert.ok(!existsSync(descriptor),'最后一个窗口关闭且账号操作结束后应释放主机')
  await delay(200)
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
})

test('桌面控制使用当前控制版本，阻止过期指令并按请求 ID 重放回执', {timeout:15000},async t=>{
  isolate(t)
  const send=client()
  const {id}=await send({action:'submit',kind:'run',dynamic:true,review:true,text:'test',requestId:randomUUID()})
  let run
  for(let i=0;i<150;i++) {
    run=await send({action:'inspect',runId:id})
    if (run.tasks.some(task=>task.status==='approval')) break
    await delay(40)
  }
  assert.ok(run.tasks.some(task=>task.status==='approval'))
  await send({action:'pause',runId:id,expectedState:run.state,planVersion:run.planVersion,
    expectedControlSequence:run.controlSequence,requestId:randomUUID()})
  const child=spawn(process.execPath,['support/fixture-desktop.mjs'],{windowsHide:true,timeout:9000})
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const next=async()=>JSON.parse((await lines.next()).value)
  const post=msg=>child.stdin.write(JSON.stringify(msg)+'\n')
  try {
    const {state}=await next()
    assert.equal(state.session.status,'paused')
    for (const [command,reason] of [
      [{action:'unknown'},/未知桌面请求/],
      [{action:'submit',kind:'steer',id,taskId:'design',sessionId:'old',text:'test',generation:1},/缺少介入目标/],
      [{action:'changes.merge',runId:id,repo:'main',version:'expired'},/候选版本已变化/]
    ]) {
      post({...command,instance:state.instance,requestId:randomUUID()})
      assert.match((await next()).error,reason)
      assert.equal((await next()).state.session.status,'paused')
    }
    const resume={action:'resume',runId:id,expectedState:'paused',instance:state.instance,
      planVersion:state.session.planVersion,expectedControlSequence:state.session.controlSequence,requestId:randomUUID()}
    post({...resume,expectedControlSequence:0})
    assert.equal((await next()).error,'STALE_CONTROL')
    assert.equal((await next()).state.session.status,'paused')
    post(resume)
    const active=(await next()).state.session
    assert.equal(active.status,'running')
    post(resume)
    assert.equal((await next()).state.session.controlSequence,active.controlSequence)
    post({...resume,action:'cancel',expectedState:'running',expectedControlSequence:active.controlSequence,requestId:randomUUID()})
    assert.equal((await next()).state.session.status,'cancelled')
  } finally {
    child.stdin.end()
    if (child.exitCode===null) await once(child,'exit')
  }
})

test('桌面管道读取已有协作历史，汇总包含两份审查报告', async t => {
  isolate(t)
  await seedHistory()
  const { status, stdout, stderr } = spawnSync(process.execPath, ['support/fixture-desktop.mjs'], {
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
  const child=spawn(process.execPath,['dist/backend/src/desktop.js','--live'],{windowsHide:true,timeout:12000})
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
