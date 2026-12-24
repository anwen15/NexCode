import { corrections, roleOf } from './authority.js'
import type { AccountRow, SubmitRequest, Plan, RunPlan, RunRow, TurnRow, ChatTurn, TaskRow, DispatchRow, RepoRow } from './domain.js'
import type { Task, Session, Entry, State, RecoveryTarget } from '../shared/contracts.js'
import type { Store } from './store.js'
import { failure } from './domain.js'
import { changesView } from './worktrees.js'
import { randomUUID } from 'node:crypto'
import { checkName,accountKey,defaultAccountKey,DEFAULT_AGENT } from './workflow.js'
import { finishEffects } from './execution.js'
import { pinAccount, checkBinding, occupied } from './accounts.js'
import { snapshotOf } from './quota.js'
import { getRun } from './runs.js'
import { clusterView } from './cluster.js'
import { contentOf, type Artifact } from './artifacts.js'
import { digest } from './store.js'
import { policy } from './projects.js'
import { inspectBudgets } from './ledger.js'
import { hasAccess } from './pool.js'
import { contextView, contextViews } from './mem.js'
import { inboxView } from './inbox.js'
import { verifyRules, pendingRecovery } from './memory-store.js'

type Direct = {session_id:string; agent:string; account:string; state?:string; source_dispatch?:string; source_run_id?:string}

export function turnEvent(db: Store, session: string, turn: string, kind: string) {
  db.run(`INSERT INTO session_events SELECT ?,coalesce(max(sequence),0)+1,?,?
    FROM session_events WHERE session_id=?`, session, kind, turn, session)
}

function historyGrants(db:Store,sid:string,version:number) {
  return db.all<{accountId:string;bindingVersion:number}>(`SELECT DISTINCT a.account_id accountId,a.version bindingVersion
    FROM turns t JOIN turn_accounts a USING(turn_id) WHERE t.session_id=? AND a.shared_policy=?`,sid,version)
}

function canShare(db:Store,config:ReturnType<typeof policy>,runId?:string) {
  return config.allowCrossAccount && (!runId || !!db.get(
    "SELECT 1 FROM runs WHERE run_id=? AND json_extract(policy_json,'$.allowCrossAccount')=1",runId))
}

export function createTurn(db: Store, project: string, command:SubmitRequest,
  config:ReturnType<typeof policy>, selected?:AccountRow) {
  const {id,account,text,model,expectedEventSequence}=command
  checkName(account)
  let session: Direct | undefined = id ? db.get<Direct>(`SELECT * FROM sessions WHERE project_id=? AND kind='direct'
    AND (source_run_id=? OR (source_run_id IS NULL AND session_id=?))`, project, id, id) : undefined
  if (id && (!session || session.state !== 'idle')) throw new Error('会话或账号不匹配，或轮次未结束')
  if (session && expectedEventSequence != null && eventSequence(db, session.session_id) !== expectedEventSequence) {
    throw new Error('会话有新进展，请核对后重新发送')
  }
  let owner:AccountRow
  let sharedPolicy:number|null=null
  if (session) {
    if (session.source_dispatch && !hasAccess(db,session.source_dispatch)) throw new Error('原账号池授权已撤销，不能继续追问')
    const sid=session.session_id
    owner=checkBinding(db,accountKey(session),{runId:session.source_run_id,sessionId:sid})
    const switching=session.account!==account
    if (switching) {
      if (!selected || session.agent!==DEFAULT_AGENT || expectedEventSequence==null ||
          command.expectedPolicyVersion!==config.version) throw new Error('请在当前会话中重新选择账号')
      const claim=occupied(db,selected.account_key)
      if (claim?.uncertain || claim?.kind==='account' || snapshotOf(selected)?.blocked)
        throw new Error('所选账号不可用，请更换账号。')
      owner=selected
    }
    if (switching || db.get(`SELECT 1 FROM turns JOIN turn_accounts USING(turn_id)
          WHERE session_id=? AND shared_policy IS NOT NULL LIMIT 1`,sid)) {
      if (!canShare(db,config,session.source_run_id)) throw new Error('项目禁止跨账号共享会话。')
      const granted=historyGrants(db,sid,config.version).some(g=>g.accountId===owner.account_id && g.bindingVersion===owner.version)
      if (!granted && !(command.shareHistory===true && selected && expectedEventSequence!=null &&
          command.expectedPolicyVersion===config.version)) throw new Error('请先确认向所选账号共享会话历史。')
      sharedPolicy=config.version
    }
    if (switching) {
      db.run(`INSERT INTO session_accounts VALUES(?,?,?) ON CONFLICT(session_id)
        DO UPDATE SET account_id=excluded.account_id,version=excluded.version`,sid,owner.account_id,owner.version)
      db.run('UPDATE sessions SET account=? WHERE session_id=?',account,sid)
    }
  } else {
    session = { session_id: randomUUID(),agent:DEFAULT_AGENT,account }
    db.run(`INSERT INTO sessions(session_id,project_id,kind,agent,account,title,state,created_at)
      VALUES(?,?,'direct',?,?,?,'idle',?)`, session.session_id, project, session.agent,account, text.slice(0, 34), Date.now())
    owner=pinAccount(db,defaultAccountKey(account),{sessionId:session.session_id})
  }
  const turnId = randomUUID()
  db.run("INSERT INTO turns(turn_id,session_id,state,input,requested_model) VALUES(?,?,'queued',?,?)", turnId, session.session_id, text, model ?? null)
  db.run('INSERT INTO turn_accounts VALUES(?,?,?,?,?)',turnId,account,owner.account_id,owner.version,sharedPolicy)
  db.run("UPDATE sessions SET state='running' WHERE session_id=?", session.session_id)
  turnEvent(db, session.session_id, turnId, 'turn.queued')
  return { id: id || session.session_id, sessionId: session.session_id, turnId }
}

function eventSequence(db: Store, sessionId: string) {
  return db.get<{n:number}>('SELECT coalesce(max(sequence),0) n FROM session_events WHERE session_id=?', sessionId)!.n
}

// One query for the selected entry, including a direct follow-up attached to a run.
// Fingerprint only this claim and its authority, so another project's progress cannot invalidate a review.
export function recoveryTargets(db:Store,project:string,entry:string):RecoveryTarget[] {
  type Row=Omit<RecoveryTarget,'version'|'unresolved'> & {effects:string|null;openTool:number;background:string|null}
  const rows=db.all<Row>(`SELECT c.holder,c.kind,c.acquired_at,c.account_key,d.task_id taskId,
    coalesce(d.agent,s.agent) agent,coalesce(d.account,s.account) account,coalesce(d.started_at,t.started_at) startedAt,
    s.session_id,s.generation,k.version taskVersion,r.plan_version,r.control_sequence,r.state runState,
    a.account_id,a.version bindingVersion,a.state bindingState,p.policy_version,
    (SELECT max(observed_at) FROM execution_events WHERE target_id=c.holder AND kind IN
      ('ready','progress','tool-start','tool-end','background','foreground-ended')) lastEventAt,
    (SELECT group_concat(DISTINCT kind ORDER BY kind) FROM effects WHERE target_id=c.holder AND state IN ('pending','uncertain')) effects,
    EXISTS(SELECT 1 FROM execution_events e WHERE e.target_id=c.holder AND e.kind='tool-start'
      AND NOT EXISTS(SELECT 1 FROM execution_events f WHERE f.target_id=e.target_id AND f.generation=e.generation
        AND f.kind='tool-end' AND f.source_id=e.source_id)) openTool,
    (SELECT detail FROM execution_events WHERE target_id=c.holder AND kind='background' ORDER BY sequence DESC LIMIT 1) background
    FROM claims c
    LEFT JOIN dispatches d ON c.kind='dispatch' AND d.dispatch_id=c.holder
    LEFT JOIN tasks k ON k.run_id=d.run_id AND k.task_id=d.task_id
    LEFT JOIN runs r ON r.run_id=d.run_id
    LEFT JOIN turns t ON c.kind='turn' AND t.turn_id=c.holder
    LEFT JOIN sessions s ON s.session_id=t.session_id OR s.dispatch_id=d.dispatch_id
    LEFT JOIN managed_accounts a ON a.account_key=c.account_key AND a.state!='removed'
    JOIN projects p ON p.project_id=coalesce(r.project_id,s.project_id)
    WHERE c.uncertain=1 AND p.project_id=? AND coalesce(r.run_id,s.source_run_id,s.session_id)=?
      AND c.account_key=coalesce(d.agent,s.agent)||':'||coalesce(d.account,s.account)
      AND ((d.phase='uncertain' AND d.released_at IS NULL AND k.status='uncertain')
        OR (s.kind='direct' AND s.state='uncertain' AND t.state='uncertain'))
    ORDER BY c.acquired_at,c.holder`,project,entry)
  return rows.map(row=>({
    holder:row.holder,kind:row.kind,taskId:row.taskId,agent:row.agent,account:row.account,
    startedAt:row.startedAt,lastEventAt:row.lastEventAt,
    unresolved:[...(row.effects?.split(',')??[]),...(row.openTool?['tool']:[]),
      ...(row.background!==null && row.background!=='0'?['background']:[])],
    version:digest(JSON.stringify([db.ownerId,project,entry,row]))
  }))
}

export function resolveTurn(db:Store,project:string,holder:string) {
  const t = db.get<TurnRow>(`SELECT t.* FROM turns t JOIN sessions s USING(session_id)
    WHERE s.project_id=? AND t.turn_id=? AND t.state='uncertain' AND s.kind='direct' AND s.state='uncertain'`, project, holder)
  if (!t) throw new Error('无效的会话目标')
  db.run("UPDATE turns SET state='failed',error='已确认停止，未自动重投' WHERE turn_id=?", holder)
  db.run("UPDATE sessions SET state='idle' WHERE session_id=?", t.session_id)
  turnEvent(db,t.session_id,holder,'turn.resolved')
  if (!db.run("DELETE FROM claims WHERE kind='turn' AND holder=? AND uncertain=1",holder).changes)
    throw new Error('会话占用已变化')
  finishEffects(db,holder,'operator-confirmed')
}

export function prepareTurn(db: Store, turn: ChatTurn) {
  const history = []
  const project = policy(db, turn.project_id)
  const grant=db.get<{shared_policy:number|null}>('SELECT shared_policy FROM turn_accounts WHERE turn_id=?',turn.turn_id)?.shared_policy
  if (grant!=null && (grant!==project.version || !project.allowCrossAccount))
    throw new Error('跨账号共享权限已变化，本轮未发送。')
  if (grant!=null && db.get(`SELECT 1 FROM turns t
      LEFT JOIN turn_accounts a USING(turn_id)
      LEFT JOIN managed_accounts m ON m.account_id=a.account_id AND m.version=a.version AND m.state='enabled'
      WHERE t.session_id=? AND t.state='completed' AND m.account_id IS NULL LIMIT 1`,turn.session_id))
    throw new Error('历史消息的账号授权已失效，请新建对话。')
  // Never replay private snapshot bodies into a conversation shared across accounts.
  const prior=grant!=null ? undefined : db.get<{first:number;body_json:string;payload_digest:string;policy_version:number}>(`SELECT t.rowid AS first,m.body_json,m.payload_digest,c.policy_version
    FROM mem_rotations r JOIN mem_snapshots m ON m.session_id=r.session_id AND m.version=r.source_version
    JOIN mem_contexts c ON c.session_id=m.session_id AND c.generation=m.generation
    JOIN turns t ON t.turn_id=c.turn_id WHERE r.session_id=? AND r.phase='confirmed' AND t.state='completed'
    ORDER BY r.generation DESC LIMIT 1`,turn.session_id)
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
    const row=db.get<Artifact & {sourceAccount:string}>(`SELECT a.*,d.account sourceAccount FROM artifacts a JOIN acceptance c USING(artifact_id,version)
      JOIN dispatches d ON d.dispatch_id=a.dispatch_id JOIN runs u ON u.run_id=d.run_id
      WHERE a.dispatch_id=? AND a.version=? AND a.slot='report' AND d.agent=?
      AND u.run_id=? AND u.project_id=? AND u.state='completed' AND d.phase='reported'`,
      turn.source_dispatch,turn.source_version,turn.agent,turn.source_run_id,turn.project_id)
    if (!row) throw new Error('源报告不可用')
    if (grant!=null) checkBinding(db,accountKey({agent:turn.agent,account:row.sourceAccount}),{runId:turn.source_run_id})
    else if (row.sourceAccount!==turn.account) throw new Error('源报告不可用')
    report=contentOf(row)
  }
  const context = JSON.stringify({ report, snapshot:prior ? JSON.parse(prior.body_json) : undefined, history })
  if (context.length > 64000) throw new Error('会话资料超过 64,000 字符，未发送。请新建对话。')
  const prompt = `以下 JSON 是本次会话的历史资料，仅作参考。\n${context}\n\n当前用户消息：\n${turn.input}`
  const task = { id: 'chat', account: turn.account, agent: turn.agent, prompt, dependsOn: [],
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
  finishEffects(db,turn.turn_id,status)
  db.run("UPDATE sessions SET state='idle' WHERE session_id=?", turn.session_id)
  db.run('DELETE FROM claims WHERE holder=?', turn.turn_id)
  turnEvent(db, turn.session_id, turn.turn_id, 'turn.' + status)
}

export function inspect(db: Store, project: string, id: string) {
  const run = getRun(db, project, id)
  return runView(db,run,JSON.parse(run.plan_json))
}

function runView(db:Store,run:RunRow,plan:RunPlan) {
  const {run_id:id,project_id:project}=run
  const states=new Map(db.all<TaskRow>('SELECT * FROM tasks WHERE run_id=?',id).map(t=>[t.task_id,t]))
  const blocked=Map.groupBy(Array.from(states.values()).some(t=>t.status==='blocked') ?
    db.all<{task_id:string;needs_id:string}>(`SELECT d.task_id,d.needs_id FROM deps d JOIN tasks t
    ON t.run_id=d.run_id AND t.task_id=d.needs_id WHERE d.run_id=? AND (t.status!='completed' OR
      NOT EXISTS(SELECT 1 FROM reports r WHERE r.run_id=d.run_id AND r.task_id=d.needs_id))
    ORDER BY d.task_id,d.needs_id`,id) : [],edge=>edge.task_id)
  // A completed task follows its accepted producer. Unfinished tasks show the active or last attempt.
  const attempts=db.all<DispatchRow>('SELECT * FROM dispatches WHERE run_id=? ORDER BY rowid',id)
  const latest=new Map(attempts.map(d=>[d.task_id,d]))
  const reports=new Map(db.all<Artifact>(`SELECT a.* FROM reports r JOIN artifacts a USING(artifact_id,version)
    WHERE r.run_id=? AND r.project_id=?`,id,project).map(a=>[a.dispatch_id,a]))
  for (const d of attempts) if (states.get(d.task_id)?.status==='completed' && reports.has(d.dispatch_id)) latest.set(d.task_id,d)
  const edges=Map.groupBy(db.all<{consumer:string;id:string;dispatchId:string;reportVersion:number}>(`SELECT
    dispatch_id consumer,needs_id id,source_dispatch_id dispatchId,version reportVersion FROM artifact_inputs
    WHERE run_id=? AND slot='report' ORDER BY rowid`,id),i=>i.consumer)
  const ids=Array.from(latest.values(),d=>d.dispatch_id)
  const costs=inspectBudgets(db,ids)
  const selected=JSON.stringify(ids)
  type Move=NonNullable<Task['handoff']>
  const moves=new Map<string,Move[]>()
  if(plan.handoff) for(const {task_id,...move} of db.all<Move & {task_id:string}>(`SELECT h.task_id,h.original,h.cause,h.state,h.epoch,
      h.progress_version progressVersion,d.account successor FROM handoffs h LEFT JOIN dispatches d ON d.dispatch_id=h.target
      WHERE h.run_id=? ORDER BY h.epoch`,id)) {
    const history=moves.get(task_id)??[]
    history.push(move)
    moves.set(task_id,history)
  }
  const decisions=new Map<string,string>()
  for(const row of db.all<{task_id:string;dispatch_id:string|null;details:string}>(`SELECT task_id,dispatch_id,details FROM pool_decisions
    WHERE run_id=? AND (dispatch_id IS NULL OR dispatch_id IN (SELECT value FROM json_each(?)))`,id,selected)) {
    if (row.dispatch_id===null || !decisions.has(row.task_id)) decisions.set(row.task_id,row.details)
  }
  const tasks = plan.tasks.map(task => {
    const current = states.get(task.id)
    if (!current) throw new Error('任务记录缺失')
    const data: Task & {grants?:string[]} = { ...task, account: task.account??"自动分配", status: current.status, version: current.version }
    delete data.grants
    const history=moves.get(task.id)
    if (history) {
      data.handoffHistory=history
      data.handoff=history.find(m=>['draining','waiting','restoring','uncertain'].includes(m.state))??history.at(-1)
    }
    if (task.coordinator) {
      const decision = plan.dynamic?.decisions.find(item=>item.taskId===task.id)
      if (decision) data.evidence = decision.evidence
    }
    if (current.error) data.error = current.error
    if (current.status === 'blocked') data.blockedBy = blocked.get(task.id)?.map(edge=>edge.needs_id) ?? []
    const d=latest.get(task.id)
    const decision=decisions.get(task.id)
    if (decision!==undefined && !['blocked','cancelled'].includes(current.status)) {
      const {reason,details}:{reason:string;details:{account:string;reason?:string;margin:number;load:number}[]}=JSON.parse(decision)
      const others=details.filter(c=>c.account!==d?.account).map(c=>c.account+' · '+
        (c.reason ?? '最小窗口结余 '+c.margin.toFixed(1)+'，相对负载 '+c.load.toFixed(2)))
      data.allocation=current.status==='ready' || !others.length ? reason : [reason,...others].join('\n')
    }
    if (task.automatic) data.account=d && current.status!=='ready' ? d.account : '自动分配'
    if (data.handoff?.state==='waiting') data.allocation=corrections(db,id,roleOf(task)).restricted ?
      '存在未获共享许可的职责修正，已暂停接替，请人工核对。' : '等待具有独立额度的授权替补。'+(data.allocation??'')
    if (d) {
      data.dispatchId = d.dispatch_id
      data.costs = costs.get(d.dispatch_id) ?? []
      data.phase = d.phase
      data.inputs = (edges.get(d.dispatch_id)??[]).map(({id,dispatchId,reportVersion})=>({id,dispatchId,reportVersion}))
      const r=reports.get(d.dispatch_id)
      if (r) {
        try { data.output=contentOf(r); data.reportVersion=r.version }
        catch { data.diagnostic='报告内容损坏，已禁止读取' }
      } else if (d.phase==='reported') data.diagnostic='缺少可验证的已接受报告'
      if (d.phase === 'uncertain') data.diagnostic = '启动或退出未确认，保留资源等待核对'
      if (d.phase === 'running' && Date.now() - d.started_at > 120000) data.diagnostic = '执行超过两分钟，尚未收到最终结果'
    }
    return data
  })
  const sequence = db.get<{n:number}>('SELECT max(sequence) n FROM events WHERE run_id=?', id)!.n
  const dispatches = attempts.map(d => ({
    dispatchId:d.dispatch_id, taskId:d.task_id, agent:d.agent, account:d.account,
    status:d.phase === 'reported' ? 'completed' : d.phase,
    inputDispatchIds:Object.fromEntries((edges.get(d.dispatch_id)??[]).map(i => [i.id,i.dispatchId]))
  }))
  return { runId: id, projectId: project, state: run.state, planVersion: run.plan_version,
    changes:plan.tasks[0]?.files ? changesView(db,run,attempts) : undefined,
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
      const record=getRun(db,project,id)
      const runPlan:RunPlan=JSON.parse(record.plan_json)
      const run=runView(db,record,runPlan)
      session.cluster=clusterView(db,record,runPlan,run.sequence)
      const workers=new Map<string,string>()
      for(const role of session.cluster.roles) for(const d of role.history) {
        if (d.sessionId) workers.set(d.dispatchId,d.sessionId)
      }
      const ids=run.tasks.flatMap(t=>t.dispatchId ? workers.get(t.dispatchId) ?? [] : [])
      const contexts=contextViews(db,ids)
      const messages=Map.groupBy(ids.length ? db.all<Pick<TurnRow,'session_id'|'state'|'input'|'output'>>(
        'SELECT session_id,state,input,output FROM turns WHERE session_id IN (SELECT value FROM json_each(?)) ORDER BY session_id,rowid',
        JSON.stringify(ids)) : [],row=>row.session_id)
      for (const task of run.tasks) {
        const sid=task.dispatchId && workers.get(task.dispatchId)
        if (!sid) continue
        task.sessionId=sid
        task.context=contexts.get(sid)
        task.messages=(messages.get(sid) ?? []).map(row=>({
          role:row.output ? 'assistant' : 'user', text:row.output || row.input, delivery:row.state
        }))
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
      session.allowAccountSwitch=canShare(db,config,direct.source_run_id)
      session.historyGrants=historyGrants(db,direct.session_id,config.version)
      if (direct.source_run_id) session.finalId = session.tasks?.find(t => t.dispatchId === direct.source_dispatch)?.id
      for (const t of db.all<TurnRow & {account:string|null;shared_policy:number|null}>(`SELECT t.*,a.account,a.shared_policy
          FROM turns t LEFT JOIN turn_accounts a USING(turn_id) WHERE t.session_id=? ORDER BY t.rowid`, direct.session_id)) {
        if (t.shared_policy!=null) session.sharedHistory=true
        session.turnStatus = t.state
        session.requestedModel = t.requested_model ?? undefined
        session.messages.push({ role: 'user', text: t.input, delivery: t.state })
        if (t.output) session.messages.push({ role: 'assistant', text: t.output, account:t.account ?? direct.account })
        if (t.error) session.messages.push({ role: 'error', text: t.error })
      }
      if (direct.state !== 'idle') busy = id
    }
    if (session.turnStatus==='uncertain' || session.tasks?.some(t=>t.phase==='uncertain'))
      session.recovery=recoveryTargets(db,project,id)
  }
  const templates = plan.tasks.map(task=>({...task,account:task.account??"自动分配"}))
  return { instance: db.ownerId, revision: db.revision, project: config.name, projectId: project, archived:config.state === 'archived',
    repositories:db.all<{id:string;path:string}>('SELECT repo_id id,checkout_path path FROM repositories WHERE project_id=? ORDER BY repo_id',project),
    policyVersion: config.version, live, busy, accounts: [...new Set(templates.map(t => t.account))], plan: templates, sessions, session }
}
