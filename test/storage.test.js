import { toV14 } from '../support/legacy-store.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, baseSchema, inspectBackup } from '../dist/backend/src/store.js'
import { inspectCluster } from '../dist/backend/src/cluster.js'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { policy, registerProject } from '../dist/backend/src/projects.js'

const sources = [
  { taskId:'a',dispatchId:'da',reportVersion:1 },
  { taskId:'b',dispatchId:'db',reportVersion:1 }
]
function v1(t, inputs) {
  const dir = mkdtempSync(join(tmpdir(),'nexcode-migrate-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const file = join(dir,'workspace.sqlite')
  const db = new DatabaseSync(file)
  db.exec(baseSchema)
  db.exec(`PRAGMA user_version=1;
    INSERT INTO projects(project_id,name,state) VALUES ('p','shop','active'),('other','other','active');
    INSERT INTO runs VALUES ('r','p',1,'{}','completed'),('external','other',1,'{}','completed');
    INSERT INTO tasks VALUES ('r','a','completed'),('r','b','completed'),('r','lead','completed'),('external','a','completed');
    INSERT INTO deps VALUES('r','lead','a'),('r','lead','b');
    INSERT INTO dispatches VALUES
      ('da','r','a','codex','alpha','reported','[]','released'),
      ('db','r','b','codex','beta','reported','[]','released'),
      ('dx','external','a','codex','alpha','reported','[]','released');
    INSERT INTO reports VALUES ('da',1,'a','digest','report a'),('db',1,'b','digest','report b'),('dx',1,'x','digest','report x')`)
  db.prepare("INSERT INTO dispatches VALUES ('lead','r','lead','codex','alpha','reported',?,'released')").run(JSON.stringify(inputs))
  db.close()
  return { dir, file }
}

for (const version of [12,13,14,17,18]) test('v'+version+' 备份副本升级保留账号绑定、会话和回执，重复提交不创建新派发',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-backup-upgrade-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
  const source=new RuntimeHost({dir:join(dir,'source')})
  const project=registerProject(source.db,process.cwd())
  const request={kind:'run',requestId:'before-upgrade',text:'review',plan:{tasks:[
    {id:'review',account:'alpha',prompt:'review'}
  ]}}
  let id,backup,prior
  try {
    id=source.submit(project,request).id
    for (let i=0;i<200 && source.active.size+Number(!!source.scheduled)>0;i++) await delay(10)
    assert.equal(source.command(project,{action:'inspect',runId:id}).state,'completed')
    prior=source.db.get('SELECT d.dispatch_id,s.session_id,a.account_id,a.version FROM dispatches d JOIN sessions s USING(dispatch_id) JOIN run_accounts a ON d.run_id=a.run_id')
    assert.ok(prior.account_id)
    if (version === 18) source.db.db.exec('DROP TABLE turn_accounts')
    else if (version === 17) source.db.db.exec('DROP TABLE turn_accounts; ALTER TABLE turns DROP COLUMN requested_model')
    else toV14(source.db.db)
    if (version<14) source.db.db.exec('DROP TABLE execution_events; DROP TABLE effects; DROP TABLE command_intents;')
    if (version===12) source.db.db.exec('DROP TABLE changes')
    source.db.db.exec('PRAGMA user_version='+version)
    backup=source.db.backup()
  } finally {source.close()}
  const restored=mkdtempSync(join(dir,'restored-'))
  copyFileSync(backup,join(restored,'workspace.sqlite'))
  const host=new RuntimeHost({dir:restored})
  try {
    assert.equal(host.db.get('PRAGMA user_version').user_version,19)
    assert.equal(host.submit(project,request).id,id)
    const view=host.command(project,{action:'inspectCluster',runId:id})
    const [attempt]=view.roles.find(r=>r.taskId==='review').history
    assert.equal(attempt.accountId,prior.account_id)
    assert.equal(attempt.bindingVersion,prior.version)
    assert.equal(attempt.sessionId,prior.session_id)
    assert.equal(attempt.dispatchId,prior.dispatch_id)
    assert.equal(host.db.get('SELECT count(*) n FROM dispatches').n,1)
    assert.equal(host.db.get('SELECT count(*) n FROM changes').n,0)
    assert.equal(host.db.get('SELECT count(*) n FROM pool_members').n,0)
    assert.equal(inspectBackup(backup).version,version)
    assert.equal(host.db.get("PRAGMA foreign_key_check"),undefined)
  } finally {host.close()}
})

test('持久化策略与回执损坏时拒绝继续，不重新执行操作',()=>{
  const db=new Store()
  try {
    const project=registerProject(db,process.cwd())
    db.write(()=>db.run('UPDATE projects SET policy_json=? WHERE project_id=?','{"allowCrossAccount":"false"}',project))
    assert.throws(()=>policy(db,project),/无效的项目配置/)
    let calls=0
    const command=()=>db.receipt(project,'test','id',[],()=>({attempt:++calls}))
    command()
    db.write(()=>db.run("UPDATE receipts SET decision='null'"))
    assert.throws(command,/回执格式错误/)
    assert.equal(calls,1)
  } finally {db.close()}
})

test('v12 → v19 备份旧库，历史运行不取得写入权',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-v12-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const old=new Store(dir)
  toV14(old.db)
  old.db.exec("DROP TABLE execution_events; DROP TABLE effects; DROP TABLE command_intents; DROP TABLE changes; PRAGMA user_version=12;")
  old.close()
  const db=new Store(dir)
  try {
    assert.equal(db.get('PRAGMA user_version').user_version,19)
    assert.equal(db.get('SELECT count(*) n FROM changes').n,0)
    assert.equal(readdirSync(dir).filter(name=>name.startsWith('before-v12-') && name.endsWith('.sqlite')).length,1)
  } finally { db.close() }
})

test('v11 → v19 旧运行不自动获得跨账号权限，重开不重复迁移',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-v11-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const old=new Store(dir)
  toV14(old.db)
  old.db.exec(`DROP TABLE execution_events; DROP TABLE effects; DROP TABLE command_intents; DROP TABLE changes; DROP TABLE handoffs; DROP TABLE handoff_progress;
    INSERT INTO projects(project_id,name,state) VALUES('p','demo','active');
    INSERT INTO runs(run_id,project_id,plan_version,plan_json,state) VALUES('r','p',1,'{"tasks":[]}','completed');
    PRAGMA user_version=11;`)
  old.close()
  for (let n=0;n<2;n++) {
    const db=new Store(dir)
    try {
      assert.equal(db.get('PRAGMA user_version').user_version,19)
      assert.equal(db.get('SELECT count(*) n FROM handoffs').n,0)
      assert.equal(db.get('SELECT count(*) n FROM handoff_progress').n,0)
      assert.equal(JSON.parse(db.get('SELECT plan_json FROM runs').plan_json).handoff,undefined)
    } finally {db.close()}
  }
  assert.equal(readdirSync(dir).filter(name=>name.startsWith('before-v11-') && name.endsWith('.sqlite')).length,1)
})

test('v10 → v19 旧快照与上下文内容原样保留，未伪造换代确认',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-v10-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const old=new Store(dir)
  toV14(old.db)
  old.db.exec(`DROP TABLE execution_events; DROP TABLE effects; DROP TABLE command_intents; DROP TABLE changes; DROP TABLE handoffs; DROP TABLE handoff_progress; DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations;
    INSERT INTO projects(project_id,name,state) VALUES('p','demo','active');
    INSERT INTO sessions(session_id,project_id,kind,agent,account,state) VALUES('old','p','direct','codex','alpha','idle');
    INSERT INTO mem_contexts(session_id,generation,thread_ref,turn_ref,account_id,binding_version,policy_version,state,request_id,base_version)
      VALUES('old',1,'th','turn','acc',1,1,'saved','req',0);
    INSERT INTO mem_snapshots VALUES('old',1,1,'req','digest','{"goal":"legacy"}',1);
    PRAGMA user_version=10;`)
  old.close()
  const db=new Store(dir)
  try {
    assert.equal(db.get('PRAGMA user_version').user_version,19)
    assert.equal(db.get('SELECT body_json FROM mem_snapshots').body_json,'{"goal":"legacy"}')
    assert.equal(db.get('SELECT count(*) n FROM mem_rotations').n,0)
    assert.equal(db.get('PRAGMA foreign_key_check'),undefined)
  } finally { db.close() }
})

test('v9 → v19 自动备份一次，保留历史会话且不伪造快照',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-v9-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const old=new Store(dir)
  toV14(old.db)
  old.db.exec(`DROP TABLE execution_events; DROP TABLE effects; DROP TABLE command_intents; DROP TABLE changes; DROP TABLE handoffs; DROP TABLE handoff_progress; DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations; DROP TABLE mem_snapshots; DROP TABLE mem_contexts;
    INSERT INTO projects(project_id,name,state) VALUES('p','demo','active');
    INSERT INTO sessions(session_id,project_id,kind,agent,account,state) VALUES('old','p','direct','codex','alpha','idle');
    PRAGMA user_version=9;`)
  old.close()
  for(let i=0;i<2;i++) {
    const db=new Store(dir)
    try {
      assert.equal(db.get('PRAGMA user_version').user_version,19)
      assert.equal(db.get("SELECT generation FROM sessions WHERE session_id='old'").generation,1)
      assert.equal(db.get('SELECT count(*) n FROM mem_snapshots').n,0)
      assert.equal(db.get('PRAGMA foreign_key_check'),undefined)
    } finally { db.close() }
  }
  assert.equal(readdirSync(dir).filter(name=>name.startsWith('before-v9-') && name.endsWith('.sqlite')).length,1)
})

test('v1 → v19 固定两份输入，重复启动与会话归属约束',t=>{
  const {dir}=v1(t,sources)
  for(let i=0;i<2;i++) {
    const db=new Store(dir)
    assert.equal(db.get('PRAGMA user_version').user_version,19)
    assert.equal(db.all('SELECT * FROM dispatch_inputs').length,2)
    const cluster = inspectCluster(db,'p','r')
    assert.equal(cluster.activeCount,0)
    assert.equal(cluster.roles.length,4)
    assert.equal(cluster.roles.find(r=>r.taskId==='a').history[0].agentId,'legacy:da')
    assert.equal(cluster.roles.find(r=>r.taskId==='lead').history[0].inputs.length,2)
    if (!i) {
      const bind=(sid,p,d)=>db.run(`INSERT INTO sessions(session_id,project_id,kind,run_id,dispatch_id,agent,account,state)
        VALUES(?,?,'worker','r',?,'codex','alpha','idle')`,sid,p,d)
      assert.throws(()=>bind('s1','other','da'))
      bind('s2','p','da')
      const attempt=inspectCluster(db,'p','r').roles.find(r=>r.taskId==='a').history[0]
      assert.equal(attempt.sessionId,'s2')
      assert.equal(attempt.generation,1)
      assert.throws(()=>bind('s3','p','da'))
      assert.throws(()=>bind('s4','p','dx'))
      db.run("INSERT INTO sessions(session_id,project_id,kind,agent,account,state) VALUES('s5','p','direct','codex','alpha','idle')")
    }
    db.close()
  }
})
for (const [name,items] of Object.entries({
  '跨运行':[{...sources[0],dispatchId:'dx'},sources[1]],
  '错误版本':[sources[0],{...sources[1],reportVersion:2}],
  '非直接依赖':[sources[0],{...sources[1],taskId:'lead'}],
  '重复来源':[...sources,sources[0]],
  '缺少来源':[sources[0]]
})) {
  test('迁移回滚 · '+name,t=>{
    const {dir,file}=v1(t,items)
    assert.throws(()=>new Store(dir))
    const db=new DatabaseSync(file,{readOnly:true})
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,1)
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='dispatch_inputs'").get(),undefined)
    assert.equal(db.prepare('SELECT count(*) n FROM reports').get().n,3)
    db.close()
  })
}

test('过高版本拒绝写入，旧副本只能核对，缺失附件与损坏内容失败',t=>{
  const {dir,file}=v1(t,sources)
  const store=new Store(dir)
  const backup=store.backup()
  store.event('r','dispatch.starting')
  const view=inspectBackup(backup)
  assert.equal(view.readOnly,true)
  assert.equal(view.requiresReconciliation,true)
  assert.deepEqual(view.positions,[])
  const path=backup+'.json'
  const info=JSON.parse(readFileSync(path))
  writeFileSync(path,JSON.stringify({...info,attachments:['missing']}))
  assert.throws(()=>inspectBackup(backup),/附件/)
  writeFileSync(path,JSON.stringify({...info,digest:'wrong'}))
  assert.throws(()=>inspectBackup(backup),/清单/)
  writeFileSync(path,JSON.stringify({...info,runs:[]}))
  assert.throws(()=>inspectBackup(backup),/位置或版本/)
  store.db.exec('PRAGMA user_version=99')
  store.close()
  assert.throws(()=>new Store(dir),/版本/)
  const db=new DatabaseSync(file,{readOnly:true})
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,99)
  db.close()
})

test('v4 升级保留运行、派发与占用，不把未确认启动重新标为活动实例', t=>{
  const {dir,file}=v1(t,sources)
  const prior=new Store(dir)
  prior.close()
  // Recreate the exact v4 shape in the temporary fixture, including a lost startup acknowledgement.
  const db=new DatabaseSync(file)
  toV14(db)
  db.exec(`DROP TABLE execution_events; DROP TABLE effects; DROP TABLE command_intents; DROP TABLE changes; DROP TABLE handoffs; DROP TABLE handoff_progress; DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations; DROP TABLE mem_snapshots; DROP TABLE mem_contexts;
    DROP TABLE lead_holds; DROP TABLE pool_decisions; DROP TABLE pool_members;
    DROP TABLE quota_moves; DROP TABLE quota_lines; DROP TABLE quota_usage;
    DROP TABLE session_accounts;
    DROP TABLE run_accounts;
    DROP TABLE managed_accounts;
    DROP TABLE agent_instances;
    DROP TABLE agent_roles;
    ALTER TABLE projects DROP COLUMN directory_id;
    UPDATE dispatches SET phase='starting',released_at=NULL WHERE dispatch_id='dx';
    INSERT INTO claims VALUES('codex:alpha','dx','dispatch',0,0);
    PRAGMA user_version=4;`)
  db.close()
  for(let n=0;n<2;n++){
    const migrated=new Store(dir)
    try {
      const cluster=inspectCluster(migrated,'other','external')
      assert.equal(cluster.roles.length,2)
      assert.equal(cluster.activeCount,0)
      const worker=cluster.roles.find(r=>r.kind==='worker')
      assert.equal(worker.state,'uncertain')
      assert.equal(worker.history.length,1)
      assert.equal(worker.agentId,'legacy:dx')
      assert.equal(migrated.get("SELECT holder FROM claims WHERE account_key='codex:alpha'").holder,'dx')
    } finally { migrated.close() }
  }
})
