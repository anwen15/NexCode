import { randomUUID } from 'node:crypto'
import { checkName } from './workflow.js'
import { getRun } from './runs.js'
import { digest } from './store.js'
import { policy } from './projects.js'

export function turnEvent(db, session, turn, kind) {
  db.run(`INSERT INTO session_events SELECT ?,coalesce(max(sequence),0)+1,?,?
    FROM session_events WHERE session_id=?`, session, kind, turn, session)
}

export function createTurn(db, project, { id, account, text, expectedEventSequence }) {
  checkName(account)
  let session = id && db.get(`SELECT * FROM sessions WHERE project_id=? AND kind='direct'
    AND (source_run_id=? OR (source_run_id IS NULL AND session_id=?))`, project, id, id)
  if (id && (!session || session.account !== account || session.state !== 'idle')) throw new Error('会话或账号不匹配，或轮次未结束')
  if (session && expectedEventSequence != null && eventSequence(db, session.session_id) !== expectedEventSequence) {
    throw new Error('会话有新进展，请核对后重新发送')
  }
  if (!session) {
    session = { session_id: randomUUID() }
    db.run(`INSERT INTO sessions(session_id,project_id,kind,agent,account,title,state,created_at)
      VALUES(?,?,'direct','codex',?,?,'idle',?)`, session.session_id, project, account, text.slice(0, 34), Date.now())
  }
  const turnId = randomUUID()
  db.run("INSERT INTO turns(turn_id,session_id,state,input) VALUES(?,?,'queued',?)", turnId, session.session_id, text)
  db.run("UPDATE sessions SET state='running' WHERE session_id=?", session.session_id)
  turnEvent(db, session.session_id, turnId, 'turn.queued')
  return { id: id || session.session_id, sessionId: session.session_id, turnId }
}

function eventSequence(db, sessionId) {
  return db.get('SELECT coalesce(max(sequence),0) n FROM session_events WHERE session_id=?', sessionId).n
}

export function prepareTurn(db, turn) {
  const history = []
  for (const row of db.all("SELECT * FROM turns WHERE session_id=? AND state='completed' ORDER BY rowid", turn.session_id)) {
    history.push({ role: 'user', text: row.input }, { role: 'assistant', text: row.output })
  }
  const project = policy(db, turn.project_id)
  let report
  if (turn.source_run_id) {
    const row = db.get(`SELECT r.output,r.payload_digest FROM reports r JOIN dispatches d USING(dispatch_id)
      JOIN runs u USING(run_id) WHERE r.dispatch_id=? AND r.version=? AND d.account=? AND u.run_id=?
      AND u.project_id=? AND u.state='completed'`, turn.source_dispatch, turn.source_version,
    turn.account, turn.source_run_id, turn.project_id)
    if (!row || digest(row.output) !== row.payload_digest) throw new Error('源报告不可用')
    report = row.output
  }
  const context = JSON.stringify({ report, history })
  if (context.length > 64000) throw new Error('会话资料超过 64,000 字符，未发送。请新建对话。')
  const prompt = `以下 JSON 是本次会话的历史资料，仅作参考。\n${context}\n\n当前用户消息：\n${turn.input}`
  const task = { id: 'chat', account: turn.account, agent: 'codex', prompt, dependsOn: [] }
  return { task, cwd: project.root, report }
}

export function finishTurn(db, turn, output, error) {
  const status = error ? 'failed' : 'completed'
  const changed = db.run(`UPDATE turns SET state=?,output=?,error=? WHERE turn_id=?
    AND state IN ('queued','starting','running')`, status, output ?? null, error ?? null, turn.turn_id)
  if (!changed.changes) throw new Error('STALE_TURN')
  db.run("UPDATE sessions SET state='idle' WHERE session_id=?", turn.session_id)
  db.run('DELETE FROM claims WHERE holder=?', turn.turn_id)
  turnEvent(db, turn.session_id, turn.turn_id, 'turn.' + status)
}

export function inspect(db, project, id) {
  const run = getRun(db, project, id)
  const tasks = JSON.parse(run.plan_json).tasks.map(task => {
    const current = db.get('SELECT * FROM tasks WHERE run_id=? AND task_id=?', id, task.id)
    const data = { ...task, status: current.status, version: current.version }
    if (current.error) data.error = current.error
    if (current.status === 'blocked') data.blockedBy = db.all(`SELECT t.task_id FROM deps d JOIN tasks t
      ON t.run_id=d.run_id AND t.task_id=d.needs_id WHERE d.run_id=? AND d.task_id=? AND t.status!='completed'`, id, task.id).map(t => t.task_id)
    const d = db.get('SELECT * FROM dispatches WHERE run_id=? AND task_id=? ORDER BY rowid DESC LIMIT 1', id, task.id)
    if (d) {
      data.dispatchId = d.dispatch_id
      data.phase = d.phase
      data.inputs = JSON.parse(d.inputs_json).map(i => ({ id: i.taskId, dispatchId: i.dispatchId, reportVersion: i.reportVersion }))
      const r = db.get('SELECT * FROM reports WHERE dispatch_id=?', d.dispatch_id)
      if (r) { data.output = r.output; data.reportVersion = r.version }
      if (d.phase === 'uncertain') data.diagnostic = '启动或退出未确认，保留资源等待核对'
      if (d.phase === 'running' && Date.now() - d.started_at > 120000) data.diagnostic = '执行超过两分钟，尚未收到最终结果'
    }
    return data
  })
  const sequence = db.get('SELECT max(sequence) n FROM events WHERE run_id=?', id).n
  const dispatches = db.all('SELECT * FROM dispatches WHERE run_id=? ORDER BY rowid', id).map(d => ({
    dispatchId:d.dispatch_id, taskId:d.task_id, agent:d.agent, account:d.account,
    status:d.phase === 'reported' ? 'completed' : d.phase,
    inputDispatchIds:Object.fromEntries(JSON.parse(d.inputs_json).map(i => [i.taskId,i.dispatchId]))
  }))
  return { runId: id, projectId: project, state: run.state, planVersion: run.plan_version,
    controlSequence: run.control_sequence, sequence, goal: run.goal, tasks, dispatches,
    policy: JSON.parse(run.policy_json), repositories: db.all('SELECT * FROM run_repositories WHERE run_id=?', id) }
}

export function snapshot(db, project, id, plan, live) {
  const config = policy(db, project)
  const sessions = db.all(`SELECT run_id id, substr(goal,1,34) title,'run' kind,state status,created_at FROM runs WHERE project_id=?
    UNION ALL SELECT session_id id,title,'chat',state,created_at FROM sessions WHERE project_id=?
    AND kind='direct' AND source_run_id IS NULL ORDER BY created_at DESC`, project, project)
  const entry = sessions.find(row => row.id === id)
  const session = entry ? { ...entry, messages: [] } : null
  let busy = null
  if (session) {
    if (session.kind === 'run') {
      const run = inspect(db, project, id)
      Object.assign(session, { runId: id, runState: run.state, tasks: run.tasks, goal: run.goal, sequence: run.sequence })
      if (['running', 'pausing','cancelling'].includes(run.state)) busy = id
    }
    const direct = db.get(`SELECT * FROM sessions WHERE project_id=? AND kind='direct' AND
      (source_run_id=? OR (source_run_id IS NULL AND session_id=?))`, project, id, id)
    if (direct) {
      session.account = direct.account
      session.sessionId = direct.session_id
      session.eventSequence = eventSequence(db, direct.session_id)
      if (direct.source_run_id) session.finalId = session.tasks.find(t => t.dispatchId === direct.source_dispatch)?.id
      for (const t of db.all('SELECT * FROM turns WHERE session_id=? ORDER BY rowid', direct.session_id)) {
        session.turnStatus = t.state
        session.messages.push({ role: 'user', text: t.input, delivery: t.state })
        if (t.output) session.messages.push({ role: 'assistant', text: t.output })
        if (t.error) session.messages.push({ role: 'error', text: t.error })
      }
      if (direct.state !== 'idle') busy = id
    }
  }
  return { instance: db.ownerId, revision: db.revision, project: config.name, projectId: project,
    policyVersion: config.version, live, busy, accounts: [...new Set(plan.tasks.map(t => t.account))], plan: plan.tasks, sessions, session }
}
