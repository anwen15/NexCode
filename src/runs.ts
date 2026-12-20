import type { TaskSpec, RunRow, DispatchRow, DispatchPhase, Baseline, RunPlan, DynamicPlan, HandoffPolicy, Control, ReportInput, TaskRow, RepoRow, AccountRow } from './domain.js'
import type { Store } from './store.js'
import { reportInputs, failure, isDynamic, taskOf } from './domain.js'
import { randomUUID } from 'node:crypto'
import { digest } from './store.js'
import { accountKey } from './workflow.js'
import { checkBinding, pinAccount } from './accounts.js'
import { recordReview } from './worktrees.js'
import { allocationInstruction, decide, developmentInstruction } from './coordinator.js'
import { ask, answer, questionOf, holdBatch, respond, closeInbox, verifyQuestion } from './inbox.js'
import { verifyRules, pendingRecovery } from './memory-store.js'
import { baselines, policy } from './projects.js'
import { createRoles, bindInstance, transition } from './cluster.js'
import { endBudget, reserve } from './ledger.js'
import { bindHandoff, waitingTask } from './handoff.js'
import { choose, hasAccess, recordDecision } from './pool.js'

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
    if (!config.allowCrossAccount && task.dependsOn.some(dep => task.automatic || tasks.find(t => t.id === dep)?.account !== task.account)) {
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
  if (handoff?.demo) for (const key of ['codex:standby-worker','codex:standby-lead']) {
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
  const ends = db.all<DispatchRow>(`SELECT d.* FROM dispatches d WHERE run_id=? AND phase='reported'
    AND NOT EXISTS(SELECT 1 FROM deps WHERE run_id=d.run_id AND needs_id=d.task_id)`, runId)
  if (ends.length !== 1) return
  const final = ends[0]
  db.run(`INSERT OR IGNORE INTO sessions(session_id,project_id,kind,agent,account,state,source_run_id,source_dispatch,source_version)
    VALUES(?,?,'direct',?,?,'idle',?,?,1)`, randomUUID(), run.project_id, final.agent, final.account, runId, final.dispatch_id)
}

export function advance(db: Store, id: string) {
  const run = db.get<RunRow>('SELECT state FROM runs WHERE run_id=?', id)
  if (!run) throw new Error('找不到运行')
  if (terminal.has(run.state)) return
  const tasks = db.all<TaskRow>('SELECT * FROM tasks WHERE run_id=?', id)
  const index = new Map(tasks.map(t => [t.task_id, t]))
  // Resolve newly blocked descendants as part of the transaction that settles their source.
  let changed
  do {
    changed = false
    for (const t of tasks.filter(t => t.status === 'pending')) {
      const deps = db.all<{needs_id:string}>('SELECT needs_id FROM deps WHERE run_id=? AND task_id=?', id, t.task_id)
        .map(d => index.get(d.needs_id)!)
      if (!deps.every(d => done.has(d.status))) continue
      const blockedBy = deps.filter(d => d.status !== 'completed').map(d => d.task_id)
      t.status = blockedBy.length ? 'blocked' : 'ready'
      db.run('UPDATE tasks SET status=?,version=version+1 WHERE run_id=? AND task_id=?', t.status, id, t.task_id)
      db.event(id, 'task.' + t.status, { taskId: t.task_id, blockedBy })
      changed = true
    }
  } while (changed)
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
  db.run("UPDATE handoffs SET state='waiting',target=NULL WHERE target=? AND state='restoring'",id)
  db.run("UPDATE tasks SET status=?,version=version+1 WHERE run_id=? AND task_id=?",cancelled?'cancelled':'ready',d.run_id,d.task_id)
  db.event(d.run_id,cancelled?'task.cancelled':'task.waitingForQuota',{taskId:d.task_id},id)
  advance(db,d.run_id)
}

export function claim(db: Store, run: RunRow, task: TaskSpec, reservations: import('./ledger.js').Reservation[]=[]) {
  if (!db.get(`SELECT 1 FROM tasks t JOIN runs r USING(run_id) WHERE run_id=? AND t.task_id=?
    AND r.state='running' AND t.status='ready' AND r.plan_version=?`, run.run_id, task.id, run.plan_version)) {
    throw new Error('STALE_TARGET')
  }
  const id = randomUUID()
  db.run('DELETE FROM lead_holds WHERE run_id=? AND task_id=?',run.run_id,task.id)
  const inputs: ReportInput[] = task.dependsOn.map(taskId => {
    const dep = db.get<{dispatch_id:string;version:number}>(`SELECT d.dispatch_id, r.version FROM dispatches d JOIN reports r USING(dispatch_id)
      WHERE d.run_id=? AND d.task_id=? AND d.phase='reported' AND r.version=1`, run.run_id, taskId)
    if (!dep) throw new Error('缺少上游报告')
    return { taskId, dispatchId: dep.dispatch_id, reportVersion: dep.version }
  })
  db.run("INSERT INTO claims VALUES(?,?,'dispatch',?,0)", accountKey(task), id, Date.now())
  db.run(`INSERT INTO dispatches(dispatch_id,run_id,task_id,agent,account,phase,inputs_json,owner_id)
    VALUES(?,?,?,?,?,'claimed',?,?)`, id, run.run_id, task.id, task.agent, task.account, JSON.stringify(inputs), db.ownerId)
  reserve(db,id,reservations)
  for (const input of inputs) db.run('INSERT INTO dispatch_inputs VALUES(?,?,?,?,?,?)',
    run.run_id, task.id, id, input.taskId, input.dispatchId, input.reportVersion)
  db.run("UPDATE tasks SET status='running',version=version+1 WHERE run_id=? AND task_id=?", run.run_id, task.id)
  const binding = bindInstance(db,run.run_id,task.id,id)
  bindHandoff(db,run,task,id)
  db.event(run.run_id, 'dispatch.created', { ...binding, taskId: task.id, account: task.account, agent: task.agent }, id)
  return id
}

export function prepare(db: Store, id: string) {
  const d = db.get<DispatchRow & RunRow>(`SELECT d.*,r.project_id,r.policy_json,r.state,r.plan_json,r.plan_version FROM dispatches d
    JOIN runs r USING(run_id) WHERE dispatch_id=? AND d.released_at IS NULL AND phase='claimed'`, id)
  if (!d || d.state !== 'running') return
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
  }
  if (!task.automatic && task.account!==d.account) throw new Error('任务账号与派发不一致')
  const inputs = new Map<string,string>()
  const expected = reportInputs(d.inputs_json)
  for (const input of db.all<{needs_id:string;source_dispatch_id:string;report_version:number;account:string;payload_digest:string;output:string}>(`SELECT i.needs_id,i.source_dispatch_id,i.report_version,d.account,r.output,r.payload_digest FROM dispatch_inputs i
    JOIN dispatches d ON i.source_dispatch_id=d.dispatch_id JOIN reports r ON r.dispatch_id=d.dispatch_id
    AND r.version=i.report_version WHERE i.dispatch_id=?`, id)) {
    if (input.account !== d.account && (!config.allowCrossAccount || !pinned?.allowCrossAccount)) throw new Error('跨账号授权已撤销')
    if (!expected.some(row => row.taskId === input.needs_id && row.dispatchId === input.source_dispatch_id &&
      row.reportVersion === input.report_version)) throw new Error('报告来源不一致')
    if (digest(input.output) !== input.payload_digest) throw new Error('报告摘要不一致')
    verifyRules(db,d.project_id,input.source_dispatch_id)
    inputs.set(input.needs_id, input.output)
  }
  if (!pinned || pinned.root !== config.root || inputs.size !== expected.length ||
      inputs.size !== task.dependsOn.length || task.dependsOn.some(key => !inputs.has(key))) throw new Error('无法核实运行来源')
  if (plan.dynamic && task.prompt.length + JSON.stringify(Object.fromEntries(inputs)).length > 64000) {
    throw new Error('协作资料超过 64000 字符，已停止派发。请缩小范围后重新提交。')
  }
  db.run("UPDATE dispatches SET phase='starting',owner_id=?,started_at=? WHERE dispatch_id=?", db.ownerId, Date.now(), id)
  db.run(`INSERT INTO sessions(session_id,project_id,kind,run_id,dispatch_id,agent,account,state,created_at)
    VALUES(?,?,'worker',?,?,?,?,'starting',?)`, randomUUID(),d.project_id,d.run_id,id,d.agent,d.account,Date.now())
  transition(db,id,'starting')
  db.event(d.run_id, 'dispatch.starting', { ownerId: db.ownerId }, id)
  return { task:{...task,account:d.account}, inputs: Object.fromEntries(inputs), cwd: config.root }
}

// Called inside settle's transaction. A decision and all its dispatchable work commit together.
function applyDecision(db: Store,run: RunRow,plan: DynamicPlan,d: DispatchRow,output: string) {
  const current = plan.tasks.at(-1)
  let result
  try {
    if (!current || current.round==null || current.id!==d.task_id || current.round+1!==run.plan_version || current.account!==d.account ||
        !['running','pausing'].includes(run.state)) throw new Error('决策已过期')
    if (policy(db,run.project_id).version!==JSON.parse(run.policy_json).version) throw new Error('项目策略已变化')
    checkBinding(db,accountKey(current),{runId:run.run_id})
    result = decide(plan,run.goal,output)
    if (result.action==='add' && !plan.dynamic.worker.automatic) {
      checkBinding(db,accountKey(plan.dynamic.worker),{runId:run.run_id})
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

export function settle(db: Store, id: string, output?: string|null, error?: string|null, executionEnded=false) {
  return db.write(() => {
    const d = db.get<DispatchRow>('SELECT * FROM dispatches WHERE dispatch_id=?', id)
    const receipt = { dispatchId:id, reportVersion:1 }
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
      const decision = plan.dynamic?.decisions.find(item=>item.dispatchId===id)
      if ((decision?.digest ?? db.get<{payload_digest:string}>('SELECT payload_digest FROM reports WHERE dispatch_id=?',id)?.payload_digest)
          === digest(output)) return receipt
    }
    if (d.owner_id !== db.ownerId) throw new Error('STALE_DISPATCH')
    if (d.released_at || !['claimed', 'starting', 'running'].includes(d.phase)) throw new Error('STALE_DISPATCH')
    const cancel = run.state === 'cancelling'
    const move=plan.handoff && db.get<{id:string;source:string;target:string;state:string;plan_version:number;epoch:number}>('SELECT * FROM handoffs WHERE source=? OR target=?',id,id)
    if (!cancel && move?.source===id && move.state==='draining') {
      if (!executionEnded) throw new Error('STALE_DISPATCH')
      let eligible=false
      try {
        verifyRules(db,run.project_id,id)
        checkBinding(db,accountKey(d),{runId:d.run_id})
        eligible=run.state==='running' && run.plan_version===move.plan_version && hasAccess(db,id) &&
          policy(db,run.project_id).version===JSON.parse(run.policy_json).version
      } catch (cause) {
        const e = failure(cause)
        if (e.code?.startsWith('ERR_SQLITE')) throw e
      }
      if (eligible) {
        release(db,d,'replaced','handoff-stopped')
        db.run("UPDATE tasks SET status='ready',version=version+1 WHERE run_id=? AND task_id=?",d.run_id,d.task_id)
        waitingTask(db,run,plan,task,move)
        if (!plan.handoff?.demo) {
          const decision=choose(db,run,task)
          const winner=decision.winner
          const target=winner && claim(db,run,{...task,account:winner.entry.account},winner.rows)
          recordDecision(db,run,task,decision,target)
        }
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
      try { verifyRules(db,run.project_id,id) }
      catch (cause) {
        const e = failure(cause)
        if (e.code!=='STALE_MEMORY') throw e
        error=e.message
      }
    }
    const report = output ?? ''
    if (!cancel && isDynamic(plan) && task.replyTo) {
      answer(db,run,plan,task,d,report,error)
      release(db,d,'answered',d.phase==='running'?'execution-ended':'not-started')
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
    if (move && (cancel || error)) db.run('UPDATE handoffs SET state=? WHERE id=?',cancel?'cancelled':'failed',move.id)
    if (status === 'completed') {
      if (d.phase !== 'running' || typeof output !== 'string' || !output.trim()) throw new Error('报告不合法')
      if (task.candidateReview) recordReview(db,d.run_id,id,output)
      db.run('INSERT INTO reports VALUES(?,1,?,?,?)', id, id, digest(output), output)
    }
    release(db, d, status === 'completed' ? 'reported' : status,
      d.phase === 'running' ? 'execution-ended' : 'not-started')
    db.run('UPDATE tasks SET status=?,error=?,version=version+1 WHERE run_id=? AND task_id=?',
      status, error || null, d.run_id, d.task_id)
    db.event(d.run_id, 'task.' + status, { taskId: d.task_id }, id)
    advance(db, d.run_id)
    return status === 'completed' ? receipt : { dispatchId:id, status }
  })
}

export function control(db: Store, project: string, command: Control) {
  const { action, runId: id, requestId, expectedState, expectedControlSequence, planVersion, dispatchId, evidence } = command
  const { taskId, expectedStatus } = command
  const intent:unknown[] = [action, id, expectedState, expectedControlSequence, planVersion, dispatchId, evidence, taskId, expectedStatus]
  if (action==='inbox.respond') intent.push(command.itemId,command.revision,command.choice,command.text,command.instance)
  return db.receipt(project, 'control', requestId, intent, (_, repos) => {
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
      db.run("UPDATE handoffs SET state='cancelled' WHERE run_id=? AND state IN ('draining','waiting','restoring')",id)
      closeInbox(db,run)
      for (const d of db.all<DispatchRow>("SELECT * FROM dispatches WHERE run_id=? AND phase='claimed' AND released_at IS NULL", id)) {
        release(db, d, 'cancelled', 'cancelled-before-start')
      }
      for (const d of db.all<DispatchRow>("SELECT dispatch_id FROM dispatches JOIN agent_instances USING(dispatch_id,run_id) WHERE run_id=? AND phase='running' AND released_at IS NULL AND state='active'",id)) {
        transition(db,d.dispatch_id,'draining')
      }
      db.run(`UPDATE tasks SET status='cancelled',version=version+1 WHERE run_id=? AND status IN ('pending','ready','running','waiting','approval')
        AND NOT EXISTS(SELECT 1 FROM dispatches d WHERE d.run_id=tasks.run_id AND d.task_id=tasks.task_id AND d.released_at IS NULL)`, id)
    } else if (action === 'resolve') {
      if (!dispatchId) throw new Error('需要待核对派发和已确认停止的证据')
      const d = db.get<DispatchRow>("SELECT * FROM dispatches WHERE run_id=? AND dispatch_id=? AND phase='uncertain' AND released_at IS NULL", id, dispatchId)
      if (!d || d.task_id !== taskId || expectedStatus !== 'uncertain' || !evidence?.trim()) throw new Error('需要待核对派发和已确认停止的证据')
      release(db, d, 'failed', 'operator-confirmed')
      db.run('UPDATE tasks SET status=?,version=version+1 WHERE run_id=? AND task_id=?',
        next === 'cancelling' ? 'cancelled' : 'failed', id, d.task_id)
    } else throw new Error('不允许的状态转换')
    const seq = db.event(id, 'control.' + action, { requestId, dispatchId, evidence })
    db.run('UPDATE runs SET state=?,control_sequence=? WHERE run_id=?', next, seq, id)
    advance(db, id)
    return { id, action, ...(dispatchId && {dispatchId}), ...(evidence && {evidence}),
      sequence: seq, state: getRun(db, project, id).state }
  }, () => action === 'resume' ? baselines(db, project) : null)
}
