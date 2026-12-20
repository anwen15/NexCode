import { randomUUID } from 'node:crypto'

export const clusterSchema = `
ALTER TABLE projects ADD COLUMN directory_id TEXT;
CREATE TABLE agent_roles (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  role_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('coordinator','worker')),
  task_id TEXT,
  parent_role_id TEXT,
  plan_version INTEGER NOT NULL,
  PRIMARY KEY(run_id,role_id),
  UNIQUE(run_id,task_id),
  UNIQUE(run_id,role_id,task_id),
  FOREIGN KEY(run_id,task_id) REFERENCES tasks(run_id,task_id),
  FOREIGN KEY(run_id,parent_role_id) REFERENCES agent_roles(run_id,role_id),
  CHECK((kind='coordinator' AND role_id='coordinator' AND parent_role_id IS NULL AND task_id IS NULL)
     OR (kind='worker' AND task_id IS NOT NULL AND role_id='worker:'||task_id AND parent_role_id IS 'coordinator'))
);
CREATE TABLE agent_instances (
  run_id TEXT NOT NULL, agent_id TEXT NOT NULL, role_id TEXT NOT NULL,
  task_id TEXT NOT NULL, dispatch_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('bound','starting','active','draining','uncertain','stopped')),
  ended_at TEXT, stop_reason TEXT,
  PRIMARY KEY(run_id,agent_id),
  FOREIGN KEY(run_id,role_id,task_id) REFERENCES agent_roles(run_id,role_id,task_id),
  FOREIGN KEY(run_id,task_id,dispatch_id) REFERENCES dispatches(run_id,task_id,dispatch_id),
  CHECK((state='stopped') = (ended_at IS NOT NULL))
);
CREATE UNIQUE INDEX one_current_instance ON agent_instances(run_id,role_id) WHERE ended_at IS NULL;

INSERT INTO agent_roles SELECT run_id,'coordinator','coordinator',NULL,NULL,plan_version FROM runs;
INSERT INTO agent_roles
 SELECT run_id,'worker:'||task_id,'worker',task_id,'coordinator',plan_version FROM tasks JOIN runs USING(run_id);
INSERT INTO agent_instances
 SELECT run_id,'legacy:'||dispatch_id,'worker:'||task_id,task_id,dispatch_id,
        CASE WHEN released_at IS NOT NULL THEN 'stopped'
             WHEN phase='claimed' THEN 'bound' ELSE 'uncertain' END,
        released_at, CASE WHEN released_at IS NOT NULL THEN phase END
 FROM dispatches ORDER BY rowid;
`

export function createRoles(db, runId, tasks, version = 1) {
  if (version === 1) db.run("INSERT INTO agent_roles VALUES (?,'coordinator','coordinator',NULL,NULL,1)", runId)
  else db.run("UPDATE agent_roles SET plan_version=? WHERE run_id=? AND kind='coordinator'",version,runId)
  for (const task of tasks) {
    db.run("INSERT INTO agent_roles VALUES (?,?,'worker',?,'coordinator',?)", runId, 'worker:' + task.id, task.id, version)
  }
}

export function bindInstance(db, runId, taskId, dispatchId) {
  const agentId = randomUUID()
  const roleId = 'worker:' + taskId
  db.run(`INSERT INTO agent_instances(run_id,agent_id,role_id,task_id,dispatch_id,state)
          VALUES(?,?,?,?,?,'bound')`, runId, agentId, roleId, taskId, dispatchId)
  db.event(runId, 'agent.bound', {roleId,agentId,taskId}, dispatchId)
  return { roleId, agentId }
}

// Lifecycle mutations share the dispatch transaction and never operate on a UI row index.
const allowed = {
  bound: ['starting','uncertain','stopped'],
  starting: ['active','uncertain','stopped'],
  active: ['draining','uncertain','stopped'],
  draining: ['uncertain','stopped'],
  uncertain: ['stopped']
}

export function transition(db, dispatchId, state, reason = null, endedAt = null) {
  const item = db.get('SELECT * FROM agent_instances WHERE dispatch_id=?', dispatchId)
  if (!item || !allowed[item.state]?.includes(state)) throw new Error('STALE_INSTANCE')
  if (state === 'stopped' && (!reason || !endedAt)) throw new Error('缺少停止证据')
  const result = db.run(`UPDATE agent_instances SET state=?,ended_at=?,stop_reason=?
    WHERE dispatch_id=? AND state=? AND ended_at IS NULL`, state,endedAt,reason,dispatchId,item.state)
  if (result.changes !== 1) throw new Error('STALE_INSTANCE')
  db.run("UPDATE sessions SET state=? WHERE dispatch_id=? AND kind='worker'",state === 'stopped' ? 'closed' : state,dispatchId)
  db.event(item.run_id, 'agent.' + state, {
    roleId:item.role_id, agentId:item.agent_id, taskId:item.task_id, reason
  },dispatchId)
}

export function markUncertain(db, dispatchId, reason) {
  const d = db.get('SELECT * FROM dispatches WHERE dispatch_id=? AND released_at IS NULL',dispatchId)
  if (!d) throw new Error('STALE_DISPATCH')
  // A v4 import already classifies in-flight instances as uncertain.
  if (db.get('SELECT state FROM agent_instances WHERE dispatch_id=?',dispatchId).state !== 'uncertain') {
    transition(db, dispatchId,'uncertain',reason)
  }
  db.run("UPDATE dispatches SET phase='uncertain' WHERE dispatch_id=?",dispatchId)
  db.run("UPDATE handoffs SET state='uncertain' WHERE source=? OR target=?",dispatchId,dispatchId)
  db.run("UPDATE tasks SET status='uncertain',version=version+1 WHERE run_id=? AND task_id=?", d.run_id,d.task_id)
  db.run('UPDATE claims SET uncertain=1 WHERE holder=?',dispatchId)
  db.event(d.run_id, 'dispatch.uncertain', {taskId:d.task_id,reason},dispatchId)
}

// A single synchronous read on the owner connection. The cluster never returns prompts or report bodies.
export function inspectCluster(db, project, runId) {
  const run = db.get('SELECT plan_version,plan_json FROM runs WHERE project_id=? AND run_id=?',project,runId)
  if (!run) throw new Error('找不到项目内的运行')
  const roles = db.all(`SELECT r.role_id roleId,r.kind,r.parent_role_id parentRoleId,r.task_id taskId,
    t.status taskStatus FROM agent_roles r LEFT JOIN tasks t USING(run_id,task_id)
    WHERE r.run_id=? ORDER BY r.rowid`,runId).map(role=>({
    ...role, state:role.kind === 'coordinator' ? 'static' : 'unassigned',
    agentId:null,dispatchId:null,account:null,history:[]
  }))
  const byRole = new Map(roles.map(r=>[r.roleId,r]))
  const plan = JSON.parse(run.plan_json)
  if (plan.dynamic) {
    for (const t of plan.tasks) if (t.coordinator) byRole.get('worker:'+t.id).kind = 'decision'
    const root = byRole.get('coordinator')
    root.account = plan.handoff?.lead ?? plan.tasks[0].account
    root.state = roles.some(r=>r.kind==='decision' && r.taskStatus==='running') ? 'running' :
      byRole.get('worker:'+plan.tasks.at(-1).id).taskStatus
  }
  const attempts = db.all(`SELECT i.role_id roleId,i.agent_id agentId,i.dispatch_id dispatchId,
      i.state,i.ended_at endedAt,i.stop_reason stopReason,d.agent,d.account,d.phase,d.started_at startedAt,
      s.session_id sessionId,s.generation,r.version reportVersion,
      a.account_id accountId,a.version bindingVersion
    FROM agent_instances i JOIN dispatches d USING(dispatch_id)
    LEFT JOIN run_accounts a ON a.run_id=d.run_id AND a.account_key=d.agent||':'||d.account
    LEFT JOIN sessions s ON s.run_id=i.run_id AND s.dispatch_id=i.dispatch_id AND s.project_id=?
    LEFT JOIN reports r ON r.dispatch_id=i.dispatch_id AND r.version=1
    WHERE i.run_id=? ORDER BY d.rowid`,project,runId)
  const inputs = new Map()
  for (const row of db.all(`SELECT dispatch_id,needs_id taskId,source_dispatch_id dispatchId,report_version reportVersion
    FROM dispatch_inputs WHERE run_id=? ORDER BY rowid`,runId)) {
    const { dispatch_id, ...ref } = row
    if (!inputs.has(dispatch_id)) inputs.set(dispatch_id,[])
    inputs.get(dispatch_id).push(ref)
  }
  for (const attempt of attempts) {
    const role = byRole.get(attempt.roleId)
    attempt.inputs = inputs.get(attempt.dispatchId) ?? []
    role.history.push(attempt)
    if (attempt.endedAt === null) Object.assign(role,attempt)
    else if (!role.agentId && !['ready','pending'].includes(role.taskStatus)) role.state = 'stopped'
  }
  const sequence = db.get('SELECT coalesce(max(sequence),0) n FROM events WHERE run_id=?',runId).n
  return { projectId:project,runId,planVersion:run.plan_version,sequence,
    activeCount:roles.filter(r=>r.state === 'active').length, roles }
}
