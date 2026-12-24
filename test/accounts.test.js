import { toV14 } from '../support/legacy-store.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtempSync, rmSync, symlinkSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { claim } from '../dist/backend/src/runs.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { isolate } from '../support/isolated-host.js'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'nexcode-accounts-'))
  const calls = []
  const users = new Map([['alpha','primary-private-id'],['beta','secondary-private-id']])
  const adapter = {
    manageAccount() {},
    readIdentity(account) { return { loggedIn:users.has(account), userId:users.get(account) } },
    execute(task) { calls.push(task.account); return 'report' }
  }
  const open = () => new RuntimeHost({dir,live:true,resolveAgent:()=>adapter})
  let host = open()
  const project = registerProject(host.db,process.cwd())
  t.after(()=>{host.close();rmSync(dir,{recursive:true,force:true})})
  const send = msg => host.command(project,msg)
  const acquire = (account,operation) => send({action:'account.acquire',account,operation})
  const manage = (account,operation) => send({action:'account.release',...acquire(account,operation),success:true})
  const accounts = () => send({action:'accounts'})
  const run = (requestId,...names) => send({action:'submit',kind:'run',requestId,text:'review',
    plan:{tasks:names.map((account,i)=>({id:'t'+i,account,prompt:'test'}))}}).id
  const chat = (account,requestId,id) => send({action:'submit',kind:'chat',account,requestId,id,text:'hello'})
  const inspect = runId => send({action:'inspect',runId})
  return { send,accounts,acquire,manage,run,inspect,chat,calls,users,adapter,pump:()=>host.pump(),
    restart(){host.close();host=open()},
    get db(){return host.db} }
}

function switchRequest(h,id,account,requestId) {
  const view=h.send({action:'state',id,plan:{tasks:[{id:'check',account:'alpha',prompt:'demo'}]}})
  const {accountId,bindingVersion}=h.accounts().find(a=>a.account===account)
  return {action:'submit',kind:'chat',id,account,requestId,text:'continue '+requestId,
    expectedPolicyVersion:view.policyVersion,expectedEventSequence:view.session.eventSequence,
    bindings:[{account,accountId,bindingVersion}],shareHistory:true}
}

test('主会话从额度受限账号切到未入池账号，保留问答、逐轮归属及回执',async t=>{
  const h=setup(t)
  const calls=[]
  h.adapter.execute=task=>{calls.push(task);return 'answer '+task.account}
  await h.manage('alpha','login')
  await h.manage('beta','login')
  const {id}=h.chat('alpha','start')
  const session=()=>h.send({action:'state',id,plan:{tasks:[{id:'check',account:'alpha',prompt:'demo'}]}}).session
  await until(()=>session().turnStatus==='completed')
  const identity=h.adapter.readIdentity
  h.adapter.readIdentity=name=>({...identity(name),limits:rateResponse(name!=='alpha')})
  await refresh(h)
  assert.equal(h.accounts()[0].quota.blocked,true)
  const cmd=switchRequest(h,id,'beta','second')
  assert.throws(()=>h.send({...cmd,shareHistory:false}),/共享会话历史/)
  assert.throws(()=>h.send({...cmd,bindings:undefined}),/重新选择账号/)
  assert.throws(()=>h.send({...cmd,expectedEventSequence:0}),/新进展/)
  assert.throws(()=>h.send({...cmd,bindings:[{...cmd.bindings[0],bindingVersion:22}]}),/账号已变化/)
  assert.equal(session().account,'alpha')
  const accepted=h.send(cmd)
  assert.equal(accepted.id,id)
  assert.deepEqual(h.send(cmd),accepted)
  assert.throws(()=>h.send(switchRequest(h,id,'alpha','race')),/轮次未结束/)
  await until(()=>session().turnStatus==='completed')
  assert.match(calls[1].prompt,/answer alpha/)
  assert.equal(calls[1].account,'beta')
  h.restart()
  assert.equal(session().account,'beta')
  assert.deepEqual(session().messages.filter(m=>m.role==='assistant').map(m=>m.account),['alpha','beta'])
  assert.throws(()=>h.send(switchRequest(h,id,'alpha','blocked')),/所选账号不可用/)
  h.adapter.readIdentity=name=>({...identity(name),limits:rateResponse(true)})
  await refresh(h)
  h.send(switchRequest(h,id,'alpha','third'))
  await until(()=>session().turnStatus==='completed')
  h.send({...switchRequest(h,id,'beta','fourth'),shareHistory:false})
  await until(()=>session().turnStatus==='completed')
  assert.deepEqual(calls.map(c=>c.account),['alpha','beta','alpha','beta'])
  h.send({action:'configure',requestId:'revoke',expectedPolicyVersion:1,settings:{allowCrossAccount:false}})
  assert.throws(()=>h.send(switchRequest(h,id,'alpha','revoked')),/禁止跨账号/)
  assert.throws(()=>h.chat('beta','after-revoke',id),/禁止跨账号/)
})

test('v18 普通会话保留原轮次归属，升级不默认授予跨账号权限',async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  await h.manage('beta','login')
  const {id}=h.chat('alpha','old')
  await until(()=>h.calls.length===1 && h.accounts()[0].occupancy==='idle')
  h.db.db.exec('DROP TABLE turn_accounts; PRAGMA user_version=18;')
  h.restart()
  const view=()=>h.send({action:'state',id,plan:{tasks:[{id:'check',account:'alpha',prompt:'demo'}]}}).session
  assert.deepEqual(view().historyGrants,[])
  assert.equal(view().messages.at(-1).account,'alpha')
  const change=switchRequest(h,id,'beta','switch')
  assert.throws(()=>h.send({...change,shareHistory:false}),/共享会话历史/)
  h.send(change)
  await until(()=>view().turnStatus==='completed')
  assert.equal(view().messages.at(-1).account,'beta')
  await h.manage('alpha','login')
  h.chat('beta','stale-history',id)
  await until(()=>view().turnStatus==='failed')
  assert.match(view().messages.at(-1).text,/历史消息的账号授权已失效/)
  assert.deepEqual(h.calls,['alpha','beta'])
})

test('协作后切号追问只共享最终报告，原派发及账号版本保持独立',async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  await h.manage('beta','login')
  const id=h.run('review','alpha')
  await until(()=>h.inspect(id).state==='completed')
  const before=h.db.all('SELECT * FROM run_accounts')
  const direct=h.db.get('SELECT session_id FROM sessions WHERE source_run_id=?',id)
  let task
  h.adapter.execute=t=>{task=t;return 'reply'}
  const answer=h.send(switchRequest(h,id,'beta','question'))
  assert.equal(answer.id,id)
  assert.equal(answer.sessionId,direct.session_id)
  await until(()=>h.db.get('SELECT state FROM turns WHERE turn_id=?',answer.turnId).state==='completed')
  assert.equal(task.account,'beta')
  assert.match(task.prompt,/"report":"report"/)
  assert.deepEqual(h.db.all('SELECT * FROM run_accounts'),before)
  assert.equal(h.inspect(id).dispatches.length,1)
  await h.manage('alpha','login')
  const next=h.chat('beta','revoked-report',id)
  await until(()=>h.db.get('SELECT state FROM turns WHERE turn_id=?',next.turnId).state==='failed')
  assert.match(h.db.get('SELECT error FROM turns WHERE turn_id=?',next.turnId).error,/绑定已过期/)
})

test('对话模型按账号校验，逐轮传递并在重启后恢复，默认模型不覆盖 CLI 配置',async t=>{
  const h=setup(t)
  const original=h.adapter.readIdentity
  h.adapter.readIdentity=account=>({...original(account),limits:rateResponse(true),
    inventory:{models:account==='alpha'?['m1','m2']:['m3'],servers:[]}})
  const models=[]
  h.adapter.execute=(_task,_inputs,options)=>{models.push(options.model);return 'ok'}
  await h.manage('alpha','login')
  await h.manage('beta','login')
  const submit=(requestId,model,id)=>h.send({action:'submit',kind:'chat',account:'alpha',requestId,text:'hello',model,id})
  assert.throws(()=>submit('bad','m3'),/所选模型/)
  const {id}=submit('first','m1')
  const session=()=>h.send({action:'state',id,plan:{tasks:[{id:'check',account:'alpha',prompt:'demo'}]}}).session
  await until(()=>session().turnStatus==='completed')
  assert.throws(()=>submit('first','m2'),/REQUEST_CONFLICT/)
  h.restart()
  assert.equal(session().requestedModel,'m1')
  submit('second','m2',id)
  await until(()=>session().turnStatus==='completed')
  assert.equal(session().requestedModel,'m2')
  submit('third',undefined,id)
  await until(()=>session().turnStatus==='completed')
  assert.equal(session().requestedModel,undefined)
  assert.deepEqual(models,['m1','m2',undefined])
})

async function until(check) {
  for (let i=0;i<300;i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('等待状态超时')
}

for (const kind of ['turn','dispatch','followup']) test('桌面核对原执行，重启、旧窗口与重复确认 '+kind,async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  let entryId
  if (kind==='followup') {
    entryId=h.run('first','alpha')
    await until(()=>h.inspect(entryId).state==='completed')
  }
  let calls=0
  h.adapter.execute=()=>{
    calls++
    throw Object.assign(new Error('unknown'),{code:'EXECUTION_UNCERTAIN'})
  }
  entryId=kind==='dispatch'?h.run('unknown','alpha'):h.chat('alpha','unknown',entryId).id
  const state=()=>h.send({action:'state',plan:{tasks:[{id:'check',account:'alpha',prompt:'demo'}]},id:entryId})
  await until(()=>h.accounts()[0].occupancy==='uncertain')
  const command=()=>{
    const {instance,session}=state()
    const [target]=session.recovery
    assert.equal(target.kind,kind==='dispatch'?'dispatch':'turn')
    assert.equal(target.account,'alpha')
    assert.ok(target.unresolved.includes('start'))
    return {action:'execution.resolve',entryId,instance,holder:target.holder,version:target.version,
      requestId:'confirm',evidence:'已核实原进程和工具均已退出'}
  }
  const before=command()
  h.restart()
  assert.throws(()=>h.send(before),/重新选择/)
  const original=command()
  for (const change of [{version:'old'},{entryId:'other'},{holder:'other'},{evidence:'  '},{evidence:'x'.repeat(501)}])
    assert.throws(()=>h.send({...original,...change}))
  h.db.write(()=>h.db.run('UPDATE managed_accounts SET version=version+1'))
  assert.throws(()=>h.send(original),/已变化/)
  assert.equal(h.accounts()[0].occupancy,'uncertain')
  const cmd=command()
  const receipt=h.send(cmd)
  assert.ok(receipt.operator && receipt.at && receipt.released)
  assert.equal(receipt.evidence,cmd.evidence)
  assert.deepEqual(h.send(cmd),receipt)
  assert.throws(()=>h.send({...cmd,requestId:'second-window'}),/已变化/)
  assert.throws(()=>h.send({...cmd,evidence:'不同证据'}),/REQUEST_CONFLICT/)
  assert.equal(h.accounts()[0].occupancy,'idle')
  assert.equal(state().session.recovery,undefined)
  if (kind==='dispatch') assert.equal(h.inspect(entryId).tasks[0].status,'failed')
  else assert.equal(state().session.turnStatus,'failed')
  assert.equal(h.db.get("SELECT count(*) n FROM receipts WHERE scope='execution.resolve'").n,1)
  assert.equal(h.db.get("SELECT count(*) n FROM claims").n,0)
  h.restart()
  assert.equal(state().session.recovery,undefined)
  assert.equal(calls,1)
})

test('已核实的重复身份共享执行占用，其他身份可并行，列表不暴露服务标识',async t=>{
  const h=setup(t)
  h.users.set('copy',h.users.get('alpha'))
  for (const name of h.users.keys()) await h.manage(name,'login')
  const saved=h.accounts()
  assert.deepEqual(saved[0].sharedWith,['codex:copy'])
  assert.doesNotMatch(JSON.stringify(saved),/private-id|identity_hash/)
  h.restart()
  assert.deepEqual(h.accounts(),saved)
  const gate=Promise.withResolvers(), firstCopy=Promise.withResolvers()
  const copies=[]
  h.adapter.execute=task=>{
    h.calls.push(task.account)
    if (task.account==='alpha') return gate.promise
    if (task.account==='copy') {
      copies.push(task.id)
      if (copies.length===1) return firstCopy.promise
    }
    return 'ok'
  }
  const run=h.run('r','alpha','copy','beta')
  await until(()=>h.inspect(run).tasks[2].status==='completed')
  assert.deepEqual(h.calls,['alpha','beta'])
  assert.equal(h.inspect(run).tasks[1].status,'ready')
  assert.throws(()=>h.acquire('copy','logout'),/占用/)
  const chat=h.chat('copy','chat')
  await delay(20)
  assert.equal(h.calls.length,2)
  gate.resolve('ok')
  // A chat no longer jumps ahead of an already queued run. Verify both
  // completions separately and keep the first holder busy across a pump.
  await until(()=>copies.length===1)
  assert.throws(()=>h.acquire('alpha','logout'),/占用/)
  h.pump()
  assert.equal(h.db.get('SELECT count(*) n FROM claims').n,1)
  assert.equal(copies.length,1)
  firstCopy.resolve('ok')
  await until(()=>h.inspect(run).state==='completed' &&
    h.db.get('SELECT state FROM turns WHERE turn_id=?',chat.turnId).state==='completed')
  assert.deepEqual(copies.sort(),['chat','t1'])
  assert.deepEqual(h.calls,['alpha','beta','copy','copy'])
})

test('重登让排队任务和旧对话失效，重新使用别名不会继承旧报告',async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  const [original]=h.accounts()
  const prior=h.run('first','alpha')
  await until(()=>h.inspect(prior).state==='completed')
  const direct=h.chat('alpha','hello')
  await until(()=>h.calls.length===2 && h.accounts()[0].occupancy==='idle')
  const session=id=>h.send({action:'state',id,plan:{tasks:[{id:'check',account:'alpha',prompt:'demo'}]}}).session
  assert.ok(!session(direct.id).bindingExpired && !session(prior).bindingExpired)
  const pending=h.run('queued','alpha')
  await h.manage('alpha','login')
  assert.equal(session(direct.id).bindingExpired,true)
  assert.equal(session(prior).bindingExpired,true)
  await until(()=>h.inspect(pending).state==='failed')
  assert.equal(h.inspect(pending).dispatches.length,0)
  assert.equal(h.accounts()[0].accountId,original.accountId)
  assert.ok(h.accounts()[0].bindingVersion>original.bindingVersion)
  assert.throws(()=>h.chat('alpha','again',direct.id),/绑定已过期/)
  assert.throws(()=>h.chat('alpha','why',prior),/绑定已过期/)
  assert.throws(()=>h.send({action:'account.remove',account:'alpha'}),/退出/)
  h.users.delete('alpha')
  await h.manage('alpha','logout')
  h.send({action:'account.remove',account:'alpha'})
  assert.equal(h.accounts().length,0)
  h.users.set('alpha','other-user')
  await h.manage('alpha','login')
  assert.notEqual(h.accounts()[0].accountId,original.accountId)
  assert.throws(()=>h.chat('alpha','old',prior),/绑定已过期/)
  const cluster=h.send({action:'inspectCluster',runId:prior})
  assert.equal(cluster.roles[1].history[0].accountId,original.accountId)
  assert.equal(cluster.roles[1].history[0].bindingVersion,original.bindingVersion)
  assert.equal(h.calls.length,2)
})

test('停用允许在途执行退出但拒绝迟到交付，重新启用前核实身份，旧队列不能复活',async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  const gate=Promise.withResolvers()
  h.adapter.execute=task=>{h.calls.push(task.account);return gate.promise}
  const run=h.run('first','alpha','alpha')
  await until(()=>h.calls.length===1)
  h.send({action:'account.disable',account:'alpha'})
  assert.equal(h.accounts()[0].state,'disabled')
  assert.throws(()=>h.chat('alpha','blocked'),/停用/)
  assert.throws(()=>h.acquire('alpha','enable'),/占用/)
  gate.resolve('ok')
  await until(()=>h.inspect(run).state==='failed')
  assert.equal(h.db.get('SELECT count(*) n FROM artifacts WHERE run_id=?',run).n,0)
  assert.match(h.inspect(run).tasks[0].error,/停用/)
  assert.equal(h.calls.length,1)
  await h.manage('alpha','status')
  assert.equal(h.accounts()[0].state,'disabled')
  await h.manage('alpha','enable')
  assert.equal(h.accounts()[0].state,'enabled')
  h.users.set('alpha','different')
  const changed=h.run('changed','alpha')
  await until(()=>h.inspect(changed).state==='failed')
  assert.equal(h.accounts()[0].health,'changed')
  assert.equal(h.calls.length,1)
})

test('桌面只展示有效账号，旧页面不能用重登后的身份发消息或修改账号',async t=>{
  const h=setup(t)
  await h.manage('beta','login')
  const view=h.send({action:'state',plan:{tasks:[{id:'review',account:'alpha',prompt:'test'}]}})
  assert.deepEqual(view.accounts,['beta'])
  const [saved]=view.managedAccounts
  const expected={instance:view.instance,accountId:saved.accountId,bindingVersion:saved.bindingVersion}
  await h.manage('beta','login')
  for(const action of ['account.acquire','account.disable','account.remove']) {
    assert.throws(()=>h.send({action,operation:'logout',account:'beta',expected}),/账号已变化/)
  }
  assert.throws(()=>h.send({action:'submit',kind:'chat',account:'beta',bindings:[saved],requestId:'stale',text:'draft'}),/账号已变化/)
  assert.equal(h.calls.length,0)
  assert.equal(h.accounts()[0].occupancy,'idle')
})

test('领取后、启动前停用账号时，迟到的身份结果不能越过新版本',async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  const pending=Promise.withResolvers()
  let probing=false
  h.adapter.readIdentity=()=>{probing=true;return pending.promise}
  const run=h.run('race','alpha')
  await until(()=>probing)
  h.send({action:'account.disable',account:'alpha'})
  const disabled=h.accounts()[0].bindingVersion
  pending.resolve({loggedIn:true,userId:'different'})
  await until(()=>h.inspect(run).state==='failed')
  assert.equal(h.accounts()[0].bindingVersion,disabled)
  assert.equal(h.accounts()[0].occupancy,'idle')
  assert.equal(h.calls.length,0)
})

test('登录期间重启保持占用，旧回执不得覆盖人工核对或新绑定',async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  const lease=h.acquire('alpha','login')
  h.restart()
  assert.equal(h.accounts()[0].occupancy,'uncertain')
  const {accountId,bindingVersion,interruptedOperation}=h.accounts()[0]
  assert.equal(interruptedOperation,lease.holder)
  const expected={accountId,bindingVersion,instance:h.db.ownerId}
  assert.throws(()=>h.acquire('alpha','status'),/占用/)
  assert.throws(()=>h.send({action:'resolve-claim',account:'beta',expected,...lease,requestId:'wrong',evidence:'已退出'}),/已变化/)
  h.send({action:'resolve-claim',account:'alpha',expected,...lease,requestId:'stop',evidence:'已退出'})
  assert.equal(h.accounts()[0].state,'disabled')
  await h.manage('alpha','login')
  const saved=h.accounts()
  assert.throws(()=>h.send({action:'account.release',...lease,success:true}),/失效/)
  assert.deepEqual(h.accounts(),saved)
})

test('缺失用户标识只允许固定别名，退出未经确认时保留登记',async t=>{
  const h=setup(t)
  h.users.set('alpha',null)
  await h.manage('alpha','login')
  assert.equal(h.accounts()[0].identityVerified,false)
  const run=h.run('fixed','alpha')
  await until(()=>h.inspect(run).state==='completed')
  const result=await h.manage('alpha','logout')
  assert.match(result.error,/未确认/)
  assert.equal(h.accounts()[0].state,'disabled')
  assert.throws(()=>h.send({action:'account.remove',account:'alpha'}),/退出/)
})

test('v5 旧会话与已领取任务保留历史，未绑定版本的输入不能交给当前账号',async t=>{
  const h=setup(t)
  const direct=h.chat('alpha','before')
  await until(()=>h.calls.length===1 && h.accounts()[0].occupancy==='idle')
  const run=h.run('queued','alpha')
  const row=h.db.get('SELECT * FROM runs WHERE run_id=?',run)
  h.db.write(()=>claim(h.db,row,JSON.parse(row.plan_json).tasks[0]))
  toV14(h.db.db)
  h.db.db.exec(`DROP TABLE execution_events; DROP TABLE effects; DROP TABLE command_intents; DROP TABLE changes; DROP TABLE handoffs; DROP TABLE handoff_progress; DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations; DROP TABLE mem_snapshots; DROP TABLE mem_contexts;
    DROP TABLE lead_holds; DROP TABLE pool_decisions; DROP TABLE pool_members;
    DROP TABLE quota_moves; DROP TABLE quota_lines; DROP TABLE quota_usage;
    DROP TABLE session_accounts; DROP TABLE run_accounts; DROP TABLE managed_accounts;
    PRAGMA user_version=5;`)
  h.restart()
  assert.throws(()=>h.chat('alpha','later',direct.id),/缺少历史绑定/)
  const {state,controlSequence,planVersion}=h.inspect(run)
  h.send({action:'resume',runId:run,requestId:'resume',planVersion,
    expectedState:state,expectedControlSequence:controlSequence})
  await until(()=>h.inspect(run).state==='failed')
  assert.equal(h.calls.length,1)
  assert.equal(h.send({action:'claims'}).length,0)
  assert.equal(h.inspect(run).dispatches.length,1)
  await h.manage('alpha','login')
  assert.throws(()=>h.chat('alpha','later',direct.id),/缺少历史绑定/)
})

test('桌面账号管理在调用 Codex 前拒绝受管目录的父级链接，不留下无效登记', async t=>{
  const home=isolate(t)
  const child=spawn(process.execPath,['dist/backend/src/desktop.js','--live'],{stdio:['pipe','pipe','inherit']})
  t.after(()=>{if(child.exitCode===null) child.kill()})
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const read=async()=>JSON.parse((await lines.next()).value)
  const {state}=await read()
  assert.deepEqual(state.managedAccounts,[])
  const outside=join(home,'unmanaged')
  mkdirSync(outside)
  symlinkSync(outside,join(home,'.nexcode','accounts'),process.platform==='win32'?'junction':'dir')
  child.stdin.write(JSON.stringify({action:'account',operation:'status',account:'alpha',instance:state.instance,
    accountId:null,bindingVersion:0})+'\n')
  let current=state,reply
  do {
    reply=await read()
    if (reply.state) current=reply.state
  } while (!reply.accountResult)
  assert.equal(reply.accountFailed,true)
  assert.match(reply.accountResult,/受管账号目录/)
  assert.deepEqual(current.managedAccounts,[])
  const exit=once(child,'exit')
  child.stdin.end()
  assert.equal((await exit)[0],0)
})

function rateResponse(allowed,usedPercent=30,resetsAt=2000000000) {
  return {ordinaryUsageAllowed:allowed,rateLimits:{limitId:'codex',
    primary:{usedPercent,windowDurationMins:300,resetsAt}}}
}

function refresh(h,account='alpha') {
  const {accountId,bindingVersion}=h.accounts().find(a=>a.account===account)
  return h.send({action:'account.refresh',account,expected:{instance:h.db.ownerId,accountId,bindingVersion}})
}

test('登录检查中断后仅允许复查原身份，不自动换绑或重新启用已停用账号',async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  const [prior]=h.accounts()
  h.db.run("UPDATE managed_accounts SET health='unknown' WHERE account_id=?",prior.accountId)
  assert.equal(h.accounts()[0].canRecheck,true)
  const identity=h.adapter.readIdentity
  h.adapter.readIdentity=()=>({loggedIn:true,userId:'another-user'})
  assert.match((await refresh(h)).error,/无法恢复原账号/)
  assert.equal(h.accounts()[0].health,'unknown')
  assert.equal(h.accounts()[0].bindingVersion,prior.bindingVersion)
  h.adapter.readIdentity=name=>({...identity(name),limits:rateResponse(true)})
  assert.equal((await refresh(h)).error,undefined)
  assert.equal(h.accounts()[0].health,'signed-in')
  assert.equal(h.accounts()[0].quota.status,'observed')
  assert.equal(h.accounts()[0].bindingVersion,prior.bindingVersion)
  h.send({action:'account.disable',account:'alpha'})
  assert.ok(!h.accounts()[0].canRecheck)
  assert.throws(()=>refresh(h),/已停用/)
})

test('额度快照跨重启恢复，服务异常保留上次观测且不取消登录，重登销毁旧版本资格',async t=>{
  const h=setup(t)
  const identity=h.adapter.readIdentity
  h.adapter.readIdentity=name=>({...identity(name),limits:{...rateResponse(true),privateField:'sensitive'}})
  await h.manage('alpha','login')
  const [a]=h.accounts()
  assert.equal(a.quota.status,'observed')
  assert.doesNotMatch(h.db.get('SELECT observation_json FROM managed_accounts').observation_json,/sensitive|private-id/)
  h.restart()
  assert.deepEqual(h.accounts()[0].quota,a.quota)
  h.adapter.readIdentity=()=>{throw Error('network')}
  assert.match((await refresh(h)).error,/暂时/)
  const [old]=h.accounts()
  assert.equal(old.health,'signed-in')
  assert.equal(old.quota.status,'unavailable')
  assert.equal(old.quota.buckets[0].windows[0].balance,undefined)
  const previous=structuredClone(a.quota.buckets)
  delete previous[0].windows[0].balance
  assert.deepEqual(old.quota.buckets,previous)
  h.adapter.readIdentity=()=>{throw Object.assign(Error('private-path'),{code:'CODEX_NOT_FOUND'})}
  const missing=await refresh(h)
  assert.match(missing.error,/找不到 Codex CLI/)
  assert.doesNotMatch(missing.error,/private-path/)
  assert.equal(h.accounts()[0].health,'signed-in')
  h.adapter.readIdentity=identity
  await h.manage('alpha','login')
  assert.equal(h.accounts()[0].quota,null)
})

test('同绑定并发刷新合并，旧查询不能覆盖重新登录后的额度',async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  const original=h.adapter.readIdentity, gate=Promise.withResolvers()
  let probes=0
  h.adapter.readIdentity=()=>{probes++;return gate.promise}
  const p=refresh(h), other=refresh(h)
  await until(()=>probes===1)
  h.adapter.readIdentity=name=>({...original(name),limits:rateResponse(true,15)})
  await h.manage('alpha','login')
  gate.resolve({...original('alpha'),limits:rateResponse(false,100)})
  assert.match((await p).error,/绑定已变化/)
  assert.deepEqual(await other,await p)
  assert.equal(probes,1)
  assert.equal(h.accounts()[0].quota.buckets[0].windows[0].usedPercent,15)
})

test('预检首次发现限流时释放未启动实例，独立分支照常完成，仅明确解除限制才恢复',async t=>{
  const h=setup(t)
  const original=h.adapter.readIdentity
  let limits=rateResponse(false,100,100)
  h.adapter.readIdentity=name=>({...original(name),limits:name==='alpha'?limits:rateResponse(true)})
  const id=h.run('with-limit','alpha','beta')
  await until(()=>h.inspect(id).tasks[1].status==='completed' && h.accounts()[0].quota?.blocked)
  assert.deepEqual(h.calls,['beta'])
  assert.equal(h.accounts()[0].occupancy,'idle')
  assert.equal(h.inspect(id).tasks[0].status,'ready')
  assert.equal(h.inspect(id).dispatches.find(d=>d.account==='alpha').status,'deferred')
  assert.equal(h.accounts()[0].quota.expired,true)
  limits=rateResponse(null,0)
  await refresh(h)
  assert.equal(h.accounts()[0].quota.blocked,true)
  limits=null
  await refresh(h)
  assert.equal(h.accounts()[0].quota.blocked,true)
  limits=rateResponse(true,5)
  await refresh(h)
  await until(()=>h.inspect(id).state==='completed')
  assert.deepEqual(h.calls,['beta','alpha'])
})

test('等待中的账号越过重置边界后重新核验，授权恢复只触发一次执行',async t=>{
  const h=setup(t)
  const original=h.adapter.readIdentity
  let allowed=false
  const reset=Math.floor(Date.now()/1000)+2
  h.adapter.readIdentity=name=>({...original(name),limits:rateResponse(allowed,allowed?0:100,allowed?2000000000:reset)})
  await h.manage('alpha','login')
  const id=h.run('reset','alpha')
  await delay(40)
  assert.equal(h.inspect(id).dispatches.length,0)
  allowed=true
  await until(()=>h.inspect(id).state==='completed')
  assert.deepEqual(h.calls,['alpha'])
})

test('Worker 额度通知触发全量核对，关闭后迟到通知无效',async t=>{
  const h=setup(t)
  const original=h.adapter.readIdentity
  const gate=Promise.withResolvers()
  let usage=5,notify,probes=0
  h.adapter.readIdentity=name=>{probes++;return {...original(name),limits:rateResponse(true,usage)}}
  h.adapter.execute=(_task,_inputs,options)=>{notify=options.onLimitsChanged;return gate.promise}
  const id=h.run('notify','alpha')
  await until(()=>notify)
  usage=55
  notify()
  await until(()=>h.accounts()[0].quota.buckets[0].windows[0].usedPercent===55)
  usage=70
  gate.resolve('ok')
  await until(()=>h.inspect(id).state==='completed' && h.accounts()[0].quota.buckets[0].windows[0].usedPercent===70)
  const n=probes
  notify()
  await delay(20)
  assert.equal(probes,n)
})

test('v6 升级只新增观测字段，保留账号 ID、绑定版本与历史授权',async t=>{
  const h=setup(t)
  await h.manage('alpha','login')
  const [before]=h.accounts()
  const run=h.run('before-v7','alpha')
  await until(()=>h.inspect(run).state==='completed')
  toV14(h.db.db)
  h.db.db.exec('DROP TABLE execution_events; DROP TABLE effects; DROP TABLE command_intents; DROP TABLE changes; DROP TABLE handoffs; DROP TABLE handoff_progress; DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations; DROP TABLE mem_snapshots; DROP TABLE mem_contexts; DROP TABLE lead_holds; DROP TABLE pool_decisions; DROP TABLE pool_members; DROP TABLE quota_moves; DROP TABLE quota_lines; DROP TABLE quota_usage; ALTER TABLE managed_accounts DROP COLUMN observation_json; PRAGMA user_version=6;')
  h.restart()
  assert.equal(h.db.get('PRAGMA user_version').user_version,19)
  assert.deepEqual(h.accounts(),[before])
  const chat=h.chat('alpha','after-v7',run)
  await until(()=>h.db.get('SELECT state FROM turns WHERE turn_id=?',chat.turnId).state==='completed')
})

test('旧刷新迟到时不能覆盖较新的预检限流结果，普通对话不自动补发',async t=>{
  const h=setup(t)
  const identity=h.adapter.readIdentity
  const gate=Promise.withResolvers()
  await h.manage('alpha','login')
  h.adapter.readIdentity=(name,scope)=>scope==='full' ? gate.promise :
    {...identity(name),limits:rateResponse(false,100)}
  const pending=refresh(h)
  const turn=h.chat('alpha','blocked')
  await until(()=>h.db.get('SELECT state FROM turns WHERE turn_id=?',turn.turnId).state==='failed')
  gate.resolve({...identity('alpha'),limits:rateResponse(true,0)})
  assert.match((await pending).error,/更新的观测/)
  assert.equal(h.accounts()[0].quota.blocked,true)
  assert.deepEqual(h.calls,[])
})

test('其他计量项受限或额度读取失败时，固定账号仍按身份预检执行',async t=>{
  const h=setup(t)
  const identity=h.adapter.readIdentity
  h.adapter.readIdentity=name=>({...identity(name),limits:name==='alpha'?{
    rateLimitsByLimitId:{review:{rateLimitReachedType:'workspace_owner_credits_depleted'}}
  }:null})
  const id=h.run('separate','alpha','beta')
  await until(()=>h.inspect(id).state==='completed')
  assert.deepEqual(h.calls.sort(),['alpha','beta'])
  assert.equal(h.accounts()[0].quota.blocked,false)
  assert.equal(h.accounts()[1].quota.unavailable,true)
})
