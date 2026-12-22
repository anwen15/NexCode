import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { Store,digest } from '../dist/backend/src/store.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { getRun,claim,prepare,settle } from '../dist/backend/src/runs.js'
import { supervise } from '../dist/backend/src/execution.js'
import { transition } from '../dist/backend/src/cluster.js'
import { prepareTurn } from '../dist/backend/src/sessions.js'
import { backfillArtifacts,stageExternal,readAccepted,reference,submitArtifact,acceptArtifact } from '../dist/backend/src/artifacts.js'
import { toV14 } from '../support/legacy-store.mjs'

const tasks=[{id:'source',account:'alpha',prompt:'check'},{id:'consumer',account:'beta',prompt:'use',dependsOn:['source']}]
function fixture(t,dir) {
  const host=new RuntimeHost({dir})
  const {db}=host
  t.after(()=>{if (!host.closed) host.close()})
  const project=registerProject(db,process.cwd())
  const start=(requestId='one',count=2)=>host.submit(project,{kind:'run',requestId,plan:{tasks:tasks.slice(0,count)},text:'check'}).id
  const take=(id,index=0)=>{
    const run=getRun(db,project,id)
    return db.write(()=>claim(db,run,JSON.parse(run.plan_json).tasks[index]))
  }
  function activate(id) {
    return db.write(()=>{
      const call=prepare(db,id)
      db.run("UPDATE dispatches SET phase='running' WHERE dispatch_id=?",id)
      transition(db,id,'active')
      return call
    })
  }
  return {host,db,project,start,take,activate}
}

function split(text,kind='report') {
  const bytes=Buffer.from(text)
  const manifest={kind,parts:2,sizeBytes:bytes.length,digest:digest(bytes)}
  const parts=[{index:0,bytes:bytes.subarray(0,2)},{index:1,bytes:bytes.subarray(2)}]
  return {manifest,parts}
}

test('V2-04 乱序、重复、缺片、替换、跨项目与测试结果验收',t=>{
  const {db,project,start,take,activate,host}=fixture(t)
  const run=start(),id=take(run)
  activate(id)
  const {manifest,parts}=split('初稿')
  const stage=(m,p,n=1)=>db.write(()=>stageExternal(db,project,id,n,m,p))
  assert.throws(()=>stage(manifest,[parts[0]]),/不完整/)
  assert.throws(()=>stage(manifest,[parts[0],{index:0,bytes:Buffer.from('xx')},parts[1]]),/冲突/)
  assert.throws(()=>stage({...manifest,digest:digest('wrong')},parts),/摘要/)
  for (const contentRef of ['C:/secrets','https://example.com/body']) assert.throws(()=>stage({...manifest,contentRef},parts),/清单/)
  assert.equal(db.get('SELECT count(*) n FROM artifacts').n,0)
  const first=stage(manifest,[parts[1],parts[0],parts[1]])
  assert.deepEqual(stage(manifest,parts),first)
  assert.throws(()=>readAccepted(db,project,first),/未获准/)
  const final='更正\r\n结果 ✅'
  const correction=split(final)
  assert.throws(()=>stage(correction.manifest,correction.parts),/ARTIFACT_CONFLICT/)
  const ref=stage(correction.manifest,correction.parts,2)
  assert.equal(ref.artifactId,first.artifactId)
  assert.equal(ref.version,2)
  assert.equal(ref.sizeBytes,Buffer.byteLength(final))
  assert.notEqual(ref.contentRef,first.contentRef)
  const results=split('{"passed":2,"failed":1}','test-result')
  const testResult=stage(results.manifest,results.parts)
  assert.equal(db.get('SELECT count(*) n FROM acceptance').n,0)
  assert.equal(db.get("SELECT status FROM tasks WHERE task_id='consumer'").status,'pending')
  const commit=()=>settle(db,id,final,null,'ended',{submission:2,testResult})
  assert.deepEqual(commit(),{dispatchId:id,reportVersion:2})
  assert.deepEqual(commit(),{dispatchId:id,reportVersion:2})
  assert.throws(()=>settle(db,id,'替换',null,'ended',{submission:2,testResult}),/CONFLICT/)
  assert.throws(()=>settle(db,id,final,null,'ended',{submission:2}),/CONFLICT/)
  assert.throws(()=>settle(db,id,final,null,'ended',{submission:2,testResult:{...testResult,contentRef:'wrong'}}),/CONFLICT/)
  assert.equal(db.get('SELECT count(*) n FROM acceptance').n,2)
  assert.equal(db.get("SELECT count(*) n FROM events WHERE kind='task.completed'").n,1)
  assert.equal(readAccepted(db,project,ref),final)
  assert.equal(readAccepted(db,project,testResult),'{"passed":2,"failed":1}')
  assert.throws(()=>readAccepted(db,project,first),/未获准/)
  assert.throws(()=>readAccepted(db,registerProject(db,join(process.cwd(),'test')),ref),/未获准/)
  for (const change of [{version:1},{dispatchId:'other'},{contentRef:'file:///private'},{sizeBytes:1},{digest:first.digest}])
    assert.throws(()=>readAccepted(db,project,{...ref,...change}),/未获准/)
  const consumer=take(run,1)
  assert.deepEqual(activate(consumer).inputs,{source:final})
  assert.equal(db.get('SELECT version FROM artifact_inputs WHERE dispatch_id=?',consumer).version,2)
  assert.throws(()=>db.run("UPDATE artifacts SET digest='x'"),/immutable/)
  assert.throws(()=>db.run('DELETE FROM artifact_inputs'),/retained/)
  const view=host.state(project,run,{tasks})
  assert.equal(view.session.tasks[1].inputs[0].reportVersion,2)
  assert.equal(view.session.cluster.roles[1].history[0].reportVersion,2)
  assert.ok(!JSON.stringify(view).includes(ref.contentRef))
})

test('V2-04 已固定版本损坏会拦截开工，不改读其他候选，真正回滚发布与结算',t=>{
  const {db,project,start,take,activate}=fixture(t)
  const run=start(),id=take(run)
  activate(id)
  db.db.exec("CREATE TRIGGER fail_accept BEFORE INSERT ON acceptance BEGIN SELECT RAISE(ABORT,'lost'); END")
  assert.throws(()=>settle(db,id,'text'),/lost/)
  assert.equal(db.get('SELECT count(*) n FROM artifacts').n,0)
  assert.equal(db.get('SELECT count(*) n FROM claims').n,1)
  assert.equal(db.get("SELECT status FROM tasks WHERE task_id='consumer'").status,'pending')
  db.db.exec('DROP TRIGGER fail_accept')
  const queued=db.write(()=>submitArtifact(db,project,id,'report','newer',2))
  assert.throws(()=>db.write(()=>submitArtifact(db,project,id,'report','late',1)),/过期/)
  settle(db,id,'newer',null,'ended',{submission:2})
  const consumer=take(run,1)
  db.db.exec('DROP TRIGGER immutable_artifacts')
  db.run('UPDATE artifacts SET content=? WHERE artifact_id=?',Buffer.from('alter'),queued.artifact_id)
  assert.throws(()=>activate(consumer),/输入 source.*摘要/)
  assert.throws(()=>readAccepted(db,project,reference(queued)),/摘要/)
  assert.equal(db.get("SELECT phase FROM dispatches WHERE dispatch_id=?",consumer).phase,'claimed')
})

test('V2-04 续聊固定第 2 版，私有候选和失效版本不能替换来源',t=>{
  const {db,project,start,take,activate,host}=fixture(t)
  const run=start('follow',1),id=take(run)
  activate(id)
  db.write(()=>submitArtifact(db,project,id,'report','private',1))
  settle(db,id,'approved',null,'ended',{submission:2})
  const session=db.get('SELECT * FROM sessions WHERE source_run_id=?',run)
  assert.equal(session.source_version,2)
  const {turnId}=host.submit(project,{kind:'chat',id:run,account:'alpha',requestId:'ask',text:'why'})
  const turn={...session,...db.get('SELECT * FROM turns WHERE turn_id=?',turnId)}
  assert.equal(prepareTurn(db,turn).report,'approved')
  assert.throws(()=>prepareTurn(db,{...turn,source_version:1}),/源报告不可用/)
})

test('V2-04 未复核补丁无法接受，任务版本过期不发布',t=>{
  const {db,project,start,take,activate}=fixture(t)
  const id=take(start())
  activate(id)
  const patch=db.write(()=>submitArtifact(db,project,id,'patch','diff'))
  assert.throws(()=>db.write(()=>acceptArtifact(db,reference(patch))),/复核/)
  db.run("UPDATE tasks SET version=version+1 WHERE task_id='source'")
  assert.equal(settle(db,id,'late').status,'failed')
  assert.equal(db.get('SELECT count(*) n FROM acceptance').n,0)
})

test('V2-04 v14 原始报告、问题样本、输入边、旧审批和部分合入可逆向核对',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-v14-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
  const {db,host,start,take,activate}=fixture(t,dir)
  const ids=[]
  for (let i=0;i<3;i++) {
    const run=start('fixture-'+i)
    const source=take(run)
    activate(source)
    settle(db,source,'source '+i)
    const target=take(run,1)
    activate(target)
    settle(db,target,'final '+i)
    ids.push({run,source,target})
  }
  toV14(db.db)
  db.run("UPDATE reports SET payload_digest='bad' WHERE dispatch_id=?",ids[1].source)
  db.run("UPDATE reports SET output='',payload_digest=? WHERE dispatch_id=?",digest(''),ids[2].source)
  const {run,source}=ids[0]
  db.run(`INSERT INTO dispatches(dispatch_id,run_id,task_id,agent,account,phase,inputs_json,released_at)
    VALUES('retry-before',?,'source','codex','alpha','failed','[]','done')`,run)
  const changes=JSON.stringify({items:[{task:'source',dispatch:source,patch:'diff',digest:digest('diff')}],
    targets:[{repo:'a',state:'merged'},{repo:'b',state:'review'}],reviews:[{pass:true},{pass:true}],files:[]})
  db.run('INSERT INTO changes VALUES(?,?)',run,changes)
  host.close()
  for (let attempt=0;attempt<2;attempt++) {
    const copy=new Store(dir)
    try {
      copy.write(()=>backfillArtifacts(copy))
      assert.equal(copy.get('SELECT count(*) n FROM legacy_reports').n,6)
      assert.equal(copy.get("SELECT count(*) n FROM artifacts WHERE kind='report'").n,6)
      assert.equal(copy.get('SELECT count(*) n FROM artifacts WHERE verified=0').n,2)
      assert.equal(copy.get("SELECT count(*) n FROM reports").n,4)
      assert.equal(copy.get('SELECT count(*) n FROM artifact_inputs').n,3)
      assert.equal(copy.get('SELECT count(*) n FROM legacy_dispatch_inputs').n,3)
      assert.equal(copy.get("SELECT count(*) n FROM artifacts WHERE kind='patch'").n,1)
      assert.equal(copy.get('SELECT count(*) n FROM reviews').n,0)
      assert.equal(copy.get('SELECT body FROM changes WHERE run_id=?',run).body,changes)
      assert.equal(copy.get('SELECT count(*) n FROM sessions WHERE source_run_id IS NOT NULL').n,3)
      assert.equal(copy.get('PRAGMA foreign_key_check'),undefined)
      assert.equal(copy.get('PRAGMA integrity_check').integrity_check,'ok')
    } finally {copy.close()}
  }
})

test('V2-04 已发送的原生轮次缺少进程关闭证据时拒绝交付并保留占用',t=>{
  const {db,start,take,activate}=fixture(t)
  const id=take(start())
  const {sid}=activate(id)
  const supervisor=supervise(db,id,sid,1,()=>false)
  supervisor.observe(1,{kind:'sending'})
  supervisor.observe(1,{kind:'foreground-ended'})
  assert.throws(()=>settle(db,id,'premature',null,'ended'),/停止证据/)
  assert.equal(db.get('SELECT count(*) n FROM artifacts').n,0)
  assert.equal(db.get('SELECT count(*) n FROM claims').n,1)
  supervisor.observe(1,{kind:'closed'})
  assert.equal(settle(db,id,'ready',null,'ended').reportVersion,1)
})
