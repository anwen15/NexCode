import { randomUUID } from 'node:crypto'
import { digest } from './store.js'
import { accountKey } from './workflow.js'
import { baselines, policy } from './projects.js'

const terminal = new Set(['completed', 'partial', 'failed', 'cancelled'])
const done = new Set(['completed', 'failed', 'blocked', 'cancelled'])

export function getRun(db, project, id) {
  const row = db.get('SELECT * FROM runs WHERE project_id=? AND run_id=?', project, id)
  if (!row) throw new Error('找不到项目内的运行')
  return row
}

export function createRun(db, project, tasks, goal, requestId, hash, repositories, expected) {
  const config = policy(db, project)
  if (expected != null && expected !== config.version) throw new Error('STALE_POLICY')
  const id = randomUUID()
  for (const task of tasks) {
    if (!config.allowCrossAccount && task.dependsOn.some(dep => tasks.find(t => t.id === dep).account !== task.account)) {
      throw new Error('项目禁止跨账号交付')
    }
  }
  db.run(`INSERT INTO runs(run_id,project_id,plan_version,plan_json,state,goal,policy_json,created_at)
    VALUES(?,?,1,?,'running',?,?,?)`, id, project, JSON.stringify({ tasks }), goal, JSON.stringify(config), Date.now())
  for (const repo of repositories) {
    db.run('INSERT INTO run_repositories VALUES(?,?,?,?,?,?,?)', id, project, repo.repo_id, repo.binding_version,
      repo.ref, repo.checkout_path, repo.dirty)
  }
  for (const task of tasks) db.run('INSERT INTO tasks(run_id,task_id,status) VALUES(?,?,?)',
    id, task.id, task.dependsOn.length ? 'pending' : 'ready')
  for (const task of tasks) {
    for (const dep of task.dependsOn) db.run('INSERT INTO deps VALUES(?,?,?)', id, task.id, dep)
  }
  db.run('INSERT INTO run_submissions VALUES(?,?,?,1,?,?)', 'local', project, requestId, hash, id)
  db.event(id, 'run.started', { taskCount: tasks.length, policyVersion: config.version })
  return { id, runId: id, requestId, decision: 'accepted' }
}

function createFollowup(db, runId) {
  const run = db.get("SELECT * FROM runs WHERE state='completed' AND run_id=?", runId)
  if (!run) return
  const ends = db.all(`SELECT d.* FROM dispatches d WHERE run_id=? AND phase='reported'
    AND NOT EXISTS(SELECT 1 FROM deps WHERE run_id=d.run_id AND needs_id=d.task_id)`, runId)
  if (ends.length !== 1) return
  const final = ends[0]
  db.run(`INSERT OR IGNORE INTO sessions(session_id,project_id,kind,agent,account,state,source_run_id,source_dispatch,source_version)
    VALUES(?,?,'direct',?,?,'idle',?,?,1)`, randomUUID(), run.project_id, final.agent, final.account, runId, final.dispatch_id)
}

export function advance(db, id) {
  const run = db.get('SELECT state FROM runs WHERE run_id=?', id)
  if (terminal.has(run.state)) return
  const tasks = db.all('SELECT * FROM tasks WHERE run_id=?', id)
  const index = new Map(tasks.map(t => [t.task_id, t]))
  // Resolve newly blocked descendants as part of the transaction that settles their source.
  let changed
  do {
    changed = false
    for (const t of tasks.filter(t => t.status === 'pending')) {
      const deps = db.all('SELECT needs_id FROM deps WHERE run_id=? AND task_id=?', id, t.task_id)
        .map(d => index.get(d.needs_id))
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
  if (state !== run.state) {
    db.run('UPDATE runs SET state=? WHERE run_id=?', state, id)
    if (state === 'completed') createFollowup(db, id)
    db.event(id, terminal.has(state) ? 'run.finished' : 'run.paused', { state })
  }
}

function release(db, d, phase) {
  db.run('UPDATE dispatches SET released_at=?,phase=? WHERE dispatch_id=? AND released_at IS NULL',
    new Date().toISOString(), phase, d.dispatch_id)
  db.run('DELETE FROM claims WHERE holder=?', d.dispatch_id)
}

export function claim(db, run, task) {
  const id = randomUUID()
  const inputs = task.dependsOn.map(taskId => {
    const dep = db.get(`SELECT d.dispatch_id, r.version FROM dispatches d JOIN reports r USING(dispatch_id)
      WHERE d.run_id=? AND d.task_id=? AND d.phase='reported' AND r.version=1`, run.run_id, taskId)
    if (!dep) throw new Error('缺少上游报告')
    return { taskId, dispatchId: dep.dispatch_id, reportVersion: dep.version }
  })
  db.run("INSERT INTO claims VALUES(?,?,'dispatch',?,0)", accountKey(task), id, Date.now())
  db.run(`INSERT INTO dispatches(dispatch_id,run_id,task_id,agent,account,phase,inputs_json,owner_id)
    VALUES(?,?,?,?,?,'claimed',?,?)`, id, run.run_id, task.id, task.agent, task.account, JSON.stringify(inputs), db.ownerId)
  for (const input of inputs) db.run('INSERT INTO dispatch_inputs VALUES(?,?,?,?,?,?)',
    run.run_id, task.id, id, input.taskId, input.dispatchId, input.reportVersion)
  db.run("UPDATE tasks SET status='running',version=version+1 WHERE run_id=? AND task_id=?", run.run_id, task.id)
  db.event(run.run_id, 'dispatch.created', { taskId: task.id, account: task.account, agent: task.agent }, id)
  return id
}

export function prepare(db, id) {
  const d = db.get(`SELECT d.*,r.project_id,r.policy_json,r.state,r.plan_json FROM dispatches d
    JOIN runs r USING(run_id) WHERE dispatch_id=? AND d.released_at IS NULL AND phase='claimed'`, id)
  if (!d || d.state !== 'running') return
  const config = policy(db, d.project_id)
  const pinned = JSON.parse(d.policy_json)
  const task = JSON.parse(d.plan_json).tasks.find(t => t.id === d.task_id)
  const inputs = new Map()
  const expected = JSON.parse(d.inputs_json)
  for (const input of db.all(`SELECT i.needs_id,i.source_dispatch_id,i.report_version,d.account,r.output,r.payload_digest FROM dispatch_inputs i
    JOIN dispatches d ON i.source_dispatch_id=d.dispatch_id JOIN reports r ON r.dispatch_id=d.dispatch_id
    AND r.version=i.report_version WHERE i.dispatch_id=?`, id)) {
    if (input.account !== d.account && (!config.allowCrossAccount || !pinned?.allowCrossAccount)) throw new Error('跨账号授权已撤销')
    if (!expected.some(row => row.taskId === input.needs_id && row.dispatchId === input.source_dispatch_id &&
      row.reportVersion === input.report_version)) throw new Error('报告来源不一致')
    if (digest(input.output) !== input.payload_digest) throw new Error('报告摘要不一致')
    inputs.set(input.needs_id, input.output)
  }
  if (!pinned || pinned.root !== config.root || inputs.size !== expected.length ||
      inputs.size !== task.dependsOn.length || task.dependsOn.some(key => !inputs.has(key))) throw new Error('无法核实运行来源')
  db.run("UPDATE dispatches SET phase='starting',owner_id=?,started_at=? WHERE dispatch_id=?", db.ownerId, Date.now(), id)
  db.event(d.run_id, 'dispatch.starting', { ownerId: db.ownerId }, id)
  return { task, inputs: Object.fromEntries(inputs), cwd: config.root }
}

export function settle(db, id, output, error) {
  return db.write(() => {
    const d = db.get('SELECT * FROM dispatches WHERE dispatch_id=?', id)
    const receipt = { dispatchId:id, reportVersion:1 }
    if (d?.phase === 'reported' && !error && typeof output === 'string' &&
        db.get('SELECT payload_digest FROM reports WHERE dispatch_id=?', id)?.payload_digest === digest(output)) return receipt
    if (!d || d.owner_id !== db.ownerId) throw new Error('STALE_DISPATCH')
    if (d.released_at || !['claimed', 'starting', 'running'].includes(d.phase)) throw new Error('STALE_DISPATCH')
    const cancel = db.get('SELECT state FROM runs WHERE run_id=?', d.run_id).state === 'cancelling'
    const status = cancel ? 'cancelled' : error ? 'failed' : 'completed'
    if (status === 'completed') {
      if (d.phase !== 'running' || typeof output !== 'string' || !output.trim()) throw new Error('报告不合法')
      db.run('INSERT INTO reports VALUES(?,1,?,?,?)', id, id, digest(output), output)
    }
    release(db, d, status === 'completed' ? 'reported' : status)
    db.run('UPDATE tasks SET status=?,error=?,version=version+1 WHERE run_id=? AND task_id=?',
      status, error || null, d.run_id, d.task_id)
    db.event(d.run_id, 'task.' + status, { taskId: d.task_id }, id)
    advance(db, d.run_id)
    return status === 'completed' ? receipt : { dispatchId:id, status }
  })
}

export function control(db, project, command) {
  const { action, runId: id, requestId, expectedState, expectedControlSequence, planVersion, dispatchId, evidence } = command
  const { taskId, expectedStatus } = command
  const intent = [action, id, expectedState, expectedControlSequence, planVersion, dispatchId, evidence, taskId, expectedStatus]
  return db.receipt(project, 'control', requestId, intent, (_, repos) => {
    const run = getRun(db, project, id)
    if (run.state !== expectedState || run.control_sequence !== expectedControlSequence || run.plan_version !== planVersion) {
      throw new Error('STALE_CONTROL')
    }
    if (terminal.has(run.state)) throw new Error('运行已结束')
    let next = run.state
    if (action === 'pause' && next === 'running') next = 'pausing'
    else if (action === 'resume' && next === 'paused') {
      const config = policy(db, project)
      if (!run.policy_json || JSON.parse(run.policy_json).version !== config.version) throw new Error('策略已变化，不能直接继续')
      const saved = db.all('SELECT * FROM run_repositories WHERE run_id=? ORDER BY repo_id', id)
      if (!saved.length || saved.length !== repos.length || saved.some((s,i) =>
        s.binding_version !== repos[i].binding_version || s.checkout_path !== repos[i].checkout_path ||
        s.base_ref !== repos[i].ref || s.dirty !== repos[i].dirty)) throw new Error('仓库基线已变化')
      if (!db.get(`SELECT 1 FROM tasks t LEFT JOIN dispatches d ON t.run_id=d.run_id AND t.task_id=d.task_id
        AND d.released_at IS NULL WHERE t.run_id=? AND (t.status='ready' OR d.phase='claimed')`, id)) {
        throw new Error('没有可安全继续的工作')
      }
      next = 'running'
    } else if (action === 'retry' && ['running','paused'].includes(next)) {
      const d = db.get('SELECT * FROM dispatches WHERE run_id=? AND task_id=? ORDER BY rowid DESC LIMIT 1', id, taskId)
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
      for (const d of db.all("SELECT * FROM dispatches WHERE run_id=? AND phase='claimed' AND released_at IS NULL", id)) {
        release(db, d, 'cancelled')
      }
      db.run(`UPDATE tasks SET status='cancelled',version=version+1 WHERE run_id=? AND status IN ('pending','ready','running')
        AND NOT EXISTS(SELECT 1 FROM dispatches d WHERE d.run_id=tasks.run_id AND d.task_id=tasks.task_id AND d.released_at IS NULL)`, id)
    } else if (action === 'resolve') {
      const d = db.get("SELECT * FROM dispatches WHERE run_id=? AND dispatch_id=? AND phase='uncertain' AND released_at IS NULL", id, dispatchId)
      if (!d || d.task_id !== taskId || expectedStatus !== 'uncertain' || !evidence?.trim()) throw new Error('需要待核对派发和已确认停止的证据')
      release(db, d, 'failed')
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
