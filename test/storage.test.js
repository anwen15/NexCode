import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, baseSchema, inspectBackup } from '../src/store.js'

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

test('v1 → v4 固定两份输入，重复启动与会话归属约束',t=>{
  const {dir}=v1(t,sources)
  for(let i=0;i<2;i++) {
    const db=new Store(dir)
    assert.equal(db.get('PRAGMA user_version').user_version,4)
    assert.equal(db.all('SELECT * FROM dispatch_inputs').length,2)
    if (!i) {
      const bind=(sid,p,d)=>db.run(`INSERT INTO sessions(session_id,project_id,kind,run_id,dispatch_id,agent,account,state)
        VALUES(?,?,'worker','r',?,'codex','alpha','idle')`,sid,p,d)
      assert.throws(()=>bind('s1','other','da'))
      bind('s2','p','da')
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
