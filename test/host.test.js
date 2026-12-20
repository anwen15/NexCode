import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { isolate } from '../support/isolated-host.js'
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
  assert.equal(h.issue(read(id)).tasks[2].error,'跨账号授权已撤销')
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
    const child=promisify(execFile)(process.execPath,['dist/backend/src/desktop.js'])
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
