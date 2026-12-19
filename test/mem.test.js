import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { contextBudget, contextView } from '../src/mem.js'
import { RuntimeHost } from '../src/host.js'
import { registerProject } from '../src/projects.js'

const usage = (totalTokens,modelContextWindow=100000)=>({
  modelContextWindow,last:{totalTokens},total:{totalTokens:1000000}
})
const snapshot = requestId=>({requestId,goal:'核查测试',completed:['确认调用方'],evidence:['src/host.js'],
  decisions:['优先并发'],pending:['考虑取消'],inFlight:[],nextAction:'核对 test/host.test.js'})
const task = (id,account='alpha',dependsOn=[])=>({id,account,prompt:'check',dependsOn})

async function until(check) {
  for (let i=0;i<240;i++) {
    const result=check()
    if (result) return result
    await delay(10)
  }
  assert.fail('等待超时')
}

function harness(t,dir) {
  const calls=[]
  const adapter={manageAccount(){},execute(task,inputs,{memory}) {
    const reply=Promise.withResolvers()
    calls.push({task,inputs,memory,...reply})
    return reply.promise
  }}
  const open=()=>new RuntimeHost({dir,resolveAgent:()=>adapter})
  let host=open()
  const project=registerProject(host.db,process.cwd())
  t.after(()=>{
    host.close()
    if (dir) rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  const send=m=>host.command(project,m)
  function submit(m) {
    return send({action:'submit',requestId:randomUUID(),text:'review',...m})
  }
  return {
    get db(){return host.db},calls,send,project,
    run:(...tasks)=>submit({kind:'run',plan:{tasks}}).id,
    chat:id=>submit({kind:'chat',account:'alpha',id}),
    view:id=>host.state(project,id,{tasks:[]}).session,
    restart(){host.close();host=open()}
  }
}

test('4A 仅用当前占用，累计计费量不能触发，未知计量和余量不足不重写',()=>{
  assert.equal(contextBudget(usage(69999)).state,'monitoring')
  assert.equal(contextBudget(usage(70000)).state,'requested')
  assert.equal(contextBudget(usage(11808,20000)).state,'requested')
  assert.equal(contextBudget(usage(11809,20000)).state,'insufficient')
  assert.equal(contextBudget(usage(123,8192)).state,'insufficient')
  for (const value of [null,{},usage(1,null),usage(-1),usage(0.2),usage(1,0),{total:{totalTokens:99999}}]) {
    assert.equal(contextBudget(value).state,'unknown')
  }
})

test('4A 普通会话跨轮保存版本，旧代次写入无效，重启后保留校验结果',async t=>{
  const x=harness(t,mkdtempSync(join(tmpdir(),'nexcode-context-')))
  const {id}=x.chat()
  const first=await until(()=>x.calls[0])
  first.memory.open('thread-a','turn-a')
  const input=snapshot(first.memory.usage(usage(70000)))
  assert.deepEqual(first.memory.save(input),{version:1})
  assert.throws(()=>x.chat(id),/轮次未结束/)
  first.resolve('正常回复')
  await until(()=>x.view(id).messages.some(m=>m.role==='assistant'))
  x.chat(id)
  const second=await until(()=>x.calls[1])
  second.memory.open('thread-b','turn-b')
  assert.throws(()=>first.memory.save(input),/改变/)
  assert.throws(()=>second.memory.save(input),/无效/)
  assert.equal(second.memory.save(snapshot(second.memory.usage(usage(71000)))).version,2)
  second.resolve('完成')
  await until(()=>x.view(id).messages.length===4)
  x.restart()
  const view=x.view(id)
  assert.equal(view.context.generation,2)
  assert.equal(view.context.version,2)
  assert.doesNotMatch(JSON.stringify(view),/优先并发|thread-a|thread-b|requestId/)
  assert.equal(x.db.get('SELECT count(*) n FROM mem_snapshots').n,2)
})

test('4B 快照独立于最终报告，隔离各实例，重复请求幂等且不唤醒下游',async t=>{
  const x=harness(t)
  const id=x.run(task('a'),task('b','beta'),task('lead','alpha',['a','b']))
  await until(()=>x.calls.length===2)
  const [a,b]=x.calls
  a.memory.open('thread-a','turn')
  b.memory.open('thread-b','turn')
  assert.equal(a.memory.usage(usage(1000)),null)
  const input=snapshot(a.memory.usage(usage(70001)))
  assert.equal(a.memory.usage(usage(80000)),undefined)
  b.memory.usage(usage(70001))
  assert.throws(()=>b.memory.save(input),/无效/)
  assert.throws(()=>a.memory.save({...input,agentId:'beta'}),/字段/)
  assert.throws(()=>a.memory.save({...input,evidence:[]}),/证据/)
  assert.throws(()=>a.memory.save({...input,pending:Array(10).fill('长'.repeat(900))}),/16 KiB/)
  assert.deepEqual(a.memory.save(input),{version:1})
  assert.deepEqual(a.memory.save(input),{version:1})
  assert.throws(()=>a.memory.save({...input,nextAction:'其他操作'}),/冲突/)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
  assert.equal(x.view(id).tasks[2].status,'pending')
  b.memory.compacted()
  assert.equal(x.view(id).tasks[1].context.compacted,true)
  a.resolve('A')
  b.resolve('B')
  const lead=await until(()=>x.calls[2])
  assert.deepEqual(lead.inputs,{a:'A',b:'B'})
  assert.throws(()=>a.memory.save(input),/派发/)
  lead.resolve('最终报告')
  await until(()=>x.view(id).status==='completed')
  const events=x.send({action:'events',runId:id})
  assert.equal(events.filter(e=>e.type==='mem.saved').length,1)
  assert.doesNotMatch(JSON.stringify([x.view(id),events]),/优先并发|thread-a|thread-b/)
})

test('4C 版本冲突与读回损坏整笔回滚，原会话继续且可重交',async t=>{
  const x=harness(t)
  const id=x.run(task('a'))
  const {memory,resolve}=await until(()=>x.calls[0])
  memory.open('thread','turn')
  const input=snapshot(memory.usage(usage(71000)))
  x.db.run('UPDATE mem_contexts SET base_version=1')
  assert.throws(()=>memory.save(input),/版本/)
  x.db.run('UPDATE mem_contexts SET base_version=0')
  x.db.db.exec(`CREATE TEMP TRIGGER damage AFTER INSERT ON mem_snapshots BEGIN
    UPDATE mem_snapshots SET body_json='{}' WHERE request_id=NEW.request_id; END`)
  assert.throws(()=>memory.save(input),/读回/)
  assert.equal(x.db.get('SELECT count(*) n FROM mem_snapshots').n,0)
  assert.equal(x.view(id).tasks[0].context.state,'requested')
  x.db.db.exec('DROP TRIGGER damage')
  assert.equal(memory.save(input).version,1)
  resolve('正常完成')
  await until(()=>x.view(id).status==='completed')
})

test('4C 取消后禁止迟到的记忆写入，不影响会话关闭',async t=>{
  const x=harness(t)
  const id=x.run(task('a'))
  const call=await until(()=>x.calls[0])
  call.memory.open('thread','turn')
  const input=snapshot(call.memory.usage(usage(72000)))
  const r=x.view(id)
  x.send({action:'cancel',runId:id,requestId:'stop',expectedState:r.status,expectedControlSequence:r.controlSequence,planVersion:r.planVersion})
  assert.throws(()=>call.memory.save(input),{code:'MEM_REVOKED'})
  call.resolve('迟到报告')
  await until(()=>x.view(id).status==='cancelled')
  assert.equal(contextView(x.db,r.tasks[0].sessionId).state,'missed')
  assert.equal(x.db.get('SELECT count(*) n FROM mem_snapshots').n,0)
})
