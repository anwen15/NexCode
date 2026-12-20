import type { Store } from './store.js'
import type { RunRow, TaskSpec, AccountRow } from './domain.js'
import type { QuotaSnapshot, QuotaView, QuotaWindow } from './quota.js'
import type { Sample } from './estimation.js'
import type { DesktopCommand } from '../shared/contracts.js'
import { createHash } from 'node:crypto'
import { estimate } from './estimation.js'

type RunRef = Pick<RunRow,'project_id'|'run_id'>
type Meter = {used:number;resets:number}
type Line = {meter:string;resets:number;slot:string;minutes:number;future:number;pending:number;
  started:number|null;ended:number|null;actual:number|null;credited:number;before_used:number;after_used:number|null;
  after_at:number|null;matched:number;learnable:number;forecast:string}
type Forecast = ReturnType<typeof estimate> & {available:number;buffer:number;model?:string|null;effort?:string|null;planType?:string|null}
export type Reservation = {slot:string;meter:string;minutes:number;resets:number;group:string;forecast:Forecast;used:number;version:number;future:number}

export const ledgerSchema = `
CREATE TABLE quota_usage (
  meter TEXT PRIMARY KEY, resets INTEGER NOT NULL, used REAL NOT NULL, revision INTEGER NOT NULL
);
CREATE TABLE quota_lines (
  dispatch_id TEXT NOT NULL REFERENCES dispatches(dispatch_id), slot TEXT NOT NULL,
  meter TEXT NOT NULL, minutes INTEGER NOT NULL, resets INTEGER NOT NULL,
  profile TEXT NOT NULL, forecast TEXT NOT NULL, before_used REAL NOT NULL, observed_version INTEGER NOT NULL,
  future REAL NOT NULL CHECK(future>=0), pending REAL NOT NULL DEFAULT 0 CHECK(pending>=0),
  started INTEGER, ended INTEGER, after_used REAL, after_at INTEGER, actual REAL, confirmed INTEGER,
  credited REAL NOT NULL DEFAULT 0, matched INTEGER NOT NULL DEFAULT 0,
  learnable INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(dispatch_id,slot)
);
CREATE INDEX quota_capacity ON quota_lines(meter,resets);
CREATE INDEX quota_training ON quota_lines(profile,confirmed) WHERE learnable=1;
CREATE TABLE quota_moves (
  dispatch_id TEXT NOT NULL REFERENCES dispatches(dispatch_id), operation TEXT NOT NULL,
  payload TEXT NOT NULL, PRIMARY KEY(dispatch_id,operation)
);`

const hash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const windows = (q:QuotaSnapshot|null) => q?.buckets.find(b=>b.limitId==='codex')?.windows ?? []
const meterOf = (scope:string,w:QuotaWindow) => hash([scope,'codex',w.type,w.windowDurationMins])
export const scopeOf = (account:AccountRow,source?:unknown) => hash(typeof source==='string' && source.trim()
  ? ['codex',source] : account.identity_hash ? ['user',account.identity_hash] : ['local',account.account_id,account.version])

// Keep a single service-side high water mark per meter. Older aliases must never
// recreate an expired cycle or replace a larger value with a stale percentage.
export function recordUsage(db: Store,a: AccountRow,q: QuotaSnapshot) {
  if (q.unavailable) return
  for (const w of windows(q)) {
    const meter=meterOf(q.scope,w)
    const changed=db.run(`INSERT INTO quota_usage VALUES(?,?,?,1)
      ON CONFLICT(meter) DO UPDATE SET resets=excluded.resets,used=excluded.used,revision=revision+1
      WHERE excluded.resets>resets OR (excluded.resets=resets AND excluded.used>=used)`,
      meter,w.resetsAt,w.usedPercent)
    if (!changed.changes || q.checkedAt>=w.resetsAt*1000) continue
    // A delta is only a suggestion for the operator. Never clear pending spend here.
    db.run(`UPDATE quota_lines SET after_used=?,after_at=? WHERE meter=? AND resets=?
      AND (after_used IS NULL OR (after_used=before_used AND ?>before_used AND NOT EXISTS (
        SELECT 1 FROM quota_lines other WHERE other.meter=quota_lines.meter
          AND other.resets=quota_lines.resets AND other.dispatch_id!=quota_lines.dispatch_id
          AND other.started>=quota_lines.ended)))
      AND started IS NOT NULL AND ended IS NOT NULL AND ended<=? AND actual IS NULL
      AND dispatch_id IN (SELECT d.dispatch_id FROM dispatches d JOIN run_accounts b
        ON b.run_id=d.run_id AND b.account_key=d.agent||':'||d.account
        WHERE b.account_id=? AND b.version=?)`,
      w.usedPercent,q.checkedAt,meter,w.resetsAt,w.usedPercent,q.checkedAt,a.account_id,a.version)
  }
}

function balance(db: Store,meter: string,reset: number,minutes: number,exclude='',runId: string='',taskId: string='') {
  const usage=db.get<Meter>('SELECT * FROM quota_usage WHERE meter=?',meter)
  if (!usage || usage.resets!==reset || reset*1000<=Date.now()) return null
  const {pending,reserved:work}=db.get<{pending:number;reserved:number}>(`SELECT coalesce(sum(pending),0) pending,
      coalesce(sum(CASE WHEN dispatch_id=? THEN 0 ELSE future END),0) reserved
    FROM quota_lines WHERE meter=? AND (resets=? OR (resets<? AND (ended IS NULL OR ended>=?)))`,
    exclude,meter,reset,reset,(reset-minutes*60)*1000)!
  const held=db.get<{total:number}>(`SELECT coalesce(sum(amount),0) total FROM lead_holds WHERE meter=? AND resets=?
    AND NOT (run_id=? AND task_id=?)`,meter,reset,runId,taskId)!.total
  const reserved=work+held
  return {pending,reserved,used:usage.used,available:Math.max(0,100-usage.used-pending-reserved)}
}

export function attachBalances(db: Store,q: QuotaView|null) {
  if (!q) return null
  for (const w of windows(q)) {
    const b=balance(db,meterOf(q.scope,w),w.resetsAt,w.windowDurationMins)
    if (b && !q.unavailable) w.balance=b
  }
  const {scope: _scope,...view}=q
  return view
}

function profile(db: Store,run: RunRef,task: TaskSpec,a: AccountRow,q: QuotaSnapshot,meter: string) {
  const input=db.get<{bytes:number}>(`SELECT coalesce(sum(length(CAST(r.output AS BLOB))),0) bytes
    FROM deps x JOIN dispatches d ON d.run_id=x.run_id AND d.task_id=x.needs_id AND d.phase='reported'
    JOIN reports r ON r.dispatch_id=d.dispatch_id WHERE x.run_id=? AND x.task_id=?`,run.run_id,task.id)
  const bytes=Buffer.byteLength(task.prompt)+input!.bytes
  return hash([run.project_id,task.agent,a.account_id,a.version,meter,q.planType,
    q.inventory?.model,q.inventory?.effort,task.id,task.dependsOn.length,Math.ceil(Math.log2(1+bytes))])
}

// Called inside the same write transaction as the dispatch claim. Build every
// window first so no partial reservation can survive a rejected quote.
export function quote(db: Store,run: RunRef,task: TaskSpec,a: AccountRow,q: QuotaSnapshot|null,dispatchId?: string) {
  const budget=task.budget
  const rows:Reservation[]=[]
  const slots=windows(q)
  const previous=dispatchId ? db.all<Line>('SELECT * FROM quota_lines WHERE dispatch_id=?',dispatchId) : []
  const required=!!budget || previous.some(r=>r.future>0)
  if (!q?.scope || q.unavailable || !slots.length) return required ? null : rows
  if (budget && ['primary','secondary'].some(k=>budget[k] && !slots.some(w=>w.type===k))) return null
  for (const w of slots) {
    const meter=meterOf(q.scope,w)
    const b=balance(db,meter,w.resetsAt,w.windowDurationMins,dispatchId,run.run_id,task.id)
    if (!b) {
      if (required) return null
      continue
    }
    const group=profile(db,run,task,a,q,meter)
    const history=db.all<Sample>(`SELECT actual,json_extract(forecast,'$.predicted') predicted,
      json_extract(forecast,'$.base') base FROM quota_lines WHERE profile=? AND learnable=1
      ORDER BY confirmed,rowid`,group)
    const f=estimate(history,budget?.[w.type])
    const buffer=budget?.buffer ?? 0
    const future=(f.predicted ?? 0)+buffer
    if (future>b.available || (!b.available && (b.pending || b.reserved))) return null
    rows.push({slot:w.type,meter,minutes:w.windowDurationMins,resets:w.resetsAt,group,
      forecast:{...f,buffer,available:b.available,model:q.inventory?.model,effort:q.inventory?.effort,
        planType:q.planType},used:b.used,version:q.revision,future})
  }
  if (previous.some(old=>old.future && !rows.some(r=>r.slot===old.slot && r.future>=old.future))) return null
  return rows
}

export function reserve(db: Store,id: string,rows: Reservation[]) {
  db.run('DELETE FROM quota_lines WHERE dispatch_id=? AND started IS NULL',id)
  for (const r of rows) db.run(`INSERT INTO quota_lines
    (dispatch_id,slot,meter,minutes,resets,profile,forecast,before_used,observed_version,future)
    VALUES(?,?,?,?,?,?,?,?,?,?)`,id,r.slot,r.meter,r.minutes,r.resets,r.group,JSON.stringify(r.forecast),r.used,r.version,r.future)
}

// One operation currently covers the authorized Worker turn. Stage-aware adapters
// can move only part of F to P, then re-estimate F without touching P.
export function move(db: Store,id: string,operation: string,amounts: Record<string,{start:number;future:number}>) {
  const payload=JSON.stringify(amounts)
  const prior=db.get<{payload:string}>('SELECT payload FROM quota_moves WHERE dispatch_id=? AND operation=?',id,operation)
  if (prior) {
    if (prior.payload!==payload) throw new Error('额度操作冲突')
    return
  }
  const lines=db.all<Line>('SELECT * FROM quota_lines WHERE dispatch_id=? AND ended IS NULL',id)
  if (!lines.length) throw new Error('额度记录不可用')
  const updates=lines.map((r):[number,number,string]=>{
    const change=amounts[r.slot]
    const b=balance(db,r.meter,r.resets,r.minutes,id)
    if (!b || !change || !Number.isFinite(change.start) || !Number.isFinite(change.future) ||
        change.start<0 || change.future<0 || change.start>r.future || change.start+change.future>b.available)
      throw new Error('窗口额度不足或已过期')
    return [change.start,change.future,r.slot]
  })
  db.run('INSERT INTO quota_moves VALUES(?,?,?)',id,operation,payload)
  for (const [start,future,slot] of updates) db.run(`UPDATE quota_lines SET pending=pending+?,future=?,
    started=coalesce(started,?) WHERE dispatch_id=? AND slot=?`,start,future,Date.now(),id,slot)
}

export function startBudget(db: Store,id: string,rows: Reservation[]) {
  reserve(db,id,rows)
  if (rows.length) move(db,id,'turn',Object.fromEntries(rows.map(r=>[r.slot,{
    start:r.forecast.predicted ?? 0, future:r.forecast.buffer
  }])))
}

export function endBudget(db: Store,id: string,neverStarted=false) {
  db.run(`UPDATE quota_lines SET future=0,ended=?,
    pending=CASE WHEN ? THEN 0 ELSE pending END, started=CASE WHEN ? THEN NULL ELSE started END
    WHERE dispatch_id=? AND ended IS NULL`,Date.now(),+neverStarted,+neverStarted,id)
}

export function matchProfile(db: Store,id: string,model: string|null,effort: string|null) {
  db.run(`UPDATE quota_lines SET matched=1 WHERE dispatch_id=? AND ended IS NULL
    AND json_extract(forecast,'$.model')=? AND json_extract(forecast,'$.effort')=?
    AND json_extract(forecast,'$.planType') IS NOT NULL`,id,model??null,effort??null)
}

// Only an explicit attribution can reconcile P. A partial acknowledgement
// retires the corresponding charge without spending the remaining reservation.
export function credit(db: Store,id: string,slot: string,operation: string,amount: number) {
  const key='credit:'+slot+':'+operation
  const prior=db.get<{payload:string}>('SELECT payload FROM quota_moves WHERE dispatch_id=? AND operation=?',id,key)
  if (prior) {
    if (prior.payload!==JSON.stringify(amount)) throw new Error('核对金额冲突')
    return
  }
  const row=db.get<Line>('SELECT * FROM quota_lines WHERE dispatch_id=? AND slot=?',id,slot)
  const usage=row && db.get<Meter>('SELECT * FROM quota_usage WHERE meter=?',row.meter)
  if (!row?.started || row.ended || !Number.isFinite(amount) || amount<=0 || amount>row.pending ||
      usage?.resets!==row.resets || amount+row.credited>usage.used-row.before_used) throw new Error('未确认入账')
  db.run('INSERT INTO quota_moves VALUES(?,?,?)',id,key,JSON.stringify(amount))
  db.run('UPDATE quota_lines SET pending=pending-?,credited=credited+? WHERE dispatch_id=? AND slot=?',amount,amount,id,slot)
}

export function confirmBudget(db:Store,project:string,{dispatchId,slot,delta,requestId}:Extract<DesktopCommand,{action:'quota.confirm'}>) {
  return db.receipt(project,'quota.confirm',requestId,[dispatchId,slot,delta],()=>{
    const r=db.get<Line & {phase:string;run_id:string}>(`SELECT l.*,d.phase,d.run_id FROM quota_lines l JOIN dispatches d USING(dispatch_id)
      JOIN runs u USING(run_id) WHERE dispatch_id=? AND l.slot=? AND u.project_id=?`,dispatchId,slot,project)
    if (!r || !r.ended || !r.started || r.after_used==null || !Number.isFinite(delta) || delta<r.credited ||
        delta!==r.after_used-r.before_used || r.ended>=r.resets*1000) throw new Error('缺少可核对的同周期观测')
    if (r.actual===null) {
      const conflict=db.get(`SELECT 1 FROM quota_lines WHERE dispatch_id!=? AND meter=? AND resets=?
        AND actual>0 AND before_used<? AND after_used>?`,dispatchId,r.meter,r.resets,r.after_used,r.before_used)
      if (conflict) throw new Error('该额度区间已有其他派发认领')
      const mixed=db.get(`SELECT 1 FROM quota_lines WHERE dispatch_id!=? AND meter=? AND resets=?
        AND started<? AND (ended IS NULL OR ended>?)`,dispatchId,r.meter,r.resets,r.after_at,r.started)
      const learnable=delta>0 && r.phase==='reported' && r.matched && !mixed
      db.run(`UPDATE quota_lines SET pending=0,actual=?,confirmed=?,learnable=?
        WHERE dispatch_id=? AND slot=?`,delta,Date.now(),learnable?1:0,dispatchId,slot)
      db.event(r.run_id,'quota.confirmed',{slot,delta},dispatchId)
    }
    return {dispatchId,slot,delta}
  })
}

export function inspectBudget(db: Store,id: string) {
  return db.all<Pick<Line,'slot'|'minutes'|'resets'|'forecast'|'future'|'pending'|'actual'|'started'|'ended'|'learnable'> & {delta:number|null}>(`SELECT slot,minutes,resets,forecast,future,pending,actual,started,ended,learnable,
    after_used-before_used delta FROM quota_lines WHERE dispatch_id=? ORDER BY slot`,id)
    .map(({forecast,...r})=>({...r,...JSON.parse(forecast) as Forecast}))
}
