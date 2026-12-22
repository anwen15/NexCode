import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { contextBudget, contextView } from '../dist/backend/src/mem.js'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { offerTransfer, projectRules } from '../dist/backend/src/memory-store.js'

const usage = (totalTokens,modelContextWindow=100000)=>({
  modelContextWindow,last:{totalTokens},total:{totalTokens:1000000}
})
const snapshot = requestId=>({requestId,goal:'核查测试',completed:['确认调用方'],evidence:['src/host.ts'],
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
  const adapter={manageAccount(){},execute(task,inputs,{memory,onReady}) {
    const reply=Promise.withResolvers()
    calls.push({task,inputs,memory,onReady,...reply})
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

test('4D 连续三次换代保留实例、派发、用户修正和依赖，确认可重放，旧代写入被拒',async t=>{
  const x=harness(t)
  const id=x.run(task('a'),task('audit','beta',['a']))
  const call=await until(()=>x.calls[0])
  const {sessionId,dispatchId}=x.view(id).tasks[0]
  let channel=call.memory
  channel.open('thread-1','turn')
  call.onReady(async()=>{})
  const steer={action:'submit',kind:'steer',id,requestId:'correction',instance:x.db.ownerId,expectedPolicyVersion:1,
    taskId:'a',dispatchId,sessionId,text:'只分析 Windows',generation:1}
  for (let n=1;n<=3;n++) {
    const input=snapshot(channel.usage(usage(71000)))
    if (n===1) {
      x.send(steer)
      await until(()=>x.view(id).tasks[0].messages.some(m=>m.delivery==='steered'))
    }
    assert.equal(channel.save(input).version,n)
    const old=channel
    channel=old.rotate('原始任务')
    assert.throws(()=>old.save(input),/改变/)
    assert.throws(()=>channel.claim('错误任务'),/变化/)
    const claim=channel.claim('原始任务')
    assert.deepEqual(channel.claim('原始任务'),claim)
    assert.equal(claim.prompt.split('只分析 Windows').length,2)
    assert.equal(claim.confirm.version,n)
    assert.throws(()=>channel.open('thread-1','turn'),/旧线程/)
    channel.open('thread-'+(n+1),'turn')
    assert.throws(()=>channel.confirm('原始任务',{...claim.confirm,version:0}),/确认/)
    const receipt=channel.confirm('原始任务',claim.confirm)
    assert.deepEqual(channel.confirm('原始任务',claim.confirm),receipt)
    assert.equal(receipt.generation,n+1)
    assert.throws(()=>x.send({...steer,requestId:randomUUID()}),/派发已变化/)
    assert.equal(x.view(id).tasks[0].dispatchId,dispatchId)
    assert.equal(x.view(id).tasks[0].sessionId,sessionId)
    assert.equal(x.view(id).tasks[1].status,'pending')
    assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
    assert.equal(x.db.get('SELECT count(*) n FROM claims').n,1)
  }
  assert.equal(x.db.get("SELECT count(*) n FROM mem_rotations WHERE phase='confirmed'").n,3)
  assert.equal(channel.save(snapshot(channel.usage(usage(71000)))).version,4)
  assert.throws(()=>channel.rotate('原始任务'),/换代三次/)
  assert.equal(x.view(id).tasks[0].context.generation,4)
  call.resolve('交付')
  const audit=await until(()=>x.calls[1])
  assert.deepEqual(audit.inputs,{a:'交付'})
  audit.resolve('通过')
  await until(()=>x.view(id).status==='completed')
})

test('4D 未决操作、超限材料和快照损坏拒绝换代，不清除旧线程',async t=>{
  const x=harness(t)
  const id=x.run(task('a'),task('b','beta'))
  await until(()=>x.calls.length===2)
  for (const [index,call] of x.calls.entries()) {
    const c=call.memory
    c.open('thread-'+index,'turn')
    const input=snapshot(c.usage(usage(71000)))
    if (index===1) input.inFlight=['未确认的工具']
    c.save(input)
    if (index===0) {
      assert.throws(()=>c.rotate('x'.repeat(64000)),/阈值/)
      x.db.run("UPDATE mem_snapshots SET body_json='{}' WHERE request_id=?",input.requestId)
      assert.throws(()=>c.rotate('原始任务'),/不可恢复/)
    } else assert.throws(()=>c.rotate('原始任务'),/未核实/)
    assert.equal(x.view(id).tasks[index].context.generation,1)
    call.resolve('完成')
  }
  await until(()=>x.view(id).status==='completed')
})

test('4E 独立项目确认规则，过期编辑被拒，撤销后禁止继续认领和新任务使用',async t=>{
  const x=harness(t)
  const edit={action:'memory.set',instance:x.db.ownerId,requestId:randomUUID(),topic:'验收',
    expectedPolicyVersion:1,expectedVersion:0,body:'每项结论提供路径'}
  assert.throws(()=>x.send(edit),/确认/)
  const save={...edit,confirmed:true}
  assert.equal(x.send(save).version,1)
  assert.equal(x.send(save).version,1)
  const other=registerProject(x.db,join(process.cwd(),'test'))
  assert.deepEqual(projectRules(x.db,other),[])
  assert.throws(()=>x.send({...save,requestId:randomUUID()}),/已变化/)
  assert.equal(x.send({...save,body:'重点审查并发',requestId:randomUUID(),expectedVersion:1}).version,2)
  const id=x.run(task('a'))
  const first=await until(()=>x.calls[0])
  assert.match(first.task.prompt,/重点审查并发/)
  assert.doesNotMatch(first.task.prompt,/每项结论提供路径/)
  first.memory.open('thread','turn')
  first.memory.save(snapshot(first.memory.usage(usage(71000))))
  const next=first.memory.rotate(first.task.prompt)
  x.send({...save,body:null,requestId:randomUUID(),expectedVersion:2})
  assert.throws(()=>next.claim(first.task.prompt),/撤销/)
  first.reject(new Error('已撤销'))
  await until(()=>x.view(id).status==='failed')
  x.chat()
  const second=await until(()=>x.calls[1])
  assert.doesNotMatch(second.task.prompt,/重点审查并发/)
  second.resolve('完成')
})

test('4E 定向交接限定原任务和新实例，只允许批准的进度，拒绝错误版本和越权字段',async t=>{
  const x=harness(t)
  const id=x.run(task('a'),task('b','beta'))
  await until(()=>x.calls.length===2)
  const [first,other]=x.calls
  first.memory.open('thread-old','turn')
  other.memory.open('other','turn')
  const input=snapshot(first.memory.usage(usage(71000)))
  first.memory.save(input)
  first.reject(new Error('模拟中断'))
  await until(()=>x.view(id).tasks[0].status==='failed')
  const r=x.view(id),old=r.tasks[0]
  x.send({action:'retry',requestId:'retry',taskId:'a',runId:id,dispatchId:old.dispatchId,
    expectedStatus:'failed',expectedState:r.status,planVersion:r.planVersion,expectedControlSequence:r.controlSequence,evidence:'已停止'})
  const receiver=await until(()=>x.calls[2])
  receiver.memory.open('new','turn')
  const approved={completed:input.completed,evidence:[],pending:input.pending,inFlight:[],nextAction:input.nextAction}
  const args={source:old.sessionId,target:x.view(id).tasks[0].sessionId,version:1,approved}
  assert.throws(()=>offerTransfer(x.db,x.project,{...args,version:2}),/无效/)
  assert.throws(()=>offerTransfer(x.db,x.project,{...args,approved:{...approved,evidence:input.evidence}}),/报告引用/)
  assert.throws(()=>offerTransfer(x.db,x.project,{...args,approved:{...approved,decisions:input.decisions}}),/字段/)
  const ticket=offerTransfer(x.db,x.project,args)
  assert.throws(()=>other.memory.transfer(ticket),/归属/)
  const claim=receiver.memory.transfer(ticket)
  assert.deepEqual(claim.progress,approved)
  assert.throws(()=>receiver.memory.transfer(ticket,{...claim,version:0}),/版本/)
  const ack=receiver.memory.transfer(ticket,claim)
  assert.equal(ack.confirmed,true)
  assert.deepEqual(receiver.memory.transfer(ticket,claim),ack)
  const own=snapshot(receiver.memory.usage(usage(71000)))
  assert.equal(receiver.memory.save(own).version,2)
  other.resolve('完成')
  receiver.resolve('完成')
  await until(()=>x.view(id).status==='completed')
})

test('4D 普通会话换代后仅使用最新有效快照和后续消息，历史仍可在窗口查看',async t=>{
  const x=harness(t)
  const {id}=x.chat()
  const prior=await until(()=>x.calls[0])
  prior.memory.open('direct-old','turn-1')
  prior.resolve('回复')
  await until(()=>x.view(id).messages.length===2)
  x.db.run("UPDATE turns SET output='旧线程长文本' WHERE session_id=?",id)
  x.chat(id)
  const turn=await until(()=>x.calls[1])
  assert.match(turn.task.prompt,/旧线程长文本/)
  const base=turn.task.resumePrompt
  turn.memory.open('direct-2','turn-2')
  turn.memory.save(snapshot(turn.memory.usage(usage(71000))))
  const next=turn.memory.rotate(base)
  const claim=next.claim(base)
  assert.doesNotMatch(claim.prompt,/旧线程长文本/)
  next.open('direct-3','turn-3')
  next.confirm(base,claim.confirm)
  turn.resolve('完成')
  await until(()=>x.view(id).messages.length===4)
  x.chat(id)
  const fresh=await until(()=>x.calls[2])
  assert.match(fresh.task.prompt,/优先并发/)
  assert.doesNotMatch(fresh.task.prompt,/旧线程长文本/)
  assert.ok(x.view(id).messages.some(m=>m.text==='旧线程长文本'))
  fresh.resolve('完成')
})

test('4F 重启遇到未确认的新线程保留快照与占用，不重复启动',async t=>{
  const x=harness(t,mkdtempSync(join(tmpdir(),'nexcode-recovery-')))
  const id=x.run(task('a'),task('b','beta',['a']))
  const source=await until(()=>x.calls[0])
  source.memory.open('thread','turn')
  source.memory.save(snapshot(source.memory.usage(usage(71000))))
  const next=source.memory.rotate('base')
  next.claim('base')
  next.open('other','next')
  x.restart()
  assert.equal(x.view(id).tasks[0].status,'uncertain')
  assert.equal(x.view(id).tasks[0].context.recovery,'unconfirmed')
  assert.equal(x.view(id).tasks[1].status,'pending')
  assert.equal(x.db.get('SELECT count(*) n FROM mem_snapshots').n,1)
  assert.equal(x.db.get('SELECT uncertain FROM claims').uncertain,1)
  source.resolve('旧执行迟到结果')
  await delay(20)
  assert.equal(x.calls.length,1)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
})

test('4F 项目规则撤销后禁止正在执行的规划继续派发',async t=>{
  const x=harness(t)
  const rule={action:'memory.set',instance:x.db.ownerId,topic:'核查',body:'内部约定',expectedVersion:0,
    expectedPolicyVersion:1,confirmed:true,requestId:randomUUID()}
  x.send(rule)
  const {id}=x.send({action:'submit',requestId:randomUUID(),kind:'run',dynamic:true,text:'检查'})
  const call=await until(()=>x.calls[0])
  assert.match(call.task.prompt,/内部约定/)
  x.send({...rule,requestId:randomUUID(),expectedVersion:1,body:null})
  call.resolve(JSON.stringify({action:'add',reason:'需证据',tasks:[{id:'a',goal:'查源码',acceptance:'有依据',
    scope:'read-only',dependsOn:[],deliverable:'报告'}]}))
  await until(()=>x.view(id).status==='failed')
  assert.equal(x.calls.length,1)
  assert.match(x.view(id).tasks[0].error,/撤销/)
})

test('4F 恢复确认缺失时即使执行器交付也不得放行下游',async t=>{
  const x=harness(t)
  const id=x.run(task('a'),task('b','beta',['a']))
  const source=await until(()=>x.calls[0])
  source.memory.open('thread','turn')
  source.memory.save(snapshot(source.memory.usage(usage(71000))))
  const next=source.memory.rotate('base')
  next.claim('base')
  next.open('other','next')
  source.resolve('未经确认的结果')
  await until(()=>x.view(id).status==='failed')
  assert.equal(x.calls.length,1)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
  assert.equal(x.view(id).tasks[1].status,'blocked')
})

test('4F 新线程认领后策略改变，拒绝旧授权确认',async t=>{
  const x=harness(t)
  const id=x.run(task('a'))
  const source=await until(()=>x.calls[0])
  source.memory.open('thread','turn')
  source.memory.save(snapshot(source.memory.usage(usage(71000))))
  const next=source.memory.rotate('base')
  const claim=next.claim('base')
  next.open('other','next')
  x.send({action:'configure',expectedPolicyVersion:1,requestId:'policy',settings:{allowCrossAccount:false}})
  assert.throws(()=>next.confirm('base',claim.confirm),/策略/)
  source.reject(new Error('策略改变'))
  await until(()=>x.view(id).status==='failed')
})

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
