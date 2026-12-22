import { authority, changeAuthority, corrections, requireAuthority, roleOf } from './authority.js'
import { verifyPinned } from './artifacts.js'
import type { Store } from './store.js'
import type { HandoffAck, Progress } from './agents.js'
import type { AccountRow, TaskSpec, RunPlan, RunRow, RepoRow, DispatchRow, FileScope, HandoffPolicy, Decision, InboxEntry } from './domain.js'
import { taskOf } from './domain.js'
import type { QuotaWindow } from './quota.js'
import { randomUUID } from 'node:crypto'
import { checkBinding, pinAccount } from './accounts.js'
import { transition } from './cluster.js'
import { hash, verifyRules } from './memory-store.js'
import { coversStartedTurn } from './ledger.js'
import { eligibilityIssue, hasAccess, members, poolVersion } from './pool.js'
import { baselines, policy } from './projects.js'
import { readChanges, verifyTransferTree } from './worktrees.js'
import { snapshotOf } from './quota.js'
import { accountKey,DEFAULT_AGENT } from './workflow.js'

type Source = DispatchRow & Pick<RunRow,'plan_json'|'project_id'|'policy_json'|'plan_version'> & {
  run_state:string; session_state:string; session_id:string; generation:number
}
type Signal = 'request'|'terminal'|'observation'
type MeterStatus = {identity:string;scope:string;windows?:QuotaWindow[];exhausted?:boolean}
type Checkpoint = {generation:number;version:number;progress:string;digest:string}
type Transfer = {
  id:string;run_id:string;role:string;task_id:string;plan_version:number;epoch:number;target:string|null;original:string;source:string|null
  source_identity:string;source_scope:string;progress_version:number|null;claim_digest:string|null
  authority_revision:number|null;correction_sequence:number|null;sequence:number|null;state:'draining'|'waiting'|'restoring'|'confirmed'|'failed'|'cancelled'|'uncertain'
}
type HandoffState = {
  task:string;progress:Omit<Progress,'mode'>|null;corrections:string[];checkpoint:number|null;planVersion:number
  correctionSequences:number[];through:number
  workspace?:FileScope & {digest:string}
  deliveries?:{task:string;version:number;digest:string}[]
  active?:{task:string;phase:string;effects:string[]}[]
  decisions?:Pick<Decision,'taskId'|'action'|'added'|'evidence'>[]
  tasks?:{id:string;status:string}[]
  questions?:Pick<InboxEntry,'id'|'taskId'|'state'|'revision'>[]
  delegations?:string[]
}

// Public, purpose-written checkpoints are separate from an agent's private mem history.
export const handoffSchema = `
CREATE TABLE handoff_progress (
  dispatch_id TEXT PRIMARY KEY REFERENCES dispatches(dispatch_id),
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  generation INTEGER NOT NULL, version INTEGER NOT NULL, sequence INTEGER NOT NULL,
  progress TEXT NOT NULL, digest TEXT NOT NULL
);
CREATE TABLE handoffs (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL,
  role TEXT NOT NULL, source TEXT UNIQUE REFERENCES dispatches(dispatch_id),
  original TEXT NOT NULL, source_identity TEXT NOT NULL, source_scope TEXT NOT NULL,
  target TEXT UNIQUE REFERENCES dispatches(dispatch_id), cause TEXT NOT NULL,
  state TEXT NOT NULL, epoch INTEGER NOT NULL, plan_version INTEGER NOT NULL,
  progress_version INTEGER, sequence INTEGER, claim_digest TEXT, created_at INTEGER NOT NULL,
  UNIQUE(run_id,role), FOREIGN KEY(run_id,task_id) REFERENCES tasks(run_id,task_id)
);`

const line={type:'string',minLength:1,maxLength:700}
export const progressTool={
  type:'function',name:'nexcode_handoff_progress' as const,
  description:'在重要步骤完成后保存可向替补账号共享的进度。save 仅保存，request 请求平台核对剩余额度。禁止包含凭据、私聊、内部推理或其他任务的记忆。仅在工具已完成时使用。',
  inputSchema:{type:'object',additionalProperties:false,required:['mode','completed','pending','nextAction'],
    properties:{mode:{type:'string',enum:['save','request']},completed:line,pending:line,nextAction:line}}
}
export const acceptTool={
  type:'function',name:'nexcode_accept_handoff' as const,description:'核对当前任务、交接版本、进度与下一步，原样确认平台发放的凭据。',
  inputSchema:{type:'object',additionalProperties:false,required:['id','digest','epoch','sequence'],
    properties:{id:line,digest:line,epoch:{type:'integer'},sequence:{type:'integer'}}}
}

export function authorizeHandoff(db: Store,project: string,config: {allowCrossAccount:boolean},tasks: TaskSpec[],selection: {poolVersion?:string},live: boolean):HandoffPolicy {
  if (typeof selection!=='object' || Array.isArray(selection) ||
      Object.keys(selection).some(k=>k!=='poolVersion')) throw new Error('无效的接替授权')
  if (!config.allowCrossAccount || tasks.some(t=>t.agent!==DEFAULT_AGENT)) throw new Error('项目未允许跨账号接替')
  if (!live) return {demo:true,epoch:1,grants:[]}
  const list=members(db,project)
  if (!list.length || selection.poolVersion!==poolVersion(list)) throw new Error('请核对项目替补账号池')
  if (tasks.some(t=>!t.budget)) throw new Error('自动接替需要为各角色填写窗口预算')
  return {epoch:1,grants:list.map(a=>a.grant_id)}
}

function context(db: Store,id: string,claim=false) {
  requireAuthority(db,id,claim)
  const d=db.get<Source>(`SELECT d.*,r.project_id,r.plan_json,r.policy_json,r.plan_version,r.state run_state,
    s.session_id,s.generation,s.state session_state FROM dispatches d JOIN runs r USING(run_id)
    JOIN sessions s USING(dispatch_id) WHERE d.dispatch_id=? AND d.owner_id=? AND d.phase='running'
    AND d.released_at IS NULL`,id,db.ownerId)
  if (!d || !db.get("SELECT 1 FROM tasks WHERE run_id=? AND task_id=? AND status='running' AND version=?",d.run_id,d.task_id,d.task_version) || d.run_state!=='running' || d.session_state!=='active' || !hasAccess(db,id)) throw new Error('接替来源不再有效')
  const plan:RunPlan=JSON.parse(d.plan_json)
  const task=taskOf(plan,d.task_id)
  if (!plan.handoff || !plan.dynamic || task.replyTo || task.resumed || policy(db,d.project_id).version!==JSON.parse(d.policy_json).version)
    throw new Error('接替未授权或策略已变化')
  verifyRules(db,d.project_id,id)
  const account=checkBinding(db,d.agent+':'+d.account,{runId:d.run_id})
  return {d,plan:{...plan,handoff:plan.handoff,dynamic:plan.dynamic},task,account}
}

function observation(account: AccountRow,demo: boolean|undefined):MeterStatus|undefined {
  if (demo) return {scope:account.account_key,identity:account.account_key}
  const q=snapshotOf(account)
  if (!account.identity_hash || !q?.scopeVerified || q.unavailable || q.partial ||
      !q.observedAt || Date.now()-q.observedAt>300000) return
  const bucket=q.buckets.find(b=>b.limitId==='codex')
  if (!bucket?.windows.length || bucket.windows.some(w=>w.resetsAt*1000<=Date.now()) ||
      ['spend_control','workspace_owner_credits_depleted','workspace_owner_usage_limit_reached','rate_limit_reached'].includes(bucket.reason??'')) return
  return {scope:q.scope,identity:account.identity_hash,windows:bucket.windows,
    exhausted:bucket.windows.some(w=>w.usedPercent>=100) ||
      ['workspace_member_credits_depleted','workspace_member_usage_limit_reached'].includes(bucket.reason??'')}
}

function lowBudget(q: MeterStatus,task: TaskSpec) {
  return q.windows?.some(w=>task.budget?.[w.type] && 100-w.usedPercent<task.budget[w.type]+(task.budget.buffer??0))
}

// Compare outside the SQLite write transaction. A different checkout invalidates a transfer.
function verifyWorkspace(db: Store,runId: string) {
  const run=db.get<{project_id:string}>('SELECT project_id FROM runs WHERE run_id=?',runId)
  const saved=db.all<RepoRow>('SELECT * FROM run_repositories WHERE run_id=? ORDER BY repo_id',runId)
  if (!run) throw new Error('接替运行已失效')
  const now=baselines(db,run.project_id)
  if (!saved.length || saved.length!==now.length || saved.some((r,i)=>r.checkout_path!==now[i].checkout_path ||
      r.binding_version!==now[i].binding_version || r.base_ref!==now[i].ref || r.dirty!==now[i].dirty))
    throw new Error('工作区基线已变化，禁止继续接替')
}

function progress(db: Store,id: string,input: Progress) {
  const {d}=context(db,id)
  const fields=['completed','pending','nextAction'] as const
  if (!input || !['save','request'].includes(input.mode) || Object.keys(input).length!==4 ||
    fields.some(k=>typeof input[k]!=='string'||!input[k].trim()||input[k].length>700)) throw new Error('交接进度字段无效')
  const body=JSON.stringify(Object.fromEntries(fields.map(k=>[k,input[k].trim()])))
  const prior=db.get<Checkpoint>('SELECT * FROM handoff_progress WHERE dispatch_id=?',id)
  if (prior?.digest===hash(body) && prior.generation===d.generation) return prior.version
  const version=(prior?.version??0)+1
  if (version>16) throw new Error('已达到共享进度保存上限')
  const seq=db.event(d.run_id,'handoff.checkpoint',{taskId:d.task_id,version},id)
  db.run(`INSERT INTO handoff_progress VALUES(?,?,?,?,?,?,?) ON CONFLICT(dispatch_id) DO UPDATE SET
    generation=excluded.generation,version=excluded.version,sequence=excluded.sequence,
    progress=excluded.progress,digest=excluded.digest`,id,d.session_id,d.generation,version,seq,body,hash(body))
  return version
}

function freeze(db: Store,id: string,signal: Signal) {
  const prior=db.get<Transfer>('SELECT * FROM handoffs WHERE source=?',id)
  if (prior) return prior.state==='draining'
  const {d,plan,task,account}=context(db,id)
  const role=roleOf(task)
  const a=authority(db,d.run_id,role)
  const q=observation(account,plan.handoff.demo)
  if (!q) return false
  const low=lowBudget(q,task)
  if (!plan.handoff.demo && signal!=='terminal' && !q.exhausted && !(signal==='request' && low)) return false
  const point=db.get<Checkpoint>('SELECT * FROM handoff_progress WHERE dispatch_id=?',id)
  if (db.get("SELECT 1 FROM turns WHERE session_id=? AND state IN ('steering','steer_unknown')",d.session_id) ||
      db.get("SELECT 1 FROM mem_rotations WHERE session_id=? AND generation=? AND phase!='confirmed'",d.session_id,d.generation) ||
      db.get("SELECT 1 FROM effects WHERE target_id=? AND kind IN ('write','input','rewrite') AND state IN ('pending','uncertain')",id)) {
    if (signal==='terminal') throw Object.assign(new Error('存在未核实的介入、写入或换代'),{code:'EXECUTION_UNCERTAIN'})
    return false
  }
  if (!task.coordinator && !point) return false
  if (point && hash(point.progress)!==point.digest) throw new Error('共享进度校验失败')
  const cause=signal==='request' && !q.exhausted?'proactive':'exhausted'
  const move=randomUUID()
  db.run(`INSERT INTO handoffs(id,run_id,task_id,role,source,original,source_identity,source_scope,cause,state,
    epoch,plan_version,progress_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,'draining',?,?,?,?)`,
    move,d.run_id,d.task_id,role,id,d.account,q.identity,q.scope,cause,
    a.epoch+1,d.plan_version,point?.version??null,Date.now())
  changeAuthority(db,a,'draining',id,a.epoch+1)
  transition(db,id,'draining')
  db.event(d.run_id,'handoff.frozen',{handoffId:move,taskId:d.task_id,cause,role,epoch:a.epoch+1},id)
  return true
}

// Only the adapter's bound channel can request a handoff. No model-provided identity is trusted.
export function handoffChannel(db: Store,id: string,refresh: ()=>Promise<boolean>,disableInput: ()=>void,isClosed: ()=>boolean,
    references?:()=>string[]) {
  const run=db.get<{plan_json:string;task_id:string}>('SELECT r.plan_json,d.task_id FROM dispatches d JOIN runs r USING(run_id) WHERE d.dispatch_id=?',id)
  if (!run) throw new Error('接替派发已失效')
  const plan:RunPlan=JSON.parse(run.plan_json)
  const task=taskOf(plan,run.task_id)
  if (!plan.handoff || task.replyTo || task.resumed) return
  const move=db.get<Transfer>('SELECT * FROM handoffs WHERE target=?',id)
  const target=move ? targetChannel(db,id,move,!!task.writer,references) : undefined
  const policyAtStart=plan.handoff
  let stop:(()=>void)|undefined
  let notified=false
  function trigger(signal: Signal) {
    if (isClosed()) return false
    const accepted=db.write(()=>freeze(db,id,signal))
    if (accepted && !notified) {
      notified=true
      disableInput()
      if (signal!=='terminal') stop?.()
    }
    return accepted
  }
  return {
    ...target,
    listen(fn:()=>void) { stop=fn; if (notified) stop() },
    async save(input:Progress) {
      if (isClosed()) throw new Error('接替派发已失效')
      const version=db.write(()=>progress(db,id,input))
      if (input.mode!=='request') return {version}
      if (!policyAtStart.demo && !(await refresh())) return {version,accepted:false}
      return {version,accepted:trigger('request')}
    },
    observe:()=>trigger('observation'),
    terminal:()=>trigger('terminal')
  }
}

export function waitingTask(db: Store,run: RunRow,plan: RunPlan,task: TaskSpec,move: Pick<Transfer,'id'|'plan_version'|'source'>) {
  if (!plan.handoff || run.state!=='running' || run.plan_version!==move.plan_version ||
      policy(db,run.project_id).version!==JSON.parse(run.policy_json).version) throw new Error('交接计划或权限已变化')
  if (plan.handoff.demo) {
    const epoch=authority(db,run.run_id,roleOf(task)).epoch
    task.account=(task.coordinator?'standby-lead':'standby-worker')+(epoch>2?'-'+epoch:'')
    if (!db.get('SELECT 1 FROM run_accounts WHERE run_id=? AND account_key=?',run.run_id,accountKey(task)))
      pinAccount(db,accountKey(task),{runId:run.run_id})
    task.automatic=false
  } else {
    task.account=null
    task.automatic=true
    task.grants=plan.handoff.grants
  }
  const role=roleOf(task)
  const a=authority(db,run.run_id,role)
  if (a.phase!=='idle' || a.holder_dispatch) throw new Error('上一任尚未停止')
  const epoch=move.source?a.epoch:a.epoch+1
  if (!db.run(`UPDATE handoffs SET state='waiting' WHERE id=? AND run_id=? AND role=? AND epoch=? AND state=?`,
    move.id,run.run_id,role,epoch,move.source?'draining':'waiting').changes) throw new Error('交接任期已变化')
  changeAuthority(db,a,'waiting',null,epoch)
  db.run('UPDATE runs SET plan_json=? WHERE run_id=?',JSON.stringify(plan),run.run_id)
  db.run('DELETE FROM lead_holds WHERE run_id=? AND task_id=?',run.run_id,task.id)
  db.event(run.run_id,'handoff.waiting',{taskId:task.id,handoffId:move.id},move.source)
}

export function prepareStandby(db: Store,run: RunRow,plan: RunPlan) {
  if (!plan.handoff || plan.handoff.demo || !plan.dynamic) return
  const task=plan.tasks.at(-1)
  if (!task?.coordinator || task.replyTo || !task.account) return
  const seat=authority(db,run.run_id,'coordinator')
  if (seat.phase!=='idle' || seat.holder_dispatch) return
  const row=db.get<{status:string}>("SELECT status FROM tasks WHERE run_id=? AND task_id=?",run.run_id,task.id)
  if (!row || !['pending','ready'].includes(row.status) || db.get(`SELECT 1 FROM dispatches d JOIN agent_instances i USING(dispatch_id)
    WHERE d.run_id=? AND d.released_at IS NULL AND d.task_id LIKE 'coord-%'`,run.run_id)) return
  const a=db.get<AccountRow>("SELECT * FROM managed_accounts WHERE account_key=? AND state='enabled'",accountKey(task))
  const q=a && observation(a,false)
  if (!q || !(q.exhausted || lowBudget(q,task)) || policy(db,run.project_id,true).version!==JSON.parse(run.policy_json).version) return
  if (plan.dynamic.inbox?.some(m=>m.state==='user' || m.state==='coordinator')) return
  checkBinding(db,accountKey(task),{runId:run.run_id})
  if (plan.handoff.leadGrant && !members(db,run.project_id).some(m=>m.grant_id===plan.handoff?.leadGrant)) return
  db.write(()=>{
    const id=randomUUID()
    db.run(`INSERT INTO handoffs(id,run_id,task_id,role,original,source_identity,source_scope,cause,state,epoch,plan_version,created_at)
      VALUES(?,?,?,'coordinator',?,?,?,?,'waiting',?,?,?)`,id,run.run_id,task.id,task.account,q.identity,q.scope,
      q.exhausted?'exhausted':'proactive',seat.epoch+1,run.plan_version,Date.now())
    waitingTask(db,run,plan,task,{id,plan_version:run.plan_version,source:null})
  })
}

export function bindHandoff(db: Store,run: RunRow,task: TaskSpec,dispatchId: string) {
  const move=db.get<Transfer>("SELECT * FROM handoffs WHERE run_id=? AND task_id=? AND state='waiting'",run.run_id,task.id)
  const a=authority(db,run.run_id,roleOf(task))
  if (!move && a.phase==='active') return
  if (!move || a.phase!=='restoring' || a.holder_dispatch!==dispatchId || move.epoch!==a.epoch ||
      !db.run("UPDATE handoffs SET state='restoring',target=? WHERE id=? AND epoch=? AND state='waiting' AND target IS NULL",
        dispatchId,move.id,a.epoch).changes) throw new Error('替补授权已变化')
  db.event(run.run_id,'handoff.bound',{taskId:task.id,handoffId:move.id,epoch:move.epoch},dispatchId)
}

function targetChannel(db: Store,id: string,move: Transfer,writer:boolean,references?:()=>string[]) {
  function workspace() {
    requireAuthority(db,id,true)
    verifyWorkspace(db,move.run_id)
    return writer ? verifyTransferTree(db,move.run_id,id) : null
  }
  function load(fingerprint:string|null) {
    const {d,plan,task,account}=context(db,id,true)
    const seat=authority(db,d.run_id,move.role)
    const q=observation(account,plan.handoff.demo)
    const current=db.get<Transfer>("SELECT * FROM handoffs WHERE id=? AND target=? AND epoch=? AND state='restoring'",move.id,id,seat.epoch)
    if (!current || seat.phase!=='restoring' || current.plan_version!==d.plan_version || d.generation!==1 ||
        !q || q.exhausted || db.get(`SELECT 1 FROM handoffs WHERE run_id=? AND role=? AND (source_scope=? OR source_identity=?)`,
          d.run_id,move.role,q.scope,q.identity))
      throw new Error('替补身份、额度或计划已变化')
    verifyPinned(db,id,move.source)
    if (!plan.handoff.demo) {
      const quota=snapshotOf(account)
      if (!quota || eligibilityIssue(db,account,quota) || !coversStartedTurn(db,id,quota)) throw new Error('替补额度或预算不再有效')
    }
    const original=checkBinding(db,accountKey({agent:d.agent,account:move.original}),{runId:d.run_id})
    if (!plan.handoff.demo && (original.identity_hash!==move.source_identity ||
        snapshotOf(original)?.scope!==move.source_scope)) throw new Error('来源身份或计量范围已变化')
    if (move.source) {
      verifyRules(db,d.project_id,move.source)
      if (!hasAccess(db,move.source)) throw new Error('原授权已撤销')
    }
    const point=move.source && db.get<Checkpoint>(`SELECT p.* FROM handoff_progress p JOIN sessions s USING(session_id,dispatch_id)
      JOIN dispatches d USING(dispatch_id,run_id) WHERE p.dispatch_id=? AND s.run_id=? AND s.state='closed'
      AND d.phase='replaced' AND d.released_at IS NOT NULL AND p.generation<=s.generation`,move.source,d.run_id)
    if ((point?point.version:null)!==move.progress_version || (point && hash(point.progress)!==point.digest))
      throw new Error('交接进度损坏')
    if (!task.coordinator && !point) throw new Error('缺少可核实的共享进度')
    const notes=corrections(db,d.run_id,move.role)
    if (notes.restricted) throw new Error('存在未获共享许可的职责修正，请人工核对')
    for (const source of new Set(notes.active.map(n=>n.origin_dispatch))) {
      const prior=db.get<DispatchRow>('SELECT * FROM dispatches WHERE dispatch_id=?',source)
      if (!prior || !hasAccess(db,source)) throw new Error('修正来源授权已失效')
      checkBinding(db,accountKey(prior),{runId:d.run_id})
      verifyRules(db,d.project_id,source)
    }
    const state:HandoffState={task:task.id,progress:point?JSON.parse(point.progress):null,
      corrections:notes.active.map(r=>r.input),correctionSequences:notes.active.map(r=>r.sequence),through:notes.through,
      checkpoint:move.progress_version,planVersion:move.plan_version}
    if (task.writer) {
      const item=readChanges(db,d.run_id).items.find(i=>i.dispatch===id)
      if (!item?.resumeDigest || item.source!==move.source || item.file!==task.writer.file || item.repo!==task.writer.repo) throw new Error('缺少写入交接证据')
      state.workspace={...task.writer,digest:item.resumeDigest}
    }
    if (task.coordinator) {
      const ids=references?.()
      if (ids?.length) state.delegations=ids
      state.decisions=plan.dynamic.decisions.map(({taskId,action,added,evidence})=>({taskId,action,added,evidence}))
      state.tasks=db.all<{id:string;status:string}>('SELECT task_id id,status FROM tasks WHERE run_id=? ORDER BY rowid',d.run_id)
      state.questions=plan.dynamic.inbox.map(({id,taskId,state,revision})=>({id,taskId,state,revision}))
      state.deliveries=db.all<{task:string;version:number;digest:string}>(`SELECT task_id task,version,payload_digest digest
        FROM reports WHERE run_id=? ORDER BY task_id`,d.run_id)
      state.active=db.all<{task:string;phase:string;dispatch:string}>(`SELECT task_id task,phase,dispatch_id dispatch FROM dispatches
        WHERE run_id=? AND released_at IS NULL AND dispatch_id!=? ORDER BY task_id`,d.run_id,id).map(({task,phase,dispatch})=>({
          task,phase,effects:db.all<{kind:string}>("SELECT DISTINCT kind FROM effects WHERE target_id=? AND state IN ('pending','uncertain','sent','starting') ORDER BY kind",dispatch).map(r=>r.kind)
        }))
    }
    const sequence=db.get<{n:number}>(`SELECT coalesce(max(sequence),0) n FROM events WHERE run_id=? AND
      (dispatch_id=? OR (?=1 AND kind IN ('inbox.answered','coordinator.planned','coordinator.extended','task.completed','control.cancel')))`,
      d.run_id,move.source,task.coordinator?1:0)!.n
    const body=JSON.stringify(state)
    if (Buffer.byteLength(body)>32000) throw new Error('交接资料过长，请人工核对')
    const digest=hash(JSON.stringify([move.id,move.source,id,d.project_id,d.session_id,seat.role_id,seat.epoch,seat.revision,seat.owner_id,
      d.task_version,d.generation,JSON.parse(d.policy_json).version,account.account_id,account.version,fingerprint,body]))
    return {d,plan,task,current,seat,body,through:notes.through,ack:{id:move.id,digest,epoch:move.epoch,sequence}}
  }
  return {
    claim() {
      const fingerprint=workspace()
      return db.write(()=>{
        const {body,ack,seat,through}=load(fingerprint)
        if (!db.run(`UPDATE handoffs SET claim_digest=?,sequence=?,correction_sequence=?,authority_revision=?
          WHERE id=? AND epoch=? AND target=? AND state='restoring'`,ack.digest,ack.sequence,through,seat.revision,move.id,seat.epoch,id).changes)
          throw new Error('认领已失效')
        return {body,ack}
      })
    },
    confirm(input:HandoffAck) {
      const confirmed=db.get<Transfer>("SELECT * FROM handoffs WHERE id=? AND epoch=? AND target=? AND state='confirmed'",move.id,move.epoch,id)
      if (confirmed) {
        context(db,id)
        if (!input || Object.keys(input).length!==4 || input.id!==move.id || input.epoch!==move.epoch ||
            input.sequence!==confirmed.sequence || input.digest!==confirmed.claim_digest) throw new Error('接替确认已过期')
        return {confirmed:true,epoch:move.epoch}
      }
      const fingerprint=workspace()
      return db.write(()=>{
        const {ack,current,d,plan,task,seat,through}=load(fingerprint)
        if (!input || Object.keys(input).length!==4 || input.id!==move.id || input.epoch!==seat.epoch ||
            input.digest!==current.claim_digest || input.sequence!==current.sequence || current.authority_revision!==seat.revision)
          throw new Error('接替确认已过期')
        if (current.correction_sequence!==through || current.claim_digest!==ack.digest || current.sequence!==ack.sequence)
          throw Object.assign(new Error('接替确认已过期，请重新认领'),{code:'STALE_HANDOFF'})
        const grant=db.get<{grant_id:string}>('SELECT grant_id FROM pool_decisions WHERE dispatch_id=?',id)
        task.account=d.account
        if (!plan.handoff.demo) {
          if (!grant || !plan.handoff.grants.includes(grant.grant_id)) throw new Error('替补授权已过期')
          task.grants=[grant.grant_id]
        }
        if (task.coordinator) {
          plan.handoff.epoch=move.epoch
          plan.handoff.lead=d.account
          plan.handoff.leadGrant=grant?.grant_id
        }
        if (!db.run("UPDATE handoffs SET state='confirmed' WHERE id=? AND epoch=? AND target=? AND state='restoring' AND claim_digest=?",
          move.id,seat.epoch,id,ack.digest).changes) throw new Error('接替确认已过期')
        changeAuthority(db,seat,'active',id)
        db.run('UPDATE runs SET plan_json=? WHERE run_id=?',JSON.stringify(plan),d.run_id)
        db.event(d.run_id,'handoff.confirmed',{taskId:task.id,handoffId:move.id,epoch:move.epoch},id)
        return {confirmed:true,epoch:move.epoch}
      })
    }
  }
}
