import type { Store } from './store.js'
import type { RunRow, TaskSpec, AccountRow } from './domain.js'
import type { Binding } from '../shared/contracts.js'
import type { HostCommand } from './protocol.js'
import type { QuotaSnapshot } from './quota.js'
import type { Reservation } from './ledger.js'
import { failure } from './domain.js'
import { createHash, randomUUID } from 'node:crypto'
import { checkSelection, checkBinding, occupied } from './accounts.js'
import { snapshotOf } from './quota.js'
import { quote } from './ledger.js'
import { accountKey,DEFAULT_AGENT } from './workflow.js'

type Member = AccountRow & {weight:number; grant_id:string}
type Schedule = (a:AccountRow,q:QuotaSnapshot)=>void
type Entry = {account:string;weight:number;bindingVersion:number;reason?:string}
type Ranked = Entry & {count:number;load:number;age:number;margin:number;margins:{slot:string;remaining:number;revision:number}[]}
type Candidate = {a:Member;entry:Ranked;rows:Reservation[]}
type Selection = {winner?:Candidate;details:Entry[];reason:string}

export const poolSchema = `
CREATE TABLE pool_members (
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  account_id TEXT NOT NULL REFERENCES managed_accounts(account_id),
  version INTEGER NOT NULL, grant_id TEXT NOT NULL UNIQUE,
  weight INTEGER NOT NULL CHECK(weight BETWEEN 1 AND 100),
  PRIMARY KEY(project_id,account_id)
);
CREATE TABLE pool_decisions (
  run_id TEXT NOT NULL, task_id TEXT NOT NULL, dispatch_id TEXT UNIQUE REFERENCES dispatches(dispatch_id),
  grant_id TEXT, identity_hash TEXT, details TEXT NOT NULL,
  FOREIGN KEY(run_id,task_id) REFERENCES tasks(run_id,task_id)
);
CREATE UNIQUE INDEX waiting_decision ON pool_decisions(run_id,task_id) WHERE dispatch_id IS NULL;
CREATE TABLE lead_holds (
  run_id TEXT NOT NULL, task_id TEXT NOT NULL, account_id TEXT NOT NULL,
  meter TEXT NOT NULL, resets INTEGER NOT NULL, amount REAL NOT NULL CHECK(amount>0),
  PRIMARY KEY(run_id,meter), FOREIGN KEY(run_id,task_id) REFERENCES tasks(run_id,task_id)
);
CREATE INDEX lead_meter ON lead_holds(meter,resets);
`

export function members(db: Store,project: string) {
  return db.all<Member>(`SELECT a.*,p.grant_id,p.weight FROM pool_members p JOIN managed_accounts a
    ON a.account_id=p.account_id AND a.version=p.version WHERE p.project_id=? AND a.state='enabled'
    ORDER BY a.account_key`,project)
}

export function poolVersion(list: Member[]) {
  return createHash('sha256').update(JSON.stringify(list.map(m=>[m.grant_id,m.weight]))).digest('hex')
}

export function changeMember(db:Store,project:string,{account,expected,poolVersion:version,weight,requestId}:Extract<HostCommand,{action:'pool.set'}>) {
  return db.receipt(project,'pool.set',requestId,[account,expected,version,weight],()=>{
    if (!expected?.accountId || !Number.isInteger(weight) || weight<0 || weight>100) throw new Error('账号权重须为 1 至 100，移除时为 0')
    checkSelection(db,account,expected)
    const list=members(db,project)
    if (poolVersion(list)!==version) throw new Error('项目账号池已变化，请刷新后重试')
    const member=list.find(a=>a.account_id===expected.accountId)
    if (weight===0) {
      if (!member) throw new Error('账号不在当前项目池中')
      db.run('DELETE FROM pool_members WHERE grant_id=?',member.grant_id)
    } else {
      const a=db.get<AccountRow>("SELECT * FROM managed_accounts WHERE account_id=? AND state='enabled'",expected.accountId)
      if (!a?.identity_hash || a.health!=='signed-in' || a.operation) throw new Error('请先核实账号身份')
      if (list.some(m=>m.identity_hash===a.identity_hash && m.account_id!==a.account_id))
        throw new Error('该项目已授权同一用户的其他别名')
      db.run(`INSERT INTO pool_members VALUES(?,?,?,?,?)
        ON CONFLICT(project_id,account_id) DO UPDATE SET version=excluded.version,
        grant_id=excluded.grant_id,weight=excluded.weight`,project,a.account_id,a.version,member?.grant_id??randomUUID(),weight)
    }
    return {account,weight}
  })
}

// The original grant IDs are immutable. Re-adding the same alias cannot expand a previous run.
export function authorizePool(db: Store,project: string,task: Pick<TaskSpec,'agent'|'account'|'grants'|'automatic'>,selection: Extract<Binding,{automatic:true}>) {
  const list=members(db,project)
  if (!list.length || poolVersion(list)!==selection.poolVersion) throw new Error('项目账号池为空或已变化，请重新选择')
  if (task.agent!==DEFAULT_AGENT) throw new Error('仅支持 Codex 项目账号池')
  task.account=null
  task.automatic=true
  task.grants=list.map(m=>m.grant_id)
}

const revokedGrant=`NOT EXISTS (SELECT 1 FROM pool_members p JOIN managed_accounts a
      ON a.account_id=p.account_id AND a.version=p.version WHERE p.grant_id=d.grant_id
      AND p.project_id=r.project_id AND a.state='enabled' AND a.identity_hash=d.identity_hash)`

export function hasAccess(db: Store,dispatchId: string) {
  return !db.get(`SELECT 1 FROM pool_decisions d JOIN runs r USING(run_id)
    WHERE d.dispatch_id=? AND ${revokedGrant}`,dispatchId)
}

export function revokedDispatches(db:Store,ids:string[]) {
  return new Set(db.all<{dispatch_id:string}>(`SELECT d.dispatch_id FROM pool_decisions d JOIN runs r USING(run_id)
    WHERE d.dispatch_id IN (SELECT value FROM json_each(?)) AND ${revokedGrant}`,JSON.stringify(ids)).map(d=>d.dispatch_id))
}

export function eligibilityIssue(db: Store,a: AccountRow,q: QuotaSnapshot|null) {
  if (!a.identity_hash || a.health!=='signed-in' || a.operation) return '身份未核实'
  if (q?.blocked) return '额度受限'
  if (!q?.scope || q.unavailable || q.partial || !q.observedAt) return '额度未知或不完整'
  if (!q.scopeVerified) return '服务未确认计量范围'
  if (Date.now()-q.observedAt>300000) return '观测已过期'
  const bucket=q.buckets.find(b=>b.limitId==='codex')
  if (!bucket?.windows.length || bucket.windows.some(w=>w.resetsAt*1000<=Date.now())) return '窗口待刷新'
  if (db.get(`SELECT 1 FROM managed_accounts WHERE state='enabled'
      AND json_extract(observation_json,'$.bindingVersion')=version
      AND json_extract(observation_json,'$.scope')=? AND json_extract(observation_json,'$.blocked')=1`,q.scope))
    return '共享窗口受限'
}

export function evaluate(db:Store,run:RunRow,task:TaskSpec,a:AccountRow,dispatchId?:string) {
  const q=snapshotOf(a)
  const reason=eligibilityIssue(db,a,q)
  if (reason || !q) return {reason:reason??'额度未知'}
  const rows=quote(db,run,task,a,q,dispatchId)
  if (!rows) return {reason:'窗口余量不足或预算不匹配'}
  if (!rows.length || rows.length!==q.buckets.find(b=>b.limitId==='codex')?.windows.length ||
      rows.some(r=>!r.forecast.upper && (r.forecast.count<20 || r.forecast.floor>0)))
    return {reason:'缺少可信估算，请提供各窗口上界'}
  const margins=rows.map(r=>({slot:r.slot,remaining:r.forecast.available-r.future,revision:r.version}))
  return {rows,margins,margin:Math.min(...margins.map(m=>m.remaining))}
}

export function choose(db: Store,run: RunRow,task: TaskSpec,settings: {hold?:boolean;schedule?:Schedule}={}) {
  const {hold=false,schedule}=settings
  const excluded=db.all<{source_scope:string;source_identity:string}>(`SELECT h.source_scope,h.source_identity
    FROM handoffs w JOIN handoffs h USING(run_id,role) WHERE w.run_id=? AND w.task_id=? AND w.state='waiting'
    AND h.epoch<=w.epoch`,run.run_id,task.id)
  const list=members(db,run.project_id).filter(a=>task.grants?.includes(a.grant_id))
  const recent=db.all<{identity_hash:string}>(`SELECT d.identity_hash FROM pool_decisions d JOIN runs r USING(run_id)
    JOIN dispatches s USING(dispatch_id) WHERE r.project_id=? AND s.phase!='deferred'
    ORDER BY d.rowid DESC LIMIT 20`,run.project_id)
  const details:Entry[]=[], options:Candidate[]=[]
  for (const a of list) {
    const [provider,account]=a.account_key.split(':')
    if (provider!==task.agent) continue
    const entry:Entry={account,weight:a.weight,bindingVersion:a.version}
    details.push(entry)
    const q=snapshotOf(a)
    if (q && schedule) schedule(a,q)
    if (excluded.some(move=>move.source_scope===q?.scope || move.source_identity===a.identity_hash)) {
      entry.reason='原身份或共享额度范围，不能接替'
      continue
    }
    if (!hold && occupied(db,a.account_key)) { entry.reason='执行位置占用中'; continue }
    const result=evaluate(db,run,task,a)
    if (!result.rows) { entry.reason=result.reason;continue }
    const count=recent.filter(d=>d.identity_hash===a.identity_hash).length
    const index=recent.findIndex(d=>d.identity_hash===a.identity_hash)
    const ranked=Object.assign(entry,{count,load:count/a.weight,age:index<0?21:index,
      margins:result.margins,margin:result.margin})
    options.push({a,entry:ranked,rows:result.rows})
  }
  options.sort((x,y)=>y.entry.margin-x.entry.margin || x.entry.load-y.entry.load ||
    y.entry.age-x.entry.age || x.a.account_id.localeCompare(y.a.account_id))
  const winner=options[0]
  const reason=winner ? '最小窗口结余 '+winner.entry.margin.toFixed(1)+' 个百分点，近期领取 '+winner.entry.count+' 次，权重 '+winner.a.weight :
    details.length ? details.map(d=>d.account+' · '+d.reason).join('，') : '原授权已失效，请取消后重新提交'
  return {winner,details,reason}
}

export function recordDecision(db: Store,run: RunRow,task: TaskSpec,decision: Selection,id: string|null=null) {
  db.run('DELETE FROM pool_decisions WHERE run_id=? AND task_id=? AND dispatch_id IS NULL',run.run_id,task.id)
  const {winner,reason,details}=decision
  db.run('INSERT INTO pool_decisions VALUES(?,?,?,?,?,?)',run.run_id,task.id,id,
    winner?.a.grant_id??null,winner?.a.identity_hash??null,JSON.stringify({reason,details}))
  if (id && winner) db.event(run.run_id,'pool.selected',{taskId:task.id,account:winner.entry.account,reason},id)
}

export function leadTask(tasks: TaskSpec[]) {
  if (!tasks.some(t=>t.automatic)) return
  const deps=new Set(tasks.flatMap(t=>t.dependsOn))
  const ends=tasks.filter(t=>!deps.has(t.id))
  if (ends.length===1 && ends[0].dependsOn.length) return ends[0]
}

// A hold covers the unique final summary. It never claims an execution position.
export function protectLead(db: Store,run: RunRow,task: TaskSpec,schedule: Schedule) {
  db.run('DELETE FROM lead_holds WHERE run_id=?',run.run_id)
  const status=db.get<{status:string}>('SELECT status FROM tasks WHERE run_id=? AND task_id=?',run.run_id,task.id)
  if (!status || !['pending','ready'].includes(status.status)) return true
  let rows,a
  if (task.automatic) {
    const {winner}=choose(db,run,task,{hold:true,schedule})
    if (!winner) return false
    a=winner.a
    rows=winner.rows
  } else {
    try { a=checkBinding(db,accountKey(task),{runId:run.run_id}) }
    catch (error) { if (failure(error).code==='STALE_ACCOUNT') return false; throw error }
    const q=snapshotOf(a)
    if (q && schedule) schedule(a,q)
    rows=evaluate(db,run,task,a).rows
    if (!rows) return false
  }
  for (const r of rows) db.run('INSERT INTO lead_holds VALUES(?,?,?,?,?,?)',
    run.run_id,task.id,a.account_id,r.meter,r.resets,r.future)
  return true
}
