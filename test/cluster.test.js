import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject, projectCommand } from '../dist/backend/src/projects.js'
import { settle } from '../dist/backend/src/runs.js'
import { isolate } from '../support/isolated-host.js'
import { client } from '../dist/backend/src/ipc.js'

const plan = { tasks:[
  {id:'a',account:'alpha',prompt:'private A'},
  {id:'b',account:'beta',prompt:'private B'},
  {id:'lead',account:'alpha',prompt:'private summary',dependsOn:['a','b']}
] }
const run = (requestId='start', tasks=plan.tasks) => ({action:'submit',requestId,kind:'run',text:'goal',plan:{tasks}})
const cluster = runId => ({action:'inspectCluster',runId})
const view = runId => ({action:'state',id:runId,plan})
const command = (host,projectId,runId,action,extra={}) => {
  const {state,controlSequence,planVersion} = host.command(projectId,{action:'inspect',runId})
  return host.command(projectId,{action,runId,requestId:action,expectedState:state,expectedControlSequence:controlSequence,planVersion,...extra})
}
function setup(t,execute) {
  const host = new RuntimeHost({resolveAgent:() => ({manageAccount(){},execute})})
  const project = registerProject(host.db,process.cwd())
  t.after(()=>host.close())
  return {host,project,db:host.db,send:msg=>host.command(project,msg)}
}
async function until(fn) {
  for(let n=0;n<250;n++){
    if(await fn()) return
    await delay(10)
  }
  assert.fail('等待状态转换超时')
}

test('人工介入限定到当前派发与会话，同一回执仅投一次，停止后拒绝新输入',async t=>{
  const done = Promise.withResolvers(), ack = Promise.withResolvers()
  const calls = []
  const { send } = setup(t, (task,inputs,{onReady,onMessage}) => {
    onReady(text => { calls.push([task.id,text]); return ack.promise })
    onMessage('进度 ' + task.id)
    return done.promise
  })
  const {id} = send(run())
  const state = () => send(view(id))
  await until(() => state().session.tasks[1].canSteer)
  const {instance,policyVersion,session} = state()
  const [a,b] = session.tasks
  const message = {action:'submit',kind:'steer',id,requestId:'human',instance,expectedPolicyVersion:policyVersion,
    taskId:b.id,dispatchId:b.dispatchId,sessionId:b.sessionId,text:'补充测试'}
  assert.throws(() => send({...message,sessionId:a.sessionId}),/派发/)
  assert.throws(() => send({...message,taskId:a.id}),/派发/)
  assert.throws(() => send({...message,expectedPolicyVersion:0}),/项目/)
  const receipt = send(message)
  assert.deepEqual(send(message),receipt)
  assert.throws(() => send({...message,text:'改写'}),/REQUEST_CONFLICT/)
  assert.throws(() => send({...message,requestId:'another'}),/尚未确认/)
  assert.equal(state().session.tasks[1].canSteer,false)
  ack.resolve()
  await until(() => state().session.tasks[1].messages.at(-1)?.delivery === 'steered')
  assert.deepEqual(calls,[['b','补充测试']])
  assert.equal(state().session.tasks[0].messages.length,1)
  assert.doesNotMatch(JSON.stringify(send(cluster(id))),/补充测试|进度/)
  done.resolve('完成')
  await until(() => !state().busy)
  assert.deepEqual(send(message),receipt)
  assert.throws(() => send({...message,requestId:'late'}),/已结束/)
  assert.equal(state().session.tasks[1].canSteer,false)
})

test('静态根、并行审查、汇总占位和最终来源均来自同一份集群记录',async t=>{
  const gate=Promise.withResolvers()
  const calls=[]
  const {send,db,project}=setup(t,task=>{calls.push(task.id);return gate.promise})
  const {id}=send(run())
  const tree=()=>send(cluster(id))
  assert.equal(tree().roles.length,4)
  assert.ok(tree().roles.every(role=>!role.agentId))
  await until(()=>tree().activeCount===2)
  assert.throws(()=>projectCommand(db,{action:'archive',projectId:project,expectedPolicyVersion:1,requestId:'too-early'}),/未结束/)
  const [root,a,b,lead]=tree().roles
  assert.equal(root.state,'static')
  assert.equal(root.agentId,null)
  assert.equal(a.state,'active')
  assert.notEqual(a.agentId,b.agentId)
  assert.equal(lead.state,'unassigned')
  assert.equal(lead.account,null)
  assert.equal(lead.history.length,0)
  assert.equal(db.get('SELECT count(*) n FROM agent_instances').n,2)
  assert.deepEqual(send(view(id)).session.cluster,tree())
  gate.resolve('private output')
  await until(()=>tree().roles[3].state==='stopped')
  const final = tree()
  assert.equal(final.activeCount,0)
  assert.deepEqual(calls,['a','b','lead'])
  assert.equal(final.roles[3].history.length,1)
  assert.equal(final.roles[3].history[0].reportVersion,1)
  assert.deepEqual(final.roles[3].history[0].inputs.map(i=>i.dispatchId),[a.dispatchId,b.dispatchId])
  assert.doesNotMatch(JSON.stringify(final),/private/)
  assert.equal(send({action:'events',runId:id,after:final.sequence}).length,0)
  assert.equal(send({action:'events',runId:id}).filter(e=>e.type==='agent.stopped').length,3)
  const chat = send({action:'submit',requestId:'chat',kind:'chat',account:'alpha',text:'hello'})
  await until(()=>!send(view(chat.id)).busy)
  assert.ok(!send(view(chat.id)).session.cluster)
  assert.throws(()=>send(cluster(chat.id)),/找不到/)
  assert.equal(db.get('SELECT count(*) n FROM agent_roles').n,4)
})

test('未启动撤销、重复释放与派发指向错误角色均不能泄漏占用',t=>{
  const {send,host,project,db}=setup(t,()=>assert.fail('不应执行'))
  const {id}=send(run())
  host.pump()
  const a=send(cluster(id)).roles[1]
  assert.equal(a.state,'bound')
  assert.throws(()=>db.run("UPDATE agent_instances SET role_id='worker:lead' WHERE dispatch_id=?",a.dispatchId))
  command(host,project,id,'cancel')
  const stopped=send(cluster(id)).roles[1]
  assert.equal(stopped.history[0].stopReason,'cancelled-before-start')
  assert.equal(stopped.agentId,null)
  assert.throws(()=>settle(db,a.dispatchId,'late'),/STALE_DISPATCH/)
  assert.equal(send({action:'claims'}).length,0)
})

test('在途取消先收尾，外部停止未核实则冻结，人工确认才释放',async t=>{
  const gate=Promise.withResolvers()
  const {send,host,project}=setup(t,()=>gate.promise)
  const {id}=send(run('one',plan.tasks.slice(0,1)))
  const worker=()=>send(cluster(id)).roles[1]
  await until(()=>worker().state==='active')
  const target=worker().dispatchId
  command(host,project,id,'cancel')
  assert.equal(worker().state,'draining')
  gate.reject(Object.assign(new Error('工具仍可能活动'),{code:'EXECUTION_UNCERTAIN'}))
  await until(()=>worker().state==='uncertain')
  assert.throws(()=>send({action:'account.acquire',account:'alpha'}),/占用/)
  command(host,project,id,'resolve',{taskId:'a',expectedStatus:'uncertain',dispatchId:target,evidence:'confirmed exit'})
  assert.equal(worker().history[0].stopReason,'operator-confirmed')
  assert.equal(send({action:'claims'}).length,0)
})

test('真实派发前拒绝未注册执行器和未满足的显式能力，预检无副作用', t=>{
  const host = new RuntimeHost()
  t.after(()=>host.close())
  const project=registerProject(host.db,process.cwd())
  for(const field of [{agent:'claude'},{requires:['write']},{requires:['restore-thread']}]) {
    assert.throws(()=>host.command(project,run('invalid',[plan.tasks[0],{...plan.tasks[1],...field}])),/未接入|未支持/)
  }
  assert.deepEqual(host.command(project,{action:'runs'}),[])
  assert.deepEqual(host.command(project,{action:'claims'}),[])
  assert.ok(host.command(project,run('ok',[{...plan.tasks[0],requires:['text-report','read-only']}])).id)
})

test('同名项目隔离、归档只读、重定位后旧窗口不得读取新目录或复用原绑定',async t=>{
  const home=isolate(t)
  const a=join(home,'a','shop'), b=join(home,'b','shop'), moved=join(home,'moved')
  for(const root of [a,b]) mkdirSync(root,{recursive:true})
  const admin=client()
  const preview=await admin({action:'preview',path:a})
  assert.deepEqual(await admin({action:'projects'}),[])
  const first=await admin({action:'import',path:a,directoryId:preview.directoryId})
  const other=await admin({action:'import',path:b})
  assert.equal(first.name,other.name)
  assert.notEqual(first.projectId,other.projectId)
  const A=client({root:a}),B=client({root:b})
  const {id}=await A(run())
  await until(async()=> (await A(cluster(id))).roles[3].state==='stopped')
  const current=await A(cluster(id))
  await assert.rejects(B(cluster(id)),/找不到/)
  await assert.rejects(B({action:'events',runId:id}),/找不到/)
  assert.deepEqual(await B({action:'history'}),[])
  const mutate=(action,expectedPolicyVersion,path)=>admin({action,projectId:first.projectId,
    expectedPolicyVersion,requestId:action+expectedPolicyVersion,path})
  await mutate('archive',1)
  assert.equal((await A(view(id))).archived,true)
  await assert.rejects(A(run('denied')),/归档/)
  await assert.rejects(mutate('restore',1),/STALE_POLICY/)
  await mutate('restore',2)
  await assert.rejects(mutate('relocate',3,b),/已绑定/)
  renameSync(a,moved)
  mkdirSync(a)
  await assert.rejects(A(view(id)),/PROJECT_CHANGED/)
  await mutate('relocate',3,moved)
  const newRoot=client({root:moved})
  assert.deepEqual(await newRoot(cluster(id)),current)
  assert.equal((await newRoot({action:'history'}))[0].id,id)
  await assert.rejects(A({...view(id),projectId:first.projectId}),/PROJECT_CHANGED/)
  assert.deepEqual(await A({action:'history'}),[])
  assert.equal((await newRoot({action:'inspect',runId:id})).repositories[0].checkout_path,first.root)
  const window=spawnSync(process.execPath,[resolve('support/fixture-desktop.mjs')],{cwd:moved,encoding:'utf8',input:''})
  assert.equal(window.status,0,window.stderr)
  assert.deepEqual(JSON.parse(window.stdout).state.session.cluster,current)
})

test('V2-05 协调者跨轮重绑原任期，B 兼任上一跳目标和下一跳来源',async t=>{
  const stop=Promise.withResolvers(),views=[]
  const {db,send}=setup(t,async(task,inputs,{handoff,memory})=>{
    await delay(2)
    memory.open('thread-'+views.length,'turn')
    if (!task.coordinator) return 'report'
    if (handoff.claim) handoff.confirm(handoff.claim().ack)
    const current=db.get("SELECT * FROM role_authority WHERE role_id='coordinator'")
    views.push(current)
    if (task.round===0 && current.epoch<=2) {
      await handoff.save({mode:'request',completed:'done',pending:'verify',nextAction:'continue'})
      if (current.epoch===2) await stop.promise
      return 'late'
    }
    if (task.round===0) return JSON.stringify({action:'add',reason:'check',tasks:[
      {id:'work',scope:'read-only',goal:'read',acceptance:'paths',deliverable:'report',dependsOn:[]}]})
    return JSON.stringify({action:'finish',answer:'done',evidence:['work']})
  })
  const {id}=send({action:'submit',kind:'run',requestId:'chain',dynamic:true,text:'test',handoff:{}})
  try {
    await until(()=>views.length===2 && db.get("SELECT 1 FROM handoffs WHERE state='draining' AND epoch=3"))
    const b=views[1].holder_dispatch
    const rows=db.all('SELECT * FROM handoffs WHERE source=? OR target=? ORDER BY epoch',b,b)
    assert.deepEqual(rows.map(r=>r.state),['confirmed','draining'])
    assert.throws(()=>db.run("UPDATE handoffs SET state='uncertain' WHERE id=?",rows[0].id),/immutable/)
    assert.throws(()=>db.run(`INSERT INTO handoffs(id,run_id,task_id,role,original,source_identity,source_scope,cause,state,epoch,plan_version,created_at)
      VALUES('extra',?,'coord-0','coordinator','a','x','y','exhausted','waiting',4,1,0)`,id),/UNIQUE/)
    stop.resolve()
    await until(()=>send({action:'inspect',runId:id}).state==='completed')
    assert.deepEqual(views.map(v=>v.epoch),[1,2,3,3])
    assert.equal(new Set(views.map(v=>v.holder_dispatch)).size,4)
    assert.ok(views[3].revision>views[2].revision)
    const roles=send(cluster(id)).roles
    assert.deepEqual(roles.find(r=>r.taskId==='coord-0').history.map(h=>h.epoch),[1,2,3])
    assert.equal(roles.find(r=>r.taskId==='coord-1').history[0].authorityRole,'coordinator')
    assert.equal(roles.find(r=>r.taskId==='work').history.length,1)
    assert.equal(db.get('SELECT count(*) n FROM role_authority WHERE holder_dispatch IS NOT NULL').n,0)
  } finally {stop.resolve()}
})
