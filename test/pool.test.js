import { toV14, toV15 } from '../support/legacy-store.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { recordCorrection } from '../dist/backend/src/authority.js'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { members, poolVersion, choose } from '../dist/backend/src/pool.js'
import { getRun, settle } from '../dist/backend/src/runs.js'

async function until(check) {
  for(let i=0;i<220;i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('等待调度超时')
}

async function setup(t,dir,root=process.cwd()) {
  const calls=[], data={
    alpha:{used:20,week:75},beta:{used:40,week:40},gamma:{used:10,week:20}
  }
  const adapter={
    manageAccount(){},
    readIdentity(name) {
      const {user=name,scope=name,used,week,blocked,unknown,reason}=data[name]
      return {loggedIn:true,userId:user,inventory:{model:'test',effort:'medium'},limits:unknown ? null : {
        accountId:scope,ordinaryUsageAllowed:!blocked,
        rateLimits:{limitId:'codex',planType:'team',rateLimitReachedType:reason,
          primary:{usedPercent:used,windowDurationMins:300,resetsAt:2000000000},
          secondary:{usedPercent:week,windowDurationMins:10080,resetsAt:2000100000}}
      }}
    },
    execute(task,inputs) { calls.push({id:task.id,account:task.account,inputs}); return 'report-'+task.account }
  }
  let h=new RuntimeHost({dir,live:true,resolveAgent:()=>adapter})
  t.after(()=>{if(!h.closed) h.close()})
  let db=h.db
  const project=registerProject(db,root), send=cmd=>h.command(project,cmd)
  const login=async account=>{
    const lease=send({action:'account.acquire',account,operation:'login'})
    await send({action:'account.release',...lease,success:true})
  }
  for(const name of Object.keys(data)) await login(name)
  const accounts=()=>send({action:'accounts'})
  const expected=name=>{
    const {accountId,bindingVersion}=accounts().find(a=>a.account===name)
    return {accountId,bindingVersion,instance:db.ownerId}
  }
  const version=()=>poolVersion(members(db,project))
  const set=(account,weight=1)=>send({action:'pool.set',account,expected:expected(account),weight,
    poolVersion:version(),requestId:randomUUID()})
  const refresh=account=>send({action:'account.refresh',account,expected:expected(account)})
  const make=(specs=[{}])=>({action:'submit',kind:'run',text:'test',requestId:randomUUID(),
    plan:{tasks:specs.map(({id='review',account='alpha',deps=[]})=>({id,account,dependsOn:deps,prompt:'test'}))},
    bindings:specs.map(({id='review',account,budget={primary:10,secondary:5}})=>({
      taskId:id,budget,...(account ? {account,...expected(account)} : {automatic:true,poolVersion:version()})
    }))})
  const start=specs=>send(make(specs)).id
  const inspect=runId=>send({action:'inspect',runId})
  const cancel=runId=>{
    const r=inspect(runId)
    send({action:'cancel',runId,requestId:randomUUID(),expectedState:r.state,expectedControlSequence:r.controlSequence,planVersion:r.planVersion})
  }
  return {get h(){return h},get db(){return db},send,adapter,data,project,version,expected,login,refresh,set,make,start,inspect,calls,cancel,accounts,
    restart(){h.close();h=new RuntimeHost({dir,live:true,resolveAgent:()=>adapter});db=h.db}}
}

const checkpoint={mode:'save',completed:'已核对入口',pending:'取消分支',nextAction:'查看退出条件'}
const exhausted=()=>Object.assign(new Error('额度耗尽'),{code:'USAGE_LIMIT'})
const initial=JSON.stringify({action:'add',reason:'核查范围',tasks:[
  {id:'read',scope:'read-only',goal:'查看实现',acceptance:'列出路径',deliverable:'报告',dependsOn:[]}]})
const accepted=JSON.stringify({action:'finish',answer:'核查完成',evidence:['read']})
function dynamicRun(x,extras={}) {
  const budget={primary:5,secondary:3}
  return x.send({action:'submit',kind:'run',dynamic:true,requestId:randomUUID(),text:'核查代码',
    handoff:{poolVersion:x.version()},bindings:[{taskId:'coord-0',account:'alpha',...x.expected('alpha'),budget},
      {taskId:'worker-template',account:'beta',...x.expected('beta'),budget}],...extras}).id
}

for (const coordinator of [false,true]) for (const proactive of [false,true]) {
  test('6 '+(coordinator?'总 Agent':'Worker')+(proactive?' 主动交接':' 被动接替')+' 先停旧、再认领、最后交付',async t=>{
    const x=await setup(t)
    x.set('gamma')
    const original=coordinator?'alpha':'beta'
    const taskId=coordinator?'coord-1':'read'
    const stopped=Promise.withResolvers(),resume=Promise.withResolvers(),calls=[]
    let ack,source
    x.adapter.execute=async(task,inputs,{handoff,memory})=>{
      await delay(1)
      calls.push([task.id,task.account])
      memory.open(randomUUID(),'turn')
      if (task.id==='coord-0') return initial
      if (task.id===taskId && task.account===original) {
        source=handoff
        if (proactive) {
          x.data[original].used=98
          const receipt=await handoff.save({...checkpoint,mode:'request'})
          assert.equal(receipt.accepted,true)
        } else if (!coordinator) await handoff.save(checkpoint)
        await stopped.promise
        if (proactive) return '不得生效的旧调用'
        throw exhausted()
      }
      if (task.id===taskId) {
        const claim=handoff.claim()
        assert.deepEqual(handoff.claim(),claim)
        if (!coordinator || proactive) assert.match(claim.body,/已核对入口/)
        if (coordinator) {
          assert.match(claim.body,/coord-0/)
          assert.equal(inputs.read,'原报告')
        }
        assert.throws(()=>handoff.confirm({...claim.ack,epoch:0}),/过期/)
        ack=claim.ack
        await resume.promise
        assert.deepEqual(handoff.confirm(ack),handoff.confirm(ack))
        return coordinator?accepted:'替补报告'
      }
      if (task.coordinator) {
        assert.equal(inputs.read,'替补报告')
        return accepted
      }
      return '原报告'
    }
    const id=dynamicRun(x)
    await until(()=>source && (!proactive || x.db.get("SELECT 1 FROM handoffs WHERE state='draining'")))
    assert.equal(calls.some(c=>c[1]==='gamma'),false)
    if (proactive) {
      const frozen=x.db.get("SELECT source FROM handoffs WHERE state='draining'")
      assert.throws(()=>settle(x.db,frozen.source,accepted),/STALE_DISPATCH/)
      assert.equal(x.db.get('SELECT target FROM handoffs').target,null)
    }
    stopped.resolve()
    await until(()=>ack)
    const move=x.db.get('SELECT * FROM handoffs')
    assert.equal(move.state,'restoring')
    assert.equal(move.cause,proactive?'proactive':'exhausted')
    assert.equal(x.db.get('SELECT phase FROM dispatches WHERE dispatch_id=?',move.source).phase,'replaced')
    assert.equal(x.db.get("SELECT count(*) n FROM claims WHERE holder=?",move.source).n,0)
    assert.equal(x.db.get("SELECT count(*) n FROM claims WHERE holder=?",move.target).n,1)
    assert.throws(()=>settle(x.db,move.source,accepted),/STALE_DISPATCH/)
    await assert.rejects(source.save(checkpoint),/失效|有效/)
    resume.resolve()
    await until(()=>x.inspect(id).state==='completed')
    const end=x.inspect(id)
    assert.equal(end.tasks.find(t=>t.id===taskId).handoff.state,'confirmed')
    assert.equal(end.tasks.at(-1).output,'核查完成')
    assert.equal(x.db.get('SELECT count(*) n FROM handoffs').n,1)
    assert.equal(x.db.get('SELECT count(*) n FROM reports').n,3)
    assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
    assert.equal(x.db.get('SELECT count(*) n FROM lead_holds').n,0)
    assert.equal(x.db.get('SELECT count(*) n FROM quota_lines WHERE dispatch_id=? AND ended IS NOT NULL',move.source).n,2)
    assert.equal(x.send({action:'inspectCluster',runId:id}).roles.find(r=>r.taskId===taskId).history.length,2)
    assert.equal(x.send({action:'inspectCluster',runId:id}).roles[0].account,coordinator?'gamma':'alpha')
  })
}

test('6 未启用、证据缺失、普通报错或窗口充足均不换号', async t=>{
  const x=await setup(t)
  x.set('gamma')
  const reasons=[]
  let scenario
  x.adapter.execute=async(task,inputs,{handoff,memory})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    if (task.id==='coord-0') return initial
    if (scenario==='missing') throw exhausted()
    if (!handoff) {reasons.push('off');throw exhausted()}
    const saved=await handoff.save({...checkpoint,mode:'request'})
    reasons.push(saved.accepted)
    throw new Error('usageLimitExceeded')
  }
  for (scenario of ['missing','off','normal']) {
    const id=dynamicRun(x,scenario==='off'?{handoff:null}:{})
    await until(()=>x.inspect(id).state==='partial')
  }
  assert.deepEqual(reasons,['off',false])
  assert.equal(x.db.get('SELECT count(*) n FROM handoffs').n,0)
})

test('6 同额度范围不可接替，无候选保留进度，重启显式继续后仅使用原授权',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-handoff-'))
  const x=await setup(t,dir)
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  x.data.gamma.scope='beta'
  await x.refresh('gamma')
  x.set('gamma')
  const calls=[]
  x.adapter.execute=async(task,inputs,{memory,handoff})=>{
    await delay(1)
    calls.push(task.account)
    memory.open(randomUUID(),'turn')
    if (task.coordinator) return initial
    await handoff.save(checkpoint)
    throw exhausted()
  }
  const id=dynamicRun(x)
  await until(()=>x.inspect(id).tasks[1]?.handoff?.state==='waiting')
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  assert.match(x.inspect(id).tasks[1].allocation,/共享额度范围/)
  x.set('alpha')
  x.restart()
  const r=x.inspect(id)
  assert.equal(r.state,'paused')
  x.send({action:'resume',requestId:'resume',expectedState:r.state,expectedControlSequence:r.controlSequence,planVersion:r.planVersion,runId:id})
  await delay(50)
  assert.deepEqual(calls,['alpha','beta'])
  assert.equal(x.inspect(id).tasks[1].handoff.progressVersion,1)
  x.cancel(id)
  assert.equal(x.inspect(id).state,'cancelled')
})

test('6 额度观测与主动信号竞争只冻结一次，取消优先且迟到报告无效',async t=>{
  const x=await setup(t)
  x.set('gamma')
  const stop=Promise.withResolvers()
  let source,signals=0
  x.adapter.execute=async(task,inputs,{handoff,memory,onLimitsChanged})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    if (task.coordinator) return initial
    source=handoff
    handoff.listen(()=>signals++)
    await handoff.save(checkpoint)
    x.data.beta.used=100
    onLimitsChanged()
    return stop.promise
  }
  const id=dynamicRun(x)
  await until(()=>signals)
  source.terminal()
  assert.equal(x.db.get('SELECT count(*) n FROM handoffs').n,1)
  x.cancel(id)
  stop.resolve('旧报告')
  await until(()=>x.inspect(id).state==='cancelled')
  assert.equal(x.db.get('SELECT target FROM handoffs').target,null)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,1)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
})

test('6 认领后撤销账号池授权，拒绝确认和提交',async t=>{
  const x=await setup(t)
  x.set('gamma')
  const resume=Promise.withResolvers()
  let target
  x.adapter.execute=async(task,inputs,{handoff,memory})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    if (task.coordinator) return initial
    if (task.account==='beta') { await handoff.save(checkpoint);throw exhausted() }
    target={handoff,ack:handoff.claim().ack}
    return resume.promise
  }
  const id=dynamicRun(x)
  await until(()=>target)
  x.set('gamma',0)
  assert.throws(()=>target.handoff.confirm(target.ack),/有效/)
  resume.resolve('不可信交付')
  await until(()=>x.inspect(id).state==='partial')
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,1)
})

test('6 总 Agent 首次规划中失去响应，新协调者维持后续验收权',async t=>{
  const x=await setup(t)
  x.set('gamma')
  const leads=[]
  x.adapter.execute=async(task,inputs,{handoff,memory})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    if (!task.coordinator) return '报告'
    leads.push(task.account)
    if (task.account==='alpha') throw exhausted()
    if (handoff?.claim) handoff.confirm(handoff.claim().ack)
    return task.round?accepted:initial
  }
  const id=dynamicRun(x)
  await until(()=>x.inspect(id).state==='completed')
  assert.deepEqual(leads,['alpha','gamma','gamma'])
  assert.equal(x.db.get('SELECT epoch FROM handoffs').epoch,2)
  assert.equal(x.inspect(id).planVersion,2)
})

test('6 总 Agent 在两次决策之间耗尽时由平台改派，替补只收到已确认的决定和报告',async t=>{
  const x=await setup(t)
  x.set('gamma')
  const calls=[]
  x.adapter.execute=async(task,inputs,{memory,handoff})=>{
    await delay(1)
    calls.push(task.account)
    memory.open(randomUUID(),'turn')
    if (task.id==='coord-0') return initial
    if (!task.coordinator) {
      const requestId=memory.usage({last:{totalTokens:71000},modelContextWindow:100000})
      memory.save({requestId,goal:'秘密任务',completed:[],pending:[],inFlight:[],decisions:['Worker 私人决定'],evidence:[],nextAction:'结束'})
      x.data.alpha.used=100
      await x.refresh('alpha')
      return '共享报告'
    }
    const claim=handoff.claim()
    assert.match(claim.body,/coord-0/)
    assert.doesNotMatch(claim.body,/秘密任务|私人决定/)
    assert.equal(inputs.read,'共享报告')
    handoff.confirm(claim.ack)
    return accepted
  }
  const id=dynamicRun(x)
  await until(()=>x.inspect(id).state==='completed')
  assert.deepEqual(calls,['alpha','beta','gamma'])
  assert.equal(x.db.get('SELECT source FROM handoffs').source,null)
  assert.equal(x.db.get('SELECT count(*) n FROM lead_holds').n,0)
})

test('6 没有确认退出时冻结原账号，不执行替补；手工重试不能绕过接替',async t=>{
  const x=await setup(t)
  x.set('gamma')
  const calls=[]
  x.adapter.execute=async(task,inputs,{memory,handoff})=>{
    await delay(1)
    calls.push(task.account)
    memory.open(randomUUID(),'turn')
    x.data.alpha.used=98
    await handoff.save({...checkpoint,mode:'request'})
    throw Object.assign(new Error('断开'),{code:'EXECUTION_UNCERTAIN'})
  }
  const id=dynamicRun(x)
  await until(()=>x.inspect(id).tasks[0].status==='uncertain')
  assert.equal(x.db.get('SELECT state FROM handoffs').state,'uncertain')
  assert.equal(x.db.get('SELECT uncertain FROM claims').uncertain,1)
  assert.deepEqual(calls,['alpha'])
  assert.throws(()=>x.send({action:'retry',runId:id,requestId:'blocked-retry',taskId:'coord-0',
    expectedState:'running',expectedControlSequence:0,planVersion:1}),/不可直接重试/)
})

test('6 接替确认前断线后重启，不重发已启动的替补派发',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-handoff-'))
  const x=await setup(t,dir)
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  x.set('gamma')
  const gate=Promise.withResolvers()
  let target
  x.adapter.execute=async(task,inputs,{memory,handoff})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    if (task.account==='alpha') throw exhausted()
    target=handoff.claim()
    return gate.promise
  }
  const id=dynamicRun(x)
  await until(()=>target)
  x.restart()
  gate.resolve(initial)
  await delay(50)
  assert.equal(x.inspect(id).state,'paused')
  assert.equal(x.inspect(id).tasks[0].status,'uncertain')
  assert.equal(x.db.get('SELECT state FROM handoffs').state,'uncertain')
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM dispatches').n,2)
})

test('6 用户介入只带走已确认内容，拒绝共享其他任务的私有字段',async t=>{
  const x=await setup(t)
  x.set('gamma')
  const gate=Promise.withResolvers()
  let ready=false,received
  x.adapter.execute=async(task,inputs,{memory,handoff,onReady})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    if (task.coordinator) return task.round?accepted:initial
    if (task.account==='beta') {
      await assert.rejects(handoff.save({...checkpoint,decisions:['私有决定']}),/字段/)
      await handoff.save(checkpoint)
      onReady(async()=>{})
      ready=true
      await gate.promise
      throw exhausted()
    }
    const claim=handoff.claim()
    received=JSON.parse(claim.body)
    handoff.confirm(claim.ack)
    return '完成'
  }
  const id=dynamicRun(x)
  await until(()=>ready)
  const worker=x.h.state(x.project,id,{tasks:[]}).session.tasks[1]
  const steer={action:'submit',kind:'steer',id,taskId:'read',dispatchId:worker.dispatchId,sessionId:worker.sessionId,
    instance:x.db.ownerId,expectedPolicyVersion:1,requestId:'steer',text:'仅检查 Windows'}
  x.send(steer)
  await until(()=>x.db.get("SELECT 1 FROM turns WHERE state='steered'"))
  gate.resolve()
  await until(()=>x.inspect(id).state==='completed')
  assert.deepEqual(received.corrections,[steer.text])
  assert.equal(received.task,'read')
  assert.throws(()=>x.send({...steer,requestId:'late'}),/派发已变化/)
})

test('换人后答疑续派只接收跨任期仍有效的修正，本地指令不传给答疑者',async t=>{
  const x=await setup(t)
  x.set('gamma')
  const gates=[Promise.withResolvers(),Promise.withResolvers()]
  let resumed,reply
  x.adapter.execute=async(task,inputs,{memory,handoff,onReady})=>{
    await delay(2)
    memory.open(randomUUID(),'turn')
    if (task.replyTo) {reply=task.prompt;return JSON.stringify({action:'reply',answer:'按要求执行'})}
    if (task.coordinator) return task.round?accepted:initial
    if (task.resumed) {resumed=task;return 'done'}
    if (task.account==='gamma') handoff.confirm(handoff.claim().ack)
    onReady(async()=>{})
    await gates[task.account==='beta'?0:1].promise
    if (task.account==='beta') {await handoff.save(checkpoint);throw exhausted()}
    return JSON.stringify({action:'ask',to:'coordinator',question:'范围？',progress:'已准备'})
  }
  const id=dynamicRun(x)
  const worker=()=>x.h.state(x.project,id,{tasks:[]}).session.tasks.find(t=>t.id==='read')
  async function steer(text,correction) {
    const {dispatchId,sessionId}=worker()
    const result=x.send({action:'submit',kind:'steer',id,taskId:'read',dispatchId,sessionId,instance:x.db.ownerId,
      expectedPolicyVersion:1,requestId:randomUUID(),text,correction})
    await until(()=>x.db.get('SELECT 1 FROM role_corrections WHERE message_ref=?',result.turnId))
  }
  try {
    await until(()=>worker()?.canSteer)
    await steer('保留共享修正')
    await steer('废弃共享修正')
    gates[0].resolve()
    await until(()=>worker()?.account==='gamma' && worker()?.canSteer)
    await steer('替补私有修正',{visibility:'local',supersedes:2})
    gates[1].resolve()
    await until(()=>x.inspect(id).state!=='running')
    assert.equal(x.inspect(id).state,'completed',JSON.stringify(x.inspect(id).tasks.map(t=>t.error)))
    assert.equal(resumed.account,'gamma')
    assert.match(resumed.prompt,/保留共享修正.*替补私有修正/)
    assert.doesNotMatch(resumed.prompt,/废弃共享修正/)
    assert.doesNotMatch(reply,/共享修正|私有修正/)
    assert.doesNotMatch(resumed.resumePrompt,/共享修正|私有修正/)
  } finally {for(const gate of gates) gate.resolve()}
})

test('V2-02 追加提案期间原池授权被替换，拒绝整批追加且保留已有交付',async t=>{
  const x=await setup(t)
  x.set('beta')
  const gate=Promise.withResolvers()
  const budget={primary:3,secondary:2}
  const add=(...ids)=>JSON.stringify({action:'add',reason:'核查',tasks:ids.map(id=>({
    id,scope:'read-only',goal:'检查'+id,acceptance:'列明依据',deliverable:'报告',dependsOn:[],estimate:{primary:2}
  }))})
  x.adapter.execute=task=>task.coordinator ? task.round ? gate.promise : add('first') : '证据'
  const {id}=x.send({action:'submit',kind:'run',text:'test',dynamic:true,requestId:randomUUID(),
    bindings:[{taskId:'coord-0',account:'alpha',...x.expected('alpha'),budget},
      {taskId:'worker-template',automatic:true,poolVersion:x.version(),budget}]})
  await until(()=>x.inspect(id).tasks.at(-1).id==='coord-1' && x.inspect(id).tasks.at(-1).phase==='running')
  const before=x.inspect(id)
  x.set('beta',0)
  x.set('beta')
  gate.resolve(add('extra','more'))
  await until(()=>!x.h.active.size)
  const after=x.inspect(id)
  assert.equal(after.planVersion,before.planVersion)
  assert.deepEqual(after.tasks.map(t=>t.id),['coord-0','first','coord-1'])
  assert.deepEqual(after.tasks[1],before.tasks[1])
  assert.match(after.tasks[2].error,/原授权/)
  assert.equal(x.db.get('SELECT count(*) n FROM deps WHERE run_id=?',id).n,2)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
})

test('自主协作固定总 Agent，动态 Worker 沿用获准账号池和各窗口预算',async t=>{
  const x=await setup(t)
  x.set('beta')
  const budget={primary:3,secondary:2}
  const command={action:'submit',kind:'run',text:'核查',dynamic:true,requestId:randomUUID(),
    bindings:[{taskId:'coord-0',account:'alpha',...x.expected('alpha'),budget},
      {taskId:'worker-template',automatic:true,poolVersion:x.version(),budget}]}
  assert.throws(()=>x.send({...command,bindings:undefined}),/固定总 Agent/)
  assert.throws(()=>x.send({...command,plan:{tasks:[]}}),/平台创建/)
  const calls=[]
  x.adapter.execute=(task,inputs)=>{
    calls.push({task,inputs})
    if (!task.coordinator) return '测试证据'
    return JSON.stringify(task.round ? {action:'finish',evidence:['check'],answer:'核查完毕'} :
      {action:'add',reason:'补充依据',tasks:[{id:'check',scope:'read-only',goal:'查测试',acceptance:'有路径',deliverable:'证据',dependsOn:[],estimate:{primary:2}}]})
  }
  const {id}=x.send(command)
  assert.equal(x.h.state(x.project,id,{tasks:[]}).session.autonomous,true)
  await until(()=>x.inspect(id).state==='completed')
  assert.deepEqual(calls.map(c=>c.task.account),['alpha','beta','alpha'])
  assert.deepEqual(calls[1].task.estimate,{primary:2})
  assert.match(calls[0].task.prompt,/项目池自动分配/)
  for (const {task} of calls) assert.deepEqual(task.budget,budget)
  assert.equal(calls[2].inputs.check,'测试证据')
  assert.equal(x.db.get('SELECT count(*) n FROM lead_holds').n,0)
})

test('单账号在规划和 Worker 之间释放，重启恢复追加任务不重复规划',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-dynamic-'))
  const x=await setup(t,dir)
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const calls=[]
  let release
  x.adapter.execute=task=>{
    calls.push([task.id,task.account])
    if (task.id==='coord-0') return new Promise(resolve=>{release=resolve})
    if (task.coordinator) return JSON.stringify({action:'finish',answer:'完成',evidence:['read']})
    return '依据'
  }
  const command={action:'submit',kind:'run',text:'检查',dynamic:true,requestId:randomUUID(),
    bindings:['coord-0','worker-template'].map(taskId=>({taskId,account:'alpha',...x.expected('alpha')}))}
  const {id}=x.send(command)
  await until(()=>release)
  const control=action=>{
    const r=x.inspect(id)
    x.send({action,requestId:randomUUID(),runId:id,expectedState:r.state,planVersion:r.planVersion,
      expectedControlSequence:r.controlSequence})
  }
  control('pause')
  release(JSON.stringify({action:'add',reason:'需证据',tasks:[
    {id:'read',scope:'read-only',goal:'检查',acceptance:'依据',deliverable:'报告',dependsOn:[]}]}))
  await until(()=>x.inspect(id).state==='paused')
  assert.equal(x.inspect(id).planVersion,2)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  x.restart()
  assert.equal(x.send(command).id,id)
  control('resume')
  await until(()=>x.inspect(id).state==='completed')
  assert.deepEqual(calls,[['coord-0','alpha'],['read','alpha'],['coord-1','alpha']])
})

test('5G 总 Agent 和 Worker 共用唯一账号时可以答疑并原任务续派',async t=>{
  const x=await setup(t)
  const calls=[]
  x.adapter.execute=task=>{
    calls.push([task.id,task.account])
    if (task.replyTo) return JSON.stringify({action:'reply',answer:'包含边界'})
    if (!task.coordinator) return task.resumed ? '完成' :
      JSON.stringify({action:'ask',to:'coordinator',question:'范围？',progress:'已准备'})
    if (task.round) return JSON.stringify({action:'finish',answer:'核对完成',evidence:['read']})
    return JSON.stringify({action:'add',reason:'核查',tasks:[
      {id:'read',scope:'read-only',goal:'阅读',acceptance:'有路径',deliverable:'报告',dependsOn:[]}]})
  }
  const {id}=x.send({action:'submit',kind:'run',text:'检查',dynamic:true,requestId:randomUUID(),
    bindings:['coord-0','worker-template'].map(taskId=>({taskId,account:'alpha',...x.expected('alpha')}))})
  await until(()=>x.inspect(id).state==='completed')
  assert.equal(calls.length,5)
  assert.ok(calls.every(c=>c[1]==='alpha'))
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
})

test('5F 审批跨重启保留，旧窗口失效，恢复后仍须显式批准',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-review-'))
  const x=await setup(t,dir)
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const calls=[]
  x.adapter.execute=task=>{
    calls.push(task.id)
    if (!task.coordinator) return '核验完成'
    if (task.round) return JSON.stringify({action:'finish',answer:'完成',evidence:['read']})
    return JSON.stringify({action:'add',approval:'需要核对范围',reason:'核查',tasks:[
      {id:'read',scope:'read-only',goal:'读取报告',acceptance:'有路径',deliverable:'报告',dependsOn:[]}]})
  }
  const {id}=x.send({action:'submit',kind:'run',text:'检查',dynamic:true,requestId:randomUUID(),
    bindings:['coord-0','worker-template'].map(taskId=>({taskId,account:'alpha',...x.expected('alpha')}))})
  await until(()=>x.inspect(id).inbox?.length)
  const before=x.inspect(id)
  const item=before.inbox[0]
  const request=(action,r)=>({action,requestId:randomUUID(),runId:id,expectedState:r.state,
    expectedControlSequence:r.controlSequence,planVersion:r.planVersion,instance:x.db.ownerId})
  const old={...request('inbox.respond',before),itemId:item.id,revision:item.revision,choice:'approve'}
  x.restart()
  assert.equal(x.inspect(id).state,'paused')
  x.send(request('resume',x.inspect(id)))
  assert.throws(()=>x.send(old),/STALE_CONTROL|主机/)
  assert.deepEqual(calls,['coord-0'])
  assert.equal(x.inspect(id).inbox[0].id,item.id)
  x.send({...old,...request('inbox.respond',x.inspect(id))})
  await until(()=>x.inspect(id).state==='completed')
  assert.deepEqual(calls,['coord-0','read','coord-1'])
})

test('按最紧窗口排序，执行器收到真实账号，固定任务与普通对话不走池',async t=>{
  const x=await setup(t)
  x.set('alpha');x.set('beta')
  const msg=x.make()
  const {id}=x.send(msg)
  assert.equal(x.send(msg).id,id)
  await until(()=>x.inspect(id).state==='completed')
  assert.equal(x.calls[0].account,'beta')
  assert.match(x.inspect(id).tasks[0].allocation,/最小窗口结余 50/)
  assert.equal(x.db.all('SELECT * FROM pool_decisions').length,1)
  const fixed=x.start([{account:'alpha'}])
  await until(()=>x.inspect(fixed).state==='completed')
  assert.equal(x.calls[1].account,'alpha')
  x.send({action:'submit',kind:'chat',account:'alpha',text:'direct',requestId:'chat'})
  await until(()=>x.calls.length===3)
  assert.equal(x.calls[2].account,'alpha')
})

test('V2-01 介入资格随派发授权更新，移出再加入不恢复旧资格',async t=>{
  const x=await setup(t)
  x.set('beta')
  const gate=Promise.withResolvers()
  x.adapter.execute=async (task,inputs,options)=>{
    options.onReady(async()=>{})
    await gate.promise
    return 'done'
  }
  const id=x.start()
  const current=()=>x.h.state(x.project,id,{tasks:[]}).session.tasks[0]
  try {
    await until(()=>current().canSteer)
    const before=current()
    assert.equal('grants' in before,false)
    x.set('beta',0)
    assert.equal(current().canSteer,false)
    x.set('beta')
    assert.equal(current().canSteer,false)
    assert.equal(current().dispatchId,before.dispatchId)
  } finally {gate.resolve()}
  await until(()=>!x.h.active.size)
})

test('项目池不跨项目，重复身份拒绝，重登和移出再加入都不能继承旧授权',async t=>{
  const x=await setup(t)
  x.set('alpha')
  const other=registerProject(x.db,process.cwd()+'/test')
  assert.deepEqual(members(x.db,other),[])
  x.data.beta.user='alpha'
  await x.login('beta')
  assert.throws(()=>x.set('beta'),/同一用户/)
  const stale=x.make()
  const lease=x.send({action:'account.acquire',account:'alpha'})
  const id=x.start()
  await until(()=>x.inspect(id).tasks[0].allocation)
  x.set('gamma')
  x.set('alpha',0)
  x.set('alpha')
  x.send({action:'account.release',...lease})
  await until(()=>x.inspect(id).tasks[0].allocation?.includes('原授权'))
  assert.equal(x.calls.length,0)
  assert.throws(()=>x.send(stale),/已变化/)
  await x.login('alpha')
  assert.deepEqual(members(x.db,x.project).map(a=>a.account_key),['codex:gamma'])
  const next=x.start()
  await until(()=>x.inspect(next).state==='completed')
  assert.equal(x.calls[0].account,'gamma')
  x.cancel(id)
})

test('V2-02 四槽占满时固定账号仍刷新到期额度，取消排队不再唤醒',async t=>{
  const x=await setup(t)
  const gate=Promise.withResolvers()
  const calls=[]
  const read=x.adapter.readIdentity
  let resets=0
  x.adapter.readIdentity=(name,scope)=>{
    const result=read(name)
    if (name==='beta' && scope==='full') {
      resets++
      result.limits.rateLimits.primary.resetsAt+=3600
    }
    return result
  }
  const specs=[]
  for(let i=0;i<4;i++){
    const account='busy'+i
    x.data[account]={used:10,week:10}
    await x.login(account)
    specs.push({id:account,account})
  }
  x.adapter.execute=task=>{calls.push(task.id);return gate.promise}
  x.start(specs)
  await until(()=>calls.length===4)
  try {
    const id=x.start([{id:'pending',account:'beta'}])
    x.send({action:'submit',kind:'chat',account:'gamma',text:'queued',requestId:'queued'})
    const key=x.expected('beta').accountId
    x.h.pump()
    assert.equal(x.h.resets.get(key)?.at,2000000000000)
    t.mock.method(Date,'now',()=>2000000000000)
    x.h.pump()
    await until(()=>resets===1 && x.h.resets.get(key)?.at===2000003600000)
    assert.equal(calls.length,4)
    assert.equal(x.inspect(id).dispatches.length,0)
    x.cancel(id)
    x.h.pump()
    assert.equal(x.h.resets.has(key),false)
  } finally {
    x.h.close()
    gate.resolve('done')
  }
})

test('额度未知或预算不完整时等待，刷新只唤醒已授权任务，保留原排队顺序',async t=>{
  const x=await setup(t)
  x.data.alpha.unknown=true
  await x.refresh('alpha')
  x.set('alpha')
  const first=x.start([{id:'first'}]), second=x.start([{id:'second'}])
  await until(()=>x.inspect(second).tasks[0].allocation?.includes('额度未知'))
  assert.equal(x.calls.length,0)
  x.data.alpha.unknown=false
  await x.refresh('alpha')
  await until(()=>x.inspect(second).state==='completed')
  assert.equal(x.inspect(first).state,'completed')
  assert.deepEqual(x.calls.map(t=>t.id),['first','second'])
  const missing=x.start([{budget:{primary:1}}])
  await until(()=>x.inspect(missing).tasks[0].allocation?.includes('缺少可信估算'))
  assert.equal(x.inspect(missing).dispatches.length,0)
  x.cancel(missing)
})

test('启动前撤权不发送原材料，重排到已获准的其他账号，运行中不迁移',async t=>{
  const x=await setup(t)
  x.set('alpha');x.set('beta')
  const gate=Promise.withResolvers(), executing=Promise.withResolvers()
  const original=x.adapter.readIdentity, execute=x.adapter.execute
  x.adapter.readIdentity=name=>name==='beta'?gate.promise:original(name)
  x.adapter.execute=(task,inputs)=>{execute(task,inputs);return executing.promise}
  const id=x.start()
  await until(()=>x.inspect(id).tasks[0].phase==='claimed')
  x.set('beta',0)
  gate.resolve(original('beta'))
  await until(()=>x.calls.length===1)
  assert.equal(x.calls[0].account,'alpha')
  x.set('gamma')
  x.set('alpha',0)
  executing.resolve('alpha-done')
  await until(()=>x.inspect(id).state==='failed')
  assert.equal(x.calls.length,1)
  assert.match(x.inspect(id).tasks[0].error,/撤销/)
  assert.equal(x.db.get('SELECT count(*) n FROM artifacts WHERE run_id=?',id).n,0)
  assert.throws(()=>x.send({action:'submit',kind:'chat',account:'alpha',id,text:'why',requestId:'follow'}),/会话/)
})

test('共享窗口先为汇总保留一次，竞争任务不能挪用，取消释放',async t=>{
  const x=await setup(t)
  x.data.alpha={used:75,week:20,scope:'shared'}
  x.data.beta={used:75,week:20,scope:'shared'}
  await x.refresh('alpha');await x.refresh('beta')
  x.set('beta')
  const id=x.start([{id:'a',budget:{primary:15,secondary:4}},
    {id:'lead',account:'alpha',deps:['a'],budget:{primary:15,secondary:6}}])
  await until(()=>x.inspect(id).tasks[0].allocation?.includes('余量不足'))
  x.h.pump()
  assert.equal(x.db.all('SELECT * FROM lead_holds').length,2)
  assert.equal(x.accounts()[1].quota.buckets[0].windows[0].balance.available,10)
  assert.equal(x.calls.length,0)
  x.cancel(id)
  assert.equal(x.db.all('SELECT * FROM lead_holds').length,0)
})

test('启动 CLI 后、发送正文前再次核验授权，撤销后释放预留并改派',async t=>{
  const x=await setup(t)
  x.set('alpha');x.set('beta')
  const gate=Promise.withResolvers(), execute=x.adapter.execute
  x.adapter.execute=async (task,inputs,opts)=>{
    if (task.account==='beta') {
      await gate.promise
      if (opts.onProfile('test','medium')===false)
        throw Object.assign(new Error('revoked'),{code:'POOL_REVOKED_BEFORE_TURN'})
    }
    return execute(task,inputs)
  }
  const id=x.start()
  await until(()=>x.inspect(id).tasks[0].phase==='running')
  x.set('beta',0)
  gate.resolve()
  await until(()=>x.inspect(id).state==='completed')
  assert.deepEqual(x.calls.map(c=>c.account),['alpha'])
  assert.equal(x.accounts()[1].quota.buckets[0].windows[0].balance.pending,0)
})

test('汇总领取原子替换保留，直接依赖按实际派发交接',async t=>{
  const x=await setup(t)
  x.set('alpha');x.set('beta')
  const id=x.start([{id:'worker'},{id:'lead',deps:['worker']}])
  await until(()=>x.inspect(id).state==='completed')
  assert.equal(x.db.all('SELECT * FROM lead_holds').length,0)
  assert.equal(x.calls.length,2)
  assert.deepEqual(x.calls[1].inputs,{worker:'report-'+x.calls[0].account})
  assert.equal(x.db.all('SELECT * FROM quota_lines').length,4)
})

test('模型未授权时阻断，项目禁止跨账号交付时拒绝自动依赖图',async t=>{
  const x=await setup(t)
  x.set('alpha')
  const msg=x.make()
  msg.plan.tasks[0].requires=['write']
  assert.throws(()=>x.send(msg),/未支持/)
  x.send({action:'configure',expectedPolicyVersion:1,requestId:'config',settings:{allowCrossAccount:false}})
  assert.throws(()=>x.start([{id:'a'},{id:'lead',deps:['a']}]),/跨账号/)
  assert.equal(x.calls.length,0)
})

test('共享范围限流时不会换同范围别名重试，刷新恢复后只启动一次',async t=>{
  const x=await setup(t)
  x.data.alpha.scope=x.data.beta.scope='common'
  x.data.alpha.blocked=true
  await x.refresh('alpha');await x.refresh('beta')
  x.set('alpha');x.set('beta')
  const id=x.start()
  await until(()=>x.inspect(id).tasks[0].allocation?.includes('共享窗口受限'))
  assert.equal(x.inspect(id).dispatches.length,0)
  x.data.alpha.blocked=false
  await x.refresh('alpha')
  await until(()=>x.inspect(id).state==='completed')
  assert.equal(x.calls.length,1)
})

test('自动任务必须核实计量范围，启动前改变工作区会丢弃原授权',async t=>{
  const x=await setup(t)
  x.set('alpha')
  x.data.alpha.scope=null
  await x.refresh('alpha')
  const id=x.start()
  await until(()=>x.inspect(id).tasks[0].allocation?.includes('计量范围'))
  x.data.alpha.scope='different'
  await x.refresh('alpha')
  await until(()=>x.inspect(id).tasks[0].allocation?.includes('原授权'))
  assert.equal(x.calls.length,0)
  assert.equal(members(x.db,x.project).length,0)
  x.cancel(id)
})

test('主机重启后保留原授权和等待顺序，原任务不能继承新增成员',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-pool-'))
  try {
    const x=await setup(t,dir)
    try {
      x.set('alpha')
      x.data.alpha.blocked=true
      await x.refresh('alpha')
      const id=x.start()
      await until(()=>x.inspect(id).tasks[0].allocation)
      const version=x.version()
      x.restart()
      assert.equal(x.version(),version)
      const r=x.inspect(id)
      assert.equal(r.state,'paused')
      x.set('gamma')
      x.send({action:'resume',runId:id,requestId:'resume',expectedState:r.state,
        expectedControlSequence:r.controlSequence,planVersion:r.planVersion})
      await delay(30)
      assert.equal(x.calls.length,0)
      x.data.alpha.blocked=false
      await x.refresh('alpha')
      await until(()=>x.inspect(id).state==='completed')
      assert.deepEqual(x.calls.map(c=>c.account),['alpha'])
    } finally { x.h.close() }
  } finally { rmSync(dir,{recursive:true,force:true,maxRetries:4}) }
})

test('项目池修改有版本检查和请求回执，旧窗口无法覆盖当前权重',async t=>{
  const x=await setup(t)
  const message={action:'pool.set',account:'alpha',expected:x.expected('alpha'),
    weight:4,poolVersion:x.version(),requestId:'pool'}
  assert.deepEqual(x.send(message),x.send(message))
  assert.throws(()=>x.send({...message,weight:3,requestId:'stale'}),/已变化/)
  assert.throws(()=>x.set('alpha',-2),/权重/)
  const view=x.send({action:'state',plan:x.make().plan})
  assert.equal(view.managedAccounts.find(a=>a.account==='alpha').poolWeight,4)
  assert.equal(view.poolVersion,x.version())
  assert.doesNotMatch(JSON.stringify(view),/identity_hash|grant_id/)
})

test('v8 升级保留固定账号历史，默认不自动授权现有账号',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-migrate-pool-'))
  try {
    const x=await setup(t,dir)
    try {
      const id=x.start([{account:'alpha'}])
      await until(()=>x.inspect(id).state==='completed')
      const old=x.inspect(id)
      toV14(x.db.db)
      x.db.db.exec('DROP TABLE execution_events; DROP TABLE effects; DROP TABLE command_intents; DROP TABLE changes; DROP TABLE handoffs; DROP TABLE handoff_progress; DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations; DROP TABLE mem_snapshots; DROP TABLE mem_contexts; DROP TABLE pool_decisions; DROP TABLE lead_holds; DROP TABLE pool_members; PRAGMA user_version=8')
      x.restart()
      assert.equal(x.db.get('PRAGMA user_version').user_version,17)
      assert.deepEqual(x.inspect(id),old)
      assert.equal(members(x.db,x.project).length,0)
      assert.throws(()=>x.start(),/为空/)
    } finally { x.h.close() }
  } finally { rmSync(dir,{recursive:true,force:true,maxRetries:4}) }
})

test('相同余量按近期领取次数与权重计算相对负载，历史请求不重复计数',async t=>{
  const x=await setup(t)
  x.data.alpha={used:40,week:75}
  x.data.beta.week=75
  await x.login('alpha')
  await x.refresh('beta')
  x.set('alpha');x.set('beta')
  const first=x.start()
  await until(()=>x.inspect(first).state==='completed')
  const a=x.calls[0].account, b=a==='alpha'?'beta':'alpha'
  const second=x.start()
  await until(()=>x.inspect(second).state==='completed')
  assert.equal(x.calls[1].account,b)
  x.set(a,3)
  const id=x.start()
  const r=getRun(x.db,x.project,id)
  const decision=choose(x.db,r,JSON.parse(r.plan_json).tasks[0])
  assert.equal(decision.winner.entry.account,a)
  assert.equal(decision.winner.entry.count,1)
  assert.equal(decision.winner.entry.load,1/3)
  await until(()=>x.inspect(id).state==='completed')
})

test('7 账号池同时运行两个独立写任务，复核否决不能由总 Agent 覆盖',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-parallel-'))
  const root=join(dir,'project')
  mkdirSync(root)
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@localhost',...args],{cwd:root,windowsHide:true})
  git('init','-b','main')
  git('commit','--allow-empty','-m','seed')
  const x=await setup(t,join(dir,'host'),root)
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
  x.set('beta')
  x.set('gamma')
  const writers=[],gate=Promise.withResolvers()
  x.adapter.execute=async(task,inputs,options)=>{
    await delay(1)
    if (task.id==='coord-0') return JSON.stringify({action:'add',reason:'parallel',tasks:[{goal:'a'},{goal:'b'}]})
    if (task.writer) {
      writers.push({account:task.account,cwd:options.cwd})
      if (writers.length===2) gate.resolve()
      await gate.promise
      options.workspace.write({content:'parallel\n'})
      return 'written'
    }
    if (task.candidateReview) return task.id==='review-1'?'PASS\nreviewed':'FAIL\nmissing tests'
    return JSON.stringify({action:'finish',answer:'done',evidence:['review-1','review-2']})
  }
  const budget={primary:5,secondary:3}
  const id=dynamicRun(x,{development:'main:a.txt\nmain:b.txt',handoff:null,bindings:[
    {taskId:'coord-0',account:'alpha',...x.expected('alpha'),budget},
    {taskId:'worker-template',automatic:true,poolVersion:x.version(),budget}]})
  await until(()=>x.inspect(id).state!=='running')
  const r=x.inspect(id)
  assert.equal(r.state,'completed',JSON.stringify(r.tasks.map(t=>[t.id,t.error])))
  assert.equal(new Set(writers.map(w=>w.cwd)).size,2)
  assert.equal(new Set(writers.map(w=>w.account)).size,2)
  assert.equal(r.changes.reviews.filter(v=>v.pass).length,1)
  assert.equal(r.changes.ready,false)
  assert.throws(()=>x.send({action:'changes.merge',runId:id,repo:'main',version:r.changes.version,
    requestId:randomUUID(),instance:x.db.ownerId}),/审批已失效/)
  assert.equal(git('status','--porcelain').length,0)
})

for (const lead of [false,true]) test('V2-05 '+(lead?'协调职责':'Worker')+' A→B→C，B 的入站确认与出站冻结相互独立',async t=>{
  const x=await setup(t)
  x.set('alpha'); x.set('beta'); x.set('gamma')
  const taskId=lead?'coord-1':'read',calls=[],gates=[Promise.withResolvers(),Promise.withResolvers()]
  const chain=lead?['alpha','gamma','beta']:['beta','gamma','alpha']
  let holding,old
  x.adapter.execute=async(task,inputs,{memory,handoff})=>{
    await delay(2)
    calls.push([task.id,task.account])
    memory.open(randomUUID(),'turn')
    if (task.id!==taskId) return task.coordinator?(task.round?accepted:initial):'原报告'
    const index=chain.indexOf(task.account)
    if (index>0) {
      const claim=handoff.claim()
      assert.equal(claim.ack.epoch,index+1)
      assert.match(claim.body,new RegExp('step-'+(index-1)))
      handoff.confirm(claim.ack)
      if (index===1) old=()=>handoff.confirm(claim.ack)
    }
    if (index===2) {
      holding=handoff
      await gates[1].promise
      return lead?accepted:'最终报告'
    }
    await handoff.save({...checkpoint,completed:'step-'+index})
    if (index===1) {
      x.data[task.account].used=99
      const r=await handoff.save({...checkpoint,completed:'step-1',mode:'request'})
      assert.ok(r.accepted)
      assert.ok(handoff.terminal())
      await gates[0].promise
    }
    throw exhausted()
  }
  const id=dynamicRun(x)
  try {
    await until(()=>x.db.get("SELECT 1 FROM handoffs WHERE state='draining' AND epoch=3") || x.inspect(id).state!=='running')
    const moves=x.db.all('SELECT * FROM handoffs WHERE run_id=? ORDER BY epoch',id)
    assert.equal(moves.length,2,JSON.stringify(x.inspect(id).tasks.map(t=>t.error)))
    const [ab,bc]=moves
    assert.equal(ab.target,bc.source)
    assert.equal(ab.state,'confirmed')
    assert.equal(bc.state,'draining')
    assert.equal(x.db.get('SELECT count(*) n FROM handoffs WHERE source=? OR target=?',ab.target,ab.target).n,2)
    assert.throws(old,/失效|有效|过期/)
    assert.equal(x.inspect(id).tasks.find(t=>t.id===taskId).handoff.epoch,3)
    gates[0].resolve()
    await until(()=>holding)
    const role=lead?'coordinator':'worker:read'
    const a=x.db.get('SELECT * FROM role_authority WHERE run_id=? AND role_id=?',id,role)
    assert.equal(a.epoch,3)
    assert.equal(a.phase,'active')
    assert.equal(a.holder_dispatch,x.db.get('SELECT target FROM handoffs WHERE id=?',bc.id).target)
    assert.throws(()=>settle(x.db,ab.source,'迟到'),/STALE_DISPATCH/)
    assert.deepEqual(x.db.get('SELECT * FROM handoffs WHERE id=?',ab.id),ab)
    gates[1].resolve()
    await until(()=>x.inspect(id).state==='completed')
    assert.deepEqual(calls.filter(c=>c[0]===taskId).map(c=>c[1]),chain)
    assert.equal(calls.length,5)
    assert.equal(x.db.get("SELECT count(*) n FROM handoffs WHERE state='confirmed'").n,2)
    assert.equal(x.db.get('SELECT count(*) n FROM quota_lines WHERE ended IS NOT NULL').n,10)
    assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
    assert.deepEqual(x.inspect(id).tasks.find(t=>t.id===taskId).handoffHistory.map(h=>h.epoch),[2,3])
  } finally { for(const gate of gates) gate.resolve() }
})

for(const cut of ['draining','restoring','confirmed','second-freeze']) test('V2-05 重启 '+cut+' 后冻结未知，取消与人工核对均不篡改已确认记录',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-cut-'))
  const x=await setup(t,dir)
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
  x.set('gamma');x.set('beta')
  const gate=Promise.withResolvers(),calls=[]
  let paused=false
  x.adapter.execute=async(task,inputs,{memory,handoff})=>{
    await delay(1)
    calls.push(task.account)
    memory.open(randomUUID(),'turn')
    if (task.account==='alpha') {
      if (cut!=='draining') throw exhausted()
      x.data.alpha.used=99
      await handoff.save({...checkpoint,mode:'request'})
    } else {
      const claim=handoff.claim()
      if (cut!=='restoring') handoff.confirm(claim.ack)
      if (cut==='second-freeze') {
        x.data.gamma.used=99
        await handoff.save({...checkpoint,mode:'request'})
      }
    }
    paused=true
    return gate.promise
  }
  const id=dynamicRun(x)
  await until(()=>paused)
  const confirmed=x.db.get("SELECT * FROM handoffs WHERE state='confirmed'")
  const before=x.db.get("SELECT * FROM dispatches WHERE released_at IS NULL")
  const started=calls.length
  x.restart()
  gate.resolve('stale')
  await delay(30)
  const after=x.inspect(id)
  assert.equal(after.state,'paused')
  assert.equal(after.tasks[0].status,'uncertain')
  assert.deepEqual(x.db.get("SELECT * FROM handoffs WHERE state='confirmed'"),confirmed)
  assert.equal(x.db.get("SELECT count(*) n FROM handoffs WHERE state='uncertain'").n,cut==='confirmed'?0:1)
  assert.equal(x.db.get('SELECT uncertain FROM claims WHERE holder=?',before.dispatch_id).uncertain,1)
  assert.equal(x.db.get('SELECT count(*) n FROM quota_lines WHERE ended IS NULL').n,2)
  assert.equal(x.db.get("SELECT phase FROM role_authority WHERE role_id='coordinator'").phase,'uncertain')
  x.cancel(id)
  const pending=x.inspect(id)
  const resolve={action:'resolve',runId:id,requestId:'release',taskId:before.task_id,dispatchId:before.dispatch_id,
    planVersion:pending.planVersion,expectedControlSequence:pending.controlSequence,expectedState:pending.state,
    expectedStatus:'uncertain',evidence:'fixture stopped'}
  const result=x.send(resolve)
  assert.deepEqual(x.send(resolve),result)
  assert.throws(()=>x.send({...resolve,requestId:'other'}))
  assert.equal(x.inspect(id).state,'cancelled')
  assert.equal(calls.length,started)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM quota_lines WHERE ended IS NULL').n,0)
  assert.deepEqual(x.db.get("SELECT * FROM handoffs WHERE state='confirmed'"),confirmed)
})

test('V2-05 A→B→C 跨任期修正、去重、取代与撤回，认领后新增修正使旧票失效',async t=>{
  const x=await setup(t)
  x.set('gamma');x.set('alpha')
  const gates=[Promise.withResolvers(),Promise.withResolvers(),Promise.withResolvers()]
  const channels=[]
  x.adapter.execute=async(task,inputs,options)=>{
    await delay(1)
    const {memory,handoff,onReady}=options
    memory.open(randomUUID(),'turn')
    if (task.coordinator) return task.round?accepted:initial
    const n=channels.length
    const claim=n?handoff.claim():null
    if (n===1) handoff.confirm(claim.ack)
    onReady(async()=>{})
    channels.push({handoff,claim,memory})
    await gates[n].promise
    if (n===2) return 'done'
    await handoff.save(checkpoint)
    throw exhausted()
  }
  const id=dynamicRun(x)
  const worker=()=>x.h.state(x.project,id,{tasks:[]}).session.tasks[1]
  async function steer(text,correction) {
    const {dispatchId,sessionId}=worker()
    const command={action:'submit',kind:'steer',id,taskId:'read',dispatchId,sessionId,instance:x.db.ownerId,
      expectedPolicyVersion:1,requestId:randomUUID(),text,correction}
    const receipt=x.send(command)
    assert.deepEqual(x.send(command),receipt)
    await until(()=>x.db.get('SELECT 1 FROM role_corrections WHERE message_ref=?',receipt.turnId))
    return receipt.turnId
  }
  try {
    await until(()=>channels.length===1)
    await steer('first')
    await steer('replacement',{visibility:'shared',supersedes:1})
    await steer('withdraw',{visibility:'withdrawn',supersedes:2})
    const fourth=await steer('不要改数据库')
    assert.equal(x.db.write(()=>recordCorrection(x.db,fourth,'shared')),4)
    gates[0].resolve()
    await until(()=>channels.length===2)
    assert.deepEqual(JSON.parse(channels[1].claim.body).correctionSequences,[4])
    await steer('只跑离线测试')
    const sid=worker().sessionId
    gates[1].resolve()
    await until(()=>channels.length===3)
    const {handoff,claim,memory}=channels[2]
    assert.deepEqual(JSON.parse(claim.body).corrections,['不要改数据库','只跑离线测试'])
    assert.equal(worker().canSteer,false)
    await assert.rejects(handoff.save(checkpoint),/任期/)
    assert.throws(()=>memory.rotate('old'),/任期/)
    // Deliver an already-confirmed historical message after the third claimant has read its input.
    x.db.write(()=>{
      x.db.run("INSERT INTO turns(turn_id,session_id,state,input) VALUES('late',?,'steered','不联网')",sid)
      recordCorrection(x.db,'late','shared')
    })
    assert.throws(()=>handoff.confirm(claim.ack),/过期/)
    const retry=handoff.claim()
    assert.deepEqual(JSON.parse(retry.body).correctionSequences,[4,5,6])
    assert.notEqual(retry.ack.digest,claim.ack.digest)
    assert.throws(()=>handoff.confirm(channels[1].claim.ack),/过期/)
    handoff.confirm(retry.ack)
    assert.equal(x.db.get("SELECT correction_sequence FROM handoffs WHERE epoch=3").correction_sequence,6)
    assert.throws(()=>channels[1].handoff.confirm(channels[1].claim.ack),/失效/)
    gates[2].resolve()
    await until(()=>x.inspect(id).state==='completed')
  } finally {for(const gate of gates) gate.resolve()}
})

test('V2-05 必要修正未获共享许可时停止派发，取消不泄露正文',async t=>{
  const x=await setup(t)
  x.set('gamma')
  const gate=Promise.withResolvers(),calls=[]
  x.adapter.execute=async(task,inputs,{memory,handoff,onReady})=>{
    await delay(2)
    memory.open(randomUUID(),'turn')
    calls.push(task.account)
    if (task.coordinator) return initial
    await handoff.save(checkpoint)
    onReady(async()=>{})
    await gate.promise
    throw exhausted()
  }
  const id=dynamicRun(x)
  const worker=()=>x.h.state(x.project,id,{tasks:[]}).session.tasks[1]
  await until(()=>worker()?.canSteer)
  const {dispatchId,sessionId}=worker()
  x.send({action:'submit',kind:'steer',id,taskId:'read',dispatchId,sessionId,instance:x.db.ownerId,
    expectedPolicyVersion:1,requestId:'private',text:'私有约束',correction:{visibility:'local'}})
  await until(()=>x.db.get('SELECT 1 FROM role_corrections'))
  gate.resolve()
  await until(()=>x.inspect(id).tasks[1]?.handoff?.state==='waiting')
  x.h.pump()
  assert.match(x.inspect(id).tasks[1].allocation,/共享许可/)
  assert.deepEqual(calls,['alpha','beta'])
  assert.ok(!JSON.stringify(x.send({action:'events',runId:id})).includes('私有约束'))
  x.cancel(id)
  assert.equal(x.inspect(id).state,'cancelled')
})

test('V2-05 v15 单跳确认及历史介入原样迁移，重开不重复授权',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-v15-'))
  const x=await setup(t,dir)
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
  x.set('gamma')
  const gate=Promise.withResolvers()
  x.adapter.execute=async(task,inputs,{memory,handoff,onReady})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    if (task.coordinator) return task.round?accepted:initial
    if (task.account==='gamma') {handoff.confirm(handoff.claim().ack);return 'done'}
    onReady(async()=>{})
    await gate.promise
    await handoff.save(checkpoint)
    throw exhausted()
  }
  const id=dynamicRun(x)
  const worker=()=>x.h.state(x.project,id,{tasks:[]}).session.tasks[1]
  await until(()=>worker()?.canSteer)
  const {dispatchId,sessionId}=worker()
  x.send({action:'submit',kind:'steer',id,taskId:'read',dispatchId,sessionId,instance:x.db.ownerId,
    expectedPolicyVersion:1,requestId:'old',text:'only offline'})
  await until(()=>x.db.get('SELECT 1 FROM role_corrections'))
  gate.resolve()
  await until(()=>x.inspect(id).state==='completed' && !x.h.active.size)
  const select='SELECT id,source,target,claim_digest,state FROM handoffs'
  const before=x.db.get(select)
  toV15(x.db.db)
  for (let n=0;n<2;n++) {
    x.restart()
    assert.equal(x.db.get('PRAGMA user_version').user_version,17)
    assert.equal(x.db.get('PRAGMA foreign_key_check'),undefined)
    assert.deepEqual(x.db.get(select),before)
    assert.equal(x.db.get('SELECT count(*) n FROM handoffs').n,1)
    assert.equal(x.db.get('SELECT legacy_epoch FROM handoffs').legacy_epoch,1)
    assert.equal(x.db.get('SELECT epoch FROM handoffs').epoch,2)
    assert.equal(x.db.get('SELECT count(*) n FROM role_corrections').n,1)
    assert.equal(x.db.get('SELECT visibility FROM role_corrections').visibility,'local')
    assert.equal(x.db.get("SELECT count(*) n FROM role_dispatches WHERE role_id='coordinator'").n,2)
    assert.equal(x.db.get("SELECT count(*) n FROM role_authority WHERE role_id='coordinator'").n,1)
    assert.ok(x.db.get("SELECT 1 FROM sqlite_master WHERE type='index' AND name='one_active_handoff'"))
  }
})

test('V2-05 替补预检撤权后重选，目标任期递增，旧持有者不得复用',async t=>{
  const x=await setup(t)
  x.set('gamma');x.set('beta')
  const wait=Promise.withResolvers()
  const original=x.adapter.readIdentity,started=[]
  x.adapter.readIdentity=name=>name==='gamma'?wait.promise:original(name)
  x.adapter.execute=async(task,inputs,{memory,handoff})=>{
    await delay(1)
    started.push(task.account)
    memory.open(randomUUID(),'turn')
    if (task.account==='alpha') throw exhausted()
    if (handoff?.claim) {
      const claim=handoff.claim()
      assert.equal(claim.ack.epoch,3)
      handoff.confirm(claim.ack)
    }
    return task.coordinator?(task.round?accepted:initial):'report'
  }
  const id=dynamicRun(x)
  await until(()=>x.db.get("SELECT 1 FROM handoffs WHERE state='restoring'"))
  x.set('gamma',0)
  wait.resolve(original('gamma'))
  await until(()=>x.inspect(id).state!=='running')
  assert.equal(x.inspect(id).state,'completed')
  assert.deepEqual(started,['alpha','beta','beta','beta'])
  assert.equal(x.db.get("SELECT count(*) n FROM role_dispatches WHERE role_id='coordinator' AND epoch=2").n,1)
  assert.equal(x.db.get("SELECT count(*) n FROM role_dispatches WHERE role_id='coordinator' AND epoch=3").n,2)
  assert.equal(x.db.get("SELECT count(*) n FROM quota_lines l JOIN dispatches d USING(dispatch_id) WHERE d.account='gamma' AND l.started IS NOT NULL").n,0)
})

test('V2-05 确认时已预留的窗口预算只计一次',async t=>{
  const x=await setup(t)
  x.data.gamma.used=95
  await x.refresh('gamma')
  x.set('gamma')
  x.adapter.execute=async(task,inputs,{memory,handoff})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    if (task.coordinator) return task.round?accepted:initial
    if (task.account==='beta') {await handoff.save(checkpoint);throw exhausted()}
    handoff.confirm(handoff.claim().ack)
    return 'completed'
  }
  const id=dynamicRun(x)
  await until(()=>x.inspect(id).state!=='running')
  assert.equal(x.inspect(id).state,'completed',JSON.stringify(x.inspect(id).tasks.map(t=>t.error)))
})

test('V2-05 第二次总 Agent 接替在两次决策之间完成，之前确认的任务不重做',async t=>{
  const x=await setup(t)
  x.set('gamma');x.set('beta')
  const calls=[]
  x.adapter.execute=async(task,inputs,{memory,handoff})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    calls.push(task.id+'@'+task.account)
    if (task.account==='alpha') throw exhausted()
    if (handoff?.claim) handoff.confirm(handoff.claim().ack)
    if (task.coordinator) return task.round?accepted:initial
    x.data.gamma.used=100
    await x.refresh('gamma')
    return 'report'
  }
  const id=dynamicRun(x)
  await until(()=>x.inspect(id).state==='completed')
  assert.deepEqual(calls,['coord-0@alpha','coord-0@gamma','read@beta','coord-1@beta'])
  assert.deepEqual(x.db.all("SELECT epoch FROM handoffs WHERE role='coordinator' ORDER BY epoch").map(r=>r.epoch),[2,3])
  assert.equal(x.db.get('SELECT source FROM handoffs WHERE epoch=3').source,null)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,3)
})

for (const reason of ['rate_limit_reached','workspace_owner_credits_depleted','workspace_owner_usage_limit_reached'])
  test('V2-05 共享限制或一般限流不得换号 '+reason,async t=>{
    const x=await setup(t)
    x.set('gamma')
    let called=0
    x.adapter.execute=async(task,inputs,{memory,handoff})=>{
      await delay(1)
      called++
      memory.open(randomUUID(),'turn')
      x.data.alpha.reason=reason
      x.data.alpha.used=100
      await x.refresh('alpha')
      assert.equal(handoff.observe(),false)
      throw exhausted()
    }
    const run=dynamicRun(x)
    await until(()=>x.inspect(run).state==='failed')
    assert.equal(called,1)
    assert.equal(x.db.get('SELECT count(*) n FROM handoffs').n,0)
  })

test('V2-05 未知介入与耗尽竞争时保留占用，不向下一任发送材料',async t=>{
  const x=await setup(t)
  x.set('gamma')
  const gate=Promise.withResolvers()
  x.adapter.execute=async(task,inputs,{memory,handoff,onReady})=>{
    await delay(1)
    memory.open(randomUUID(),'turn')
    if (task.coordinator) return initial
    await handoff.save(checkpoint)
    onReady(async()=>{throw new Error('lost')})
    await gate.promise
    throw exhausted()
  }
  const id=dynamicRun(x)
  const worker=()=>x.h.state(x.project,id,{tasks:[]}).session.tasks[1]
  await until(()=>worker()?.canSteer)
  const {dispatchId,sessionId}=worker()
  x.send({action:'submit',kind:'steer',id,taskId:'read',dispatchId,sessionId,instance:x.db.ownerId,
    expectedPolicyVersion:1,requestId:'unknown',text:'确认后执行'})
  await until(()=>x.db.get("SELECT 1 FROM turns WHERE state='steer_unknown'"))
  gate.resolve()
  await until(()=>worker().status==='uncertain')
  assert.equal(x.db.get('SELECT count(*) n FROM handoffs').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM role_corrections').n,0)
  assert.equal(x.db.get('SELECT uncertain FROM claims WHERE holder=?',dispatchId).uncertain,1)
})
