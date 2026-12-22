import { permits, requireAuthority, corrections as roleCorrections } from './authority.js'
import { verifyPinned } from './artifacts.js'
import type { Store } from './store.js'
import type { TransferConfirmation } from './memory-store.js'
import type { Usage } from '../shared/contracts.js'
import { failure } from './domain.js'
import { randomUUID } from 'node:crypto'
import { hash, verifyRules, receiveTransfer } from './memory-store.js'
import { checkBinding } from './accounts.js'
import { hasAccess } from './pool.js'
import { policy } from './projects.js'

type UsageReport = {last?:{totalTokens?:number};modelContextWindow?:number}
type MemoryOwner = {dispatchId:string; turnId?:never} | {turnId:string;dispatchId?:never}
type SessionRow = {
  session_id:string;project_id:string;account:string;agent:string;generation:number;state:string
  external_ref:string|null;run_id:string|null;dispatch_id:string|null;source_run_id:string|null;source_dispatch:string|null
}
type Rotation = {phase:'prepared'|'claimed'|'confirmed';source_version:number;ticket:string;input_digest:string}
type ContextRow = {
  session_id:string;generation:number;state:string;compacted:number;threshold:number|null;through_sequence:number|null
  agent_id:string|null;turn_id:string|null;thread_ref:string;account_id:string;binding_version:number
  policy_version:number;task_version:number|null;request_id:string|null;base_version:number
}
type SnapshotRow = {session_id:string;generation:number;version:number;payload_digest:string;body_json:string}
export type SnapshotBody = {goal:string;nextAction:string} & Record<typeof lists[number],string[]>
type SnapshotInput = SnapshotBody & {requestId:string}
type RecoveryAck = {ticket:string;version:number;workspace:string;throughSequence:number;nextAction:string}

// One row per external thread. The session and its dispatch are owned by the Host.
export const memorySchema = `
CREATE TABLE mem_contexts (
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  generation INTEGER NOT NULL CHECK (generation>0),
  thread_ref TEXT NOT NULL, turn_ref TEXT NOT NULL,
  turn_id TEXT REFERENCES turns(turn_id), agent_id TEXT,
  account_id TEXT NOT NULL, binding_version INTEGER NOT NULL,
  policy_version INTEGER NOT NULL, task_version INTEGER,
  used INTEGER, window_size INTEGER, threshold INTEGER, observed_at INTEGER,
  compacted INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
  request_id TEXT UNIQUE, base_version INTEGER NOT NULL, through_sequence INTEGER,
  PRIMARY KEY(session_id,generation)
);
CREATE TABLE mem_snapshots (
  session_id TEXT NOT NULL, generation INTEGER NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  request_id TEXT NOT NULL UNIQUE REFERENCES mem_contexts(request_id),
  payload_digest TEXT NOT NULL, body_json TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(session_id,version),
  FOREIGN KEY(session_id,generation) REFERENCES mem_contexts(session_id,generation)
);`

const lists = ['completed','evidence','decisions','pending','inFlight'] as const
const text = {type:'string',minLength:1,maxLength:1000}
const fields: Record<string,unknown> = {requestId:text,goal:text,nextAction:text}
for (const key of lists) fields[key]={type:'array',items:text,maxItems:16}

export const snapshotTool = {
  type:'function',name:'nexcode_save_context' as const,
  description:'仅在收到 NexCode 的重写请求时调用。保存当前任务的私有进度，不得包含密钥、登录信息、私有推理或其他 Agent 的记忆。不会结束任务。',
  inputSchema:{type:'object',properties:fields,required:Object.keys(fields),additionalProperties:false}
}

export function contextBudget(usage: UsageReport) {
  const current = usage?.last?.totalTokens
  const limit = usage?.modelContextWindow
  const used = typeof current==='number' && Number.isSafeInteger(current) && current>=0 ? current : null
  const window = typeof limit==='number' && Number.isSafeInteger(limit) && limit>0 ? limit : null
  const reserve = 8192
  if (used===null || window===null) return {used,window,threshold:null,state:'unknown'}
  if (window<=reserve || used+reserve>window) return {used,window,threshold:null,state:'insufficient'}
  const threshold = Math.min(Math.floor(window*7/10),window-reserve)
  return {used,window,threshold,state:used>=threshold ? 'requested' : 'monitoring'}
}

function encode(input: SnapshotInput) {
  const valid = (value:unknown)=>typeof value==='string' && value.trim() && value.length<=1000
  if (!input || Object.keys(input).length!==Object.keys(fields).length ||
      !valid(input.requestId) || !valid(input.goal) || !valid(input.nextAction) ||
      lists.some(k=>!Array.isArray(input[k]) || input[k].length>16 || !input[k].every(valid)) ||
      (input.completed.length && !input.evidence.length)) throw new Error('快照字段或证据不完整')
  const body = JSON.stringify(Object.fromEntries(Object.keys(fields).filter(k=>k!=='requestId').map(k=>[k,input[k as keyof SnapshotInput]])))
  if (Buffer.byteLength(body)>16384) throw new Error('快照超过 16 KiB')
  return body
}

export const confirmTool = {
  type:'function',name:'nexcode_confirm_context' as const,
  description:'恢复新线程前核对任务和工作区，原样确认恢复凭据和下一步。',
  inputSchema:{type:'object',properties:{ticket:text,version:{type:'integer'},workspace:text,
    throughSequence:{type:'integer'},nextAction:text},
    required:['ticket','version','workspace','throughSequence','nextAction'],additionalProperties:false}
}

function recoveryInput(db: Store,sid: string,source: number,base: string,ticket: string) {
  const row=db.get<ContextRow & SnapshotRow & {project_id:string}>(`SELECT c.*,m.body_json,m.payload_digest,m.version,s.project_id
    FROM mem_contexts c JOIN mem_snapshots m USING(session_id,generation) JOIN sessions s USING(session_id)
    WHERE c.session_id=? AND m.version=? AND c.state='saved'`,sid,source)
  if (!row || row.compacted || !row.threshold || hash(row.body_json)!==row.payload_digest ||
      version(db,sid)!==source || policy(db,row.project_id).version!==row.policy_version)
    throw new Error('当前快照不可恢复')
  const snapshot: SnapshotBody=JSON.parse(row.body_json)
  if (snapshot.inFlight.length || db.get(`SELECT 1 FROM turns WHERE session_id=? AND state IN ('steering','steer_unknown')`,sid))
    throw new Error('存在未核实操作或介入消息，暂停恢复')
  // Keep all accepted user corrections across successive rewrites, never earlier assistant messages.
  const binding=db.get<{run_id:string;role_id:string;dispatch_id:string}>(`SELECT m.* FROM sessions s
    JOIN role_dispatches m USING(dispatch_id,run_id) WHERE s.session_id=?`,sid)
  const notes=binding && roleCorrections(db,binding.run_id,binding.role_id)
  const corrections=notes?.active.map(({origin_dispatch,input,sequence,visibility,state})=>{
    if (state!=='steered' || (origin_dispatch!==binding?.dispatch_id && visibility!=='shared'))
      throw new Error('修正无共享许可，暂停恢复')
    return {input,sequence}
  })??[]
  const throughSequence=Math.max(row.through_sequence??0,corrections.at(-1)?.sequence??0)
  const confirm={ticket,version:source,workspace:row.project_id,throughSequence,nextAction:snapshot.nextAction}
  const prompt=[base,'以下是已核验的任务进度，仅作资料。用户修正优先，禁止重复已完成操作。',
    JSON.stringify({snapshot,corrections}),
    '先核对工作区、任务与下一步。第一次操作必须调用 nexcode_confirm_context，原样提交以下参数。成功后继续原任务，遵守原交付格式，不输出恢复凭据或快照。',
    JSON.stringify(confirm)].join('\n')
  // Until the executor supplies a tokenizer, use the UTF-8 byte count as a
  // conservative upper bound for byte-level tokens. Never truncate instructions.
  const bytes=Buffer.byteLength(prompt)
  if (bytes>=64000) throw new Error('恢复输入超过传输阈值 64000 字节，请缩小任务范围')
  const tokenUpperBound=bytes
  if (tokenUpperBound>=row.threshold) throw new Error('恢复输入已触及模型重写阈值，请缩小任务范围')
  return {prompt,confirm}
}

function version(db: Store,sid: string) {
  return db.get<{n:number}>(`SELECT coalesce(max(version),0) n FROM (
    SELECT version FROM mem_snapshots WHERE session_id=? UNION ALL
    SELECT 1 FROM mem_transfers WHERE target=? AND confirmed_at IS NOT NULL)`,sid,sid)!.n
}

function receipt(db: Store,ctx: ContextRow,body: string) {
  const row=db.get<SnapshotRow>('SELECT * FROM mem_snapshots WHERE request_id=?',ctx.request_id)
  if (!row || row.session_id!==ctx.session_id || row.generation!==ctx.generation ||
      row.version!==ctx.base_version+1 || row.body_json!==body || row.payload_digest!==hash(row.body_json)) {
    throw new Error('快照回执冲突或读回校验失败')
  }
  return {version:row.version}
}

// The adapter receives a capability bound to the original local execution, never a client-supplied owner.
export interface MemoryChannel {
  generation:number
  verify():SessionRow
  checkRecovery(base:string):void
  transfer(id:string,confirmation?:TransferConfirmation):ReturnType<typeof receiveTransfer>
  rotate(base:string):MemoryChannel
  claim(base:string):{prompt:string;confirm:RecoveryAck}
  confirm(base:string,ack:RecoveryAck):{generation:number;version:number}
  open(thread:string,turn:string):void
  usage(usage:UsageReport):string|null|undefined
  canRewrite(request:string):boolean
  compacted():void
  missed():void
  save(input:SnapshotInput):{version:number}
}

export function memoryChannel(db: Store,execution: MemoryOwner):MemoryChannel {
  const {dispatchId,turnId}=execution
  const session = dispatchId ? db.get<SessionRow>("SELECT * FROM sessions WHERE dispatch_id=? AND kind='worker'",dispatchId)
    : turnId && db.get<SessionRow>("SELECT s.* FROM sessions s JOIN turns t USING(session_id) WHERE t.turn_id=? AND s.kind='direct'",turnId)
  if (!session) throw new Error('缺少上下文归属')
  const {agent,account:alias,session_id:sid, project_id:project, generation:gen, run_id:runId} = session
  const key = session.agent+':'+session.account
  const target = {runId:runId ?? session.source_run_id ?? undefined,sessionId:sid}
  const pinned = checkBinding(db,key,target)
  const policyVersion = policy(db,project).version
  const instance = dispatchId ? db.get<{agent_id:string;version:number}>(`SELECT i.agent_id,t.version FROM agent_instances i
    JOIN tasks t USING(run_id,task_id) WHERE i.dispatch_id=? AND i.run_id=?`,dispatchId,runId) : undefined
  const params = [sid,gen]
  const load = ()=>db.get<ContextRow>('SELECT * FROM mem_contexts WHERE session_id=? AND generation=?',...params)
  function authorize() {
    try { return owner() }
    catch (cause) {
      const error=failure(cause)
      if (error.code?.startsWith('ERR_SQLITE')) throw error
      throw Object.assign(new Error(error.message),{code:'MEM_REVOKED'})
    }
  }
  function owner() {
    verifyRules(db,project,dispatchId??turnId)
    const s=db.get<SessionRow>('SELECT * FROM sessions WHERE session_id=? AND generation=? AND project_id=?',sid,gen,project)
    if (!s || s.account!==alias || s.agent!==agent || policy(db,project).version!==policyVersion)
      throw new Error('上下文会话或策略已经改变')
    const account=checkBinding(db,key,target)
    const source=dispatchId??s.source_dispatch
    if (account.account_id!==pinned.account_id || account.version!==pinned.version ||
        (source && !hasAccess(db,source))) throw new Error('上下文授权已失效')
    if (dispatchId) {
      requireAuthority(db,dispatchId,true)
      if (!instance || s.state!=='active' || s.dispatch_id!==dispatchId || !db.get(`SELECT 1 FROM dispatches d
        JOIN agent_instances i USING(dispatch_id,run_id,task_id) JOIN tasks t USING(run_id,task_id)
        JOIN runs r USING(run_id) WHERE d.dispatch_id=? AND d.owner_id=? AND d.phase='running'
        AND d.released_at IS NULL AND i.agent_id=? AND i.state='active' AND t.version=?
        AND t.status='running' AND r.state='running' AND r.project_id=?`,
        dispatchId,db.ownerId,instance.agent_id,instance.version,project)) throw new Error('上下文派发已失效')
    } else if (!turnId || s.state!=='running' || !db.get("SELECT 1 FROM turns WHERE session_id=? AND turn_id=? AND state='running'",sid,turnId)) {
      throw new Error('上下文轮次已失效')
    }
    return s
  }

  function current() {
    const s=authorize()
    if (dispatchId) requireAuthority(db,dispatchId)
    const ctx=load()
    if (!ctx || ctx.thread_ref!==s.external_ref || ctx.turn_id!==(turnId??null) || ctx.agent_id!==(instance?.agent_id??null) ||
        ctx.policy_version!==policyVersion || ctx.account_id!==pinned.account_id || ctx.binding_version!==pinned.version ||
        ctx.task_version!==(instance?.version??null))
      throw new Error('上下文来源已变化')
    return ctx
  }

  const rotation=()=>db.get<Rotation>('SELECT * FROM mem_rotations WHERE session_id=? AND generation=?',...params)
  function loaded(base: string) {
    authorize()
    if (dispatchId) verifyPinned(db,dispatchId)
    const move=rotation()
    if (!move) throw new Error('缺少当前代次的认领记录')
    const input=recoveryInput(db,sid,move.source_version,base,move.ticket)
    if (hash(input.prompt)!==move.input_digest) throw new Error('恢复输入已变化')
    return {move,...input}
  }
  return {
    generation:gen,
    verify:authorize,
    checkRecovery(base:string) {
      const ctx=current()
      if (ctx.state!=='saved') throw new Error('没有已提交快照')
      recoveryInput(db,sid,ctx.base_version+1,base,'preflight-00000000000000000000000000')
    },
    transfer(id:string,confirmation?:TransferConfirmation) {
      current()
      if (!instance) throw new Error('普通会话不可接受定向交接')
      return receiveTransfer(db,project,sid,gen,instance.agent_id,id,confirmation)
    },
    // Only called after turn termination, tool completion and child process exit.
    rotate(base:string):MemoryChannel {
      db.write(()=>{
        const ctx=current()
        const count=db.get<{n:number}>(`SELECT count(*) n FROM mem_rotations r JOIN mem_contexts c
          ON c.session_id=r.session_id AND c.generation=r.generation-1
          WHERE r.session_id=? AND c.turn_id IS ?`,sid,turnId??null)
        if (count && count.n>=3) throw new Error('单轮已换代三次，最新快照已保存，请核对任务进度')
        const source=ctx.base_version+1
        if (ctx.state!=='saved' || source!==version(db,sid)) throw new Error('还没有已确认的快照')
        const ticket=randomUUID()
        const input=recoveryInput(db,sid,source,base,ticket)
        db.run(`INSERT INTO mem_rotations VALUES(?,?,?,?,?,'prepared',?,NULL)`,sid,gen+1,source,ticket,
          input.confirm.throughSequence,hash(input.prompt))
        db.run('UPDATE sessions SET generation=generation+1,external_ref=NULL WHERE session_id=? AND generation=?',...params)
        if (runId) db.event(runId,'mem.rotating',{generation:gen+1,version:source},dispatchId)
      })
      return memoryChannel(db,execution)
    },
    claim(base:string) {
      return db.write(()=>{
        const {move,prompt,confirm}=loaded(base)
        if (move.phase==='prepared') db.run("UPDATE mem_rotations SET phase='claimed' WHERE session_id=? AND generation=?",...params)
        return {prompt,confirm}
      })
    },
    confirm(base:string,ack:RecoveryAck) {
      return db.write(()=>{
        current()
        const {move,confirm}=loaded(base)
        if (move.phase==='prepared' || !ack || Object.keys(ack).length!==Object.keys(confirm).length ||
            (Object.keys(confirm) as (keyof RecoveryAck)[]).some(k=>ack[k]!==confirm[k])) throw new Error('恢复版本、工作区或下一步未确认')
        if (move.phase!=='confirmed') {
          db.run("UPDATE mem_rotations SET phase='confirmed',confirmed_at=? WHERE session_id=? AND generation=?",Date.now(),...params)
          if (runId) db.event(runId,'mem.confirmed',{generation:gen,version:move.source_version},dispatchId)
        }
        return {generation:gen,version:move.source_version}
      })
    },
    open(thread:string,turn:string) {
      if (typeof thread!=='string' || !thread || typeof turn!=='string' || !turn) throw new Error('缺少线程或轮次')
      db.write(()=>{
        authorize()
        if (rotation()?.phase==='prepared' || db.get('SELECT 1 FROM mem_contexts WHERE session_id=? AND thread_ref=?',sid,thread))
          throw new Error('未认领或复用了旧线程')
        db.run(`INSERT INTO mem_contexts(session_id,generation,thread_ref,turn_ref,turn_id,agent_id,
          account_id,binding_version,policy_version,task_version,state,base_version)
          VALUES(?,?,?,?,?,?,?,?,?,?,'unknown',?)`,sid,gen,thread,turn,turnId??null,instance?.agent_id??null,
          pinned.account_id,pinned.version,policyVersion,instance?.version??null,version(db,sid))
        db.run('UPDATE sessions SET external_ref=? WHERE session_id=?',thread,sid)
      })
    },
    usage(usage:UsageReport) {
      if (dispatchId && !permits(db,dispatchId) && permits(db,dispatchId,true)) return
      const {used,window,threshold,state}=contextBudget(usage)
      return db.write(()=>{
        const ctx=current()
        db.run(`UPDATE mem_contexts SET used=?,window_size=?,threshold=?,observed_at=?
          WHERE session_id=? AND generation=?`,used,window,threshold,Date.now(),...params)
        const move=rotation()
        if (move && move.phase!=='confirmed') return
        if (db.get('SELECT 1 FROM mem_transfers WHERE target=? AND confirmed_at IS NULL',sid)) return
        if (ctx.request_id || ctx.compacted) {
          if (ctx.state==='requested' && (state==='unknown' || state==='insufficient')) {
            db.run("UPDATE mem_contexts SET state='missed' WHERE session_id=? AND generation=?",...params)
          }
          return
        }
        const request=state==='requested' ? randomUUID() : null
        const sequence=db.get<{n:number}>('SELECT coalesce(max(sequence),0) n FROM session_events WHERE session_id=?',sid)!.n
        db.run('UPDATE mem_contexts SET state=?,request_id=?,through_sequence=? WHERE session_id=? AND generation=?',
          state,request,sequence,...params)
        if (request && runId) db.event(runId,'mem.requested',{generation:gen,used,window,threshold},dispatchId)
        return request
      })
    },
    canRewrite(request:string) {
      const ctx=current()
      return ctx.request_id===request && ctx.state==='requested' && !ctx.compacted
    },
    compacted() {
      db.write(()=>{
        current()
        db.run(`UPDATE mem_contexts SET compacted=1,state=CASE WHEN state='requested' THEN 'missed' ELSE state END
          WHERE session_id=? AND generation=?`,...params)
      })
    },
    missed() {
      db.write(()=>{
        current()
        db.run("UPDATE mem_contexts SET state='missed' WHERE session_id=? AND generation=? AND state='requested'",...params)
      })
    },
    save(input:SnapshotInput) {
      const body=encode(input)
      return db.write(()=>{
        const ctx=current()
        if (ctx.request_id!==input.requestId) throw new Error('无效快照请求')
        if (ctx.state==='saved') return receipt(db,ctx,body)
        if (ctx.state!=='requested' || ctx.compacted || ctx.base_version!==version(db,sid)) throw new Error('快照版本或请求失效')
        db.run('INSERT INTO mem_snapshots VALUES(?,?,?,?,?,?,?)',sid,gen,ctx.base_version+1,
          ctx.request_id,hash(body),body,Date.now())
        const result=receipt(db,ctx,body)
        db.run("UPDATE mem_contexts SET state='saved' WHERE session_id=? AND generation=?",...params)
        if (runId) db.event(runId,'mem.saved',{generation:gen,version:result.version},dispatchId)
        return result
      })
    }
  }
}

// Desktop snapshots expose progress only, never the tool arguments, private body or thread reference.
export function contextView(db: Store,sid: string) {
  return contextViews(db,[sid]).get(sid)
}

export function contextViews(db:Store,ids:string[]) {
  const views=new Map<string,Usage>()
  if (!ids.length) return views
  type Row=Omit<Usage,'compacted'> & {sid:string;compacted:number|null;observedAt:number|null}
  const rows=db.all<Row>(`SELECT s.session_id sid,s.generation,c.used,c.window_size capacity,c.threshold,c.observed_at observedAt,
    CASE WHEN c.state='requested' AND s.state NOT IN ('active','running') THEN 'missed' ELSE c.state END state,
    m.version,c.compacted,CASE WHEN r.phase!='confirmed' AND s.state NOT IN ('active','running')
    THEN 'unconfirmed' ELSE r.phase END recovery,r.source_version restoredVersion
    FROM sessions s LEFT JOIN mem_contexts c USING(session_id,generation)
    LEFT JOIN mem_snapshots m USING(session_id,generation) LEFT JOIN mem_rotations r USING(session_id,generation)
    WHERE s.session_id IN (SELECT value FROM json_each(?))`,JSON.stringify(ids))
  for(const {sid,compacted,recovery,restoredVersion,...ctx} of rows) {
    const move=recovery ? {generation:ctx.generation,recovery,restoredVersion} : undefined
    if (compacted!==null) views.set(sid,{...ctx,...move,compacted:!!compacted})
    else if (move) views.set(sid,move)
  }
  return views
}
