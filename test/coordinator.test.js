import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { getRun, settle } from '../dist/backend/src/runs.js'
import { decide, coordinationPlan } from '../dist/backend/src/coordinator.js'

const worker = (id,dependsOn=[])=>({id,scope:'read-only',goal:'检查 '+id,acceptance:'给出依据',deliverable:'文件位置',dependsOn})
const add = (...tasks)=>JSON.stringify({action:'add',reason:'需要核查',tasks})
const finish = (...evidence)=>JSON.stringify({action:'finish',answer:'已验收',evidence})
const start = {action:'submit',requestId:'run',kind:'run',dynamic:true,text:'检查异常处理'}

function setup(t,execute,options={}) {
  const host = new RuntimeHost({resolveAgent:()=>({manageAccount(){},execute})})
  const project = registerProject(host.db,process.cwd())
  t.after(()=>host.close())
  const send = m=>host.command(project,m)
  const {id} = send({...start,...options})
  const inspect = ()=>send({action:'inspect',runId:id})
  const wait = async check=>{
    for (let i=0;i<300;i++) {
      const r = inspect()
      if (check(r)) return r
      await delay(10)
    }
    assert.fail(JSON.stringify(inspect().tasks.map(t=>[t.id,t.status,t.error])))
  }
  return {host,project,send,id,inspect,wait,db:host.db}
}

const ask=to=>JSON.stringify({action:'ask',to,question:'是否包含取消分支？',progress:'已核对主流程'})
const reply=JSON.stringify({action:'reply',answer:'覆盖取消路径'})
function response(x,r,item,choice,text) {
  return {action:'inbox.respond',runId:x.id,itemId:item.id,revision:item.revision,choice,text,instance:x.db.ownerId,
    requestId:choice+'-'+item.id,planVersion:r.planVersion,expectedState:r.state,expectedControlSequence:r.controlSequence}
}

test('5D 释放等待账号，其他分支继续，答复只交给发问任务，问题重放不重复派发',async t=>{
  const hold=Promise.withResolvers()
  const calls=[]
  const x=setup(t,(task,inputs)=>{
    calls.push({task,inputs})
    if (task.replyTo) return hold.promise
    if (task.coordinator) return task.round ? finish('a','b') : add(worker('a'),worker('b'))
    return task.id==='a' && !task.resumed ? ask('coordinator') : '报告'+task.id
  })
  const waiting=await x.wait(r=>r.inbox?.length && r.tasks.find(t=>t.id==='b')?.status==='completed')
  const a=waiting.tasks.find(t=>t.id==='a')
  assert.equal(a.status,'waiting')
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,1)
  assert.equal(settle(x.db,a.dispatchId,ask('coordinator')).itemId,waiting.inbox[0].id)
  assert.throws(()=>settle(x.db,a.dispatchId,ask('user')),/STALE_DISPATCH/)
  hold.resolve(reply)
  const r=await x.wait(r=>r.state==='completed')
  const responder=r.tasks.find(t=>t.replyTo)
  assert.equal(settle(x.db,responder.dispatchId,reply).itemId,r.inbox[0].id)
  assert.equal(r.inbox[0].state,'answered')
  assert.equal(r.inbox[0].by,'coordinator')
  assert.match(calls.find(c=>c.task.resumed).task.prompt,/覆盖取消路径/)
  assert.doesNotMatch(calls.find(c=>c.task.id==='b').task.prompt,/已核对主流程/)
  assert.deepEqual(calls.at(-1).inputs,{'coord-0':'需要核查',a:'报告a',b:'报告b'})
  assert.equal(x.host.state(x.project,x.id,{tasks:[]}).session.finalId,'coord-1')
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,4)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
})

test('5E 用户接管后拒绝旧答复，人工重投只恢复一次',async t=>{
  const hold=Promise.withResolvers()
  const resumed=[]
  const x=setup(t,task=>{
    if (task.replyTo) return hold.promise
    if (task.coordinator) return task.round ? finish('a') : add(worker('a'))
    if (!task.resumed) return ask('coordinator')
    resumed.push(task)
    return '完成'
  })
  const first=await x.wait(r=>r.tasks.some(t=>t.replyTo && t.status==='running'))
  const item=first.inbox[0]
  assert.throws(()=>x.send(response(x,first,item,'answer','抢答')),/决策权/)
  x.send(response(x,first,item,'takeover'))
  const current=x.inspect()
  const cmd=response(x,current,current.inbox[0],'answer','只核对主流程')
  assert.throws(()=>x.send({...cmd,revision:1}),/更新/)
  assert.deepEqual(x.send(cmd),x.send(cmd))
  assert.throws(()=>x.send({...cmd,text:'其他答案'}),/REQUEST_CONFLICT/)
  hold.resolve(reply)
  const r=await x.wait(r=>r.state==='completed')
  assert.equal(r.inbox[0].by,'user')
  assert.equal(resumed.length,1)
  assert.match(resumed[0].prompt,/只核对主流程/)
  assert.doesNotMatch(resumed[0].prompt,/覆盖取消路径/)
})

test('5G 双向提问仅将闭环一侧转人工，独立分支完成，答疑仅收到获准报告',async t=>{
  const calls=[]
  const x=setup(t,(task,inputs)=>{
    calls.push({task,inputs})
    if (task.replyTo) return reply
    if (task.coordinator) return task.round ? finish('a','b','c') : add(worker('a'),worker('b'),worker('c'))
    return task.resumed || task.id==='c' ? task.id+' 完成' : ask(task.id==='a'?'b':'a')
  })
  const r=await x.wait(r=>r.inbox?.length===2 && r.tasks.find(t=>t.id==='c').status==='completed')
  const pending=r.inbox.find(m=>m.state==='user')
  assert.match(pending.reason,/循环等待/)
  assert.equal(r.inbox.filter(m=>m.state==='user').length,1)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  x.send(response(x,r,pending,'answer','先完成当前检查'))
  const final=await x.wait(r=>r.state==='completed')
  assert.equal(final.inbox[0].by,'b')
  assert.deepEqual(calls.find(c=>c.task.replyTo).inputs,{b:'b 完成'})
  assert.equal(x.host.state(x.project,x.id,{tasks:[]}).session.finalId,'coord-1')
})

test('5I 交还后必须由新答疑任务决定，原答复即使迟到也无效',async t=>{
  const old=Promise.withResolvers()
  let count=0
  const x=setup(t,task=>{
    if (task.replyTo) return ++count===1 ? old.promise : reply
    if (task.coordinator) return task.round ? finish('a') : add(worker('a'))
    return task.resumed ? '已完成' : ask('coordinator')
  })
  // A claimed task already has status=running. Wait until the old executor owns the deferred reply.
  const r=await x.wait(r=>count===1 && r.tasks.some(t=>t.replyTo && t.phase==='running'))
  x.send(response(x,r,r.inbox[0],'takeover'))
  const taken=x.inspect()
  assert.equal(taken.inbox[0].canReturn,true)
  x.send(response(x,taken,taken.inbox[0],'return'))
  old.resolve(JSON.stringify({action:'reply',answer:'旧答复'}))
  const final=await x.wait(r=>r.state==='completed')
  assert.equal(final.inbox[0].answer,'覆盖取消路径')
  assert.equal(count,2)
})

test('V2-02 满槽且有对话排队时仍按截止时间转人工，迟到答复不能恢复',async t=>{
  const hold=Promise.withResolvers()
  const x=setup(t,task=>task.replyTo || task.id.startsWith('busy') ? hold.promise :
    task.coordinator ? add(worker('a')) : ask('coordinator'))
  try {
    const r=await x.wait(r=>r.tasks.some(t=>t.replyTo && t.phase==='running'))
    const busy=x.send({action:'submit',kind:'run',text:'busy',requestId:'busy',
      plan:{tasks:[0,1,2].map(i=>({id:'busy'+i,account:'busy'+i,prompt:'hold'}))}})
    await x.wait(()=>x.send({action:'inspect',runId:busy.id}).tasks.every(t=>t.phase==='running'))
    x.send({action:'submit',kind:'chat',account:'chat',text:'queued',requestId:'chat'})
    t.mock.method(Date,'now',()=>r.inbox[0].deadline)
    x.host.pump()
    x.host.pump()
    assert.equal(x.inspect().inbox[0].state,'user')
    assert.equal(x.host.active.size,4)
    assert.equal(x.db.get("SELECT count(*) n FROM turns WHERE state='queued'").n,1)
    assert.equal(x.db.get("SELECT count(*) n FROM events WHERE kind='inbox.escalated'").n,1)
    hold.resolve(reply)
    const late=await x.wait(r=>r.tasks.some(t=>t.replyTo && t.status==='completed'))
    assert.equal(late.inbox[0].state,'user')
    assert.equal(late.tasks.find(t=>t.id==='a').status,'waiting')
  } finally {hold.resolve(reply)}
})

test('5E 超时和取消优先，答复不会自行恢复已取消的任务',async t=>{
  const hold=Promise.withResolvers()
  const x=setup(t,task=>task.replyTo ? hold.promise : task.coordinator ? add(worker('a')) : ask('coordinator'))
  const r=await x.wait(r=>r.tasks.some(t=>t.replyTo && t.status==='running'))
  const real=Date.now
  t.mock.method(Date,'now',()=>Math.max(real(),r.inbox[0].deadline))
  hold.resolve(reply)
  const manual=await x.wait(r=>r.inbox?.[0]?.state==='user')
  assert.match(manual.inbox[0].reason,/超时/)
  const late=response(x,manual,manual.inbox[0],'answer','迟到')
  x.send({action:'cancel',requestId:'cancel',runId:x.id,expectedState:manual.state,
    expectedControlSequence:manual.controlSequence,planVersion:manual.planVersion})
  assert.throws(()=>x.send(late),/STALE_CONTROL|结束/)
  assert.equal(x.inspect().state,'cancelled')
  assert.equal(x.inspect().inbox[0].state,'cancelled')
})

for(const choice of ['approve','reject']) test('5F 追加审批不会提前派发，旧版本不能覆盖决定 '+choice,async t=>{
  const x=setup(t,task=>{
    if (!task.coordinator) return '证据'
    if (!task.round) return add({...worker('a'),review:'independent'},{...worker('b'),review:'independent'})
    if (task.round===1) return add({...worker('c',['a','b']),review:'resolve'})
    return JSON.stringify({action:'finish',evidence:['c'],answer:'以核验为准',memory:{topic:'约定',body:'明确复核范围'}})
  },{review:true})
  const r=await x.wait(r=>r.tasks.some(t=>t.status==='approval'))
  const item=r.inbox[0]
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  assert.equal(r.tasks.find(t=>t.id==='c').dispatchId,undefined)
  const cmd=response(x,r,item,choice)
  assert.throws(()=>x.send({...cmd,planVersion:r.planVersion-1}),/STALE_CONTROL/)
  assert.deepEqual(x.send(cmd),x.send(cmd))
  const end=await x.wait(r=>['completed','partial'].includes(r.state))
  assert.equal(end.state,choice==='approve'?'completed':'partial')
  assert.equal(!!end.tasks.find(t=>t.id==='c').dispatchId,choice==='approve')
  if (choice==='approve') assert.equal(end.candidate.topic,'约定')
  assert.equal(x.db.get('SELECT count(*) n FROM project_memory').n,0)
})

test('5F 拒绝超预算追加与伪造缓冲，独立复核互盲、冲突核查须引用双方',()=>{
  const [lead,template]=coordinationPlan('goal',null,false)
  const plan={tasks:[{...lead,coordinator:true,round:0}],dynamic:{worker:{...template,budget:{primary:3}},decisions:[]}}
  const apply=(...tasks)=>decide(plan,'goal',add(...tasks))
  assert.throws(()=>apply({...worker('a'),estimate:{primary:4}}),/预算/)
  assert.throws(()=>apply({...worker('a'),estimate:{primary:1,buffer:0}}),/预算/)
  assert.throws(()=>apply({...worker('a'),estimate:{secondary:1}}),/预算/)
  assert.throws(()=>apply({...worker('a'),review:'independent'}),/两个/)
  assert.throws(()=>apply({...worker('a',['b']),review:'independent'},worker('b')),/独立复核/)
  assert.throws(()=>apply({...worker('c',['a','b']),review:'resolve'}),/两份/)
  assert.equal(plan.tasks.length,1)
})

test('5E 转人工后保留已确认的用户修正，不把修正交给答疑者',async t=>{
  const hold=Promise.withResolvers()
  const calls=[]
  const x=setup(t,(task,inputs,{onReady})=>{
    calls.push(task)
    if (task.replyTo) return JSON.stringify({action:'escalate',reason:'需要确认范围'})
    if (task.coordinator) return task.round ? finish('a') : add(worker('a'))
    if (task.resumed) return '完成'
    onReady(async()=>{})
    return hold.promise
  })
  const run=await x.wait(r=>r.tasks.some(t=>t.id==='a' && t.status==='running'))
  const a=x.host.state(x.project,x.id,{tasks:[]}).session.tasks.find(t=>t.id==='a')
  async function steer(text,correction) {
    const {turnId}=x.send({action:'submit',kind:'steer',id:x.id,taskId:'a',requestId:text,text,correction,
      instance:x.db.ownerId,expectedPolicyVersion:1,dispatchId:a.dispatchId,sessionId:a.sessionId})
    await x.wait(()=>x.db.get("SELECT 1 FROM turns WHERE state='steered' AND turn_id=?",turnId))
  }
  await steer('旧指令')
  await steer('特定修正',{visibility:'local',supersedes:1})
  await steer('暂行约束')
  await steer('撤回消息',{visibility:'withdrawn',supersedes:3})
  await steer('继续检查')
  hold.resolve(ask('coordinator'))
  const manual=await x.wait(r=>r.inbox?.[0]?.state==='user')
  assert.equal(manual.planVersion,run.planVersion)
  assert.doesNotMatch(calls.find(c=>c.replyTo).prompt,/特定修正/)
  const answer=response(x,manual,manual.inbox[0],'answer','继续')
  assert.deepEqual(x.send(answer),x.send(answer))
  await x.wait(r=>r.state==='completed')
  assert.equal(calls.filter(c=>c.resumed).length,1)
  const prompt=calls.find(c=>c.resumed).prompt
  assert.match(prompt,/特定修正.*继续检查/)
  assert.doesNotMatch(prompt,/旧指令|暂行约束|撤回消息/)
  assert.equal(x.db.get("SELECT count(*) n FROM turns WHERE state='steered'").n,5)
})

test('总 Agent 逐批拆解、验收、追加核查和交付，报告按直接依赖传递，重复回包不重派',async t=>{
  const calls = []
  const first = add(worker('verify',['read']),worker('read'))
  const replies = {'coord-0':first,'coord-1':add(worker('more',['verify'])),'coord-2':finish('verify','more')}
  const x = setup(t,(task,inputs)=>{
    calls.push({task,inputs})
    return replies[task.id] ?? task.id+'-report'
  })
  assert.equal(x.send(start).id,x.id)
  const r = await x.wait(r=>r.state==='completed')
  assert.equal(r.planVersion,3)
  assert.deepEqual(calls.map(c=>c.task.id),['coord-0','read','verify','coord-1','more','coord-2'])
  assert.deepEqual(calls[2].inputs,{read:'read-report'})
  assert.deepEqual(calls[4].inputs,{verify:'verify-report'})
  assert.deepEqual(calls[5].inputs,{'coord-1':'需要核查',verify:'verify-report',read:'read-report',more:'more-report'})
  assert.equal(r.tasks.at(-1).output,'已验收')
  assert.deepEqual(r.tasks.at(-1).evidence,['verify','more'])
  assert.ok(calls.every(c=>c.task.prompt.includes(start.text)))
  const session=x.host.state(x.project,x.id,{tasks:[]}).session
  assert.equal(session.finalId,'coord-2')
  assert.equal(session.account,'alpha')
  assert.equal(session.cluster.roles.filter(role=>role.kind==='worker').length,3)
  const dispatch=r.tasks[0].dispatchId
  assert.equal(settle(x.db,dispatch,first).reportVersion,1)
  assert.throws(()=>settle(x.db,dispatch,add(worker('again'))),/STALE_DISPATCH/)
  assert.equal(x.inspect().tasks.length,6)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  assert.deepEqual(x.send({action:'events',runId:x.id}).filter(e=>e.type.startsWith('coordinator.')).map(e=>e.type),
    ['coordinator.planned','coordinator.extended','coordinator.finished'])
})

test('决策非法时整批拒绝，未创建任务、报告或追问会话',async t=>{
  const x = setup(t,()=>add(worker('a'),{...worker('b'),account:'admin'}))
  const r = await x.wait(r=>r.state==='failed')
  assert.equal(r.tasks.length,1)
  assert.match(r.tasks[0].error,/未授权/)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
  assert.equal(x.db.get("SELECT count(*) n FROM sessions WHERE kind='direct'").n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
})

test('拒绝写入、无证据交付、虚假引用、保留名、循环、重复目标、超出任务和轮次上限',()=>{
  const [lead,template]=coordinationPlan('goal',null,false)
  const plan={tasks:[{...lead,coordinator:true,round:0}],dynamic:{worker:template,decisions:[]}}
  const apply=output=>decide(plan,'goal',output)
  for (const output of ['not json',finish('a'),add(),add({...worker('a'),scope:'write'}),
    add(worker('coord-1')),add(worker('a',['coord-0'])),add(worker('a',['b']),worker('b',['a'])),
    add(worker('a'),{...worker('b'),goal:'检查 A。'}),add(...Array.from({length:9},(_,i)=>worker('t'+i)))]) {
    assert.throws(()=>apply(output))
  }
  for(const id of ['a','b','c']) {
    plan.tasks.push(...apply(add(worker(id))).additions)
    plan.dynamic.decisions.push({added:[id]})
  }
  assert.throws(()=>apply(add(worker('d'))),/最多/)
  assert.throws(()=>apply(finish('nonexistent')),/引用/)
  assert.throws(()=>apply(finish('a')),/本批/)
  assert.equal(apply(finish('c')).action,'finish')
})

test('过长报告保留原文，不截断或向总 Agent 发送超限的输入',async t=>{
  const calls=[]
  const x=setup(t,task=>{
    calls.push(task.id)
    return task.coordinator ? add(worker('a')) : 'x'.repeat(64000)
  })
  const r=await x.wait(r=>r.state==='partial')
  assert.deepEqual(calls,['coord-0','a'])
  assert.equal(r.tasks[1].output.length,64000)
  assert.match(r.tasks[2].error,/64000/)
})

test('运行取消后丢弃迟到的总 Agent 决策',async t=>{
  let resolve
  const x = setup(t,()=>new Promise(done=>{resolve=done}))
  const r=await x.wait(()=>resolve)
  x.send({action:'cancel',requestId:'cancel',runId:x.id,expectedState:r.state,
    expectedControlSequence:r.controlSequence,planVersion:r.planVersion})
  resolve(add(worker('a')))
  const end=await x.wait(r=>r.state==='cancelled')
  assert.equal(end.tasks.length,1)
  assert.equal(JSON.parse(getRun(x.db,x.project,x.id).plan_json).dynamic.decisions.length,0)
})

test('策略变更使正在执行的决策失效',async t=>{
  let resolve
  const x = setup(t,()=>new Promise(done=>{resolve=done}))
  await x.wait(()=>resolve)
  x.send({action:'configure',requestId:'policy',expectedPolicyVersion:1,settings:{allowCrossAccount:false}})
  resolve(add(worker('a')))
  const end=await x.wait(r=>r.state==='failed')
  assert.equal(end.tasks.length,1)
  assert.match(end.tasks[0].error,/策略/)
})
