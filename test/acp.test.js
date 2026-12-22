import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, renameSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { getAgent } from '../dist/backend/src/agents.js'
import { ACP_AGENT, createAcpAdapter } from '../dist/backend/src/acp.js'

const peer=fileURLToPath(new URL('../support/acp-peer.mjs',import.meta.url))
async function until(check) {
  for(let n=0;n<500;n++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('等待 ACP 状态超时')
}

function setup(t,mode='normal') {
  const dir=mkdtempSync(join(tmpdir(),'nexcode-acp-'))
  const root=join(dir,'project')
  mkdirSync(root)
  const file=join(root,'unchanged.txt')
  writeFileSync(file,'unchanged')
  const bindings=['alpha','beta'].map(account=>{
    const home=join(dir,account)
    mkdirSync(home)
    return {account,revision:7,subject:'private-identity-'+(mode==='aliases'?'alpha':account),home}
  })
  const launches=[],packets=[],children=[]
  let valid=true
  const acp={bindings,timeoutMs:mode.startsWith('hang')?800:4000,
    verify:b=>valid && bindings.some(v=>v.account===b.account && b.revision===v.revision && v.subject===b.subject),
    attest:(child,{binding})=>({
      readOnly:children.includes(child) && mode!=='isolation',
      subject:mode==='wrong-user'?'other':binding.subject,revision:binding.revision,
      cliVersion:mode==='wrong-cli'?'0.0.0':'2.1.126'
    }),
    stopped:child=>children.includes(child) && mode!=='unproven',
    launch(request) {
      launches.push(request)
      const child=spawn(process.execPath,['--permission','--allow-fs-read='+peer,peer,mode],{
        cwd:request.cwd,env:request.env,stdio:['pipe','pipe','inherit'],windowsHide:true
      })
      children.push(child)
      const write=child.stdin.write.bind(child.stdin)
      child.stdin.write=(data,...args)=>{
        packets.push({connection:request.connection,...JSON.parse(data)})
        return write(data,...args)
      }
      return child
    }}
  const store=mode==='restart'?join(dir,'store'):undefined
  const host=new RuntimeHost({dir:store,live:true,acp})
  const db=host.db,project=registerProject(db,root)
  const state=id=>host.state(project,id,{tasks:[]})
  const available=state().acp.bindings
  function make(count=1) {
    const tasks=available.slice(0,count).map(({account})=>({id:account,agent:ACP_AGENT,account,prompt:'private-'+account}))
    return {kind:'run',requestId:'request',text:'check',plan:{tasks},
      bindings:available.slice(0,count).map(b=>({...b,agent:ACP_AGENT,taskId:b.account}))}
  }
  const send=request=>host.submit(project,request)
  const read=runId=>host.command(project,{action:'inspect',runId})
  const idle=()=>until(()=>!host.active.size && !host.scheduled)
  const count=method=>packets.filter(p=>p.method===method).length
  t.after(async()=>{
    if (!host.closed) host.close()
    for (const child of children) if (child.exitCode===null && !child.signalCode) child.kill()
    await until(()=>children.every(c=>c.exitCode!==null || c.signalCode))
    assert.equal(readFileSync(file,'utf8'),'unchanged')
    rmSync(dir,{recursive:true,force:true,maxRetries:4})
  })
  return {store,acp,host,project,db,make,send,read,idle,state,count,packets,launches,children,revoke:()=>{valid=false}}
}

test('ACP v1 两个绑定并发使用独立进程，UTF-8 分段、归属、证据与重复请求',async t=>{
  const x=setup(t)
  const command=x.make(2)
  const {id}=await x.host.submit(x.project,command,true)
  assert.equal((await x.send(command)).id,id)
  await until(()=>x.count('session/prompt')===2)
  await x.idle()
  const view=x.state(id)
  assert.equal(view.session.status,'completed',JSON.stringify(view.session.tasks.map(t=>t.error)))
  assert.equal(new Set(x.children.map(p=>p.pid)).size,2)
  assert.equal(new Set(x.launches.map(p=>p.env.HOME)).size,2)
  assert.equal(new Set(x.launches.map(p=>p.connection)).size,2)
  for (const launch of x.launches) {
    const messages=x.packets.filter(p=>p.connection===launch.connection)
    assert.deepEqual(messages.map(p=>p.method),['initialize','session/new','session/prompt'])
    assert.ok(!JSON.stringify(messages.slice(0,2)).includes('private-alpha'))
    assert.equal(messages[2].params.prompt[0].text,'private-'+launch.binding.account)
    assert.equal(launch.env.CODEX_HOME,undefined)
  }
  assert.deepEqual(view.session.tasks.map(t=>t.output),['报告 alpha','报告 beta'])
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,2)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM quota_lines').n,0)
  assert.equal(x.db.get("SELECT count(*) n FROM execution_events WHERE kind='profile' AND json_extract(detail,'$.transport')='acp'").n,2)
  assert.equal(x.db.get('SELECT count(DISTINCT thread_ref) n FROM mem_contexts').n,2)
  assert.ok(view.session.tasks.every(t=>!t.canSteer))
  assert.deepEqual(view.accounts,[])
  assert.deepEqual(view.managedAccounts,[])
  assert.doesNotMatch(JSON.stringify(view),/private-identity|private-root|private-thought/)
})

test('ACP 默认关闭，显式绑定、版本、权限和固定计划不可绕过',async t=>{
  const x=setup(t)
  const plain=new RuntimeHost({live:true})
  try {
    const project=registerProject(plain.db,process.cwd())
    assert.deepEqual(plain.state(project,null,{tasks:[]}).acp.bindings,[])
    assert.throws(()=>plain.submit(project,x.make()),/ACP/)
    assert.throws(()=>getAgent(ACP_AGENT),/未启用/)
  } finally {plain.close()}
  for (const change of [
    c=>delete c.bindings, c=>delete c.bindings[0].agent, c=>c.bindings[0].bindingVersion++,
    c=>c.plan.tasks[0].command='other', c=>c.plan.tasks[0].requires=['isolated-write'],
    c=>c.bindings[0].budget={primary:10}, c=>c.handoff={},c=>c.bindings[0].automatic=true
  ]) {
    const c=x.make()
    change(c)
    assert.throws(()=>x.send(c))
  }
  assert.equal(x.launches.length,0)
  assert.equal(x.db.get('SELECT count(*) n FROM runs').n,0)
})

for (const mode of ['v2','wrong-version','wrong-user','wrong-cli','auth','early','bad-cwd','isolation','hang-init'])
  test('ACP 投递前拒绝 '+mode,async t=>{
    const x=setup(t,mode)
    const {id}=await x.send(x.make())
    await x.idle()
    assert.equal(x.count('initialize'),1)
    assert.equal(x.count('session/prompt'),0)
    assert.equal(x.read(id).state,'failed')
    assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  })

for (const mode of ['foreign','replay','v2-receipt','extension','progress','reuse','malformed','oversize','disconnect','duplicate','tool','child','background','unproven','hang'])
  test('ACP 未证实停止时不验收、不重发 '+mode,async t=>{
    const x=setup(t,mode)
    const c=x.make()
    const {id}=await x.send(c)
    await x.idle()
    assert.equal(x.read(id).tasks[0].status,'uncertain',JSON.stringify(x.read(id).tasks[0].error))
    assert.equal((await x.send(c)).id,id)
    assert.equal(x.count('session/prompt'),1)
    assert.equal(x.db.get('SELECT count(*) n FROM claims WHERE uncertain=1').n,1)
    assert.equal(x.db.get('SELECT count(*) n FROM artifacts').n,0)
    if (mode==='replay') assert.equal(x.db.get("SELECT count(*) n FROM execution_events WHERE kind='tool-start'").n,0)
  })

test('ACP 不批准权限、不提供文件或终端能力，拒绝未知回调',async t=>{
  const x=setup(t,'permissions')
  const {id}=await x.send(x.make())
  await x.idle()
  assert.equal(x.read(id).state,'completed')
  assert.deepEqual(x.packets.find(p=>p.id===10).result,{outcome:{outcome:'cancelled'}})
  assert.deepEqual(x.packets.filter(p=>p.error).map(p=>p.error.code),[-32601,-32601,-32601])
  assert.equal(x.count('session/prompt'),1)
  assert.doesNotMatch(JSON.stringify(x.state(id)),/private-tool|private-thought/)
})

test('ACP 前台结束后仍保留工具、子会话与后台任务占用，排空后只验收根会话',async t=>{
  const x=setup(t,'drain')
  const {id}=await x.send(x.make())
  await until(()=>x.db.get("SELECT 1 FROM execution_events WHERE kind='foreground-ended'"))
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,1)
  await x.idle()
  assert.equal(x.read(id).tasks[0].output,'报告 alpha')
  assert.equal(x.db.get('SELECT count(*) n FROM dispatches').n,1)
  assert.equal(x.db.get("SELECT count(*) n FROM sessions WHERE kind='direct'").n,0)
  assert.doesNotMatch(JSON.stringify(x.state(id)),/private-child|private-tool|private-task/)
})

for (const mode of ['cancel','uncancellable','revoked']) test('ACP 停止与子会话能力 '+mode,async t=>{
  const x=setup(t,mode)
  const {id}=await x.send(x.make())
  await until(()=>x.db.get("SELECT 1 FROM execution_events WHERE kind='background'"))
  const task=x.state(id).session.tasks[0]
  assert.equal(task.canSteer,false)
  assert.throws(()=>x.send({kind:'steer',id,instance:x.db.ownerId,taskId:task.id,dispatchId:task.dispatchId,
    sessionId:task.sessionId,generation:1,text:'steer',expectedPolicyVersion:1,requestId:'steer'}),/派发已变化/)
  if(mode==='revoked') x.revoke()
  else {
    const r=x.read(id)
    const cancel={action:'cancel',runId:id,requestId:'stop',expectedState:r.state,expectedControlSequence:r.controlSequence,planVersion:r.planVersion}
    const first=x.host.command(x.project,cancel)
    assert.deepEqual(x.host.command(x.project,cancel),first)
  }
  await x.idle()
  assert.equal(x.read(id).state,mode==='revoked'?'failed':'cancelled')
  assert.equal(x.count('session/cancel'),mode==='uncancellable'?1:2)
  assert.equal(x.count('session/prompt'),1)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  if(mode==='revoked') assert.equal(x.state(id).acp.bindings.length,0)
})

test('ACP 不接受重叠账号目录或启动后被替换的目录',t=>{
  const x=setup(t)
  const [a,b]=x.acp.bindings
  const nested=join(a.home,'child')
  mkdirSync(nested)
  assert.throws(()=>createAcpAdapter({...x.acp,bindings:[a,{...b,home:nested}]}),/隔离目录/)
  const request=x.make()
  renameSync(a.home,a.home+'-old')
  mkdirSync(a.home)
  assert.deepEqual(x.state().acp.bindings.map(b=>b.account),['beta'])
  assert.throws(()=>x.send(request),/ACP/)
  assert.equal(x.launches.length,0)
})

test('ACP 拒答并已核实退出时释放占用，丢弃半份报告',async t=>{
  const x=setup(t,'refusal')
  const {id}=await x.send(x.make())
  await x.idle()
  assert.equal(x.read(id).state,'failed')
  assert.equal(x.db.get('SELECT count(*) n FROM claims').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,0)
})

test('ACP 失联后停用试点并重启，旧请求只返回原回执，原账号继续待核对',async t=>{
  const x=setup(t,'restart')
  const request=x.make()
  const {id}=await x.send(request)
  await until(()=>x.count('session/prompt')===1)
  x.host.close()
  await x.idle()
  const host=new RuntimeHost({dir:x.store,live:true})
  try {
    assert.equal((await host.submit(x.project,request,true)).id,id)
    assert.equal(host.command(x.project,{action:'inspect',runId:id}).tasks[0].status,'uncertain')
    assert.equal(host.db.get('SELECT count(*) n FROM claims WHERE uncertain=1').n,1)
    assert.deepEqual(host.state(x.project,id,{tasks:[]}).acp.bindings,[])
    assert.equal(x.count('session/prompt'),1)
    assert.equal(host.db.get('SELECT count(*) n FROM reports').n,0)
  } finally {host.close()}
})

test('ACP 同身份别名共享待核对占用，释放后立即可选，Codex 同名账号独立',async t=>{
  const x=setup(t,'aliases')
  const {releaseAccount}=await import('../dist/backend/src/accounts.js')
  const lease=x.host.command(x.project,{action:'account.acquire',account:'alpha',operation:'login'})
  x.db.write(()=>releaseAccount(x.db,lease.holder,{loggedIn:true,userId:'private-identity-alpha'}))
  const names=()=>x.state().acp.bindings.map(b=>b.account)
  const key=ACP_AGENT+':beta'
  x.db.write(()=>x.db.run("INSERT INTO claims VALUES(?,?,'dispatch',?,0)",key,'active',Date.now()))
  assert.deepEqual(names(),['alpha','beta'])
  x.db.write(()=>x.db.run("UPDATE claims SET uncertain=1 WHERE holder='active'"))
  assert.deepEqual(names(),[])
  assert.deepEqual(x.state().accounts,['alpha'])
  // The unresolved claim still covers the identity when its originating alias is disabled.
  x.db.write(()=>x.db.run("UPDATE managed_accounts SET state='disabled' WHERE account_key=?",key))
  assert.deepEqual(names(),[])
  x.db.write(()=>x.db.run("DELETE FROM claims WHERE holder='active'"))
  assert.deepEqual(names(),['alpha'])
  x.db.write(()=>x.db.run("UPDATE managed_accounts SET state='enabled' WHERE account_key=?",key))
  assert.deepEqual(names(),['alpha','beta'])
  x.db.write(()=>x.db.run("INSERT INTO claims VALUES('codex:alpha','native','turn',?,1)",Date.now()))
  assert.deepEqual(x.state().accounts,[])
  assert.deepEqual(names(),['alpha','beta'])
  assert.equal(x.launches.length,0)
})

test('Codex 与 ACP 同名账号拥有不同绑定，不能混用选择凭据',async t=>{
  const x=setup(t)
  const issue=action=>x.host.command(x.project,action)
  const lease=issue({action:'account.acquire',operation:'login',account:'alpha'})
  // Seed a verified native identity through the account store without starting the real CLI.
  const {releaseAccount}=await import('../dist/backend/src/accounts.js')
  x.db.write(()=>releaseAccount(x.db,lease.holder,{loggedIn:true,userId:'private-identity-alpha'}))
  const state=x.state()
  assert.deepEqual(state.accounts,['alpha'])
  const native=state.managedAccounts[0],acp=state.acp.bindings[0]
  assert.notEqual(native.accountId,acp.accountId)
  assert.equal(x.db.get('SELECT count(DISTINCT identity_hash) n FROM managed_accounts').n,3)
  const command=x.make()
  command.bindings[0].accountId=native.accountId
  assert.throws(()=>x.send(command),/账号已变化/)
  assert.equal(x.launches.length,0)
})
