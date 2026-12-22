import type { Store } from './store.js'
import type { ExecutorProfile } from './agents.js'
import { createHash } from 'node:crypto'

export const executionSchema=`
CREATE TABLE command_intents (
  project_id TEXT NOT NULL REFERENCES projects(project_id), scope TEXT NOT NULL, request_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL, owner_id TEXT NOT NULL, expected_versions TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('checking','created','rejected','uncertain')),
  result_ref TEXT, reason TEXT, PRIMARY KEY(project_id,scope,request_id)
);
CREATE TABLE effects (
  target_id TEXT NOT NULL, generation INTEGER NOT NULL, kind TEXT NOT NULL,
  operation_key TEXT NOT NULL, owner_id TEXT NOT NULL, state TEXT NOT NULL,
  session_id TEXT, evidence TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY(target_id,generation,kind,operation_key)
);
CREATE TABLE execution_events (
  sequence INTEGER PRIMARY KEY, target_id TEXT NOT NULL, generation INTEGER NOT NULL,
  session_id TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL,
  source_id TEXT, observed_at INTEGER NOT NULL, detail TEXT,
  UNIQUE(target_id,generation,kind,source_id)
);
CREATE INDEX effect_state ON effects(state);
INSERT INTO effects SELECT dispatch_id,1,'start','',coalesce(owner_id,''),'claimed',NULL,NULL,0
  FROM dispatches WHERE phase='claimed' AND released_at IS NULL;
INSERT INTO effects SELECT d.dispatch_id,coalesce(s.generation,1),'start','',coalesce(d.owner_id,''),'uncertain',
  s.session_id,'legacy-in-flight',0 FROM dispatches d LEFT JOIN sessions s ON s.dispatch_id=d.dispatch_id AND s.kind='worker'
  WHERE d.phase IN ('starting','running','uncertain') AND d.released_at IS NULL;
INSERT INTO effects SELECT t.turn_id,s.generation,'start','','','uncertain',s.session_id,'legacy-in-flight',0
  FROM turns t JOIN sessions s USING(session_id) WHERE s.kind='direct' AND t.state IN ('starting','running','uncertain');
`

export type ExecutionEvent =
  | {kind:'profile';profile:ExecutorProfile}
  | {kind:'sending'|'ready'|'foreground-ended'|'closed'|'interrupt'|'cancel-requested'|'progress'}
  | {kind:'background';active:number|null}
  | {kind:'tool-start'|'tool-end'|'write'|'written'|'rewrite'|'rewrite-ack';id:string}
export type Observe=(generation:number,event:ExecutionEvent,origin?:'live'|'replay'|'reconcile')=>void
type Kind='start'|'input'|'interrupt'|'write'|'cancel'|'rewrite'|'a2a.send'|'a2a.input'|'a2a.cancel'|'a2a.get'|'a2a.subscribe'
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')

export function intent(db:Store,target:string,generation:number,kind:Kind,key='',session?:string) {
  db.run(`INSERT INTO effects(target_id,generation,kind,operation_key,owner_id,state,session_id,updated_at)
    VALUES(?,?,?,?,?,?,?,?)`,target,generation,kind,key,db.ownerId,kind==='start'?'claimed':'pending',session??null,Date.now())
}

export function startEffect(db:Store,target:string,generation:number,session:string) {
  if (!db.run(`UPDATE effects SET state='starting',session_id=?,updated_at=? WHERE target_id=? AND generation=?
    AND kind='start' AND owner_id=? AND state='claimed'`,session,Date.now(),target,generation,db.ownerId).changes)
    throw new Error('启动意图已失效')
}

export function finishEffects(db:Store,target:string,outcome:string) {
  db.run(`UPDATE effects SET state=?,evidence=?,updated_at=? WHERE target_id=?
    AND kind IN ('start','cancel','interrupt') AND state NOT IN ('settled','stopped')`,
    outcome==='uncertain'?'uncertain':'settled',outcome,Date.now(),target)
  db.run(`UPDATE effects SET state='uncertain',updated_at=? WHERE target_id=? AND state='pending'`,Date.now(),target)
}

export function recoverEffects(db:Store) {
  db.run("UPDATE command_intents SET state='uncertain',reason='主机已重启，请核对原请求' WHERE state='checking'")
  db.run("UPDATE effects SET owner_id=? WHERE state='claimed' AND target_id IN (SELECT dispatch_id FROM dispatches WHERE phase='claimed' AND released_at IS NULL)",db.ownerId)
  db.run("UPDATE effects SET state='uncertain' WHERE state='claimed' AND owner_id!=?",db.ownerId)
  db.run("UPDATE effects SET state='uncertain',updated_at=? WHERE state IN ('starting','sent','pending','closed')",Date.now())
}

// The binding is constructed by the Host. No event can choose another execution.
export function supervise(db:Store,target:string,session:string,initial:number,closed:()=>boolean) {
  let current=initial, foreground=false, exited=false, background:number|null=0
  const tools=new Set<string>(), writes=new Set<string>()
  let sent=false
  let lastProgress=0
  const incomplete=()=>tools.size>0 || writes.size>0 || background!==0
  const observe:Observe=(generation,event,origin='live')=>{
    if (closed() || origin==='replay') return
    const {kind}=event
    if (origin==='reconcile') throw new Error('核对必须通过原操作的受控回执')
    if (generation===current && exited && (kind==='closed'||kind==='foreground-ended')) return
    if (generation!==current || exited) throw new Error('执行代次已失效')
    const now=Date.now()
    if (kind==='progress' && now-lastProgress<1000) return
    const key='id' in event ? hash(event.id) : ''
    const source=key || (kind==='progress'||kind==='background'?null:kind)
    db.write(()=>{
      const row=db.get<{state:string}>(`SELECT e.state FROM effects e JOIN sessions s ON e.session_id=s.session_id
        WHERE e.target_id=? AND e.generation=s.generation AND e.generation=? AND e.owner_id=?
        AND e.kind='start' AND e.session_id=? AND e.state IN ('starting','sent')`,target,current,db.ownerId,session)
      if (!row) throw new Error('执行绑定已失效')
      const detail=event.kind==='profile'?JSON.stringify(event.profile):event.kind==='background'?JSON.stringify(event.active):null
      if (!db.run(`INSERT INTO execution_events(target_id,generation,session_id,owner_id,kind,source_id,observed_at,detail)
          VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(target_id,generation,kind,source_id) DO NOTHING`,
          target,current,session,db.ownerId,kind,source,now,detail).changes) {
        if (kind==='write'||kind==='sending'||kind==='rewrite') throw new Error('操作已提交，禁止重复执行')
        return
      }
      if (kind==='sending'||kind==='closed')
        db.run("UPDATE effects SET state=?,updated_at=? WHERE target_id=? AND generation=? AND kind='start'",
          kind==='sending'?'sent':'closed',now,target,current)
      if (kind==='interrupt'||kind==='write'||kind==='rewrite') intent(db,target,current,kind,key,session)
      if (kind==='written'||kind==='rewrite-ack') db.run(`UPDATE effects SET state='settled',updated_at=?
        WHERE target_id=? AND generation=? AND kind=? AND operation_key=? AND state='pending'`,
        now,target,current,kind==='written'?'write':'rewrite',key)
      if (kind==='sending') sent=true
      if (kind==='write') writes.add(key)
      if (kind==='written') writes.delete(key)
      if (kind==='tool-start') tools.add(key)
      if (kind==='tool-end') tools.delete(key)
      if (event.kind==='background') background=event.active
      if (kind==='foreground-ended') foreground=true
      if (kind==='closed') exited=true
      if (kind==='progress') lastProgress=now
    })
  }
  function rotate(generation:number) {
    if (generation!==current+1 || incomplete() || !foreground || !exited) throw uncertain()
    db.write(()=>{
      db.run("UPDATE effects SET state='stopped',updated_at=? WHERE target_id=? AND generation=? AND kind IN ('start','interrupt')",
        Date.now(),target,current)
      intent(db,target,generation,'start','',session)
      startEffect(db,target,generation,session)
    })
    current=generation
    sent=exited=foreground=false
  }
  function uncertain() {
    return Object.assign(new Error('执行停止证据不完整，请先核对'),{code:'EXECUTION_UNCERTAIN'})
  }
  return {observe,rotate,check(requireExit:boolean){
    if (incomplete() || ((sent || requireExit) && (!foreground || !exited))) throw uncertain()
  }}
}
