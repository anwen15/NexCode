import { ACP_AGENT } from './acp.js'
import { authority, changeAuthority, releaseAuthority, requireAuthority } from './authority.js'
import type { TaskSpec, RunRow, DispatchRow, DispatchPhase, Baseline, RunPlan, DynamicPlan, HandoffPolicy, Control, TaskRow, RepoRow, AccountRow } from './domain.js'
import type { Store } from './store.js'
import { failure, isDynamic, taskOf } from './domain.js'
import { randomUUID } from 'node:crypto'
import { intent, startEffect, finishEffects } from './execution.js'
import { digest } from './store.js'
import { accountKey, defaultAccountKey } from './workflow.js'
import { checkBinding, pinAccount } from './accounts.js'
import { acceptArtifact, checkedInputs, currentReport, verifySource, pinInput, reference, reportInput, submitArtifact, type Artifact, type ArtifactRef } from './artifacts.js'
import { recordReview, pinPatches, publishPatch, verifyReview } from './worktrees.js'
import { allocationInstruction, decide, developmentInstruction } from './coordinator.js'
import { ask, answer, questionOf, holdBatch, respond, closeInbox, verifyQuestion, resumeQuestion } from './inbox.js'
import { verifyRules, pendingRecovery } from './memory-store.js'
import { baselines, policy } from './projects.js'
import { createRoles, bindInstance, transition } from './cluster.js'
import { endBudget, reserve } from './ledger.js'
import { bindHandoff, waitingTask } from './handoff.js'
import { hasAccess, members } from './pool.js'

const terminal = new Set(['completed', 'partial', 'failed', 'cancelled'])
const done = new Set(['completed', 'failed', 'blocked', 'cancelled'])

export function getRun(db: Store, project: string, id: string) {
  const row = db.get<RunRow>('SELECT * FROM runs WHERE project_id=? AND run_id=?', project, id)
  if (!row) throw new Error('找不到项目内的运行')
  return row
}

export function createRun(db: Store, project: string, tasks: TaskSpec[], goal: string, requestId: string, hash: string, repositories: Baseline[], expected?: number, dynamic = false, review=false, handoff?: HandoffPolicy, changes?: import('./worktrees.js').ChangeSet) {
  const config = policy(db, project)
  if (expected != null && expected !== config.version) throw new Error('STALE_POLICY')
  const id = randomUUID()
  for (const task of tasks) {
    if (!config.allowCrossAccount && task.dependsOn.some(dep => task.automatic || !tasks.some(t=>t.id===dep && accountKey(t)===accountKey(task)))) {
      throw new Error('项目禁止跨账号交付')
    }
  }
  const plan:RunPlan = dynamic ? {
    tasks:[{...tasks[0],coordinator:true,round:0,prompt:tasks[0].prompt+allocationInstruction(tasks[1])}],
    dynamic:{worker:tasks[1],decisions:[],review,inbox:[]}
  } : {tasks}
  if (changes) {
    plan.tasks[0].files=changes.files
    plan.tasks[0].prompt=developmentInstruction(goal,changes.files)
  }
  if (handoff) plan.handoff=handoff
  db.run(`INSERT INTO runs(run_id,project_id,plan_version,plan_json,state,goal,policy_json,created_at)
    VALUES(?,?,1,?,'running',?,?,?)`, id, project, JSON.stringify(plan), goal, JSON.stringify(config), Date.now())
  for (const key of new Set(tasks.filter(t=>!t.automatic).map(accountKey))) pinAccount(db,key,{runId:id})
  if (handoff?.demo) for (const key of [defaultAccountKey('standby-worker'),defaultAccountKey('standby-lead')]) {
    if (!tasks.some(t=>accountKey(t)===key)) pinAccount(db,key,{runId:id})
  }
  for (const grant of new Set([...tasks.flatMap(t=>t.grants ?? []),...handoff?.grants??[]])) {
    const member=db.get<AccountRow>(`SELECT a.account_key,a.account_id,a.version FROM pool_members p JOIN managed_accounts a
      ON p.account_id=a.account_id AND p.version=a.version WHERE p.project_id=? AND p.grant_id=?`,project,grant)
    if (!member) throw new Error('账号池授权已变化，请重新提交')
    db.run('INSERT INTO run_accounts VALUES(?,?,?,?) ON CONFLICT(run_id,account_key) DO NOTHING',
      id,member.account_key,member.account_id,member.version)
  }
  for (const repo of repositories) {
    db.run('INSERT INTO run_repositories VALUES(?,?,?,?,?,?,?)', id, project, repo.repo_id, repo.binding_version,
      repo.ref, repo.checkout_path, repo.dirty)
  }
  if (changes) db.run('INSERT INTO changes VALUES(?,?)',id,JSON.stringify(changes))
  insertTasks(db,id,plan.tasks,1)
  db.run('INSERT INTO run_submissions VALUES(?,?,?,1,?,?)', 'local', project, requestId, hash, id)
  db.event(id, 'run.started', { taskCount: plan.tasks.length, policyVersion: config.version })
  return { id, runId: id, requestId, decision: 'accepted' }
}

function insertTasks(db: Store,id: string,tasks: TaskSpec[],version: number) {
  for (const task of tasks) db.run('INSERT INTO tasks(run_id,task_id,status) VALUES(?,?,?)',
    id, task.id, task.dependsOn.length ? 'pending' : 'ready')
  for (const task of tasks) {
    for (const dep of task.dependsOn) db.run('INSERT INTO deps VALUES(?,?,?)', id, task.id, dep)
  }
  createRoles(db,id,tasks,version)
}

function createFollowup(db: Store, runId: string) {
  const run = db.get<RunRow>("SELECT * FROM runs WHERE state='completed' AND run_id=?", runId)
  if (!run) return
  const ends = db.all<DispatchRow & {version:number}>(`SELECT d.*,r.version FROM dispatches d
    JOIN reports r ON r.dispatch_id=d.dispatch_id WHERE d.run_id=? AND d.phase='reported'
    AND NOT EXISTS(SELECT 1 FROM deps WHERE run_id=d.run_id AND needs_id=d.task_id)`, runId)
  if (ends.length !== 1 || ends[0].agent===ACP_AGENT) return
  const final = ends[0]
  db.run(`INSERT OR IGNORE INTO sessions(session_id,project_id,kind,agent,account,state,source_run_id,source_dispatch,source_version)
    VALUES(?,?,'direct',?,?,'idle',?,?,?)`, randomUUID(), run.project_id, final.agent, final.account, runId, final.dispatch_id, final.version)
}

export function advance(db: Store, id: string, changedTask?:string) {
  const run = db.get<RunRow>('SELECT state FROM runs WHERE run_id=?', id)
  if (!run) throw new Error('找不到运行')
  if (terminal.has(run.state)) return
  const tasks = db.all<TaskRow>('SELECT * FROM tasks WHERE run_id=? ORDER BY rowid', id)
  const index = new Map(tasks.map(t => [t.task_id, t]))
  const pending=tasks.filter(t=>t.status==='pending')
  if (pending.length) {
    // Compute outstanding counts once. Only a newly terminal predecessor can unblock a successor.
    const edges=db.all<{task_id:string;needs_id:string}>(
      'SELECT task_id,needs_id FROM deps WHERE run_id=? ORDER BY task_id,needs_id',id)
    const accepted=new Set(db.all<{task_id:string}>('SELECT task_id FROM reports WHERE run_id=?',id).map(row=>row.task_id))
    const needs=Map.groupBy(edges,e=>e.task_id)
    const successors=new Map<string,TaskRow[]>()
    const outstanding=new Map<string,number>()
    const queue:TaskRow[]=[]
    for (const task of pending) {
      let count=0, affected=changedTask===undefined
      for (const {needs_id} of needs.get(task.task_id) ?? []) {
        if (needs_id===changedTask) affected=true
        const source=index.get(needs_id)
        if (!source) throw new Error('缺少依赖任务')
        if (done.has(source.status)) continue
        count++
        const next=successors.get(needs_id) ?? []
        next.push(task)
        successors.set(needs_id,next)
      }
      if (affected && !count) queue.push(task)
      outstanding.set(task.task_id,count)
    }
    for (const t of queue) {
      const blockedBy=(needs.get(t.task_id) ?? []).map(e=>e.needs_id)
        .filter(taskId=>index.get(taskId)!.status!=='completed' || !accepted.has(taskId))
      t.status=blockedBy.length?'blocked':'ready'
      db.run('UPDATE tasks SET status=?,version=version+1 WHERE run_id=? AND task_id=?',t.status,id,t.task_id)
      db.event(id,'task.'+t.status,{taskId:t.task_id,blockedBy})
      if (t.status==='blocked') for (const child of successors.get(t.task_id) ?? []) {
        const remaining=outstanding.get(child.task_id)!-1
        outstanding.set(child.task_id,remaining)
        if (!remaining) queue.push(child)
      }
    }
  }
  let state = run.state
  if (tasks.every(t => done.has(t.status))) {
    const count = tasks.filter(t => t.status === 'completed').length
    state = state === 'cancelling' ? 'cancelled' : count === tasks.length ? 'completed' : count ? 'partial' : 'failed'
  } else if (state === 'pausing' && !db.get(`SELECT 1 FROM dispatches WHERE run_id=? AND released_at IS NULL
    AND phase IN ('starting','running')`, id)) state = 'paused'
  if (state!=='running' || tasks.some(t=>t.status==='blocked')) db.run('DELETE FROM lead_holds WHERE run_id=?',id)
  if (state !== run.state) {
    db.run('UPDATE runs SET state=? WHERE run_id=?', state, id)
    if (state === 'completed') createFollowup(db, id)
    db.event(id, terminal.has(state) ? 'run.finished' : 'run.paused', { state })
  }
}

function release(db: Store, d: DispatchRow, phase: DispatchPhase, reason: string) {
  releaseAuthority(db,d.dispatch_id)
  finishEffects(db,d.dispatch_id,reason)
  endBudget(db,d.dispatch_id,reason==='not-started' || reason==='revoked-before-turn')
  const endedAt = new Date().toISOString()
  transition(db, d.dispatch_id, 'stopped', reason, endedAt)
  const updated = db.run('UPDATE dispatches SET released_at=?,phase=? WHERE dispatch_id=? AND released_at IS NULL',
    endedAt, phase, d.dispatch_id)
  if (!updated.changes || !db.run("DELETE FROM claims WHERE holder=? AND kind='dispatch'", d.dispatch_id).changes) {
    throw new Error('STALE_DISPATCH')
  }
}

// A quota denial arrived during preflight. No prompt or tool request was sent.
export function deferForQuota(db: Store,id: string,revokedBeforeTurn=false) {
  const d = db.get<DispatchRow>("SELECT * FROM dispatches WHERE dispatch_id=? AND phase=? AND released_at IS NULL",
    id,revokedBeforeTurn?'running':'claimed')
  if (!d) return
  const cancelled=db.get<RunRow>('SELECT state FROM runs WHERE run_id=?',d.run_id)!.state==='cancelling'
  release(db,d,cancelled?'cancelled':'deferred',revokedBeforeTurn?'revoked-before-turn':'quota-before-start')
  const incoming=db.get<{id:string;role:string;epoch:number}>("SELECT * FROM handoffs WHERE target=? AND state='restoring'",id)
  if (incoming && !cancelled) {
    const a=authority(db,d.run_id,incoming.role)
    changeAuthority(db,a,'waiting',null,a.epoch+1)
    if (!db.run(`UPDATE handoffs SET state='waiting',target=NULL,epoch=epoch+1,claim_digest=NULL,sequence=NULL,
      correction_sequence=NULL,authority_revision=NULL WHERE id=? AND epoch=? AND target=? AND state='restoring'`,
      incoming.id,incoming.epoch,id).changes) throw new Error('替补尝试已失效')
  }
  db.run("UPDATE tasks SET status=?,version=version+1 WHERE run_id=? AND task_id=?",cancelled?'cancelled':'ready',d.run_id,d.task_id)
  db.event(d.run_id,cancelled?'task.cancelled':'task.waitingForQuota',{taskId:d.task_id},id)
  advance(db,d.run_id)
}

export type QueueWait = {since:number; blockedAt?:number; reason?:'occupied'|'quota'|'pool'|'lead'}

export function claim(db: Store, run: RunRow, task: TaskSpec, reservations: import('./ledger.js').Reservation[]=[],wait?:QueueWait) {
  if (!db.get(`SELECT 1 FROM tasks t JOIN runs r USING(run_id) WHERE run_id=? AND t.task_id=?
    AND r.state='running' AND t.status='ready' AND r.plan_version=?`, run.run_id, task.id, run.plan_version)) {
    throw new Error('STALE_TARGET')
  }
  const id = randomUUID()
  const sources=task.dependsOn.map(edge=>currentReport(db,run.run_id,edge))
  for (const a of sources) verifySource(db,run,task,a)
  db.run('DELETE FROM lead_holds WHERE run_id=? AND task_id=?',run.run_id,task.id)
  db.run("INSERT INTO claims VALUES(?,?,'dispatch',?,0)", accountKey(task), id, Date.now())
  db.run("UPDATE tasks SET status='running',version=version+1 WHERE run_id=? AND task_id=?", run.run_id, task.id)
  db.run(`INSERT INTO dispatches(dispatch_id,run_id,task_id,agent,account,phase,inputs_json,owner_id,task_version)
    SELECT ?,run_id,task_id,?,?,'claimed',?,?,version FROM tasks WHERE run_id=? AND task_id=?`,
    id,task.agent,task.account,JSON.stringify(sources.map(reportInput)),db.ownerId,run.run_id,task.id)
  reserve(db,id,reservations)
  for (const source of sources) pinInput(db,run.run_id,task.id,id,source)
  if (task.candidateReview) pinPatches(db,run,task,id,sources)
  const binding = bindInstance(db,run.run_id,task.id,id)
  intent(db,id,1,'start')
  bindHandoff(db,run,task,id)
  const now=Date.now()
  const timing=wait && {
    queueMs:Math.max(0,(wait.blockedAt ?? now)-wait.since),
    eligibilityMs:wait.blockedAt===undefined ? 0 : Math.max(0,now-wait.blockedAt),
    lastSkip:wait.reason
  }
  db.event(run.run_id, 'dispatch.created', { ...binding, taskId: task.id, account: task.account, agent: task.agent, timing }, id)
  return id
}

export function prepare(db: Store, id: string) {
  const d = db.get<DispatchRow & RunRow>(`SELECT d.*,r.project_id,r.policy_json,r.state,r.plan_json,r.plan_version FROM dispatches d
    JOIN runs r USING(run_id) WHERE dispatch_id=? AND d.released_at IS NULL AND phase='claimed'`, id)
  if (!d || d.state !== 'running') return
  requireAuthority(db,id,true)
  if (!db.get("SELECT 1 FROM tasks WHERE run_id=? AND task_id=? AND status='running' AND version=?",d.run_id,d.task_id,d.task_version))
    throw new Error('任务版本已变化，停止启动')
  const config = policy(db, d.project_id)
  const pinned = JSON.parse(d.policy_json)
  const plan: RunPlan = JSON.parse(d.plan_json)
  if (plan.dynamic && pinned?.version !== config.version) throw new Error('项目策略已变化，请核对后重新发起协作')
  const task = taskOf(plan,d.task_id)
  if (task.replyTo || task.resumed) {
    const item=plan.dynamic?.inbox.find(m=>task.replyTo ? m.id===task.replyTo : m.taskId===task.id)
    if (!item || (task.replyTo && item.replyId!==task.id) ||
        (task.resumed && item.state!=='answered')) throw new Error('答疑任务已变化或超时')
    if (task.replyTo) verifyQuestion(db,d,item)
    if (item.answerDispatch) verifyRules(db,d.project_id,item.answerDispatch)
    verifyRules(db,d.project_id,item.dispatchId)
    if (task.resumed) resumeQuestion(db,d.project_id,d,task,item)
  }
  if (!task.automatic && task.account!==d.account) throw new Error('任务账号与派发不一致')
  const inputs = new Map<string,string>()
  for (const a of checkedInputs(db,d,task)) {
    verifySource(db,d,{...task,account:d.account},a)
    inputs.set(a.task_id,Buffer.from(a.content).toString('utf8'))
  }
  if (!pinned || pinned.root !== config.root ||
      inputs.size !== task.dependsOn.length || task.dependsOn.some(key => !inputs.has(key))) throw new Error('无法核实运行来源')
  if (plan.dynamic && task.prompt.length + JSON.stringify(Object.fromEntries(inputs)).length > 64000) {
    throw new Error('协作资料超过 64000 字符，已停止派发。请缩小范围后重新提交。')
  }
  if (d.owner_id!==db.ownerId) throw new Error('STALE_DISPATCH')
  const sid=randomUUID()
  startEffect(db,id,1,sid)
  db.run("UPDATE dispatches SET phase='starting',owner_id=?,started_at=? WHERE dispatch_id=?", db.ownerId, Date.now(), id)
  db.run(`INSERT INTO sessions(session_id,project_id,kind,run_id,dispatch_id,agent,account,state,created_at)
    VALUES(?,?,'worker',?,?,?,?,'starting',?)`, sid,d.project_id,d.run_id,id,d.agent,d.account,Date.now())
  transition(db,id,'starting')
  db.event(d.run_id, 'dispatch.starting', { ownerId: db.ownerId }, id)
  return { task:{...task,account:d.account}, inputs: Object.fromEntries(inputs), cwd: config.root, sid }
}

// Called inside settle's transaction. A decision and all its dispatchable work commit together.
function applyDecision(db: Store,run: RunRow,plan: DynamicPlan,d: DispatchRow,output: string) {
  requireAuthority(db,d.dispatch_id)
  const current = plan.tasks.at(-1)
  let result
  try {
    if (!current || current.round==null || current.id!==d.task_id || current.round+1!==run.plan_version || current.account!==d.account ||
        !['running','pausing'].includes(run.state)) throw new Error('决策已过期')
    if (policy(db,run.project_id).version!==JSON.parse(run.policy_json).version) throw new Error('项目策略已变化')
    checkBinding(db,accountKey(current),{runId:run.run_id})
    if (!hasAccess(db,d.dispatch_id)) throw new Error('当前总 Agent 的原授权已失效')
    result = decide(plan,run.goal,output)
    if (result.action==='add') {
      const worker=plan.dynamic.worker
      if (!worker.automatic) checkBinding(db,accountKey(worker),{runId:run.run_id})
      else if (!members(db,run.project_id).some(m=>worker.grants?.includes(m.grant_id)))
        throw new Error('Worker 账号池原授权已失效，请重新提交')
    }
  } catch (cause) {
    const e = failure(cause)
    if (e.code?.startsWith('ERR_SQLITE')) throw e
    db.event(run.run_id,'coordinator.rejected',{taskId:d.task_id,reason:e.message},d.dispatch_id)
    return {error:'总 Agent 决策未通过校验：'+e.message}
  }
  const {action,additions,evidence,report} = result
  if (result.memory) plan.dynamic.candidate=result.memory
  const version = run.plan_version + (additions.length ? 1 : 0)
  const decision = {taskId:d.task_id,action,planVersion:run.plan_version,evidence,
    added:additions.filter(t=>!t.coordinator).map(t=>t.id)}
  plan.dynamic.decisions.push({...decision,dispatchId:d.dispatch_id,digest:digest(output)})
  plan.tasks.push(...additions)
  db.run('UPDATE runs SET plan_json=?,plan_version=? WHERE run_id=?',JSON.stringify(plan),version,run.run_id)
  if (additions.length) insertTasks(db,run.run_id,additions,version)
  if (additions.length && (result.approval || (plan.dynamic.review && current.round>0)))
    holdBatch(db,run,plan,d,decision,result.approval ?? report)
  db.event(run.run_id,action==='finish'?'coordinator.finished':current.round?'coordinator.extended':'coordinator.planned',
    decision,d.dispatch_id)
  return {report}
}

function deliveryDigest(output:string,submission:number,test?:ArtifactRef) {
  return digest(JSON.stringify([digest(output),submission,test ? [
    test.projectId,test.runId,test.taskId,test.dispatchId,test.kind,test.artifactId,
    test.version,test.digest,test.sizeBytes,test.contentRef
  ] : null]))
}

export function settle(db: Store, id: string, output?: string|null, error?: string|null, execution?:'ended'|'not-sent',delivery?:{submission:number;testResult?:ArtifactRef}) {
  return db.write(() => {
    const d = db.get<DispatchRow>('SELECT * FROM dispatches WHERE dispatch_id=?', id)
    const {submission=1,testResult}=delivery??{}
    let receipt:{dispatchId:string;reportVersion:number}|undefined
    if (!d) throw new Error('STALE_DISPATCH')
    const run = db.get<RunRow>('SELECT * FROM runs WHERE run_id=?', d.run_id)
    if (!run) throw new Error('缺少运行记录')
    const plan: RunPlan = JSON.parse(run.plan_json)
    const task=taskOf(plan,d.task_id)
    if (['question','answered'].includes(d.phase) && !error && typeof output==='string') {
      const item=plan.dynamic?.inbox?.find(m=>m.dispatchId===id || m.replies?.[id])
      if (item && (item.dispatchId===id ? item.digest : item.replies?.[id])===digest(output))
        return {dispatchId:id,status:d.phase,itemId:item.id}
    }
    if (d.phase === 'reported' && !error && typeof output === 'string') {
      const saved=db.get<{digest:string;decision:string}>(
        "SELECT digest,decision FROM receipts WHERE project_id=? AND scope='delivery' AND request_id=?",run.project_id,id)
      if (saved) {
        const value=JSON.parse(saved.decision)
        if (saved.digest!==deliveryDigest(output,submission,testResult) || value?.dispatchId!==id ||
            !Number.isSafeInteger(value.reportVersion) || value.reportVersion<1) throw new Error('STALE_DISPATCH: ARTIFACT_CONFLICT')
        return {dispatchId:id,reportVersion:value.reportVersion as number}
      }
      // Pre-receipt deliveries can only contain local evidence. Later reviews have their own mapping.
      const original=db.get<Artifact>(`SELECT a.* FROM artifacts a JOIN acceptance c USING(artifact_id,version)
        WHERE a.dispatch_id=? AND a.slot='report' AND a.submission=?`,id,submission)
      const decision=plan.dynamic?.decisions.find(item=>item.dispatchId===id)
      const test=db.get<Artifact>(`SELECT a.* FROM artifacts a JOIN acceptance c USING(artifact_id,version)
        WHERE a.dispatch_id=? AND a.slot='test-result' AND NOT EXISTS (
          SELECT 1 FROM delegation_artifacts e WHERE e.local_id=a.artifact_id AND e.version=a.version)`,id)
      if (original && (decision?.digest??original.submission_digest)===digest(output) &&
          deliveryDigest(output,submission,testResult)===deliveryDigest(output,submission,test && reference(test)))
        return {dispatchId:id,reportVersion:original.version}
      throw new Error('STALE_DISPATCH: ARTIFACT_CONFLICT')
    }
    if (d.owner_id !== db.ownerId) throw new Error('STALE_DISPATCH')
    if (d.released_at || !['claimed', 'starting', 'running'].includes(d.phase)) throw new Error('STALE_DISPATCH')
    // A native send requires both foreground termination and process closure.
    // Local adapters without a native turn are supervised by the Host invocation.
    if (d.phase==='running' && db.get(`SELECT 1 FROM effects e WHERE e.target_id=? AND e.kind='start'
        AND (e.state IN ('sent','uncertain') OR (e.state<>'stopped' AND EXISTS (
          SELECT 1 FROM execution_events x WHERE x.target_id=e.target_id AND x.generation=e.generation AND x.kind='sending')
          AND (e.state<>'closed' OR NOT EXISTS (SELECT 1 FROM execution_events x WHERE x.target_id=e.target_id
            AND x.generation=e.generation AND x.kind='foreground-ended'))))`,id))
      throw new Error('缺少执行停止证据')
    const cancel = run.state === 'cancelling'
    type Move={id:string;role:string;source:string|null;target:string|null;state:string;plan_version:number;epoch:number}
    // A successor can simultaneously be the confirmed target of one move and the source of the next.
    const outgoing=plan.handoff && db.get<Move>("SELECT * FROM handoffs WHERE source=? AND state='draining'",id)
    const move=outgoing ?? (plan.handoff && db.get<Move>("SELECT * FROM handoffs WHERE target=?",id))
    if (!cancel && move?.source===id && move.state==='draining') {
      if (!execution) throw new Error('STALE_DISPATCH')
      let eligible=false
      try {
        verifyRules(db,run.project_id,id)
        checkBinding(db,accountKey(d),{runId:d.run_id})
        const a=authority(db,d.run_id,move.role)
        eligible=a.holder_dispatch===id && a.phase==='draining' && a.epoch===move.epoch && a.owner_id===db.ownerId &&
          run.state==='running' && run.plan_version===move.plan_version && hasAccess(db,id) &&
          policy(db,run.project_id).version===JSON.parse(run.policy_json).version
      } catch (cause) {
        const e = failure(cause)
        if (e.code?.startsWith('ERR_SQLITE')) throw e
      }
      if (eligible) {
        release(db,d,'replaced',execution==='not-sent'?'not-started':'handoff-stopped')
        db.run("UPDATE tasks SET status='ready',version=version+1 WHERE run_id=? AND task_id=?",d.run_id,d.task_id)
        waitingTask(db,run,plan,task,move)
        // The normal scheduler recomputes summary protection, grants and budgets after release.
        return {dispatchId:id,status:'replaced'}
      }
      error='接替时控制状态或授权已变化，原决定已作废'
    }
    if (!cancel && move?.target===id && (move.state!=='confirmed' || !hasAccess(db,id) ||
        (task.coordinator && plan.handoff?.epoch!==move.epoch)))
      error=error||'替补尚未确认交接或授权已变化，拒绝交付'
    const session=db.get<{session_id:string}>('SELECT session_id FROM sessions WHERE dispatch_id=?',id)
    if (!error && session && pendingRecovery(db,session.session_id)) error='上下文恢复未确认，拒绝交付'
    if (!error && !cancel) {
      try {
        requireAuthority(db,id)
        if (execution==='not-sent' || d.phase!=='running' || !db.get(`SELECT 1 FROM tasks
          WHERE run_id=? AND task_id=? AND version=? AND status='running'`,d.run_id,d.task_id,d.task_version))
          throw new Error('任务版本已变化，拒绝交付')
        verifyRules(db,run.project_id,id)
        checkBinding(db,accountKey(d),{runId:d.run_id})
        if (!hasAccess(db,id)) throw new Error('账号池授权已撤销，拒绝交付')
        for (const a of checkedInputs(db,d,task)) verifySource(db,run,{...task,account:d.account},a)
        if (task.candidateReview) verifyReview(db,run,id)
        if (typeof output!=='string' || !output.trim() || !output.isWellFormed() || Buffer.byteLength(output)>4*1024*1024)
          throw new Error('报告不合法')
      } catch (cause) {
        const e=failure(cause)
        if (e.code?.startsWith('ERR_SQLITE')) throw e
        error=e.message
      }
    }
    const releaseReason=d.phase==='running' && execution!=='not-sent'?'execution-ended':'not-started'
    const report = output ?? ''
    if (!cancel && isDynamic(plan) && task.replyTo) {
      answer(db,run,plan,task,d,report,error)
      release(db,d,'answered',releaseReason)
      db.run("UPDATE tasks SET status='completed',version=version+1 WHERE run_id=? AND task_id=?",d.run_id,d.task_id)
      advance(db,d.run_id)
      return {dispatchId:id,status:'answered',itemId:task.replyTo}
    }
    if (!cancel && !error && isDynamic(plan) && !task.coordinator && !task.writer && !task.candidateReview) {
      let question
      try {
        const q=questionOf(report)
        if (q) question=ask(db,run,plan,d,q,report,insertTasks)
      } catch (cause) {
        const e = failure(cause)
        if (e.code?.startsWith('ERR_SQLITE')) throw e
        error=e.message
      }
      if (question) {
        release(db,d,'question','execution-ended')
        db.run("UPDATE tasks SET status='waiting',version=version+1 WHERE run_id=? AND task_id=?",d.run_id,d.task_id)
        advance(db,d.run_id)
        return {dispatchId:id,status:'question',itemId:question.id}
      }
    }
    if (!cancel && !error && isDynamic(plan) && task.coordinator) {
      const result = applyDecision(db,run,plan,d,report)
      output = result.report
      error = result.error
    }
    const status = cancel ? 'cancelled' : error ? 'failed' : 'completed'
    if (move && (cancel || error) && ['draining','restoring'].includes(move.state))
      db.run('UPDATE handoffs SET state=? WHERE id=? AND epoch=? AND state=?',cancel?'cancelled':'failed',move.id,move.epoch,move.state)
    if (status === 'completed') {
      if (d.phase !== 'running' || typeof output !== 'string' || !output.trim()) throw new Error('报告不合法')
      const a=submitArtifact(db,run.project_id,id,'report',output,submission,digest(report))
      acceptArtifact(db,reference(a))
      if (testResult) {
        if (testResult.kind!=='test-result' || testResult.dispatchId!==id || testResult.projectId!==run.project_id)
          throw new Error('测试结果来源不匹配')
        acceptArtifact(db,testResult)
      }
      receipt={dispatchId:id,reportVersion:a.version}
      db.run("INSERT INTO receipts(project_id,scope,request_id,digest,decision) VALUES(?,'delivery',?,?,?)",
        run.project_id,id,deliveryDigest(report,submission,testResult),JSON.stringify(receipt))
      if (task.writer) publishPatch(db,run,id)
      if (task.candidateReview) recordReview(db,run,id,a)
    }
    release(db, d, status === 'completed' ? 'reported' : status,releaseReason)
    db.run('UPDATE tasks SET status=?,error=?,version=version+1 WHERE run_id=? AND task_id=?',
      status, error || null, d.run_id, d.task_id)
    db.event(d.run_id, 'task.' + status, { taskId: d.task_id }, id)
    // A coordinator can add nodes whose dependencies completed in earlier batches.
    advance(db,d.run_id,task.coordinator ? undefined : d.task_id)
    return receipt ?? { dispatchId:id, status }
  })
}

export function resolveDispatch(db:Store,run:RunRow,dispatchId:string,taskId:string) {
  const id=run.run_id, cancelled=run.state==='cancelling'
  const d=db.get<DispatchRow>("SELECT * FROM dispatches WHERE run_id=? AND dispatch_id=? AND phase='uncertain' AND released_at IS NULL",id,dispatchId)
  if (!d || d.task_id!==taskId || terminal.has(run.state)) throw new Error('需要待核对派发和已确认停止的证据')
  const pending=db.get<{id:string;epoch:number}>(`SELECT h.id,h.epoch FROM handoffs h JOIN role_authority a
    ON a.run_id=h.run_id AND a.role_id=h.role AND a.epoch=h.epoch
    WHERE a.holder_dispatch=? AND h.state='uncertain'`,dispatchId)
  if (pending) db.run("UPDATE handoffs SET state=? WHERE id=? AND epoch=? AND state='uncertain'",
    cancelled?'cancelled':'failed',pending.id,pending.epoch)
  release(db,d,'failed','operator-confirmed')
  db.run('UPDATE tasks SET status=?,version=version+1 WHERE run_id=? AND task_id=?',
    cancelled?'cancelled':'failed',id,taskId)
}

export function control(db: Store, project: string, command: Control, supplied?:Baseline[]) {
  const { action, runId: id, requestId, expectedState, expectedControlSequence, planVersion, dispatchId, evidence } = command
  const { taskId, expectedStatus } = command
  const payload:unknown[] = [action, id, expectedState, expectedControlSequence, planVersion, dispatchId, evidence, taskId, expectedStatus]
  if (action==='inbox.respond') payload.push(command.itemId,command.revision,command.choice,command.text,command.instance)
  return db.receipt(project, 'control', requestId, payload, (_, repos) => {
    const run = getRun(db, project, id)
    if (run.state !== expectedState || run.control_sequence !== expectedControlSequence || run.plan_version !== planVersion) {
      throw new Error('STALE_CONTROL')
    }
    if (terminal.has(run.state)) throw new Error('运行已结束')
    let next = run.state
    if (action==='inbox.respond') {
      if (command.instance!==db.ownerId) throw new Error('主机已变化，请刷新协作')
      respond(db,run,JSON.parse(run.plan_json),command,insertTasks)
    } else if (action === 'pause' && next === 'running') next = 'pausing'
    else if (action === 'resume' && next === 'paused') {
      const config = policy(db, project)
      if (!run.policy_json || JSON.parse(run.policy_json).version !== config.version) throw new Error('策略已变化，不能直接继续')
      const saved = db.all<RepoRow>('SELECT * FROM run_repositories WHERE run_id=? ORDER BY repo_id', id)
      if (!repos || !saved.length || saved.length !== repos.length || saved.some((s,i) =>
        s.binding_version !== repos[i].binding_version || s.checkout_path !== repos[i].checkout_path ||
        s.base_ref !== repos[i].ref || s.dirty !== repos[i].dirty)) throw new Error('仓库基线已变化')
      if (!db.get(`SELECT 1 FROM tasks t LEFT JOIN dispatches d ON t.run_id=d.run_id AND t.task_id=d.task_id
        AND d.released_at IS NULL WHERE t.run_id=? AND (t.status IN ('ready','waiting','approval') OR d.phase='claimed')`, id)) {
        throw new Error('没有可安全继续的工作')
      }
      next = 'running'
    } else if (action === 'retry' && ['running','paused'].includes(next)) {
      if (!taskId) throw new Error('STALE_TARGET')
      if (db.get('SELECT 1 FROM handoffs WHERE run_id=? AND task_id=?',id,taskId)) throw new Error('接替任务不可直接重试，请核对后重新发起')
      if (!dispatchId) throw new Error('STALE_TARGET')
      const d = db.get<DispatchRow>('SELECT * FROM dispatches WHERE run_id=? AND task_id=? ORDER BY rowid DESC LIMIT 1', id, taskId)
      if (!d || d.dispatch_id !== dispatchId || d.phase !== 'failed' || !d.released_at ||
          expectedStatus !== 'failed' || !evidence?.trim()) throw new Error('STALE_TARGET')
      if (!db.run("UPDATE tasks SET status='ready',error=NULL,version=version+1 WHERE run_id=? AND task_id=? AND status='failed'",
        id,taskId).changes) throw new Error('STALE_TARGET')
      db.run(`WITH RECURSIVE children(id) AS (
        SELECT task_id FROM deps WHERE run_id=? AND needs_id=?
        UNION SELECT d.task_id FROM deps d JOIN children c ON d.needs_id=c.id WHERE d.run_id=?
      ) UPDATE tasks SET status='pending',version=version+1
        WHERE run_id=? AND status='blocked' AND task_id IN (SELECT id FROM children)`, id, taskId, id, id)
    } else if (action === 'cancel' && next !== 'cancelling') {
      if (dispatchId || taskId) throw new Error('取消整次运行不能携带单任务目标')
      next = 'cancelling'
      db.run("UPDATE delegations SET cancelled=1,state='cancel-pending',revision=revision+1 WHERE run_id=? AND terminal IS NULL AND cancelled=0",id)
      db.run("UPDATE handoffs SET state='cancelled' WHERE run_id=? AND state IN ('draining','waiting','restoring')",id)
      db.run("UPDATE role_authority SET phase='cancelled',revision=revision+1 WHERE run_id=? AND phase!='uncertain'",id)
      closeInbox(db,run)
      for (const d of db.all<DispatchRow>("SELECT * FROM dispatches WHERE run_id=? AND phase='claimed' AND released_at IS NULL", id)) {
        release(db, d, 'cancelled', 'cancelled-before-start')
      }
      for (const d of db.all<{dispatch_id:string;generation:number;session_id:string}>(`SELECT d.dispatch_id,s.generation,s.session_id
        FROM dispatches d JOIN agent_instances i USING(dispatch_id,run_id) JOIN sessions s USING(dispatch_id,run_id)
        WHERE d.run_id=? AND d.phase='running' AND d.released_at IS NULL AND i.state='active'`,id)) {
        intent(db,d.dispatch_id,d.generation,'cancel',requestId,d.session_id)
        transition(db,d.dispatch_id,'draining')
      }
      db.run(`UPDATE tasks SET status='cancelled',version=version+1 WHERE run_id=? AND status IN ('pending','ready','running','waiting','approval')
        AND NOT EXISTS(SELECT 1 FROM dispatches d WHERE d.run_id=tasks.run_id AND d.task_id=tasks.task_id AND d.released_at IS NULL)`, id)
    } else if (action === 'resolve') {
      if (!dispatchId || !taskId || expectedStatus!=='uncertain' || !evidence?.trim())
        throw new Error('需要待核对派发和已确认停止的证据')
      resolveDispatch(db,run,dispatchId,taskId)
    } else throw new Error('不允许的状态转换')
    const seq = db.event(id, 'control.' + action, { requestId, dispatchId, evidence })
    db.run('UPDATE runs SET state=?,control_sequence=? WHERE run_id=?', next, seq, id)
    advance(db, id)
    return { id, action, ...(dispatchId && {dispatchId}), ...(evidence && {evidence}),
      sequence: seq, state: getRun(db, project, id).state }
  }, () => action === 'resume' ? supplied??baselines(db, project) : null)
}
