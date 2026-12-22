import { getRun,claim,prepare,settle } from '../dist/backend/src/runs.js'
import { transition } from '../dist/backend/src/cluster.js'
import { readChanges,reviewInput } from '../dist/backend/src/worktrees.js'
import { digest } from '../dist/backend/src/store.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { resolveDemoAgent } from '../dist/backend/src/demo.js'

const git=(cwd,...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@localhost',...args],
  {cwd,encoding:'utf8',windowsHide:true}).trim()

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'nexcode-git-'))
  const seed=name=>{
    const path=join(dir,name)
    mkdirSync(path)
    git(path,'init','-b','main')
    writeFileSync(join(path,'base.txt'),'old\n')
    git(path,'add','.')
    git(path,'commit','-m','seed')
    return path
  }
  const root=seed('project')
  const adapter=resolveDemoAgent('codex')
  const calls=[]
  const run=adapter.execute
  adapter.execute=(task,inputs,options)=>{
    calls.push({task,inputs,options})
    return run(task,inputs,options)
  }
  const start=()=>new RuntimeHost({dir:join(dir,'host'),resolveAgent:()=>adapter})
  let host=start()
  t.after(()=>{host.close();rmSync(dir,{force:true,recursive:true,maxRetries:3})})
  const project=registerProject(host.db,root)
  const send=cmd=>host.command(project,cmd)
  let runId
  const inspect=()=>send({action:'inspect',runId})
  const submit=(development,extras={})=>runId=send({action:'submit',kind:'run',dynamic:true,development,text:'test',requestId:randomUUID(),...extras}).id
  const command=(action='changes.merge',repo='main')=>({action,repo,runId,version:inspect().changes.version,instance:host.db.ownerId,requestId:randomUUID()})
  async function wait(until=r=>r.state!=='running') {
    for (let i=0;i<500;i++) {
      const r=inspect()
      if (until(r)) return r
      await delay(15)
    }
    assert.fail('等待任务超时')
  }
  return {root,dir,seed,adapter,calls,inspect,submit,send,command,wait,get db(){return host.db},restart(){host.close();host=start()}}
}

test('两个文件隔离交付、盲审同一版本、分支失效与显式合入清理',async t=>{
  const x=fixture(t)
  x.submit('main:base.txt\nmain:src/new.txt')
  const r=await x.wait()
  assert.equal(r.state,'completed',JSON.stringify(r.tasks.map(t=>[t.id,t.error])))
  const {items,version,ready,reviews}=r.changes
  assert.equal(ready,true)
  assert.equal(items.length,2)
  assert.notEqual(items[0].path,items[1].path)
  assert.equal(readFileSync(join(x.root,'base.txt'),'utf8'),'old\n')
  assert.equal(git(x.root,'status','--porcelain'),'')
  assert.equal(reviews.length,2)
  for (const {task,inputs} of x.calls.filter(c=>c.task.candidateReview)) {
    assert.ok(task.prompt.includes(version))
    assert.deepEqual(Object.keys(inputs).sort(),['write-1','write-2'])
  }
  assert.throws(()=>x.calls.find(c=>c.task.writer).options.workspace.write({content:'late'}))
  const cmd=x.command()
  assert.throws(()=>x.send({...cmd,version:'stale'}))
  git(x.root,'switch','-q','-c','other')
  assert.throws(()=>x.send(cmd),/目标版本/)
  git(x.root,'switch','-q','main')
  assert.equal(x.send(cmd).state,'merged')
  assert.equal(x.send(cmd).state,'merged')
  assert.ok(existsSync(join(x.root,'src/new.txt')))
  const cleanup=x.command('changes.cleanup')
  writeFileSync(join(items[0].path,'extra'),'new reference')
  assert.throws(()=>x.send(cleanup),/拒绝清理/)
  rmSync(join(items[0].path,'extra'))
  assert.equal(x.send(cleanup).state,'cleaned')
  assert.ok(items.every(i=>!existsSync(i.path)))
  assert.ok(existsSync(x.root))
})

test('同文件冲突保留两份差异，重启后仍可核对，禁止越界输入',async t=>{
  const x=fixture(t)
  for (const file of ['../outside','.git/config','C:/other','dir\\test','.env','nul.txt'])
    assert.throws(()=>x.submit('main:'+file))
  x.submit('main:base.txt\nmain:base.txt')
  const r=await x.wait()
  assert.match(r.changes.problem,/CONFLICT/)
  assert.ok(!r.changes.ready)
  x.restart()
  for (const item of x.inspect().changes.items) {
    assert.match(item.patch,/NexCode sample/)
    assert.ok(existsSync(item.path))
  }
  assert.equal(git(x.root,'status','--porcelain'),'')
  assert.throws(()=>x.send(x.command()))
})

test('跨仓库复核固定组合，部分合入不回滚，目标漂移拒绝继续',async t=>{
  const x=fixture(t)
  const other=x.seed('other')
  x.send({action:'configure',expectedPolicyVersion:1,requestId:randomUUID(),settings:{repositories:[{id:'other',path:other}]}})
  x.submit('main:first.txt\nother:second.txt')
  const r=await x.wait()
  assert.equal(r.changes.ready,true)
  for (const {task} of x.calls.filter(c=>c.task.candidateReview)) {
    assert.ok(r.changes.targets.every(v=>task.prompt.includes(v.commit)))
  }
  x.send(x.command())
  git(other,'commit','--allow-empty','-m','changed')
  assert.throws(()=>x.send(x.command('changes.merge','other')),/目标版本/)
  x.restart()
  assert.deepEqual(x.inspect().changes.targets.map(t=>t.state),['merged','review'])
  assert.equal(git(x.root,'rev-parse','HEAD'),r.changes.targets[0].commit)
  assert.ok(!existsSync(join(other,'second.txt')))
})

test('接替只允许已停止且差异可复验的写入者，旧实例不能再写',async t=>{
  const x=fixture(t)
  let old,restored
  const original=x.adapter.execute
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.writer) return original(task,inputs,options)
    await delay(5)
    const {workspace,handoff,memory}=options
    memory.open(randomUUID(),'turn')
    if (!handoff.claim) {
      old=workspace
      workspace.write({content:'checkpoint\n'})
      await handoff.save({mode:'request',completed:'更新',pending:'收尾',nextAction:'核实'})
      assert.throws(()=>old.write({content:'late'}))
      return 'old'
    }
    assert.throws(()=>workspace.write({content:'early'}))
    assert.equal(old.cwd,workspace.cwd)
    const claim=handoff.claim()
    assert.match(claim.body,/digest/)
    handoff.confirm(claim.ack)
    assert.throws(()=>old.write({content:'late'}))
    assert.equal(readFileSync(join(workspace.cwd,'base.txt'),'utf8'),'checkpoint\n')
    workspace.write({content:'done\n'})
    restored=true
    return 'new'
  }
  x.submit('main:base.txt',{handoff:{}})
  const r=await x.wait()
  assert.ok(restored,JSON.stringify(r.tasks.map(t=>[t.id,t.error])))
  assert.equal(r.changes.items.length,1)
  assert.match(r.changes.items[0].patch,/\+done/)
  assert.equal(r.changes.ready,true)
})

test('未交付写入与拒绝合入的证据均保留，失败不回退项目根目录',async t=>{
  const x=fixture(t)
  const original=x.adapter.execute
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.writer) return original(task,inputs,options)
    await delay(5)
    options.workspace.write({content:'not committed\n'})
    throw new Error('stopped')
  }
  x.submit('main:base.txt')
  const r=await x.wait()
  const item=r.changes.items[0]
  assert.equal(item.state,'retained')
  x.restart()
  assert.match(x.inspect().changes.items[0].patch,/not committed/)
  assert.equal(readFileSync(join(item.path,'base.txt'),'utf8'),'not committed\n')
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('合入、清理后回执落库失败，仅核对结果；预览后新登记的目录禁止清理',async t=>{
  const x=fixture(t)
  x.submit('main:base.txt')
  const {changes}=await x.wait()
  const {path}=changes.items[0]
  function loseReceipt(cmd) {
    const run=x.db.run
    x.db.run=function(sql,...args) {
      if (sql.startsWith('INSERT INTO receipts')) throw new Error('simulated disk full')
      return run.call(this,sql,...args)
    }
    try { assert.throws(()=>x.send(cmd),/simulated disk full/) }
    finally { x.db.run=run }
    x.restart()
  }
  loseReceipt(x.command())
  assert.equal(git(x.root,'rev-parse','HEAD'),changes.targets[0].commit)
  assert.equal(x.inspect().changes.targets[0].state,'merging')
  assert.equal(x.send(x.command()).state,'merged')
  const cleanup=x.command('changes.cleanup')
  const project=registerProject(x.db,path)
  assert.throws(()=>x.send(cleanup),/仍被引用/)
  assert.ok(existsSync(path))
  x.db.write(()=>x.db.run('DELETE FROM repositories WHERE project_id=?',project))
  loseReceipt(cleanup)
  assert.equal(existsSync(path),false)
  assert.equal(x.inspect().changes.targets[0].state,'cleaning')
  assert.equal(x.send(x.command('changes.cleanup')).state,'cleaned')
  assert.ok(existsSync(x.root))
})

test('分配目录不可用时不调用写执行器，不触碰原目录',async t=>{
  const x=fixture(t)
  writeFileSync(join(x.dir,'host','worktrees'),'occupied')
  x.submit('main:base.txt')
  const r=await x.wait()
  assert.equal(r.tasks.find(t=>t.id==='write-1').status,'failed')
  assert.equal(x.calls.length,1)
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('替补认领后工作树被外部改写，禁止继续写入',async t=>{
  const x=fixture(t)
  const original=x.adapter.execute
  let rejected=false
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.writer) return original(task,inputs,options)
    await delay(5)
    const {memory,handoff,workspace}=options
    memory.open(randomUUID(),'turn')
    if (!handoff.claim) {
      workspace.write({content:'checkpoint\n'})
      await handoff.save({mode:'request',completed:'保存',pending:'检查',nextAction:'完成'})
      return 'old'
    }
    handoff.confirm(handoff.claim().ack)
    writeFileSync(join(workspace.cwd,'base.txt'),'external\n')
    assert.throws(()=>workspace.write({content:'stale\n'}),/接替差异已变化/)
    rejected=true
    throw new Error('refused')
  }
  x.submit('main:base.txt',{handoff:{}})
  const r=await x.wait()
  assert.ok(rejected)
  assert.equal(r.changes.ready,false)
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('独立复核换人只计一次，替补仍只获取组合候选和实现报告',async t=>{
  const x=fixture(t)
  const original=x.adapter.execute
  const attempts=[]
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.candidateReview) return original(task,inputs,options)
    const {memory,handoff}=options
    await delay(2)
    memory.open(randomUUID(),'turn')
    assert.deepEqual(Object.keys(inputs),['write-1'])
    assert.ok(!JSON.stringify({inputs,prompt:task.prompt}).includes('review-private-1'))
    attempts.push([task.id,task.account])
    if (task.id==='review-1') return 'PASS\nreview-private-1'
    if (handoff.claim) {
      const claim=handoff.claim()
      assert.doesNotMatch(claim.body,/review-private-1/)
      handoff.confirm(claim.ack)
      return 'PASS\nreview-replacement'
    }
    await handoff.save({mode:'request',completed:'初步核对',pending:'待检查',nextAction:'继续复核'})
    return 'FAIL\nold reviewer'
  }
  x.submit('main:base.txt',{handoff:{}})
  const r=await x.wait()
  assert.equal(r.state,'completed',JSON.stringify(r.tasks.map(t=>[t.id,t.error])))
  assert.deepEqual(attempts,[['review-1','beta'],['review-2','beta'],['review-2','standby-worker']])
  assert.equal(r.changes.reviews.length,2)
  assert.equal(r.changes.reviews.find(v=>v.task==='review-2').dispatch,r.tasks.find(t=>t.id==='review-2').dispatchId)
  assert.ok(r.changes.ready)
})

test('执行器异常失联保留已写内容，停止确认前不恢复、不合入、不清理',async t=>{
  const x=fixture(t)
  const original=x.adapter.execute
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.writer) return original(task,inputs,options)
    await delay(2)
    options.workspace.write({content:'unconfirmed\n'})
    throw Object.assign(new Error('unknown exit'),{code:'EXECUTION_UNCERTAIN'})
  }
  x.submit('main:base.txt',{handoff:{}})
  const r=await x.wait(r=>r.tasks.some(t=>t.status==='uncertain'))
  const item=r.changes.items[0]
  assert.equal(item.state,'unknown')
  assert.throws(()=>x.calls.find(c=>c.task.writer).options.workspace.write({content:'late'}))
  assert.equal(x.db.get('SELECT uncertain FROM claims WHERE holder=?',item.dispatch).uncertain,1)
  x.restart()
  assert.equal(x.inspect().changes.items[0].state,'unknown')
  assert.equal(readFileSync(join(item.path,'base.txt'),'utf8'),'unconfirmed\n')
  assert.throws(()=>x.send(x.command()))
  assert.throws(()=>x.send(x.command('changes.cleanup')))
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('已有忽略文件与二进制文件不可覆盖，外部写入不能伪装成交付',async t=>{
  const x=fixture(t)
  writeFileSync(join(x.root,'.gitignore'),'private.txt\n')
  writeFileSync(join(x.root,'private.txt'),'ignored\n')
  writeFileSync(join(x.root,'binary.bin'),Buffer.from([0,1,2]))
  git(x.root,'add','.gitignore','binary.bin')
  git(x.root,'commit','-m','fixture')
  assert.throws(()=>x.submit('main:private.txt'),/忽略文件/)
  assert.throws(()=>x.submit('main:binary.bin'),/二进制/)
  const original=x.adapter.execute
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.writer) return original(task,inputs,options)
    await delay(1)
    options.workspace.write({content:'intended\n'})
    writeFileSync(join(options.cwd,'base.txt'),'unexpected\n')
    return 'reported'
  }
  x.submit('main:base.txt')
  const r=await x.wait()
  assert.match(r.changes.problem,/外部修改/)
  assert.equal(r.changes.ready,false)
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('文件发布后保存摘要失败，重启时仍能定位文件，禁止生成未经确认的候选',async t=>{
  const x=fixture(t)
  const original=x.adapter.execute
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.writer) return original(task,inputs,options)
    await delay(2)
    const run=x.db.run
    x.db.run=function(sql,...args) {
      if (sql.startsWith('UPDATE changes')) throw Object.assign(new Error('disk full'),{code:'ERR_SQLITE_ERROR'})
      return run.call(this,sql,...args)
    }
    try { options.workspace.write({content:'recoverable\n'}) }
    finally { x.db.run=run }
  }
  x.submit('main:base.txt')
  const r=await x.wait()
  assert.equal(r.changes.ready,false)
  assert.equal(r.changes.items[0].state,'retained')
  x.restart()
  assert.equal(readFileSync(join(x.inspect().changes.items[0].path,'base.txt'),'utf8'),'recoverable\n')
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('复核后项目撤权使审批入口和旧请求一起失效',async t=>{
  const x=fixture(t)
  x.submit('main:base.txt')
  assert.equal((await x.wait()).changes.ready,true)
  const old=x.command()
  x.send({action:'configure',requestId:randomUUID(),expectedPolicyVersion:1,settings:{allowCrossAccount:false}})
  assert.equal(x.inspect().changes.ready,false)
  assert.throws(()=>x.send(old),/审批已失效/)
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('运行取消后停止写入并保留未交付的文件',async t=>{
  const x=fixture(t)
  const original=x.adapter.execute
  const started=Promise.withResolvers(),stop=Promise.withResolvers()
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.writer) return original(task,inputs,options)
    await delay(2)
    options.workspace.write({content:'pending\n'})
    started.resolve(options.workspace)
    await stop.promise
    return 'late'
  }
  const runId=x.submit('main:base.txt')
  const workspace=await started.promise
  const r=x.inspect()
  x.send({action:'cancel',runId,requestId:randomUUID(),expectedState:r.state,planVersion:r.planVersion,expectedControlSequence:r.controlSequence})
  assert.throws(()=>workspace.write({content:'later'}))
  stop.resolve()
  const result=await x.wait(r=>r.state==='cancelled')
  assert.equal(result.changes.ready,false)
  assert.equal(result.changes.items[0].state,'retained')
  assert.equal(readFileSync(join(workspace.cwd,'base.txt'),'utf8'),'pending\n')
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('V2-04 候选 H1 一票否决，H2 必须重新双审，原输入、票据和报告仍可追溯',async t=>{
  const x=fixture(t)
  const execute=x.adapter.execute
  x.adapter.execute=(task,inputs,options)=>task.id==='review-2'?'FAIL\n需要修订':execute(task,inputs,options)
  const id=x.submit('main:base.txt')
  const first=await x.wait()
  const db=x.db
  const original=readChanges(db,id),h1=original.version
  assert.ok(h1)
  assert.equal(first.changes.ready,false)
  assert.equal(first.changes.targets[0].patch,undefined)
  assert.equal(first.changes.items[0].patch,undefined)
  assert.deepEqual(db.all('SELECT decision FROM reviews WHERE candidate_digest=? ORDER BY task_id',h1).map(r=>r.decision),['pass','fail'])
  assert.equal(db.get("SELECT count(*) n FROM acceptance WHERE slot='patch'").n,0)
  const old=original.items[0].dispatch
  const firstReview=original.reviews[0].dispatch
  // Simulate an explicitly authorized revision. No automatic reopening of a completed run.
  db.run("UPDATE runs SET state='running' WHERE run_id=?",id)
  db.run("UPDATE tasks SET status=CASE WHEN task_id='write-1' THEN 'ready' ELSE 'pending' END WHERE run_id=? AND task_id IN ('write-1','review-1','review-2')",id)
  const run=getRun(db,first.projectId,id)
  const start=taskId=>{
    const task=JSON.parse(run.plan_json).tasks.find(t=>t.id===taskId)
    const dispatch=db.write(()=>claim(db,run,task))
    db.write(()=>prepare(db,dispatch))
    if (task.candidateReview) reviewInput(db,id,dispatch,task)
    db.write(()=>{
      db.run("UPDATE dispatches SET phase='running' WHERE dispatch_id=?",dispatch)
      transition(db,dispatch,'active')
    })
    return dispatch
  }
  const next=start('write-1')
  const patch='synthetic second revision'
  Object.assign(original.items[0],{dispatch:next,patch,digest:digest(patch),commit:'second'})
  Object.assign(original.targets[0],{patch,commit:'second'})
  db.run('UPDATE changes SET body=? WHERE run_id=?',JSON.stringify(original),id)
  settle(db,next,'revised',null,'ended')
  const h2=readChanges(db,id).version
  assert.notEqual(h2,h1)
  const review1=start('review-1')
  settle(db,review1,'PASS\nchecked',null,'ended')
  assert.equal(db.get("SELECT count(*) n FROM acceptance WHERE slot='patch'").n,0)
  const review2=start('review-2')
  settle(db,review2,'PASS\nindependent check',null,'ended')
  assert.equal(db.get("SELECT version FROM acceptance WHERE slot='patch' AND current=1").version,2)
  assert.equal(db.get("SELECT count(*) n FROM reviews WHERE candidate_digest=? AND decision='pass'",h2).n,2)
  assert.equal(db.get("SELECT count(*) n FROM reviews WHERE candidate_digest=?",h1).n,2)
  const input=db.get("SELECT * FROM artifact_inputs WHERE dispatch_id=? AND slot='patch'",firstReview)
  assert.equal(input.source_dispatch_id,old)
  assert.equal(input.version,1)
  assert.equal(input.candidate_digest,h1)
  assert.equal(db.get("SELECT source_dispatch_id FROM artifact_inputs WHERE dispatch_id=? AND slot='patch'",review1).source_dispatch_id,next)
  const changed=readChanges(db,id)
  changed.targets[0].patch+='tamper'
  db.run('UPDATE changes SET body=? WHERE run_id=?',JSON.stringify(changed),id)
  assert.equal(x.inspect().changes.ready,false)
  assert.throws(()=>x.send(x.command()),/审批已失效/)
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('V2-05 写入者连续交接只复用已核对的工作树，前两任都不能回写',async t=>{
  const x=fixture(t),writers=[]
  const original=x.adapter.execute
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.writer) return original(task,inputs,options)
    await delay(2)
    const {memory,handoff,workspace}=options
    memory.open(randomUUID(),'turn')
    const n=writers.length
    writers.push(workspace)
    if (n) {
      assert.equal(workspace.cwd,writers[0].cwd)
      const claim=handoff.claim()
      assert.equal(claim.ack.epoch,n+1)
      assert.throws(()=>workspace.write({content:'not yet'}))
      assert.equal(readFileSync(join(workspace.cwd,'base.txt'),'utf8'),'stage '+n+'\n')
      handoff.confirm(claim.ack)
      for (const old of writers.slice(0,n)) assert.throws(()=>old.write({content:'late'}))
    }
    workspace.write({content:'stage '+(n+1)+'\n'})
    if (n<2) {
      assert.equal((await handoff.save({mode:'request',completed:'stage '+n,pending:'review',nextAction:'continue'})).accepted,true)
      assert.throws(()=>workspace.write({content:'frozen'}))
    }
    return 'writer '+n
  }
  x.submit('main:base.txt',{handoff:{}})
  const run=await x.wait()
  assert.equal(run.state,'completed',JSON.stringify(run.tasks.map(t=>t.error)))
  assert.equal(writers.length,3)
  assert.equal(run.changes.items.length,1)
  assert.ok(run.changes.ready)
  assert.match(run.changes.items[0].patch,/stage 3/)
  assert.equal(x.db.get("SELECT count(*) n FROM artifacts WHERE kind='patch'").n,1)
  assert.equal(git(x.root,'status','--porcelain'),'')
})

test('V2-05 认领到确认之间文件漂移，不授予替补写权',async t=>{
  const x=fixture(t)
  const original=x.adapter.execute
  let blocked=false
  x.adapter.execute=async(task,inputs,options)=>{
    if (!task.writer) return original(task,inputs,options)
    await delay(2)
    const {memory,handoff,workspace}=options
    memory.open(randomUUID(),'turn')
    if (!handoff.claim) {
      workspace.write({content:'checkpoint\n'})
      await handoff.save({mode:'request',completed:'保存',pending:'核对',nextAction:'继续'})
      return 'old'
    }
    const {ack}=handoff.claim()
    writeFileSync(join(workspace.cwd,'base.txt'),'external\n')
    assert.throws(()=>handoff.confirm(ack),/差异已变化/)
    assert.throws(()=>workspace.write({content:'not authorized'}))
    blocked=true
    return 'unconfirmed'
  }
  x.submit('main:base.txt',{handoff:{}})
  const run=await x.wait()
  assert.ok(blocked)
  assert.equal(run.changes.ready,false)
  assert.equal(x.db.get("SELECT count(*) n FROM handoffs WHERE state='confirmed'").n,0)
  assert.equal(x.db.get("SELECT count(*) n FROM artifacts WHERE kind='patch'").n,0)
  assert.equal(git(x.root,'status','--porcelain'),'')
})
