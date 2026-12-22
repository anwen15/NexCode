import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { currentReport,reference } from '../dist/backend/src/artifacts.js'
import { members,poolVersion } from '../dist/backend/src/pool.js'
import { Store } from '../dist/backend/src/store.js'
import { settle } from '../dist/backend/src/runs.js'
import { toV16 } from '../support/legacy-store.mjs'

async function until(check) {
  for (let n=0;n<600;n++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('等待委托状态超时')
}
const artifact=(text='完整复核')=>({artifactId:'result',parts:[{text}]})
const task=(state='WORKING',artifacts)=>({id:'remote-1',contextId:'group',status:{state:'TASK_STATE_'+state},artifacts})
const done=()=>task('COMPLETED',[artifact()])
const message={messageId:'reply',role:'ROLE_AGENT',parts:[{text:'即时回复'}]}
async function fixture(t,mode='ok') {
  const dir=mkdtempSync(join(tmpdir(),'review-'))
  const store=new Store(dir)
  const project=registerProject(store,process.cwd())
  store.close()
  const packets=[]
  const count=method=>packets.filter(p=>p.method===method).length
  let valid=true,host,allowComplete=false
  const server=createServer(async(req,res)=>{
    let text=''
    for await(const chunk of req) text+=chunk
    const p=JSON.parse(text)
    packets.push(p)
    const {id,method,params}=p
    assert.equal(req.url,'/review')
    assert.equal(req.headers['a2a-version'],'1.0')
    assert.equal(req.headers.authorization,'Bearer ephemeral')
    assert.equal(params.tenant,'team')
    assert.doesNotMatch(text,/private|ephemeral|userprofile|repository|token|SECRET|\.nexcode/i)
    const respond=(result,status=200)=>{
      res.writeHead(status,{'content-type':'application/json'})
      res.end(JSON.stringify({id,jsonrpc:'2.0',result}))
    }
    const challenge=()=>{res.writeHead(401,{'www-authenticate':'Bearer'});res.end()}
    if (method==='SendMessage') {
      assert.equal(params.message.messageId,id)
      assert.equal(params.message.role,'ROLE_USER')
      if (params.message.taskId) {
        assert.equal(params.message.taskId,'remote-1')
        assert.equal(params.message.contextId,'group')
        return respond({task:mode==='repeat-input'?task('INPUT_REQUIRED'):done()})
      }
      assert.deepEqual(params.message.parts,[{text:'{"passed":8,"failed":1}'}])
      if (mode==='lost') return req.socket.destroy()
      if (mode==='401') return challenge()
      if (mode==='redirect') {
        res.writeHead(307,{Location:'/review'})
        return res.end()
      }
      if (mode==='direct' || mode==='tracked') return respond({message})
      if (mode==='cancel-race') await delay(180)
      if (mode==='unauthorized-race') valid=false
      if (['cancel-race','unauthorized-race','immediate-task'].includes(mode)) return respond({task:done()})
      if (mode==='input' || mode==='repeat-input') return respond({task:task('INPUT_REQUIRED')})
      if (mode==='auth') return respond({task:task('AUTH_REQUIRED')})
      return respond({task:task()})
    }
    assert.equal(params.id,'remote-1')
    if (method==='CancelTask') return respond(mode==='late'?done():task('CANCELED'))
    if (method==='SubscribeToTask') {
      if (mode==='subscribe-race') return respond({},409)
      res.writeHead(200,{'content-type':'text/event-stream'})
      const send=result=>res.write('data: '+JSON.stringify({jsonrpc:'2.0',id,result})+'\r\n\r\n')
      send({task:task()})
      const part=(text,append,lastChunk)=>send({artifactUpdate:{taskId:'remote-1',contextId:'group',
        artifact:artifact(text),append,lastChunk}})
      part('初稿',false,false)
      part('替换',false,false)
      part('片段',true,false)
      part('片段',true,false)
      if (mode==='stream-drop') {await delay(15);return res.destroy()}
      part('末片',true,true)
      send({statusUpdate:{taskId:'remote-1',contextId:'group',status:{state:'TASK_STATE_COMPLETED'}}})
      return res.end()
    }
    assert.equal(method,'GetTask')
    if (mode==='get-auth') return challenge()
    if (mode==='missing') return respond({},404)
    if (mode==='foreign') return respond({...done(),contextId:'other'})
    if (mode==='uri') return respond(task('COMPLETED',[{artifactId:'x',parts:[{url:'file:///SECRET'}]}]))
    if (mode==='missing-part') return respond(task('COMPLETED',[]))
    if (mode==='hang' && !allowComplete) return respond(task())
    if (mode==='late' || mode==='cancel' || mode==='slow') return respond(task())
    if (mode==='retry' && count(method)===1) return req.socket.destroy()
    if (mode.includes('stream') || mode==='subscribe-race') {
      if (count(method)===1) return respond(task())
    }
    respond(done())
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const endpoint='http://127.0.0.1:'+server.address().port+'/review'
  const a2a={project,endpoint,principal:'reviewer',service:'local',tenant:'team',grantVersion:1,policyVersion:1,
    expiresAt:Date.now()+60000,skill:'review-test-counts',material:'passed-failed',immediate:mode==='direct',
    costLimit:3,budget:6,parallel:1,retentionMs:30000,reconcileMs:5000,enabled:true,
    card:{skills:[{id:'review-test-counts'}],supportedInterfaces:[{protocolBinding:'JSONRPC',protocolVersion:'1.0',url:endpoint}],
      capabilities:{streaming:mode.includes('stream') || mode==='subscribe-race'}},
    authorize:()=>valid,credential:()=>'ephemeral'}
  const adapter={capabilities:[],manageAccount(){},execute:()=>JSON.stringify({passed:8,failed:1,private:'SECRET',repository:dir})}
  const open=()=>new RuntimeHost({dir,resolveAgent:()=>adapter,a2a})
  t.after(()=>{
    if(host && !host.closed) host.close()
    server.closeAllConnections()
    server.close()
    rmSync(dir,{recursive:true,force:true,maxRetries:4})
  })
  host=open()
  async function source(requestId='report') {
    const {id}=await host.submit(project,{kind:'run',text:'private prompt',requestId,
      plan:{tasks:[{id:'tests',account:'alpha',prompt:'private snapshot'}]}})
    await until(()=>!host.active.size && !host.scheduled)
    const input=reference(currentReport(host.db,id,'tests'))
    return {input,dispatchId:input.dispatchId,epoch:1,grantVersion:1}
  }
  const request=await source()
  const runId=request.input.runId
  const start=(q=request)=>host.delegations.start(project,q)
  const view=()=>host.state(project,runId,{tasks:[]}).session.delegations?.[0]
  const control=(operation,v=view())=>host.command(project,{action:'delegation.control',instance:host.db.ownerId,
    operation,id:v.id,revision:v.revision,epoch:v.epoch,runId,requestId:'test'})
  return {get host(){return host},get db(){return host.db},a2a,request,source,start,view,control,count,project,runId,packets,
    revoke:()=>{valid=false},complete:()=>{allowComplete=true},restart(){host.close();host=open()},
    wait:state=>until(()=>view()?.state===state)}
}

test('A2A 只发送计数，先登记意图，独立候选经本地验收和费用核销',async t=>{
  const x=await fixture(t)
  const id=x.start()
  assert.equal(x.start(),id)
  assert.equal(x.db.get("SELECT count(*) n FROM effects WHERE target_id=? AND state='pending'",id).n,1)
  await x.wait('candidate')
  assert.deepEqual(x.packets.map(p=>p.method),['SendMessage','GetTask'])
  const v=x.view()
  assert.equal(v.report,'完整复核')
  assert.equal(v.reserved,3)
  assert.equal(x.db.get('SELECT count(*) n FROM acceptance').n,1)
  x.control('accept')
  assert.throws(()=>x.control('accept',v))
  assert.equal(x.db.get('SELECT count(*) n FROM acceptance').n,2)
  x.host.delegations.reconcile(x.project,id,2,'invoice')
  assert.equal(x.view().reserved,0)
  assert.equal(x.view().charged,2)
  assert.throws(()=>x.host.delegations.reconcile(x.project,id,2,'invoice'))
  assert.doesNotMatch(JSON.stringify(x.db.all('SELECT * FROM delegations')),/ephemeral|SECRET/)
})

test('独立复核前后与重启后原交付重放始终返回首次回执',async t=>{
  const x=await fixture(t)
  const {dispatchId}=x.request
  const original=x.db.get('SELECT output FROM reports WHERE dispatch_id=?',dispatchId).output
  const replay=()=>settle(x.db,dispatchId,original)
  const receipt=replay()
  x.start()
  await x.wait('candidate')
  assert.deepEqual(replay(),receipt)
  x.control('accept')
  assert.deepEqual(replay(),receipt)
  x.restart()
  assert.deepEqual(replay(),receipt)
  const review=reference(x.db.get("SELECT * FROM artifacts WHERE slot='test-result'"))
  assert.throws(()=>settle(x.db,dispatchId,original,null,'ended',{submission:1,testResult:review}),/CONFLICT/)
  assert.throws(()=>settle(x.db,dispatchId,'changed'),/CONFLICT/)
  x.db.write(()=>x.db.run("DELETE FROM receipts WHERE scope='delivery' AND request_id=?",dispatchId))
  assert.deepEqual(replay(),receipt)
  assert.throws(()=>settle(x.db,dispatchId,original,null,'ended',{submission:1,testResult:review}),/CONFLICT/)
  assert.equal(x.count('SendMessage'),1)
  assert.equal(x.db.get("SELECT count(*) n FROM events WHERE kind='task.completed'").n,1)
})

test('输入待办到期自动退出待办，保留期过后只可核销',async t=>{
  const x=await fixture(t,'input')
  x.a2a.reconcileMs=350
  x.a2a.retentionMs=600
  x.start()
  await x.wait('input-required')
  const before=x.view()
  await delay(410)
  assert.equal(x.view().state,'reconcile')
  assert.equal(x.view().pending,undefined)
  assert.throws(()=>x.control('input',before))
  await delay(240)
  assert.equal(x.view().canQuery,false)
  assert.equal(x.view().canCancel,false)
  assert.equal(x.view().reserved,3)
  assert.equal(x.count('SendMessage'),1)
})

for (const mode of ['lost','401','redirect','tracked']) test('A2A 发送一次，无可追踪回执 '+mode, async t=>{
  const x=await fixture(t,mode)
  const id=x.start()
  await x.wait('uncertain')
  x.restart()
  assert.equal(x.start(),id)
  assert.equal(x.view().reserved,3)
  assert.equal(x.view().canQuery,false)
  assert.equal(x.packets.length,1)
  assert.equal(x.db.get('SELECT count(*) n FROM delegation_artifacts').n,0)
})
for (const mode of ['direct','immediate-task','stream','stream-drop','subscribe-race','retry']) test('A2A 快照优先 '+mode,async t=>{
  const x=await fixture(t,mode)
  x.start()
  await x.wait('candidate')
  assert.equal(x.view().report,mode==='direct'?'即时回复':'完整复核')
  assert.equal(x.count('SendMessage'),1)
  if(x.a2a.card.capabilities.streaming)
    assert.deepEqual(x.packets.map(p=>p.method),['SendMessage','GetTask','SubscribeToTask','GetTask'])
  assert.equal(x.db.get("SELECT count(*) n FROM artifacts WHERE slot='test-result'").n,1)
  if(mode==='direct') assert.equal(x.db.get('SELECT remote_id FROM delegations').remote_id,null)
})
for (const mode of ['foreign','uri','missing-part','missing']) test('A2A 无有效完整成果保留待核对 '+mode,async t=>{
  const x=await fixture(t,mode)
  x.a2a.reconcileMs=380
  x.start()
  await x.wait('reconcile')
  assert.equal(x.view().reserved,3)
  assert.equal(x.view().report,undefined)
  assert.equal(x.count('SendMessage'),1)
  assert.ok(x.count('GetTask')>=1 && x.count('GetTask')<=3)
  assert.equal(x.db.get('SELECT count(*) n FROM delegation_artifacts').n,0)
})
for (const mode of ['input','auth']) test('A2A 待办只作用于当前任务版本 '+mode,async t=>{
  const x=await fixture(t,mode)
  x.start()
  await x.wait(mode+'-required')
  const v=x.view()
  assert.equal(v.pending,mode)
  if (mode==='auth') assert.throws(()=>x.control('input'))
  const op=mode==='input'?'input':'query'
  x.control(op)
  assert.throws(()=>x.control(op,v))
  await x.wait('candidate')
  assert.equal(x.count('SendMessage'),mode==='input'?2:1)
  assert.equal(x.db.get('SELECT count(*) n FROM delegations').n,1)
  if(mode==='input') assert.notEqual(x.packets[0].id,x.packets[1].id)
})
for (const mode of ['cancel','late','cancel-race']) test('A2A 已取消时不接纳迟到结果 '+mode,async t=>{
  const x=await fixture(t,mode)
  x.start()
  if(mode==='cancel-race') await until(()=>x.count('SendMessage')>0)
  else await x.wait('working')
  const view=x.view()
  x.control('cancel')
  assert.throws(()=>x.control('cancel',view))
  await x.wait(mode==='cancel'?'canceled':'late')
  assert.equal(x.count('CancelTask'),mode==='cancel-race'?0:1)
  assert.equal(x.db.get('SELECT count(*) n FROM delegation_artifacts').n,0)
  assert.equal(x.view().reserved,3)
})
test('A2A 无外发授权、旧输入、错误身份、超预算等均不发包',async t=>{
  const x=await fixture(t)
  for(const bad of [{epoch:2},{grantVersion:2},{dispatchId:'wrong'},{input:{...x.request.input,version:2}}])
    assert.throws(()=>x.start({...x.request,...bad}))
  for (const bad of [{budget:1},{endpoint:'https://example.com'},{enabled:false},{project:'wrong'},{policyVersion:2},{expiresAt:1}]) {
    const prior={...x.a2a}
    Object.assign(x.a2a,bad)
    assert.throws(()=>x.start())
    Object.assign(x.a2a,prior)
  }
  x.revoke()
  assert.throws(()=>x.start())
  assert.equal(x.db.get('SELECT count(*) n FROM delegations').n,0)
  assert.equal(x.packets.length,0)
})
test('A2A 在途委托占外部并发，不占本地 CLI，重启仅查询原任务',async t=>{
  const x=await fixture(t,'hang')
  x.start()
  await x.wait('working')
  assert.equal(x.host.active.size,0)
  const second=await x.source('other')
  assert.throws(()=>x.start(second),/并发/)
  x.complete()
  x.a2a.enabled=false
  x.restart()
  await x.wait('candidate')
  assert.equal(x.count('SendMessage'),1)
  assert.equal(x.packets.at(-1).method,'GetTask')
  assert.throws(()=>x.start(second))
})
test('A2A 接替后获准核对原引用，旧任期不能验收',async t=>{
  const x=await fixture(t,'hang')
  x.start()
  await x.wait('working')
  x.db.write(()=>x.db.run('UPDATE role_authority SET epoch=epoch+1,revision=revision+1 WHERE run_id=?',x.runId))
  const epochs=[]
  x.a2a.authorize=(_q,_op,epoch)=>{epochs.push(epoch);return true}
  x.complete()
  await x.wait('evidence')
  assert.ok(epochs.includes(2))
  assert.equal(x.count('SendMessage'),1)
  assert.throws(()=>x.control('accept'))
  assert.equal(x.view().report,undefined)
  assert.equal(x.view().canReview,true)
  assert.throws(()=>x.control('review',{...x.view(),epoch:1}))
  x.control('review')
  assert.equal(x.view().report,'完整复核')
  assert.equal(x.view().canAccept,true)
  const first=x.view()
  x.db.write(()=>x.db.run('UPDATE role_authority SET epoch=epoch+1 WHERE run_id=?',x.runId))
  assert.throws(()=>x.control('accept',first))
  assert.throws(()=>x.control('accept'))
  assert.equal(x.view().report,undefined)
  x.control('review')
  x.restart()
  x.control('accept')
  assert.equal(x.view().state,'accepted')
  assert.equal(x.db.get("SELECT count(*) n FROM artifacts WHERE slot='test-result'").n,1)
  assert.equal(x.count('SendMessage'),1)
})

test('同一委托明确更新授权只恢复查询权，原 ID、期限、预算与单次发送不变',async t=>{
  const x=await fixture(t,'hang')
  x.start()
  await x.wait('working')
  const original=x.db.get('SELECT * FROM delegations')
  x.a2a.grantVersion++
  x.a2a.expiresAt+=12000
  await x.wait('unauthorized')
  const stale=x.view()
  assert.equal(stale.canQuery,false)
  assert.equal(stale.canCancel,false)
  assert.equal(stale.canRebind,true)
  for (const key of ['tenant','principal','service','endpoint']) {
    const previous=x.a2a[key]
    x.a2a[key]+='other'
    assert.equal(x.view().canRebind,false)
    assert.throws(()=>x.control('rebind',stale))
    x.a2a[key]=previous
  }
  x.control('rebind')
  assert.throws(()=>x.control('query',stale))
  assert.equal(x.count('GetTask'),0)
  const after=x.db.get('SELECT * FROM delegations')
  for(const key of ['id','message_id','remote_id','context_id','deadline','expires_at','cost_limit','input_digest'])
    assert.equal(after[key],original[key])
  assert.equal(after.grant_version,2)
  x.complete()
  x.control('query')
  await x.wait('candidate')
  assert.equal(x.count('SendMessage'),1)
  assert.equal(x.count('GetTask'),1)
})

test('授权失效隐藏已展示报告；弃用与受信最终核销互相独立，拒绝伪造费用',async t=>{
  const x=await fixture(t)
  x.start()
  await x.wait('candidate')
  const candidate=x.view()
  assert.equal(candidate.canAccept,true)
  x.a2a.grantVersion++
  assert.equal(x.view().report,undefined)
  assert.equal(x.view().canAccept,false)
  assert.throws(()=>x.control('accept',candidate))
  x.control('discard')
  assert.equal(x.view().state,'discarded')
  assert.equal(x.view().reserved,3)
  assert.equal(x.view().report,undefined)
  assert.throws(()=>x.control('review'))
  assert.throws(()=>x.control('accept'))
  x.control('rebind')
  assert.equal(x.view().canReconcile,false)
  assert.throws(()=>x.control('reconcile'))
  x.a2a.settlement=(delegationId,messageId)=>({delegationId,messageId,remoteId:'wrong',cost:0,receipt:'x'})
  assert.throws(()=>x.control('reconcile'),/结算凭证/)
  assert.equal(x.view().reserved,3)
  x.a2a.settlement=(delegationId,messageId,remoteId)=>({delegationId,messageId,remoteId,cost:2,receipt:'private-invoice'})
  const v=x.view()
  assert.equal(v.canReconcile,true)
  x.host.command(x.project,{action:'delegation.control',runId:x.runId,instance:x.db.ownerId,id:v.id,revision:v.revision,
    epoch:v.epoch,operation:'reconcile',requestId:'settle',cost:0,receipt:'fake'})
  assert.equal(x.view().charged,2)
  assert.equal(x.view().reserved,0)
  assert.equal(x.view().state,'discarded')
  assert.throws(()=>x.control('reconcile'))
  assert.equal(x.db.get('SELECT count(*) n FROM acceptance').n,1)
  assert.doesNotMatch(JSON.stringify(x.db.all('SELECT * FROM events')),/private-invoice/)
  assert.equal(x.count('SendMessage'),1)
})

test('重启不重放输入待办或延长截止时间，截止后仍允许核对原任务',async t=>{
  const x=await fixture(t,'input')
  x.a2a.reconcileMs=500
  x.start()
  await x.wait('input-required')
  const before=x.view()
  x.restart()
  assert.equal(x.view().pending,'input')
  await x.wait('reconcile')
  assert.equal(x.view().deadline,before.deadline)
  assert.equal(x.view().pending,undefined)
  assert.equal(x.view().canQuery,true)
  assert.equal(x.count('GetTask'),0)
  x.control('query')
  await x.wait('candidate')
  assert.equal(x.count('SendMessage'),1)
})
test('A2A 失去授权后不发布返回内容',async t=>{
  const x=await fixture(t,'unauthorized-race')
  x.start()
  await x.wait('evidence')
  assert.equal(x.db.get("SELECT count(*) n FROM artifacts WHERE slot='test-result'").n,0)
})
test('A2A 服务身份或租户变更使旧授权失效',async t=>{
  const x=await fixture(t,'hang')
  x.start()
  await x.wait('working')
  x.a2a.tenant='new'
  await x.wait('unauthorized')
  assert.equal(x.packets.length,1)
  assert.throws(()=>x.control('query'))
  assert.equal(x.view().reserved,3)
})
test('v16 升至 v18 不从旧运行推断外部委托',async t=>{
  const x=await fixture(t)
  toV16(x.db.db)
  x.restart()
  assert.equal(x.db.get('PRAGMA user_version').user_version,18)
  assert.equal(x.db.get('SELECT count(*) n FROM delegations').n,0)
  assert.equal(x.db.get('SELECT count(*) n FROM reports').n,1)
  assert.equal(x.packets.length,0)
})

test('同一服务与租户的任务号不能交给第二份来源，未知费用继续保留',async t=>{
  const x=await fixture(t)
  x.start()
  await x.wait('candidate')
  const other=await x.source('second')
  const id=x.start(other)
  await until(()=>x.db.get('SELECT state FROM delegations WHERE id=?',id).state==='uncertain')
  assert.equal(x.db.get('SELECT count(*) n FROM delegations WHERE remote_id IS NOT NULL').n,1)
  assert.equal(x.db.get('SELECT sum(cost_limit) n FROM delegations WHERE charged IS NULL').n,6)
  assert.equal(x.count('SendMessage'),2)
  assert.equal(x.db.get('SELECT count(*) n FROM delegation_artifacts').n,1)
})
test('补充输入后再次要求输入不得自动或重复发送',async t=>{
  const x=await fixture(t,'repeat-input')
  x.start()
  await x.wait('input-required')
  x.control('input')
  await x.wait('reconcile')
  assert.throws(()=>x.control('input'))
  assert.equal(x.count('SendMessage'),2)
  assert.equal(x.db.get("SELECT count(*) n FROM effects WHERE kind='a2a.input'").n,1)
})
test('原任务认证挑战需要受信认证，停止自动查询与认证重放',async t=>{
  const x=await fixture(t,'get-auth')
  x.start()
  await x.wait('auth-required')
  assert.equal(x.host.delegations.busy,false)
  assert.equal(x.count('GetTask'),1)
  assert.equal(x.count('SendMessage'),1)
  assert.equal(x.view().pending,'auth')
})
test('自动核对时限过后、任务保留期内仍允许单次取消',async t=>{
  const x=await fixture(t,'slow')
  x.a2a.reconcileMs=300
  x.start()
  await x.wait('reconcile')
  assert.equal(x.view().canCancel,true)
  x.control('cancel')
  await x.wait('canceled')
  assert.equal(x.count('CancelTask'),1)
})
test('过期任务不重新发单，停用后重启仍可查看与核销',async t=>{
  const x=await fixture(t,'slow')
  const id=x.start()
  await x.wait('working')
  x.db.write(()=>x.db.run('UPDATE delegations SET expires_at=0,deadline=0 WHERE id=?',id))
  x.a2a.enabled=false
  x.restart()
  await x.wait('reconcile')
  assert.equal(x.view().canQuery,false)
  assert.throws(()=>x.control('query'))
  x.host.delegations.reconcile(x.project,id,0,'verified-closed')
  assert.equal(x.view().charged,0)
  assert.equal(x.count('SendMessage'),1)
})
test('桌面不能指定对端、跨运行操作或重放上一任 Host 的命令',async t=>{
  const x=await fixture(t,'input')
  x.start()
  await x.wait('input-required')
  const {id,revision}=x.view()
  const action={action:'delegation.control',id,revision,epoch:1,instance:x.db.ownerId,operation:'input',runId:x.runId}
  for (const patch of [{runId:'other'},{instance:'stale'},{revision:revision+1},{operation:'send'}])
    assert.throws(()=>x.host.command(x.project,{...action,...patch}))
  assert.equal(x.count('SendMessage'),1)
})

test('总 Agent 实际接替后，新任期只查询前任的复核任务',async t=>{
  const x=await fixture(t,'hang')
  const epochs=[]
  const a2a={...x.a2a,authorize:(_q,op,epoch)=>{epochs.push([op,epoch]);return true}}
  const lead=[]
  let runId
  const adapter={
    capabilities:[],manageAccount(){},
    readIdentity(account) {
      return {loggedIn:true,userId:account,inventory:{model:'test',effort:'medium'},limits:{
        accountId:account,ordinaryUsageAllowed:true,rateLimits:{limitId:'codex',planType:'team',
          primary:{usedPercent:10,windowDurationMins:300,resetsAt:2000000000},
          secondary:{usedPercent:20,windowDurationMins:10080,resetsAt:2000100000}}}}
    },
    async execute(task,_inputs,{memory,handoff}) {
      await delay(2)
      memory.open(crypto.randomUUID(),'turn')
      if (task.id==='coord-0') return JSON.stringify({action:'add',reason:'核查范围',tasks:[
        {id:'read',scope:'read-only',goal:'查看实现',acceptance:'统计结果',deliverable:'报告',dependsOn:[]}]})
      if (!task.coordinator) return '{"passed":8,"failed":1}'
      lead.push(task.account)
      if (task.account==='alpha') {
        const {dispatch_id:dispatchId}=host.db.get("SELECT dispatch_id FROM dispatches WHERE task_id='coord-1' AND phase='running'")
        host.delegations.start(project,{dispatchId,epoch:1,grantVersion:1,input:reference(currentReport(host.db,runId,'read'))})
        await until(()=>host.db.get("SELECT 1 FROM delegations WHERE state='working'"))
        throw Object.assign(new Error('额度耗尽'),{code:'USAGE_LIMIT'})
      }
      const {ack,body}=handoff.claim()
      assert.deepEqual(JSON.parse(body).delegations,[host.db.get('SELECT id FROM delegations').id])
      assert.doesNotMatch(body,/ephemeral|remote-1|127\.0\.0\.1/)
      handoff.confirm(ack)
      assert.equal(ack.epoch,2)
      x.complete()
      return JSON.stringify({action:'finish',answer:'核查完成',evidence:['read']})
    }
  }
  const host=new RuntimeHost({live:true,a2a,resolveAgent:()=>adapter})
  t.after(()=>host.close())
  const project=registerProject(host.db,process.cwd())
  a2a.project=project
  const send=cmd=>host.command(project,cmd)
  const expected=account=>{
    const {accountId,bindingVersion}=send({action:'accounts'}).find(a=>a.account===account)
    return {accountId,bindingVersion,instance:host.db.ownerId}
  }
  const version=()=>poolVersion(members(host.db,project))
  for(const account of ['alpha','beta','gamma']) {
    const lease=send({action:'account.acquire',account,operation:'login'})
    await send({action:'account.release',...lease,success:true})
  }
  send({action:'pool.set',account:'gamma',expected:expected('gamma'),weight:1,poolVersion:version(),requestId:'pool'})
  const budget={primary:5,secondary:3}
  runId=send({action:'submit',kind:'run',requestId:'dynamic',text:'核查代码',dynamic:true,handoff:{poolVersion:version()},
    bindings:[{taskId:'coord-0',account:'alpha',...expected('alpha'),budget},
      {taskId:'worker-template',account:'beta',...expected('beta'),budget}]}).id
  const inspect=()=>send({action:'inspect',runId})
  await until(()=>inspect().state!=='running')
  assert.equal(inspect().state,'completed',JSON.stringify(inspect().tasks.map(t=>t.error)))
  await until(()=>!host.delegations.busy)
  assert.deepEqual(lead,['alpha','gamma'])
  assert.equal(host.db.get('SELECT state FROM delegations').state,'evidence')
  assert.equal(x.count('SendMessage'),1)
  assert.ok(epochs.some(([op,epoch])=>op==='get' && epoch===2))
})
