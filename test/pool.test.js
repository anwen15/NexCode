import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RuntimeHost } from '../src/host.js'
import { registerProject } from '../src/projects.js'
import { members, poolVersion, choose } from '../src/pool.js'
import { getRun } from '../src/runs.js'

async function until(check) {
  for(let i=0;i<220;i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('等待调度超时')
}

async function setup(t,dir) {
  const calls=[], data={
    alpha:{used:20,week:75},beta:{used:40,week:40},gamma:{used:10,week:20}
  }
  const adapter={
    manageAccount(){},
    readIdentity(name) {
      const {user=name,scope=name,used,week,blocked,unknown}=data[name]
      return {loggedIn:true,userId:user,inventory:{model:'test',effort:'medium'},limits:unknown ? null : {
        accountId:scope,ordinaryUsageAllowed:!blocked,
        rateLimits:{limitId:'codex',planType:'team',
          primary:{usedPercent:used,windowDurationMins:300,resetsAt:2000000000},
          secondary:{usedPercent:week,windowDurationMins:10080,resetsAt:2000100000}}
      }}
    },
    execute(task,inputs) { calls.push({id:task.id,account:task.account,inputs}); return 'report-'+task.account }
  }
  let h=new RuntimeHost({dir,live:true,resolveAgent:()=>adapter})
  t.after(()=>{if(!h.closed) h.close()})
  let db=h.db
  const project=registerProject(db,process.cwd()), send=cmd=>h.command(project,cmd)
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
  await until(()=>x.inspect(id).state==='completed')
  assert.equal(x.calls.length,1)
  assert.throws(()=>x.send({action:'submit',kind:'chat',account:'alpha',id,text:'why',requestId:'follow'}),/撤销/)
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
      x.db.db.exec('DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations; DROP TABLE mem_snapshots; DROP TABLE mem_contexts; DROP TABLE pool_decisions; DROP TABLE lead_holds; DROP TABLE pool_members; PRAGMA user_version=8')
      x.restart()
      assert.equal(x.db.get('PRAGMA user_version').user_version,11)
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
