import { createHash, randomUUID } from 'node:crypto'
import { checkBinding } from './accounts.js'
import { hasAccess } from './pool.js'
import { policy } from './projects.js'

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

const lists = ['completed','evidence','decisions','pending','inFlight']
const text = {type:'string',minLength:1,maxLength:1000}
const fields = {requestId:text,goal:text,nextAction:text}
for (const key of lists) fields[key]={type:'array',items:text,maxItems:16}

export const snapshotTool = {
  type:'function',name:'nexcode_save_context',
  description:'仅在收到 NexCode 的重写请求时调用。保存当前任务的私有进度，不得包含密钥、登录信息、私有推理或其他 Agent 的记忆。不会结束任务。',
  inputSchema:{type:'object',properties:fields,required:Object.keys(fields),additionalProperties:false}
}

export function contextBudget(usage) {
  const current = usage?.last?.totalTokens
  const limit = usage?.modelContextWindow
  const used = Number.isSafeInteger(current) && current>=0 ? current : null
  const window = Number.isSafeInteger(limit) && limit>0 ? limit : null
  const reserve = 8192
  if (used===null || window===null) return {used,window,threshold:null,state:'unknown'}
  if (window<=reserve || used+reserve>window) return {used,window,threshold:null,state:'insufficient'}
  const threshold = Math.min(Math.floor(window*7/10),window-reserve)
  return {used,window,threshold,state:used>=threshold ? 'requested' : 'monitoring'}
}

function encode(input) {
  const valid = value=>typeof value==='string' && value.trim() && value.length<=1000
  if (!input || Object.keys(input).length!==Object.keys(fields).length ||
      !valid(input.requestId) || !valid(input.goal) || !valid(input.nextAction) ||
      lists.some(k=>!Array.isArray(input[k]) || input[k].length>16 || !input[k].every(valid)) ||
      (input.completed.length && !input.evidence.length)) throw new Error('快照字段或证据不完整')
  const body = JSON.stringify(Object.fromEntries(Object.keys(fields).filter(k=>k!=='requestId').map(k=>[k,input[k]])))
  if (Buffer.byteLength(body)>16384) throw new Error('快照超过 16 KiB')
  return body
}

const hash = body=>createHash('sha256').update(body).digest('hex')

function version(db,sid) {
  return db.get('SELECT coalesce(max(version),0) n FROM mem_snapshots WHERE session_id=?',sid).n
}

function receipt(db,ctx,body) {
  const row=db.get('SELECT * FROM mem_snapshots WHERE request_id=?',ctx.request_id)
  if (!row || row.session_id!==ctx.session_id || row.generation!==ctx.generation ||
      row.version!==ctx.base_version+1 || row.body_json!==body || row.payload_digest!==hash(row.body_json)) {
    throw new Error('快照回执冲突或读回校验失败')
  }
  return {version:row.version}
}

// The adapter receives a capability bound to the original local execution, never a client-supplied owner.
export function memoryChannel(db,{dispatchId,turnId}) {
  const session = dispatchId ? db.get("SELECT * FROM sessions WHERE dispatch_id=? AND kind='worker'",dispatchId)
    : db.get("SELECT s.* FROM sessions s JOIN turns t USING(session_id) WHERE t.turn_id=? AND s.kind='direct'",turnId)
  if (!session) throw new Error('缺少上下文归属')
  const {session_id:sid, project_id:project, generation:gen, run_id:runId} = session
  const key = session.agent+':'+session.account
  const target = {runId:runId ?? session.source_run_id,sessionId:sid}
  const pinned = checkBinding(db,key,target)
  const policyVersion = policy(db,project).version
  const instance = dispatchId && db.get(`SELECT i.agent_id,t.version FROM agent_instances i
    JOIN tasks t USING(run_id,task_id) WHERE i.dispatch_id=? AND i.run_id=?`,dispatchId,runId)
  const params = [sid,gen]
  const load = ()=>db.get('SELECT * FROM mem_contexts WHERE session_id=? AND generation=?',...params)
  function authorize() {
    try { return owner() }
    catch (error) {
      if (error.code?.startsWith('ERR_SQLITE')) throw error
      throw Object.assign(new Error(error.message),{code:'MEM_REVOKED'})
    }
  }
  function owner() {
    const s=db.get('SELECT * FROM sessions WHERE session_id=? AND generation=? AND project_id=?',sid,gen,project)
    if (!s || s.account!==session.account || s.agent!==session.agent || policy(db,project).version!==policyVersion)
      throw new Error('上下文会话或策略已经改变')
    const account=checkBinding(db,key,target)
    if (account.account_id!==pinned.account_id || account.version!==pinned.version ||
        ((dispatchId || s.source_dispatch) && !hasAccess(db,dispatchId ?? s.source_dispatch))) throw new Error('上下文授权已失效')
    if (dispatchId) {
      if (s.state!=='active' || s.dispatch_id!==dispatchId || !db.get(`SELECT 1 FROM dispatches d
        JOIN agent_instances i USING(dispatch_id,run_id,task_id) JOIN tasks t USING(run_id,task_id)
        JOIN runs r USING(run_id) WHERE d.dispatch_id=? AND d.owner_id=? AND d.phase='running'
        AND d.released_at IS NULL AND i.agent_id=? AND i.state='active' AND t.version=?
        AND t.status='running' AND r.state='running' AND r.project_id=?`,
        dispatchId,db.ownerId,instance.agent_id,instance.version,project)) throw new Error('上下文派发已失效')
    } else if (s.state!=='running' || !db.get("SELECT 1 FROM turns WHERE session_id=? AND turn_id=? AND state='running'",sid,turnId)) {
      throw new Error('上下文轮次已失效')
    }
    return s
  }

  function current() {
    const s=authorize()
    const ctx=load()
    if (!ctx || ctx.thread_ref!==s.external_ref || ctx.turn_id!==(turnId??null) || ctx.agent_id!==(instance?.agent_id??null) ||
        ctx.policy_version!==policyVersion || ctx.account_id!==pinned.account_id || ctx.binding_version!==pinned.version ||
        ctx.task_version!==(instance?.version??null))
      throw new Error('上下文来源已变化')
    return ctx
  }

  return {
    open(thread,turn) {
      if (typeof thread!=='string' || !thread || typeof turn!=='string' || !turn) throw new Error('缺少线程或轮次')
      db.write(()=>{
        authorize()
        db.run(`INSERT INTO mem_contexts(session_id,generation,thread_ref,turn_ref,turn_id,agent_id,
          account_id,binding_version,policy_version,task_version,state,base_version)
          VALUES(?,?,?,?,?,?,?,?,?,?,'unknown',?)`,sid,gen,thread,turn,turnId??null,instance?.agent_id??null,
          pinned.account_id,pinned.version,policyVersion,instance?.version??null,version(db,sid))
        db.run('UPDATE sessions SET external_ref=? WHERE session_id=?',thread,sid)
      })
    },
    usage(usage) {
      const {used,window,threshold,state}=contextBudget(usage)
      return db.write(()=>{
        const ctx=current()
        db.run(`UPDATE mem_contexts SET used=?,window_size=?,threshold=?,observed_at=?
          WHERE session_id=? AND generation=?`,used,window,threshold,Date.now(),...params)
        if (ctx.request_id || ctx.compacted) {
          if (ctx.state==='requested' && (state==='unknown' || state==='insufficient')) {
            db.run("UPDATE mem_contexts SET state='missed' WHERE session_id=? AND generation=?",...params)
          }
          return
        }
        const request=state==='requested' ? randomUUID() : null
        const sequence=db.get('SELECT coalesce(max(sequence),0) n FROM session_events WHERE session_id=?',sid).n
        db.run('UPDATE mem_contexts SET state=?,request_id=?,through_sequence=? WHERE session_id=? AND generation=?',
          state,request,sequence,...params)
        if (request && runId) db.event(runId,'mem.requested',{generation:gen,used,window,threshold},dispatchId)
        return request
      })
    },
    canRewrite(request) {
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
    save(input) {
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
export function contextView(db,sid) {
  const ctx=db.get(`SELECT c.generation,c.used,c.window_size AS capacity,c.threshold,c.observed_at AS observedAt,
    c.compacted,c.state,m.version,s.state AS sessionState FROM sessions s JOIN mem_contexts c USING(session_id,generation)
    LEFT JOIN mem_snapshots m USING(session_id,generation) WHERE s.session_id=?`,sid)
  if (!ctx) return
  if (ctx.state==='requested' && !['active','running'].includes(ctx.sessionState)) ctx.state='missed'
  delete ctx.sessionState
  ctx.compacted=!!ctx.compacted
  return ctx
}
