import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync,mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { isolate } from '../support/isolated-host.js'
import { fixture } from '../support/host-fixture.mjs'
import { Store, inspectBackup } from '../dist/backend/src/store.js'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { client } from '../dist/backend/src/ipc.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { claim, prepare, getRun, settle } from '../dist/backend/src/runs.js'

const graph = { tasks: [
  { id: 'a', account: 'alpha', prompt: 'A' },
  { id: 'b', account: 'beta', prompt: 'B' },
  { id: 'lead', account: 'alpha', prompt: 'C', dependsOn:['a','b'] }
] }
const start = (requestId = 'click', plan = graph) => ({ action:'submit', kind:'run', text:'review', plan, requestId })
const read = runId => ({ action:'inspect', runId })
const control = (r, action, requestId=action) => ({
  action, requestId, runId:r.runId, expectedState:r.state,
  expectedControlSequence:r.controlSequence, planVersion:r.planVersion
})
async function waitFor(check) {
  for (let i=0; i<500; i++) {
    const result = await check()
    if (result) return result
    await delay(10)
  }
  assert.fail('timed out waiting for host')
}

const independent=(prefix,count=4)=>({tasks:Array.from({length:count},(_,i)=>({
  id:prefix+i,account:prefix+i,prompt:prefix+i
}))})

for(const groups of [1,2]) test('V2-02 同周期竞争，首轮 '+(groups===1?'单运行四槽':'两个运行各两槽'),async()=>{
  const gate=Promise.withResolvers(), started=[]
  const {host,submit,read}=fixture(async task=>{started.push(task.id);await gate.promise;return 'done'})
  try {
    const ids=['a','b'].slice(0,groups).map(prefix=>submit(independent(prefix)))
    await waitFor(()=>started.length===4)
    assert.deepEqual(ids.map(id=>read(id,'inspect').dispatches.length),groups===1?[4]:[2,2])
    assert.deepEqual(started,groups===1?['a0','a1','a2','a3']:['a0','b0','a1','b1'])
    gate.resolve()
    await waitFor(()=>ids.every(id=>read(id,'inspect').state==='completed'))
    assert.equal(started.length,4*groups)
    assert.equal(new Set(started).size,started.length)
  } finally {host.close();gate.resolve()}
})

test('V2-02 持续追加对话且每次只释放一槽，项目与运行轮转均跨周期续排',async t=>{
  const starts=[],gates=[]
  const h=harness(t,task=>{
    const gate=Promise.withResolvers()
    gates.push(gate)
    starts.push(task.account)
    return gate.promise
  })
  const other=registerProject(h.db,h.dir)
  h.issue(start('a',independent('a',8)))
  h.issue(start('b',independent('b',8)))
  h.host.command(other,start('c',independent('c',8)))
  try {
    await waitFor(()=>starts.length===4)
    assert.deepEqual(starts,['a0','c0','b0','c1'])
    for(let i=0;i<8;i++){
      h.issue({action:'submit',kind:'chat',account:'chat'+i,text:'message',requestId:'chat'+i})
      h.host.pump()
      assert.equal(h.host.active.size,4)
      gates[i].resolve('done')
      await waitFor(()=>starts.length===i+5)
      assert.equal(h.host.active.size,4)
    }
    assert.deepEqual(starts.slice(4),['a1','c2','b1','c3','chat0','c4','a2','c5'])
  } finally {
    for (const gate of gates) gate.resolve('done')
  }
})

test('V2-02 运行级并发上限独立生效，已有就绪任务先于刚解除依赖的任务',async t=>{
  const calls=[],gate=Promise.withResolvers()
  const h=harness(t,task=>{calls.push(task.id);return gate.promise})
  h.issue({action:'configure',requestId:'limit',expectedPolicyVersion:1,settings:{maxParallel:1}})
  const plan={tasks:[
    {id:'late',account:'late',prompt:'late',dependsOn:['first']},
    {id:'first',account:'first',prompt:'first'},
    {id:'ready',account:'ready',prompt:'ready'}
  ]}
  const run=h.issue(start('one',plan))
  const second=h.issue(start('two',independent('other',1)))
  try {
    await waitFor(()=>calls.length>=2)
    assert.deepEqual(calls,['first','other0'])
    gate.resolve('done')
    await waitFor(()=>h.issue(read(run.id)).state==='completed')
    assert.equal(h.issue(read(second.id)).state,'completed')
    assert.deepEqual(calls,['first','other0','ready','late'])
  } finally {gate.resolve('done')}
})

test('V2-02 占用队列不挡其他任务，分开记录满槽等待和资格等待',async t=>{
  const calls=[],gate=Promise.withResolvers()
  const h=harness(t,task=>{calls.push(task.id);return gate.promise})
  const lease=h.issue({action:'account.acquire',account:'held'})
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  try {
    h.issue(start('fill',independent('fill')))
    await waitFor(()=>calls.length===4)
    const {id}=h.issue(start('wait',{tasks:[
      {id:'held',account:'held',prompt:'held'},{id:'free',account:'free',prompt:'free'}
    ]}))
    h.host.pump()
    now+=20
    gate.resolve('done')
    await waitFor(()=>calls.includes('free'))
    assert.equal(calls.includes('held'),false)
    now+=50
    h.issue({action:'account.release',...lease})
    await waitFor(()=>h.issue(read(id)).state==='completed')
    const events=h.issue({action:'events',runId:id}).filter(e=>e.type==='dispatch.created')
    assert.deepEqual(events.map(e=>e.taskId),['free','held'])
    assert.deepEqual(events.map(e=>e.timing),[
      {queueMs:20,eligibilityMs:0},
      {queueMs:20,eligibilityMs:50,lastSkip:'occupied'}
    ])
    assert.equal(h.db.get('SELECT count(*) n FROM claims').n,0)
  } finally {gate.resolve('done')}
})

test('V2-02 逆序失败链按批读边，阻断只写一次',async()=>{
  const {host,submit,read}=fixture(()=>{throw new Error('failed')})
  try {
    const plan=independent('chain',32)
    for(let i=1;i<32;i++)plan.tasks[i].dependsOn=['chain'+(i-1)]
    plan.tasks.reverse()
    const id=submit(plan)
    const db=host.db, all=db.all.bind(db)
    let batches=0,edges=0
    db.all=(sql,...args)=>{
      const rows=all(sql,...args)
      if(/FROM deps\b/i.test(sql)){batches++;edges+=rows.length}
      return rows
    }
    await waitFor(()=>db.get('SELECT state FROM runs WHERE run_id=?',id).state==='failed')
    db.all=all
    assert.deepEqual({batches,edges},{batches:1,edges:31})
    const events=read(id,'events').filter(e=>e.type==='task.blocked')
    assert.equal(events.length,31)
    events.forEach((e,i)=>assert.deepEqual([e.taskId,e.blockedBy],['chain'+(i+1),['chain'+i]]))
    assert.equal(read(id,'inspect').dispatches.length,1)
  } finally {host.close()}
})

test('V2-02 菱形须等待所有前置终结，阻断分支不影响独立交付',async()=>{
  const hold=Promise.withResolvers(),seen=[]
  const {host,submit,read}=fixture((task,inputs)=>{
    seen.push([task.id,inputs])
    if(task.id==='bad') throw new Error('bad')
    return task.id==='good'?hold.promise:'ok'
  })
  try {
    const plan=[['end',['left','right']],['left',['bad','good']],['right',['bad']],['only',['good']],['bad',[]],['good',[]]]
    const id=submit({tasks:plan.map(([id,dependsOn])=>({id,dependsOn,account:id,prompt:id}))})
    const state=()=>read(id,'inspect')
    await waitFor(()=>state().tasks[2].status==='blocked')
    assert.deepEqual(state().tasks.slice(0,2).map(t=>t.status),['pending','pending'])
    hold.resolve('pass')
    await waitFor(()=>state().state==='partial')
    assert.deepEqual(seen.map(([id])=>id),['bad','good','only'])
    assert.deepEqual(seen.at(-1)[1],{good:'pass'})
    const blocked=read(id,'events').filter(e=>e.type==='task.blocked')
    assert.deepEqual(blocked.map(e=>[e.taskId,e.blockedBy]),[
      ['right',['bad']],['left',['bad']],['end',['left','right']]
    ])
    assert.equal(read(id,'events').filter(e=>e.type==='run.finished').length,1)
  } finally {host.close();hold.resolve('pass')}
})

function snapshotReads(host,project,id,plan) {
  const db=host.db
  let reads=0
  const count=method=>function(...args){reads++;return method.apply(this,args)}
  const {get,all}=db
  db.get=count(get)
  db.all=count(all)
  try {
    const state=host.state(project,id,plan)
    return {state,reads}
  } finally {
    db.get=get
    db.all=all
  }
}

test('ACP 快照批读占用，账号数量不增加数据库读取次数且逐个复核授权',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-acp-reads-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
  const counts=[]
  for (const size of [0,4,32]) {
    const bindings=Array.from({length:size},(_,i)=>{
      const account='worker'+i,home=join(dir,account)
      mkdirSync(home,{recursive:true})
      return {home,account,revision:1,subject:'fixture-'+i}
    })
    const checked=[]
    const host=new RuntimeHost({live:true,acp:{bindings,verify(binding){checked.push(binding.account);return true}}})
    try {
      const project=registerProject(host.db,process.cwd())
      checked.length=0
      const {state,reads}=snapshotReads(host,project,null,{tasks:[]})
      const names=bindings.map(b=>b.account).sort()
      assert.deepEqual(state.acp.bindings.map(b=>b.account),names)
      assert.deepEqual(checked.sort(),names)
      counts.push(reads)
    } finally {host.close()}
  }
  t.diagnostic('ACP 绑定 0 / 4 / 32，快照读取 '+counts.join(' / '))
  assert.deepEqual(counts,[counts[0],counts[0],counts[0]])
})

test('V2-01 快照批读保持任务与派发顺序，读取次数不随任务数线性增长',async()=>{
  const counts=[]
  for (const size of [1,4,8,16,32]) {
    const {host,submit,read}=fixture(task=>'report-'+task.id)
    try {
      const plan={tasks:Array.from({length:size},(_,i)=>({id:'w'+i,account:'w'+i,prompt:'check'}))}
      const id=submit(plan)
      await waitFor(()=>read(id,'inspect').state==='completed')
      const project=host.db.get('SELECT project_id FROM runs WHERE run_id=?',id).project_id
      const {state,reads}=snapshotReads(host,project,id,plan)
      counts.push(reads)
      assert.deepEqual(state.session.tasks.map(x=>x.id),plan.tasks.map(x=>x.id))
      assert.equal(state.session.cluster.roles.length,size+1)
      for(const task of state.session.tasks) {
        assert.equal(task.output,'report-'+task.id)
        assert.equal(task.reportVersion,1)
        assert.deepEqual(task.messages,[])
        assert.deepEqual(task.costs,[])
        assert.equal(task.canSteer,false)
        const role=state.session.cluster.roles.find(r=>r.taskId===task.id)
        assert.equal(role.history[0].dispatchId,task.dispatchId)
        assert.equal(role.history[0].sessionId,task.sessionId)
      }
    } finally {host.close()}
  }
  assert.ok(counts[4]<=60 && counts[4]-counts[1]<=10,'五档读取次数 '+counts)
})

test('V2-01 长消息按派发和轮次排序，跨项目选择不暴露子会话',async t=>{
  const {host,submit,read}=fixture((task,inputs,options)=>{
    options.onMessage(task.id+'一'.repeat(4096))
    options.onMessage(task.id+'二')
    return task.id
  })
  t.after(()=>host.close())
  const project=registerProject(host.db,process.cwd())
  const other=registerProject(host.db,join(process.cwd(),'test'))
  assert.equal(host.state(project,null,graph).session,null)
  const id=submit(graph)
  const otherId=host.submit(other,start('other')).id
  await waitFor(()=>read(id,'inspect').state==='completed' && host.command(other,{action:'inspect',runId:otherId}).state==='completed')
  const session=host.state(project,id,graph).session
  for (const task of session.tasks) {
    assert.deepEqual(task.messages.map(m=>m.text),[task.id+'一'.repeat(4096),task.id+'二'])
    assert.ok(task.messages.every(m=>m.delivery==='commentary' && m.role==='assistant'))
  }
  assert.equal(session.finalId,'lead')
  assert.deepEqual(session.tasks.at(-1).inputs.map(i=>i.id),['a','b'])
  assert.notEqual(session.tasks[0].sessionId,host.state(other,otherId,graph).session.tasks[0].sessionId)
  assert.equal(host.state(other,id,graph).session,null)
  assert.equal(host.state(project,otherId,graph).session,null)
})

test('V2-01 账号和额度等待批读，窗口到期时即使 revision 未变也重算',async t=>{
  const reset=Math.floor(Date.now()/1000)+3600
  const host=new RuntimeHost({live:true,resolveAgent:()=>({
    manageAccount(){},execute(){throw new Error('不得派发')},
    readIdentity(account){return {loggedIn:true,userId:account,limits:{accountId:account,
      ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',planType:'team',
        primary:{usedPercent:98,windowDurationMins:300,resetsAt:reset}}}}}
  })})
  t.after(()=>host.close())
  const project=registerProject(host.db,process.cwd())
  const issue=cmd=>host.command(project,cmd)
  const counts=[]
  for (const n of [4,32]) {
    for(let i=counts.length?4:0;i<n;i++) {
      const lease=issue({action:'account.acquire',operation:'login',account:'a'+i})
      await issue({action:'account.release',...lease,success:true})
    }
    const accounts=issue({action:'accounts'})
    const plan={tasks:accounts.map(a=>({id:a.account,account:a.account,prompt:'check'}))}
    const bindings=accounts.map(({account,accountId,bindingVersion})=>({
      taskId:account,account,accountId,bindingVersion,budget:{primary:5}
    }))
    const {id}=issue({...start('quota'+n,plan),bindings})
    const {state,reads}=snapshotReads(host,project,id,plan)
    counts.push(reads)
    assert.equal(state.nextQuotaReset,reset*1000)
    assert.equal(state.session.waitingForQuota,true)
    assert.equal(state.managedAccounts.length,n)
    assert.ok(state.managedAccounts.every(a=>a.quota.buckets[0].windows[0].balance.available===2))
    if (n===32) {
      t.mock.method(Date,'now',()=>reset*1000)
      const expired=host.state(project,id,plan)
      assert.equal(expired.revision,state.revision)
      assert.equal(expired.nextQuotaReset,undefined)
      assert.ok(expired.managedAccounts.every(a=>a.quota.expired && !a.quota.buckets[0].windows[0].balance))
    }
  }
  assert.ok(counts[1]<=60 && counts[1]-counts[0]<=10,'额度视图读取次数 '+counts)
})

function harness(t, execute=task => task.id) {
  const dir = mkdtempSync(join(tmpdir(), 'nexcode-db-'))
  const options = { dir, resolveAgent: () => ({ manageAccount(){}, execute }) }
  let host = new RuntimeHost(options)
  const project = registerProject(host.db, process.cwd())
  t.after(() => { host.close(); rmSync(dir, { recursive:true, force:true }) })
  return {
    get host() { return host }, get db() { return host.db }, project, dir,
    issue: msg => host.command(project, msg),
    restart() { host.close(); host = new RuntimeHost(options) }
  }
}

test('V2-02 重启后按原截止时间核对待办，不给过期待答复再派发',async t=>{
  const calls=[]
  const h=harness(t,task=>{
    calls.push(task.id)
    if (task.coordinator) return JSON.stringify({action:'add',reason:'拆分',tasks:[
      {id:'ask',goal:'核查分支',acceptance:'给出依据',deliverable:'报告',scope:'read-only',dependsOn:[]}
    ]})
    h.issue({action:'account.acquire',account:'alpha'})
    return JSON.stringify({action:'ask',to:'coordinator',question:'检查哪一项？',progress:'已定位分支'})
  })
  const {id}=h.issue({action:'submit',requestId:'deadline',kind:'run',text:'review',dynamic:true})
  const run=()=>h.issue(read(id))
  await waitFor(()=>run().inbox?.[0]?.state==='coordinator' && !h.host.active.size)
  const deadline=run().inbox[0].deadline
  h.restart()
  assert.equal(run().state,'paused')
  t.mock.method(Date,'now',()=>deadline+10)
  h.issue(control(run(),'resume'))
  await waitFor(()=>run().inbox[0].state==='user')
  assert.match(run().inbox[0].reason,/超时/)
  assert.deepEqual(calls,['coord-0','ask'])
  assert.equal(run().dispatches.length,2)
  assert.equal(h.db.get('SELECT uncertain FROM claims WHERE kind=?','account').uncertain,1)
})

test('A4 事务已提交但回执丢失，重启后幂等返回，明确继续才派发', async t => {
  const calls = []
  const h = harness(t, (task,inputs) => { calls.push([task.id,inputs]); return task.id })
  const initial = h.issue(start())
  assert.throws(() => new Store(h.dir), /SCHEDULER_BUSY/)
  h.restart()
  assert.deepEqual(h.issue(start()),initial)
  assert.throws(() => h.issue({ ...start(), text:'changed' }),/REQUEST_CONFLICT/)
  const inspect = () => h.issue(read(initial.id))
  const pending = h.issue({ action:'recover', runId:initial.id })
  assert.equal(pending.state,'paused')
  assert.deepEqual(calls,[])
  const resume = control(pending,'resume')
  assert.deepEqual(h.issue(resume),h.issue(resume))
  await waitFor(() => inspect().state === 'completed')
  const done = inspect()
  assert.deepEqual(calls.at(-1),['lead',{a:'a',b:'b'}])
  assert.equal(done.tasks[2].inputs.length,2)
  h.restart()
  assert.deepEqual(inspect(),done)
  const log = h.issue({ action:'events',runId:initial.id })
  assert.deepEqual(h.issue({ action:'events',runId:initial.id,after:log.at(-2).sequence }),[log.at(-1)])
  assert.equal(log.filter(e => e.type === 'run.finished').length,1)
  assert.equal(calls.length,3)
})

test('启动后失联冻结原账号，独立分支可继续；旧结果不能覆盖新状态', async t => {
  const calls = []
  const h = harness(t, task => { calls.push(task.id); return task.id })
  const { id } = h.issue(start())
  const run = getRun(h.db,h.project,id)
  const orphan = h.db.write(() => claim(h.db,run,JSON.parse(run.plan_json).tasks[0]))
  h.db.write(() => prepare(h.db,orphan))
  const role = () => h.issue({action:'inspectCluster',runId:id}).roles.find(r=>r.taskId==='a')
  const original = role()
  assert.equal(original.state,'starting')
  h.restart()
  assert.equal(role().agentId,original.agentId)
  assert.equal(role().state,'uncertain')
  const inspect = () => h.issue(read(id))
  assert.equal(inspect().tasks[0].status,'uncertain')
  assert.throws(()=>h.issue({ action:'account.acquire',account:'alpha' }),/占用/)
  h.issue(control(inspect(),'resume'))
  await waitFor(() => inspect().tasks[1].status === 'completed')
  assert.deepEqual(calls,['b'])
  assert.throws(()=>settle(h.db,orphan,'fake'),/STALE_DISPATCH/)
  h.issue({ ...control(inspect(),'resolve'),taskId:'a',expectedStatus:'uncertain',dispatchId:orphan,evidence:'verified stopped externally' })
  assert.equal(inspect().state,'partial')
  assert.equal(inspect().tasks[2].status,'blocked')
})

test('暂停先于领取与晚于领取，取消先于结算，控制版本不能过期', async t => {
  const gate = Promise.withResolvers()
  const h = harness(t, () => gate.promise)
  const {id} = h.issue(start('single',{tasks:graph.tasks.slice(0,1)}))
  const inspect = () => h.issue(read(id))
  const pause = control(inspect(),'pause')
  h.issue(pause)
  assert.equal(inspect().state,'paused')
  assert.equal(inspect().tasks[0].dispatchId,undefined)
  h.issue(control(inspect(),'resume'))
  h.host.pump()
  const held = inspect().tasks[0].dispatchId
  assert.ok(held)
  assert.throws(() => h.issue({...pause,requestId:'old'}),/STALE_CONTROL/)
  h.issue(control(inspect(),'pause','p2'))
  await delay(15)
  assert.equal(inspect().tasks[0].phase,'claimed')
  h.issue(control(inspect(),'resume','r2'))
  await waitFor(() => inspect().tasks[0].phase === 'running')
  const cancel = control(inspect(),'cancel')
  const receipt = h.issue(cancel)
  gate.resolve('late')
  await waitFor(() => inspect().state === 'cancelled')
  assert.deepEqual(h.issue(cancel), receipt)
  assert.equal(inspect().tasks[0].dispatchId,held)
  assert.equal(inspect().tasks[0].output,undefined)
})

test('跨项目拒绝，配置使用版本检查，禁止未获授权的报告交付', async t => {
  const h = harness(t)
  const other = registerProject(h.db,h.dir)
  const cmd = { action:'configure',requestId:'settings1',expectedPolicyVersion:1,
    settings:{ maxParallel:2, repositories:[{id:'tools',path:h.dir}] } }
  assert.equal(h.issue(cmd).policyVersion,2)
  assert.throws(() => h.issue({...cmd,requestId:'settings2'}),/STALE_POLICY/)
  const {id} = h.issue(start())
  assert.equal(h.issue(read(id)).repositories.length,2)
  assert.throws(() => h.host.command(other,read(id)),/找不到/)
  h.issue({...cmd,requestId:'revoke',expectedPolicyVersion:2,settings:{allowCrossAccount:false}})
  await waitFor(() => h.issue(read(id)).state === 'partial')
  assert.equal(h.issue(read(id)).tasks[2].error,'输入 b：跨账号授权已撤销')
  assert.throws(() => h.issue(start('new')),/禁止跨账号/)
})

test('多客户端冷启动、模式隔离、断开再连与重复请求共享同一个 Host', async t => {
  isolate(t)
  const a = client(), b = client(), real = client({live:true})
  const [one,two] = await Promise.all([a({action:'hello'}),b({action:'hello'})])
  assert.equal(one.ownerId,two.ownerId)
  assert.notEqual((await real({action:'hello'})).ownerId,one.ownerId)
  const [r1,r2] = await Promise.all([a(start()),b(start())])
  assert.equal(r1.id,r2.id)
  await waitFor(async () => (await b(read(r1.id))).state === 'completed')
  assert.deepEqual(await real({action:'runs'}),[])
  const late = await client()(read(r1.id))
  assert.equal(late.tasks[2].inputs.length,2)
  const query={action:'state',plan:graph,id:r1.id}
  const state=await a(query)
  assert.equal(await b({...query,ownerId:state.instance,revision:state.revision}),null)
  const refreshed=await b({...query,ownerId:'prior-host',revision:state.revision})
  assert.deepEqual(refreshed,state)
  assert.equal((await b({action:'events',runId:r1.id})).filter(e=>e.type==='dispatch.created').length,3)
})

test('两份报告已入库但通知丢失，补读后汇总只执行一次', async t => {
  const called = []
  const h = harness(t,(task,inputs) => { called.push(task.id); return JSON.stringify(inputs) })
  const {id} = h.issue(start())
  const run = getRun(h.db,h.project,id)
  for (const task of JSON.parse(run.plan_json).tasks.slice(0,2)) {
    const dispatch = h.db.write(() => claim(h.db,run,task))
    h.db.write(() => prepare(h.db,dispatch))
    h.db.run("UPDATE dispatches SET phase='running' WHERE dispatch_id=?",dispatch)
    const result = settle(h.db,dispatch,task.id)
    assert.deepEqual(settle(h.db,dispatch,task.id),result)
    assert.throws(()=>settle(h.db,dispatch,'conflict'),/STALE_DISPATCH/)
  }
  h.restart()
  const saved=h.issue(read(id))
  assert.equal(saved.tasks[2].status,'ready')
  assert.deepEqual(called,[])
  h.issue(control(saved,'resume'))
  await waitFor(()=>h.issue(read(id)).state==='completed')
  assert.deepEqual(called,['lead'])
  const committed=h.issue(read(id))
  assert.deepEqual(JSON.parse(committed.tasks[2].output),{a:'a',b:'b'})
  assert.equal(h.db.get('SELECT count(*) n FROM reports').n,3)
  assert.throws(()=>h.issue(control(committed,'cancel')),/结束/)
})

test('旧尝试迟到、重试改派与人工核对账号操作',async t=>{
  const gate=Promise.withResolvers()
  let count=0
  const h=harness(t,task=>{
    if(task.id==='a' && count++===0) throw new Error('first')
    return task.id==='b'?gate.promise:task.id
  })
  const {id}=h.issue(start())
  const inspect=()=>h.issue(read(id))
  await waitFor(()=>inspect().tasks[0].status==='failed')
  const failed=inspect().tasks[0]
  const role=()=>h.issue({action:'inspectCluster',runId:id}).roles.find(r=>r.taskId==='a')
  const original=role()
  const cmd={...control(inspect(),'retry'), taskId:'a', expectedStatus:'failed', dispatchId:failed.dispatchId, evidence:'confirmed safe'}
  h.issue(cmd)
  await waitFor(()=>inspect().tasks[0].status==='completed')
  assert.notEqual(inspect().tasks[0].dispatchId,failed.dispatchId)
  assert.equal(role().roleId,original.roleId)
  assert.equal(role().history.length,2)
  assert.notEqual(role().history[0].agentId,role().history[1].agentId)
  assert.equal(role().history[0].dispatchId,failed.dispatchId)
  assert.equal(role().history[1].dispatchId,inspect().tasks[0].dispatchId)
  assert.throws(()=>settle(h.db,failed.dispatchId,'late'),/STALE_DISPATCH/)
  gate.resolve('b')
  await waitFor(()=>inspect().state==='completed')
  assert.equal(inspect().tasks[2].inputs[0].dispatchId,inspect().tasks[0].dispatchId)
  const {holder}=h.issue({action:'account.acquire',account:'alpha'})
  h.restart()
  assert.throws(()=>h.issue({action:'account.release',holder}),/失效/)
  h.issue({action:'resolve-claim',holder,requestId:'stop',evidence:'已确认外部停止'})
  assert.equal(h.issue({action:'claims'}).length,0)
})

test('轮次丢失回执后锁定账号，核对后不重放原输入',async t=>{
  const gate=Promise.withResolvers()
  const sent=[]
  const h=harness(t,task=>{sent.push(task.prompt);return sent.length===1?gate.promise:'ok'})
  const cmd={action:'submit',kind:'chat',text:'first-only',account:'alpha',requestId:'q1'}
  const first=h.issue(cmd)
  await waitFor(()=>sent.length===1)
  h.restart()
  assert.deepEqual(h.issue(cmd),first)
  assert.equal(h.issue({action:'claims'})[0].uncertain,1)
  gate.resolve('late')
  h.issue({action:'resolve-claim',requestId:'reconcile',holder:first.turnId,evidence:'verified stopped'})
  const next={...cmd,id:first.id,text:'next',requestId:'q2'}
  h.issue(next)
  await waitFor(()=>sent.length===2 && h.issue({action:'claims'}).length===0)
  assert.doesNotMatch(sent[1],/first-only/)
  const events=h.issue({action:'events',sessionId:first.sessionId})
  assert.equal(events.at(-1).kind,'turn.completed')
  assert.throws(()=>h.issue({...next,requestId:'old',expectedEventSequence:1}),/新进展/)
})

test('真实进程中断后两个桌面桥接进程同时核对，启动未知不能自动重发', async t => {
  isolate(t)
  const fixture = `
    import { RuntimeHost } from './dist/backend/src/host.js'
    import { registerProject } from './dist/backend/src/projects.js'
    import { getRun,claim,prepare } from './dist/backend/src/runs.js'
    import { join } from 'node:path'
    import { homedir } from 'node:os'
    const h=new RuntimeHost({ dir:join(homedir(),'.nexcode','demo') })
    const p=registerProject(h.db, process.cwd())
    const {id}=h.command(p,${JSON.stringify(start())})
    const row=getRun(h.db,p,id)
    const d=h.db.write(()=>claim(h.db,row,JSON.parse(row.plan_json).tasks[0]))
    h.db.write(()=>prepare(h.db,d))
    process.stdout.write(id,()=>process.exit(37))
  `
  const {status,stdout,stderr} = spawnSync(process.execPath,['--input-type=module','-e',fixture],{encoding:'utf8'})
  assert.equal(status,37,stderr)
  const reconnect = async () => {
    const child=promisify(execFile)(process.execPath,['support/fixture-desktop.mjs'])
    child.child.stdin.end()
    return JSON.parse((await child).stdout).state.session
  }
  const [a,b] = await Promise.all([reconnect(),reconnect()])
  assert.deepEqual(a,b)
  assert.equal(a.id,stdout)
  assert.equal(a.status,'paused')
  const attempts=a.cluster.roles.flatMap(r=>r.history)
  assert.equal(attempts.length,1)
  assert.equal(attempts[0].state,'uncertain')
  const events=await client()({action:'events',runId:stdout})
  assert.equal(events.filter(e=>e.type==='control.recoveryPause').length,1)
  assert.ok(!events.some(e=>e.type==='dispatch.running'))
})

test('客户端全部断开后主机继续调度，同一请求只产生一次派发',async t=>{
  isolate(t)
  const send=client()
  const lease=await send({action:'account.acquire',account:'alpha'})
  const id=(await send(start())).id
  await waitFor(async()=> (await send(read(id))).tasks[1].status==='completed')
  assert.equal((await send(read(id))).tasks[0].status,'ready')
  await send({action:'account.release',holder:lease.holder})
  await delay(200)
  const reconnected=client()
  const result=await reconnected(read(id))
  assert.equal(result.state,'completed')
  assert.equal(result.dispatches.length,3)
  const replay=await reconnected(start())
  assert.equal(replay.id,id)
  const backup=await reconnected({action:'backup'})
  assert.equal(inspectBackup(backup.file).runs[0].run_id,id)
})

test('主机拒绝未知限制，同一提交键下任务内容变化必须冲突', async t=>{
  const h=harness(t)
  assert.throws(()=>h.issue(start('bad',{tasks:[{...graph.tasks[0],access:'write'}]})),/未支持/)
  assert.equal(h.issue({action:'runs'}).length,0)
  const r=h.issue(start())
  assert.throws(()=>h.issue(start('click',{tasks:graph.tasks.slice(0,1)})),/REQUEST_CONFLICT/)
  const second=h.issue(start('another'))
  assert.notEqual(r.id,second.id)
  await waitFor(()=>h.issue(read(second.id)).state==='completed')
})

test('无新进展保留占用，旧执行仍活动与 PID 复用均不作为恢复依据',async t=>{
  const gate=Promise.withResolvers()
  const h=harness(t,()=>gate.promise)
  const {id}=h.issue(start('one',{tasks:[graph.tasks[0]]}))
  const inspect=()=>h.issue(read(id))
  await waitFor(()=>inspect().tasks[0].phase==='running')
  const dispatch=inspect().tasks[0].dispatchId
  h.db.run('UPDATE dispatches SET started_at=0 WHERE dispatch_id=?',dispatch)
  h.db.event(id,'test.previousProcess',{ pid:process.pid },dispatch)
  assert.match(inspect().tasks[0].diagnostic,/两分钟/)
  assert.throws(()=>h.issue({action:'account.acquire',account:'alpha'}),/占用/)
  h.restart()
  assert.equal(inspect().tasks[0].status,'uncertain')
  gate.resolve('late')
  await delay(20)
  assert.equal(inspect().tasks[0].output,undefined)
  assert.throws(()=>h.issue(control(inspect(),'resume')),/安全继续/)
  assert.equal(h.issue({action:'claims'})[0].uncertain,1)
})

test('提交失败回滚整次运行，结算异常不唤醒下游，核对启动意图',async t=>{
  const h=harness(t)
  h.db.db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'lost'); END")
  assert.throws(()=>h.issue(start()),/lost/)
  assert.equal(h.issue({action:'runs'}).length,0)
  h.db.db.exec('DROP TRIGGER fail_receipt')
  const {id}=h.issue(start())
  const row=getRun(h.db,h.project,id)
  const d=h.db.write(()=>claim(h.db,row,JSON.parse(row.plan_json).tasks[0]))
  h.db.write(()=>prepare(h.db,d))
  h.db.run("UPDATE dispatches SET phase='running' WHERE dispatch_id=?",d)
  h.db.db.exec("CREATE TRIGGER fail_event BEFORE INSERT ON events WHEN NEW.kind='task.completed' BEGIN SELECT RAISE(ABORT,'interrupted'); END")
  assert.throws(()=>settle(h.db,d,'lost report'),/interrupted/)
  assert.equal(h.db.get('SELECT count(*) n FROM reports').n,0)
  assert.equal(h.issue(read(id)).tasks[2].status,'pending')
  h.restart()
  assert.equal(h.issue(read(id)).tasks[0].status,'uncertain')
})

test('暂停前领取但未启动，重启后沿用原派发，不重复扣占用',async t=>{
  const h=harness(t)
  const {id}=h.issue(start('preserve',{tasks:[graph.tasks[0]]}))
  const inspect=()=>h.issue(read(id))
  h.host.pump()
  const original=inspect().tasks[0].dispatchId
  h.issue(control(inspect(),'pause'))
  h.restart()
  assert.equal(inspect().state,'paused')
  h.issue(control(inspect(),'resume'))
  await waitFor(()=>inspect().state==='completed')
  assert.equal(inspect().tasks[0].dispatchId,original)
  assert.equal(inspect().dispatches.length,1)
})
