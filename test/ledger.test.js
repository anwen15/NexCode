import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { runCodex } from '../dist/backend/src/codex.js'
import { isolate } from '../support/isolated-host.js'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { claim, getRun, deferForQuota } from '../dist/backend/src/runs.js'
import { checkBinding } from '../dist/backend/src/accounts.js'
import { snapshotOf } from '../dist/backend/src/quota.js'
import { quote, move, credit, inspectBudget, endBudget } from '../dist/backend/src/ledger.js'
import { estimate, replay, budgetOf } from '../dist/backend/src/estimation.js'
import { setTimeout as delay } from 'node:timers/promises'

async function until(check) {
  for(let i=0;i<350;i++) {
    if(check()) return
    await delay(10)
  }
  assert.fail('等待运行状态超时')
}

async function fixture(t) {
  let used=60, secondary=20, resetsAt=2000000000, model='test-model'
  const calls=[]
  const adapter={
    manageAccount(){},
    readIdentity(name) {
      return {loggedIn:true,userId:name,inventory:{model,effort:'medium'},limits:{
        accountId:'shared-service-id',ordinaryUsageAllowed:true,
        rateLimits:{limitId:'codex',planType:'team',
          primary:{usedPercent:used,windowDurationMins:300,resetsAt},
          secondary:{usedPercent:secondary,windowDurationMins:10080,resetsAt:2000100000}}
      }}
    },
    execute(task,inputs,options) {
      calls.push(task.account)
      options.onProfile(model,'medium')
      used+=4
      secondary+=1
      return 'report'
    }
  }
  const h=new RuntimeHost({live:true,resolveAgent:()=>adapter})
  t.after(()=>h.close())
  const db=h.db, p=registerProject(db,process.cwd()), send=cmd=>h.command(p,cmd)
  const accounts=()=>send({action:'accounts'})
  for(const account of ['alpha','beta']) {
    const lease=send({action:'account.acquire',account,operation:'login'})
    await send({action:'account.release',...lease,success:true})
  }
  const balance=()=>accounts()[0].quota.buckets[0].windows[0].balance
  const start=(id,name='alpha',budget={primary:12,secondary:4,buffer:3})=>{
    const a=accounts().find(a=>a.account===name)
    return send({action:'submit',kind:'run',text:'review',requestId:id,
      plan:{tasks:[{id:'test',account:name,prompt:'test'}]},
      bindings:[{taskId:'test',account:name,accountId:a.accountId,bindingVersion:a.bindingVersion,budget}]}).id
  }
  const reserve=id=>db.write(()=>{
    const run=getRun(db,p,id), task=JSON.parse(run.plan_json).tasks[0]
    const a=checkBinding(db,'codex:'+task.account,{runId:id})
    const lines=quote(db,run,task,a,snapshotOf(a))
    return lines ? claim(db,run,task,lines) : null
  })
  const observe=async(value,reset=resetsAt)=>{
    used=value
    resetsAt=reset
    const [a]=accounts()
    return send({action:'account.refresh',account:'alpha',
      expected:{instance:db.ownerId,accountId:a.accountId,bindingVersion:a.bindingVersion}})
  }
  const inspect=runId=>send({action:'inspect',runId})
  return {db,h,send,start,reserve,inspect,calls,balance,observe,accounts,adapter,
    setModel(value){model=value}}
}

test('估算按当时历史回放，冷启动、P50/P90、连续低估与五次校准恢复',()=>{
  const values=[2,3,3,3,4,4,4,4,5,5,5,5,6,6,6,7,7,8,9,12]
  const data=replay(values)
  assert.equal(data[0].predicted,null)
  assert.equal(data[1].predicted,2)
  assert.equal(data[19].source,'max')
  const e=estimate(data)
  assert.equal(e.low,5)
  assert.equal(e.high,8)
  assert.equal(e.source,'p90')
  assert.equal(estimate([],7).predicted,7)
  const misses=[{actual:9,base:8,predicted:8},{actual:10,base:8,predicted:8}]
  assert.equal(estimate(misses).floor,10)
  for (let n=1;n<=5;n++) {
    misses.push({actual:4,base:8,predicted:10})
    assert.equal(estimate(misses).floor,n===5?0:10)
  }
  assert.equal(replay([0,-1,NaN,110]).length,0)
  assert.throws(()=>budgetOf({primary:99,buffer:2}),/超过/)
  assert.throws(()=>budgetOf({primary:-2}),/上界/)
})

test('共享范围按窗口原子预留，第二次领取不能透支，未启动释放后可以领取',async t=>{
  const x=await fixture(t)
  const a=x.start('one','alpha',{primary:22,buffer:3})
  const b=x.start('two','beta',{primary:15,buffer:2})
  const first=x.reserve(a)
  assert.equal(x.balance().available,15)
  assert.equal(x.reserve(b),null)
  assert.equal(x.inspect(b).dispatches.length,0)
  assert.equal(x.accounts()[1].quota.buckets[0].windows[1].balance.reserved,3)
  x.db.write(()=>deferForQuota(x.db,first))
  assert.equal(x.balance().reserved,0)
  assert.ok(x.reserve(b))
})

test('同一派发重估仅替换未来用量，重复操作与重复核对不重计，跨窗口失败整笔回滚',async t=>{
  const x=await fixture(t)
  const id=x.reserve(x.start('book'))
  const act=(op,start,future,extra=7)=>x.db.write(()=>move(x.db,id,op,
    {primary:{start,future},secondary:{start:0,future:extra}}))
  assert.deepEqual(x.balance(),{used:60,pending:0,reserved:15,available:25})
  act('a',4,11)
  act('a',4,11)
  assert.deepEqual(x.balance(),{used:60,pending:4,reserved:11,available:25})
  act('b',0,13)
  assert.equal(x.balance().available,23)
  assert.throws(()=>act('bad',3,8,81),/额度不足/)
  assert.equal(x.balance().pending,4)
  assert.equal(x.balance().reserved,13)
  t.mock.method(x.h,'pump',()=>{})
  await x.observe(64)
  assert.equal(x.balance().pending,4)
  for(let i=0;i<2;i++) x.db.write(()=>credit(x.db,id,'primary','a',4))
  assert.deepEqual(x.balance(),{used:64,pending:0,reserved:13,available:23})
  act('c',8,0,0)
  x.db.write(()=>endBudget(x.db,id))
  assert.deepEqual(x.balance(),{used:64,pending:8,reserved:0,available:28})
  await x.observe(72)
  assert.equal(x.balance().pending,8)
  assert.equal(inspectBudget(x.db,id)[0].delta,12)
  x.send({action:'quota.confirm',instance:x.db.ownerId,dispatchId:id,slot:'primary',delta:12,requestId:'final'})
  assert.deepEqual(x.balance(),{used:72,pending:0,reserved:0,available:28})
})

test('真实调度路径只学习人工确认的同组正增量，重复确认、变更模型与空样本隔离',async t=>{
  const x=await fixture(t)
  const run=x.start('train')
  const task=()=>x.inspect(run).tasks[0]
  await until(()=>task().costs?.[0]?.delta===4)
  assert.equal(x.balance().pending,12)
  assert.equal(task().costs[0].count,0)
  const msg={action:'quota.confirm',instance:x.db.ownerId,requestId:'yes',
    dispatchId:task().dispatchId,slot:'primary',delta:4}
  assert.throws(()=>x.send({...msg,delta:5}),/同周期/)
  assert.deepEqual(x.send(msg),x.send(msg))
  x.send({...msg,requestId:'other'})
  assert.equal(x.balance().pending,0)
  assert.equal(x.balance().available,36)
  const next=x.start('trained','alpha',{})
  await until(()=>x.inspect(next).state==='completed')
  const costs=x.inspect(next).tasks[0].costs
  assert.equal(costs[0].count,1)
  assert.equal(costs[0].predicted,4)
  assert.equal(costs[1].predicted,null)
  x.setModel('new-model')
  await x.observe(70)
  const changed=x.start('changed','alpha',{})
  await until(()=>x.inspect(changed).state==='completed')
  assert.equal(x.inspect(changed).tasks[0].costs[0].count,0)
})

test('确认新周期才恢复分配，旧窗口观测不能复用旧周期余额',async t=>{
  const x=await fixture(t)
  const id=x.start('too-much','alpha',{primary:45})
  await delay(80)
  assert.equal(x.inspect(id).dispatches.length,0)
  await x.observe(2,2000018000)
  await until(()=>x.inspect(id).state==='completed')
  assert.equal(x.calls.length,1)
  await x.observe(98,2000000000)
  assert.equal(x.balance(),undefined)
})

test('预检余量下降取消原预留，未启动不记消耗，恢复后只执行一次',async t=>{
  const x=await fixture(t)
  const original=x.adapter.readIdentity
  let constrained=true
  x.adapter.readIdentity=name=>{
    const reply=original(name)
    if(constrained) reply.limits.rateLimits.secondary.usedPercent=98
    return reply
  }
  const run=x.start('preflight')
  await until(()=>x.inspect(run).dispatches[0]?.status==='deferred')
  assert.equal(x.balance().reserved,0)
  assert.equal(x.balance().pending,0)
  assert.equal(x.calls.length,0)
  constrained=false
  await x.observe(64,2000018000)
  // The seven-day window is still high. A smaller value in the same cycle cannot unfreeze capacity.
  await delay(25)
  assert.equal(x.calls.length,0)
  x.adapter.readIdentity=name=>{
    const reply=original(name)
    reply.limits.rateLimits.secondary.resetsAt+=604800
    return reply
  }
  await x.observe(64,2000018000)
  await until(()=>x.inspect(run).state==='completed')
  assert.equal(x.calls.length,1)
})

test('运行中保留安全余量，确认结束仅释放安全余量，模型不符或零增量不参与训练',async t=>{
  const x=await fixture(t)
  const gate=Promise.withResolvers()
  x.adapter.execute=(_task,_inputs,options)=>{
    options.onProfile('other','medium')
    x.calls.push('alpha')
    return gate.promise
  }
  const run=x.start('pending')
  await until(()=>x.calls.length===1)
  assert.deepEqual(x.balance(),{pending:12,reserved:3,available:25,used:60})
  gate.resolve('ok')
  await until(()=>x.inspect(run).tasks[0].costs?.[0]?.delta===0)
  assert.equal(x.balance().reserved,0)
  assert.equal(x.balance().pending,12)
  const task=x.inspect(run).tasks[0]
  x.send({action:'quota.confirm',instance:x.db.ownerId,dispatchId:task.dispatchId,slot:'primary',delta:0,requestId:'zero'})
  assert.equal(x.balance().pending,0)
  assert.equal(x.inspect(run).tasks[0].costs[0].learnable,0)
})

test('延迟入账可更新未确认的零增量，拒绝旧页面确认，已核对金额不可被后续观测改写',async t=>{
  const x=await fixture(t)
  x.adapter.execute=()=> 'ok'
  const run=x.start('delayed')
  const task=()=>x.inspect(run).tasks[0]
  await until(()=>task().costs?.[0]?.delta===0)
  const message={action:'quota.confirm',instance:x.db.ownerId,dispatchId:task().dispatchId,slot:'primary',requestId:'confirm'}
  await x.observe(64)
  assert.equal(task().costs[0].delta,4)
  assert.throws(()=>x.send({...message,delta:0}),/同周期/)
  assert.equal(x.balance().pending,12)
  x.send({...message,delta:4})
  await x.observe(68)
  assert.equal(task().costs[0].actual,4)
  assert.equal(task().costs[0].delta,4)
  assert.equal(task().costs[0].learnable,0)
})

for(const sent of [false,true]) test('V2-00 '+(sent?'开轮断线保留占用和预算':'目录拒绝等退出后完全释放预算'),async t=>{
  isolate(t)
  const x=await fixture(t)
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
  const packets=[]
  child.stdin.on('data',data=>packets.push(JSON.parse(data)))
  t.mock.method(childProcess,'spawn',()=>child)
  x.adapter.execute=runCodex
  const run=x.start('directory')
  await until(()=>packets.length>0)
  const send=p=>child.stdout.write(JSON.stringify(p)+'\n')
  send({id:1,result:{userAgent:'nexcode/0.179.0'}})
  const cwd=packets.at(-1).params.cwd
  send({id:2,result:{cwd:sent?cwd:cwd+'-other',model:'test-model',reasoningEffort:'medium',
    thread:{id:'th'},sandbox:{type:'readOnly'},approvalPolicy:'never'}})
  assert.equal(packets.filter(p=>p.method==='turn/start').length,Number(sent))
  assert.equal(x.balance().pending,12)
  assert.equal(x.balance().reserved,3)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,1)
  child.emit('close',1)
  child.emit('close',1)
  await until(()=>x.inspect(run).tasks[0].status===(sent?'uncertain':'failed'))
  assert.equal(x.balance().pending,sent?12:0)
  assert.equal(x.balance().reserved,sent?3:0)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,Number(sent))
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM dispatches').n,1)
})

test('长任务失联后只查状态，桌面核对释放原占用，已发生费用独立保留',async t=>{
  isolate(t)
  const x=await fixture(t)
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
  const packets=[]
  child.stdin.on('data',data=>packets.push(JSON.parse(data)))
  child.stdin.on('end',()=>child.emit('close',0))
  t.mock.method(childProcess,'spawn',()=>child)
  t.mock.timers.enable({apis:['setTimeout']})
  x.adapter.execute=runCodex
  const run=x.start('silence')
  await until(()=>packets.length>0)
  const send=p=>child.stdout.write(JSON.stringify(p)+'\n')
  send({id:1,result:{userAgent:'nexcode/0.179.0'}})
  send({id:2,result:{cwd:packets.at(-1).params.cwd,model:'test-model',reasoningEffort:'medium',
    thread:{id:'th'},sandbox:{type:'readOnly'},approvalPolicy:'never'}})
  send({id:3,result:{turn:{id:'turn'}}})
  for (let i=0;i<12;i++) {
    t.mock.timers.tick(60000)
    send({method:'item/completed',params:{threadId:'th',turnId:'turn',item:{id:'p'+i,type:'agentMessage',text:'ok',phase:'commentary'}}})
  }
  assert.equal(packets.at(-1).method,'turn/start')
  send({method:'item/started',params:{threadId:'th',turnId:'turn',item:{id:'tool',type:'commandExecution'}}})
  t.mock.timers.tick(600000)
  assert.equal(packets.at(-1).method,'thread/read')
  t.mock.timers.tick(15000)
  await until(()=>x.inspect(run).tasks[0].status==='uncertain')
  const state=x.send({action:'state',id:run,plan:{tasks:[{id:'test',account:'alpha',prompt:'test'}]}})
  const [target]=state.session.recovery
  assert.ok(target.lastEventAt)
  assert.ok(target.unresolved.includes('tool'))
  assert.equal(target.holder,state.session.tasks[0].dispatchId)
  assert.equal(x.balance().reserved,3)
  const cmd={action:'execution.resolve',entryId:run,instance:state.instance,holder:target.holder,
    version:target.version,requestId:'check',evidence:'原进程已退出且工具已结束'}
  const result=x.send(cmd)
  assert.deepEqual(x.send(cmd),result)
  assert.equal(x.balance().pending,12)
  assert.equal(x.balance().reserved,0)
  assert.equal(x.inspect(run).state,'failed')
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  assert.equal(packets.filter(p=>p.method==='turn/start').length,1)
})

test('外部停止未知时保留预留和待核对量，确认停止后不误清未入账部分',async t=>{
  const x=await fixture(t)
  x.adapter.execute=async()=>{throw Object.assign(new Error('unknown'),{code:'EXECUTION_UNCERTAIN'})}
  const run=x.start('uncertain')
  await until(()=>x.inspect(run).tasks[0].status==='uncertain')
  assert.equal(x.balance().pending,12)
  assert.equal(x.balance().reserved,3)
  const r=x.inspect(run)
  x.send({action:'resolve',runId:run,requestId:'stop',taskId:'test',dispatchId:r.tasks[0].dispatchId,
    expectedStatus:'uncertain',expectedState:r.state,expectedControlSequence:r.controlSequence,
    planVersion:r.planVersion,evidence:'已确认停止'})
  assert.equal(x.balance().pending,12)
  assert.equal(x.balance().reserved,0)
})
