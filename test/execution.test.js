import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { isolate } from '../support/isolated-host.js'
import { client } from '../dist/backend/src/ipc.js'
import { mkdtempSync, rmSync, writeFileSync, existsSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { contextBudget } from '../dist/backend/src/mem.js'

const plan={tasks:[{id:'a',account:'alpha',prompt:'check'}]}
const request={kind:'run',requestId:'first',text:'check',plan}
function setup(t,adapter={},dir) {
  const host=new RuntimeHost({dir,resolveAgent:()=>({manageAccount(){},execute(){return 'report'},...adapter})})
  const project=registerProject(host.db,process.cwd())
  t.after(()=>{if (!host.closed) host.close()})
  const status=(requestId='first')=>host.command(project,{action:'submission.status',scope:'run',requestId})
  return {host,project,db:host.db,status}
}
async function idle(host) {
  for (let i=0;i<500;i++) {
    if (!host.active.size && !host.scheduled) return
    await delay(10)
  }
  assert.fail('Host 未结束')
}
function temp(t) {
  const dir=mkdtempSync(join(tmpdir(),'nexcode-effects-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
  return dir
}

test('V2-03 慢账号与仓库检查期间可读状态，重复请求共享一次受理，异载荷冲突',async t=>{
  const gate=Promise.withResolvers()
  let checks=0
  const {host,project,status,db}=setup(t,{manageAccount(){checks++;return gate.promise}})
  const first=host.submit(project,request,true)
  assert.equal(host.submit(project,request,true),first)
  assert.throws(()=>host.submit(project,{...request,text:'changed'},true),/REQUEST_CONFLICT/)
  await delay(30)
  assert.equal(host.command(project,{action:'state',plan}).busy,null)
  assert.equal(status().state,'checking')
  assert.equal(checks,1)
  assert.equal(db.get('SELECT count(*) n FROM runs').n,0)
  assert.equal(db.db.isTransaction,false)
  gate.resolve()
  const {id}=await first
  assert.deepEqual(status(),{state:'created',id})
  assert.equal(host.submit(project,request,true).id,id)
  await idle(host)
  assert.equal(db.get('SELECT count(*) n FROM dispatches').n,1)
  assert.equal(db.get("SELECT count(*) n FROM receipts WHERE scope='run'").n,1)
})

test('V2-03 按绑定合并、最多四个在途，末项失败与等待中策略变化均无运行',async t=>{
  const gate=Promise.withResolvers()
  let active=0, peak=0, calls=0
  const {host,project,status,db}=setup(t,{async manageAccount(_,account){
    active++;calls++;peak=Math.max(peak,active)
    await gate.promise
    active--
    if (account==='last') throw new Error('offline')
  }})
  const tasks=['alpha','beta','c','d','last'].map(account=>({id:account,account,prompt:'check'}))
  const first=host.submit(project,{...request,plan:{tasks}},true)
  const other=host.submit(project,{...request,requestId:'other'},true)
  const results=Promise.allSettled([first,other])
  const policy=host.command(project,{action:'policy'})
  host.command(project,{action:'configure',requestId:'change',expectedPolicyVersion:policy.version,settings:{maxParallel:2}})
  gate.resolve()
  const [a,b]=await results
  assert.match(a.reason.message,/offline/)
  assert.match(b.reason.message,/STALE_POLICY/)
  assert.equal(peak,4)
  assert.equal(calls,5)
  assert.equal(status().state,'rejected')
  assert.equal(status('other').state,'rejected')
  for (const table of ['runs','dispatches','claims']) assert.equal(db.get('SELECT count(*) n FROM '+table).n,0)
})

test('V2-03 受理中关闭 Host，中断只读查询，重开不凭摘要派发',async t=>{
  const dir=temp(t)
  const {host,project}=setup(t,{manageAccount(_,account,{signal}){
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true}))
  }},dir)
  const pending=host.submit(project,request,true)
  host.close()
  await assert.rejects(pending,/cancelled|取消/)
  const next=setup(t,{},dir)
  assert.equal(next.status().state,'uncertain')
  assert.throws(()=>next.host.submit(project,request,true),/核对/)
  assert.equal(next.db.get('SELECT count(*) n FROM runs').n,0)
  next.host.close()
})

for (const fault of ['none','background','tool','write','exit']) test('V2-03 早到事件、重放与退出监督 '+fault,async t=>{
  const {host,project,db}=setup(t,{transport:'codex-app-server',execute(task,inputs,{observe}){
    observe(1,{kind:'progress'})
    observe(1,{kind:'tool-start',id:'old'},'replay')
    assert.throws(()=>observe(2,{kind:'write',id:'foreign'}),/代次/)
    assert.throws(()=>observe(1,{kind:'written',id:'other'},'reconcile'),/核对/)
    observe(1,{kind:'sending'})
    if (fault==='tool') observe(1,{kind:'tool-start',id:'pending'})
    if (fault==='background') observe(1,{kind:'background',active:1})
    if (fault==='write') {
      observe(1,{kind:'write',id:'file'})
      assert.throws(()=>observe(1,{kind:'write',id:'file'}),/重复/)
    }
    observe(1,{kind:'foreground-ended'})
    if (fault!=='exit') {
      observe(1,{kind:'closed'})
      observe(1,{kind:'closed'})
    }
    return 'candidate'
  }})
  const {id}=host.submit(project,request)
  await idle(host)
  const ok=fault==='none'
  assert.equal(host.command(project,{action:'inspect',runId:id}).tasks[0].status,ok?'completed':'uncertain')
  assert.equal(db.get("SELECT state FROM effects WHERE kind='start'").state,ok?'settled':'uncertain')
  assert.equal(db.get('SELECT count(*) n FROM reports').n,Number(ok))
  assert.equal(db.get('SELECT count(*) n FROM claims WHERE uncertain=1').n,Number(!ok))
  assert.equal(db.get("SELECT count(*) n FROM execution_events WHERE kind='closed'").n,Number(fault!=='exit'))
})

test('V2-03 取消先关闭介入，未停止的后台任务保持占用，迟到报告不入库',async t=>{
  const ready=Promise.withResolvers(),done=Promise.withResolvers()
  const {host,db,project}=setup(t,{execute(task,inputs,options){
    options.observe(1,{kind:'sending'})
    options.onReady(async()=>{})
    ready.resolve(options)
    return done.promise
  }})
  const {id}=host.submit(project,request)
  const options=await ready.promise
  const run=host.command(project,{action:'inspect',runId:id})
  const cancel={action:'cancel',requestId:'stop',runId:id,expectedState:run.state,
    expectedControlSequence:run.controlSequence,planVersion:run.planVersion}
  host.command(project,cancel)
  host.command(project,cancel)
  assert.equal(options.signal.aborted,true)
  options.observe(1,{kind:'background',active:null})
  options.observe(1,{kind:'foreground-ended'})
  options.observe(1,{kind:'closed'})
  done.resolve('late')
  await idle(host)
  assert.equal(db.get("SELECT count(*) n FROM effects WHERE kind='cancel' AND state='uncertain'").n,1)
  assert.equal(db.get('SELECT count(*) n FROM claims WHERE uncertain=1').n,1)
  assert.equal(db.get('SELECT count(*) n FROM reports').n,0)
})

test('V2-03 上下文在阈值触发，预留不足时不要求改写',()=>{
  const state=totalTokens=>contextBudget({modelContextWindow:100000,last:{totalTokens}}).state
  assert.equal(state(69999),'monitoring')
  assert.equal(state(70000),'requested')
  assert.equal(state(91809),'insufficient')
})

test('V2-03 双窗口共享 Host，在真实 Git 检查未结束时读取状态，完成后复用回执',{timeout:20000},async t=>{
  const root=isolate(t)
  const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true,stdio:'ignore'})
  git('init','-q')
  writeFileSync(join(root,'probe.txt'),'initial')
  git('add','probe.txt')
  writeFileSync(join(root,'probe.txt'),'changed')
  utimesSync(join(root,'probe.txt'),1,1)
  writeFileSync(join(root,'.gitattributes'),'probe.txt filter=wait\n')
  writeFileSync(join(root,'wait.cjs'),`
    const fs=require('node:fs')
    fs.writeFileSync('checking','')
    let n=0
    const timer=setInterval(()=>{
      if (fs.existsSync('release') || ++n===150) {
        clearInterval(timer)
        process.stdin.pipe(process.stdout)
      }
    },20)
  `)
  git('config','filter.wait.clean','node wait.cjs')
  const a=client({root}),b=client({root})
  const {ownerId}=await a({action:'hello'})
  const command={action:'desktop.submit',plan,message:{...request,instance:ownerId}}
  const query={action:'submission.status',scope:'run',requestId:request.requestId}
  const pending=a(command)
  try {
    for (let i=0;i<300 && !existsSync(join(root,'checking'));i++) await delay(10)
    assert.ok(existsSync(join(root,'checking')))
    assert.equal((await b(query)).state,'checking')
    assert.equal((await b({action:'state',plan})).session,null)
  } finally {writeFileSync(join(root,'release'),'')}
  const {id}=await pending
  assert.deepEqual(await b(query),{state:'created',id})
  assert.equal((await b(command)).id,id)
  for(let i=0;i<300;i++) {
    const run=await b({action:'inspect',runId:id})
    if (run.state==='completed') return assert.equal(run.dispatches.length,1)
    await delay(10)
  }
  assert.fail('未取得唯一完成派发')
})

for (const settled of [false,true]) test('V2-03 '+(settled?'结算后':'已发出未回执')+'重开不重发、不重复释放',async t=>{
  const dir=temp(t),gate=Promise.withResolvers(),sent=Promise.withResolvers()
  const {host,project}=setup(t,{execute(task,inputs,{observe}){
    observe(1,{kind:'sending'})
    sent.resolve()
    if (!settled) return gate.promise
    observe(1,{kind:'foreground-ended'})
    observe(1,{kind:'closed'})
    return 'done'
  }},dir)
  const {id}=host.submit(project,request)
  await sent.promise
  if (settled) await idle(host)
  host.close()
  gate.resolve('late')
  const next=setup(t,{},dir)
  try {
    assert.equal(next.host.submit(project,request).id,id)
    assert.equal(next.db.get("SELECT state FROM effects WHERE kind='start'").state,settled?'settled':'uncertain')
    assert.equal(next.db.get('SELECT count(*) n FROM dispatches').n,1)
    assert.equal(next.db.get('SELECT count(*) n FROM reports').n,Number(settled))
    assert.equal(next.db.get('SELECT count(*) n FROM claims WHERE uncertain=1').n,Number(!settled))
  } finally {next.host.close()}
})
