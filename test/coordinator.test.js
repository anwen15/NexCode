import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from '../src/host.js'
import { registerProject } from '../src/projects.js'
import { getRun, settle } from '../src/runs.js'
import { decide, coordinationPlan } from '../src/coordinator.js'

const worker = (id,dependsOn=[])=>({id,scope:'read-only',goal:'检查 '+id,acceptance:'给出依据',deliverable:'文件位置',dependsOn})
const add = (...tasks)=>JSON.stringify({action:'add',reason:'需要核查',tasks})
const finish = (...evidence)=>JSON.stringify({action:'finish',answer:'已验收',evidence})
const start = {action:'submit',requestId:'run',kind:'run',dynamic:true,text:'检查异常处理'}

function setup(t,execute) {
  const host = new RuntimeHost({resolveAgent:()=>({manageAccount(){},execute})})
  const project = registerProject(host.db,process.cwd())
  t.after(()=>host.close())
  const send = m=>host.command(project,m)
  const {id} = send(start)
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
