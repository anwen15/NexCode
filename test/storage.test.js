import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, baseSchema, inspectBackup } from '../src/store.js'
import { inspectCluster } from '../src/cluster.js'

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

test('v10 → v11 旧快照与上下文内容原样保留，未伪造换代确认',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-v10-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const old=new Store(dir)
  old.db.exec(`DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations;
    INSERT INTO projects(project_id,name,state) VALUES('p','demo','active');
    INSERT INTO sessions(session_id,project_id,kind,agent,account,state) VALUES('old','p','direct','codex','alpha','idle');
    INSERT INTO mem_contexts(session_id,generation,thread_ref,turn_ref,account_id,binding_version,policy_version,state,request_id,base_version)
      VALUES('old',1,'th','turn','acc',1,1,'saved','req',0);
    INSERT INTO mem_snapshots VALUES('old',1,1,'req','digest','{"goal":"legacy"}',1);
    PRAGMA user_version=10;`)
  old.close()
  const db=new Store(dir)
  try {
    assert.equal(db.get('PRAGMA user_version').user_version,11)
    assert.equal(db.get('SELECT body_json FROM mem_snapshots').body_json,'{"goal":"legacy"}')
    assert.equal(db.get('SELECT count(*) n FROM mem_rotations').n,0)
    assert.equal(db.get('PRAGMA foreign_key_check'),undefined)
  } finally { db.close() }
})

test('v9 → v11 自动备份一次，保留历史会话且不伪造快照',t=>{
  const dir=mkdtempSync(join(tmpdir(),'nexcode-v9-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const old=new Store(dir)
  old.db.exec(`DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations; DROP TABLE mem_snapshots; DROP TABLE mem_contexts;
    INSERT INTO projects(project_id,name,state) VALUES('p','demo','active');
    INSERT INTO sessions(session_id,project_id,kind,agent,account,state) VALUES('old','p','direct','codex','alpha','idle');
    PRAGMA user_version=9;`)
  old.close()
  for(let i=0;i<2;i++) {
    const db=new Store(dir)
    try {
      assert.equal(db.get('PRAGMA user_version').user_version,11)
      assert.equal(db.get("SELECT generation FROM sessions WHERE session_id='old'").generation,1)
      assert.equal(db.get('SELECT count(*) n FROM mem_snapshots').n,0)
      assert.equal(db.get('PRAGMA foreign_key_check'),undefined)
    } finally { db.close() }
  }
  assert.equal(readdirSync(dir).filter(name=>name.startsWith('before-v9-') && name.endsWith('.sqlite')).length,1)
})

test('v1 → v11 固定两份输入，重复启动与会话归属约束',t=>{
  const {dir}=v1(t,sources)
  for(let i=0;i<2;i++) {
    const db=new Store(dir)
    assert.equal(db.get('PRAGMA user_version').user_version,11)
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
  db.exec(`DROP TABLE mem_transfers; DROP TABLE memory_inputs; DROP TABLE project_memory; DROP TABLE mem_rotations; DROP TABLE mem_snapshots; DROP TABLE mem_contexts;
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
