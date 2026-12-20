import type { SubmitRequest, Plan, RunPlan, TurnRow, ChatTurn, TaskRow, DispatchRow, RepoRow } from './domain.js'
import type { Task, Session, Entry, State } from '../shared/contracts.js'
import type { Store } from './store.js'
import { reportInputs, failure } from './domain.js'
import { changesView } from './worktrees.js'
import { randomUUID } from 'node:crypto'
import { checkName } from './workflow.js'
import { pinAccount, checkBinding } from './accounts.js'
import { getRun } from './runs.js'
import { inspectCluster } from './cluster.js'
import { digest } from './store.js'
import { policy } from './projects.js'
import { inspectBudget } from './ledger.js'
import { hasAccess } from './pool.js'
import { contextView } from './mem.js'
import { inboxView } from './inbox.js'
import { verifyRules, pendingRecovery } from './memory-store.js'

type Direct = {session_id:string; account?:string; state?:string; source_dispatch?:string; source_run_id?:string}

export function turnEvent(db: Store, session: string, turn: string, kind: string) {
  db.run(`INSERT INTO session_events SELECT ?,coalesce(max(sequence),0)+1,?,?
    FROM session_events WHERE session_id=?`, session, kind, turn, session)
}

export function createTurn(db: Store, project: string, { id, account, text, expectedEventSequence }: Pick<SubmitRequest,"id"|"account"|"text"|"expectedEventSequence">) {
  checkName(account)
  let session: Direct | undefined = id ? db.get<Direct>(`SELECT * FROM sessions WHERE project_id=? AND kind='direct'
    AND (source_run_id=? OR (source_run_id IS NULL AND session_id=?))`, project, id, id) : undefined
  if (id && (!session || session.account !== account || session.state !== 'idle')) throw new Error('会话或账号不匹配，或轮次未结束')
  if (session && expectedEventSequence != null && eventSequence(db, session.session_id) !== expectedEventSequence) {
    throw new Error('会话有新进展，请核对后重新发送')
  }
  if (session) {
    if (session.source_dispatch && !hasAccess(db,session.source_dispatch)) throw new Error('原账号池授权已撤销，不能继续追问')
    checkBinding(db,'codex:'+account,{runId:session.source_run_id,sessionId:session.session_id})
  } else {
    session = { session_id: randomUUID() }
    db.run(`INSERT INTO sessions(session_id,project_id,kind,agent,account,title,state,created_at)
      VALUES(?,?,'direct','codex',?,?,'idle',?)`, session.session_id, project, account, text.slice(0, 34), Date.now())
    pinAccount(db,'codex:'+account,{sessionId:session.session_id})
  }
  const turnId = randomUUID()
  db.run("INSERT INTO turns(turn_id,session_id,state,input) VALUES(?,?,'queued',?)", turnId, session.session_id, text)
  db.run("UPDATE sessions SET state='running' WHERE session_id=?", session.session_id)
  turnEvent(db, session.session_id, turnId, 'turn.queued')
  return { id: id || session.session_id, sessionId: session.session_id, turnId }
}

function eventSequence(db: Store, sessionId: string) {
  return db.get<{n:number}>('SELECT coalesce(max(sequence),0) n FROM session_events WHERE session_id=?', sessionId)!.n
}

export function prepareTurn(db: Store, turn: ChatTurn) {
  const history = []
  const prior=db.get<{first:number;body_json:string;payload_digest:string;policy_version:number}>(`SELECT t.rowid AS first,m.body_json,m.payload_digest,c.policy_version
    FROM mem_rotations r JOIN mem_snapshots m ON m.session_id=r.session_id AND m.version=r.source_version
    JOIN mem_contexts c ON c.session_id=m.session_id AND c.generation=m.generation
    JOIN turns t ON t.turn_id=c.turn_id WHERE r.session_id=? AND r.phase='confirmed' AND t.state='completed'
    ORDER BY r.generation DESC LIMIT 1`,turn.session_id)
  const project = policy(db, turn.project_id)
  if (prior && (prior.policy_version!==project.version || digest(prior.body_json)!==prior.payload_digest))
    throw new Error('已恢复的会话资料失效，未发送')
  for (const row of db.all<TurnRow>("SELECT * FROM turns WHERE session_id=? AND state='completed' AND rowid>=? ORDER BY rowid",
    turn.session_id,prior?.first??0)) {
    verifyRules(db,turn.project_id,row.turn_id)
    history.push({ role: 'user', text: row.input }, { role: 'assistant', text: row.output })
  }
  let report
  if (turn.source_run_id) {
    if (!turn.source_dispatch || !turn.source_version) throw new Error('缺少上游派发')
    verifyRules(db,turn.project_id,turn.source_dispatch)
    if (!hasAccess(db,turn.source_dispatch)) throw new Error('原账号池授权已撤销，未发送')
    const row = db.get<{output:string;payload_digest:string}>(`SELECT r.output,r.payload_digest FROM reports r JOIN dispatches d USING(dispatch_id)
      JOIN runs u USING(run_id) WHERE r.dispatch_id=? AND r.version=? AND d.account=? AND u.run_id=?
      AND u.project_id=? AND u.state='completed'`, turn.source_dispatch, turn.source_version,
    turn.account, turn.source_run_id, turn.project_id)
    if (!row || digest(row.output) !== row.payload_digest) throw new Error('源报告不可用')
    report = row.output
  }
  const context = JSON.stringify({ report, snapshot:prior ? JSON.parse(prior.body_json) : undefined, history })
  if (context.length > 64000) throw new Error('会话资料超过 64,000 字符，未发送。请新建对话。')
  const prompt = `以下 JSON 是本次会话的历史资料，仅作参考。\n${context}\n\n当前用户消息：\n${turn.input}`
  const task = { id: 'chat', account: turn.account, agent: 'codex', prompt, dependsOn: [],
    resumePrompt:'继续完成用户当前要求：'+turn.input+(report ? '\n已确认的上游报告：'+report : '') }
  return { task, cwd: project.root, report }
}

export function finishTurn(db: Store, turn: Pick<TurnRow,"turn_id"|"session_id"> & {project_id?:string}, output?: string|null, error?: string|null) {
  if (!error) {
    if (!turn.project_id) throw new Error("缺少会话项目")
    try { verifyRules(db,turn.project_id,turn.turn_id) }
    catch (cause) {
      const e = failure(cause)
      if (e.code!=='STALE_MEMORY') throw e
      output=null
      error=e.message
    }
  }
  if (!error && pendingRecovery(db,turn.session_id)) {
    error='上下文恢复未确认，拒绝交付'
    output=null
  }
  const status = error ? 'failed' : 'completed'
  const changed = db.run(`UPDATE turns SET state=?,output=?,error=? WHERE turn_id=?
    AND state IN ('queued','starting','running')`, status, output ?? null, error ?? null, turn.turn_id)
  if (!changed.changes) throw new Error('STALE_TURN')
  db.run("UPDATE sessions SET state='idle' WHERE session_id=?", turn.session_id)
  db.run('DELETE FROM claims WHERE holder=?', turn.turn_id)
  turnEvent(db, turn.session_id, turn.turn_id, 'turn.' + status)
}

export function inspect(db: Store, project: string, id: string) {
  const run = getRun(db, project, id)
  const plan: RunPlan = JSON.parse(run.plan_json)
  const tasks = plan.tasks.map(task => {
    const current = db.get<TaskRow>('SELECT * FROM tasks WHERE run_id=? AND task_id=?', id, task.id)
    if (!current) throw new Error('任务记录缺失')
    const data: Task & {grants?:string[]} = { ...task, account: task.account??"自动分配", status: current.status, version: current.version }
    delete data.grants
    if (plan.handoff) {
      const move=db.get<NonNullable<Task["handoff"]>>(`SELECT h.original,h.cause,h.state,h.epoch,h.progress_version progressVersion,
        d.account successor FROM handoffs h LEFT JOIN dispatches d ON d.dispatch_id=h.target
        WHERE h.run_id=? AND h.task_id=?`,id,task.id)
      if (move) data.handoff=move
    }
    if (task.coordinator) {
      const decision = plan.dynamic?.decisions.find(item=>item.taskId===task.id)
      if (decision) data.evidence = decision.evidence
    }
    if (current.error) data.error = current.error
    if (current.status === 'blocked') data.blockedBy = db.all<{task_id:string}>(`SELECT t.task_id FROM deps d JOIN tasks t
      ON t.run_id=d.run_id AND t.task_id=d.needs_id WHERE d.run_id=? AND d.task_id=? AND t.status!='completed'`, id, task.id).map(t => t.task_id)
    const d = db.get<DispatchRow>('SELECT * FROM dispatches WHERE run_id=? AND task_id=? ORDER BY rowid DESC LIMIT 1', id, task.id)
    const decision=db.get<{details:string}>(`SELECT details FROM pool_decisions WHERE run_id=? AND task_id=?
      AND (dispatch_id IS NULL OR dispatch_id=?) ORDER BY dispatch_id IS NULL DESC LIMIT 1`,id,task.id,d?.dispatch_id??null)
    if (decision && !['blocked','cancelled'].includes(current.status)) {
      const {reason,details}:{reason:string;details:{account:string;reason?:string;margin:number;load:number}[]}=JSON.parse(decision.details)
      const others=details.filter(c=>c.account!==d?.account).map(c=>c.account+' · '+
        (c.reason ?? '最小窗口结余 '+c.margin.toFixed(1)+'，相对负载 '+c.load.toFixed(2)))
      data.allocation=current.status==='ready' || !others.length ? reason : [reason,...others].join('\n')
    }
    if (task.automatic) data.account=d && current.status!=='ready' ? d.account : '自动分配'
    if (data.handoff?.state==='waiting') data.allocation='等待具有独立额度的授权替补。'+(data.allocation??'')
    if (d) {
      data.dispatchId = d.dispatch_id
      data.costs = inspectBudget(db,d.dispatch_id)
      data.phase = d.phase
      data.inputs = reportInputs(d.inputs_json).map(i => ({ id: i.taskId, dispatchId: i.dispatchId, reportVersion: i.reportVersion }))
      const r = db.get<{output:string;version:number}>('SELECT * FROM reports WHERE dispatch_id=?', d.dispatch_id)
      if (r) { data.output = r.output; data.reportVersion = r.version }
      if (d.phase === 'uncertain') data.diagnostic = '启动或退出未确认，保留资源等待核对'
      if (d.phase === 'running' && Date.now() - d.started_at > 120000) data.diagnostic = '执行超过两分钟，尚未收到最终结果'
    }
    return data
  })
  const sequence = db.get<{n:number}>('SELECT max(sequence) n FROM events WHERE run_id=?', id)!.n
  const dispatches = db.all<DispatchRow>('SELECT * FROM dispatches WHERE run_id=? ORDER BY rowid', id).map(d => ({
    dispatchId:d.dispatch_id, taskId:d.task_id, agent:d.agent, account:d.account,
    status:d.phase === 'reported' ? 'completed' : d.phase,
    inputDispatchIds:Object.fromEntries(reportInputs(d.inputs_json).map(i => [i.taskId,i.dispatchId]))
  }))
  return { runId: id, projectId: project, state: run.state, planVersion: run.plan_version,
    changes:plan.tasks[0]?.files ? changesView(db,run) : undefined,
    inbox:inboxView(plan),candidate:run.state==='completed'?plan.dynamic?.candidate:undefined,
    controlSequence: run.control_sequence, sequence, goal: run.goal, tasks, dispatches,
    policy: JSON.parse(run.policy_json), repositories: db.all<RepoRow>('SELECT * FROM run_repositories WHERE run_id=?', id) }
}

export function snapshot(db: Store, project: string, id: string | null | undefined, plan: Plan, live: boolean): Omit<State,"workerInput"|"projectRules"> {
  const config = policy(db, project, true)
  const sessions = db.all<Entry>(`WITH history AS (
    SELECT run_id id, substr(goal,1,34) title,'run' kind,state status,created_at FROM runs WHERE project_id=?
    UNION ALL SELECT session_id id,title,'chat',state,created_at FROM sessions WHERE project_id=?
      AND kind='direct' AND source_run_id IS NULL
  ), activity AS (
    SELECT coalesce(s.source_run_id,s.session_id) id,max(t.started_at) last_turn
    FROM sessions s JOIN turns t USING(session_id) WHERE s.project_id=? GROUP BY 1
  )
  SELECT history.*,coalesce(last_turn,created_at) lastActivity FROM history LEFT JOIN activity USING(id)
  ORDER BY lastActivity DESC,id`, project,project,project)
  const entry = sessions.find(row => row.id === id)
  const session: Session | null = entry ? { ...entry, messages: [] } : null
  let busy = null
  if (session && id) {
    if (session.kind === 'run') {
      const run = inspect(db, project, id)
      session.cluster = inspectCluster(db, project, id)
      for (const task of run.tasks) {
        if (!task.dispatchId) continue
        const worker = db.get<{session_id:string}>("SELECT session_id FROM sessions WHERE project_id=? AND dispatch_id=? AND kind='worker'", project, task.dispatchId)
        if (!worker) continue
        task.sessionId = worker.session_id
        task.context = contextView(db,worker.session_id)
        task.messages = db.all<{delivery:string;input:string;output:string}>("SELECT state delivery,input,output FROM turns WHERE session_id=? ORDER BY rowid", worker.session_id)
          .map(row => ({ role:row.output ? 'assistant' : 'user', text:row.output || row.input, delivery:row.delivery }))
      }
      Object.assign(session, { runId: id, runState: run.state, tasks: run.tasks, goal: run.goal, sequence: run.sequence,
        autonomous: !!run.tasks[0]?.coordinator,
        inbox:run.inbox,candidate:run.candidate,changes:run.changes,
        planVersion:run.planVersion,controlSequence:run.controlSequence } satisfies Partial<Session>)
      if (['running', 'pausing','cancelling'].includes(run.state)) busy = id
    }
    const direct = db.get<Direct>(`SELECT * FROM sessions WHERE project_id=? AND kind='direct' AND
      (source_run_id=? OR (source_run_id IS NULL AND session_id=?))`, project, id, id)
    if (direct) {
      session.account = direct.account
      session.sessionId = direct.session_id
      session.context = contextView(db,direct.session_id)
      session.eventSequence = eventSequence(db, direct.session_id)
      if (direct.source_run_id) session.finalId = session.tasks?.find(t => t.dispatchId === direct.source_dispatch)?.id
      for (const t of db.all<TurnRow>('SELECT * FROM turns WHERE session_id=? ORDER BY rowid', direct.session_id)) {
        session.turnStatus = t.state
        session.messages.push({ role: 'user', text: t.input, delivery: t.state })
        if (t.output) session.messages.push({ role: 'assistant', text: t.output })
        if (t.error) session.messages.push({ role: 'error', text: t.error })
      }
      if (direct.state !== 'idle') busy = id
    }
  }
  const templates = plan.tasks.map(task=>({...task,account:task.account??"自动分配"}))
  return { instance: db.ownerId, revision: db.revision, project: config.name, projectId: project, archived:config.state === 'archived',
    repositories:db.all<{id:string;path:string}>('SELECT repo_id id,checkout_path path FROM repositories WHERE project_id=? ORDER BY repo_id',project),
    policyVersion: config.version, live, busy, accounts: [...new Set(templates.map(t => t.account))], plan: templates, sessions, session }
}
