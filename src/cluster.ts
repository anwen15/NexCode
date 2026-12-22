import { mapRole, bindAuthority, changeAuthority, type Authority } from './authority.js'
import { randomUUID } from 'node:crypto'
import { finishEffects } from './execution.js'
import type { TaskSpec, DispatchRow, RunRow, RunPlan, ReportInput } from './domain.js'
import type { Session, TaskStatus } from '../shared/contracts.js'
import type { Store } from './store.js'
type InstanceState = 'bound'|'starting'|'active'|'draining'|'uncertain'|'stopped'
type RoleRow = {roleId:string; kind:string; taskId:string; taskStatus:TaskStatus; planVersion:number}
type Role = NonNullable<Session['cluster']>['roles'][number] & RoleRow & {account:string|null;agentId:string|null;dispatchId:string|null}
type Attempt = Role['history'][number] & {roleId:string;inputs?:ReportInput[]}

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

export function createRoles(db: Store, runId: string, tasks: TaskSpec[], version = 1) {
  if (version === 1) db.run("INSERT INTO agent_roles VALUES (?,'coordinator','coordinator',NULL,NULL,1)", runId)
  else db.run("UPDATE agent_roles SET plan_version=? WHERE run_id=? AND kind='coordinator'",version,runId)
  for (const task of tasks) {
    db.run("INSERT INTO agent_roles VALUES (?,?,'worker',?,'coordinator',?)", runId, 'worker:' + task.id, task.id, version)
    mapRole(db,runId,task)
  }
}

export function bindInstance(db: Store, runId: string, taskId: string, dispatchId: string) {
  const agentId = randomUUID()
  const roleId = 'worker:' + taskId
  db.run(`INSERT INTO agent_instances(run_id,agent_id,role_id,task_id,dispatch_id,state)
          VALUES(?,?,?,?,?,'bound')`, runId, agentId, roleId, taskId, dispatchId)
  const binding=bindAuthority(db,runId,taskId,dispatchId)
  db.event(runId, 'agent.bound', {roleId,agentId,taskId,...binding}, dispatchId)
  return { roleId, agentId,...binding }
}

// Lifecycle mutations share the dispatch transaction and never operate on a UI row index.
const allowed: Partial<Record<InstanceState, InstanceState[]>> = {
  bound: ['starting','uncertain','stopped'],
  starting: ['active','uncertain','stopped'],
  active: ['draining','uncertain','stopped'],
  draining: ['uncertain','stopped'],
  uncertain: ['stopped']
}

export function transition(db: Store, dispatchId: string, state: InstanceState, reason: string|null = null, endedAt: string|null = null) {
  const item = db.get<{state:InstanceState; run_id:string; role_id:string; agent_id:string;task_id:string}>('SELECT * FROM agent_instances WHERE dispatch_id=?', dispatchId)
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

export function markUncertain(db: Store, dispatchId: string, reason: string) {
  finishEffects(db,dispatchId,'uncertain')
  const d = db.get<DispatchRow>('SELECT * FROM dispatches WHERE dispatch_id=? AND released_at IS NULL',dispatchId)
  if (!d) throw new Error('STALE_DISPATCH')
  // A v4 import already classifies in-flight instances as uncertain.
  if (db.get<{state:InstanceState}>('SELECT state FROM agent_instances WHERE dispatch_id=?',dispatchId)?.state !== 'uncertain') {
    transition(db, dispatchId,'uncertain',reason)
  }
  db.run("UPDATE dispatches SET phase='uncertain' WHERE dispatch_id=?",dispatchId)
  const a=db.get<Authority>('SELECT * FROM role_authority WHERE holder_dispatch=?',dispatchId)
  if (a) {
    if (a.phase==='draining' || a.phase==='restoring') {
      const direction=a.phase==='draining'?'source':'target'
      db.run(`UPDATE handoffs SET state='uncertain' WHERE run_id=? AND role=? AND epoch=? AND state=? AND ${direction}=?`,
        d.run_id,a.role_id,a.epoch,a.phase,dispatchId)
    }
    changeAuthority(db,a,'uncertain',dispatchId)
  }
  db.run("UPDATE tasks SET status='uncertain',version=version+1 WHERE run_id=? AND task_id=?", d.run_id,d.task_id)
  db.run('UPDATE claims SET uncertain=1 WHERE holder=?',dispatchId)
  db.event(d.run_id, 'dispatch.uncertain', {taskId:d.task_id,reason},dispatchId)
}

// A single synchronous read on the owner connection. The cluster never returns prompts or report bodies.
export function inspectCluster(db: Store, project: string, runId: string) {
  const run = db.get<Pick<RunRow,'project_id'|'run_id'|'plan_version'|'plan_json'>>(
    'SELECT project_id,run_id,plan_version,plan_json FROM runs WHERE project_id=? AND run_id=?',project,runId)
  if (!run) throw new Error('找不到项目内的运行')
  const sequence = db.get<{n:number}>('SELECT coalesce(max(sequence),0) n FROM events WHERE run_id=?',runId)!.n
  return clusterView(db,run,JSON.parse(run.plan_json),sequence)
}

export function clusterView(db:Store,run:Pick<RunRow,'project_id'|'run_id'|'plan_version'>,plan:RunPlan,sequence:number) {
  const {project_id:project,run_id:runId}=run
  const roles = db.all<RoleRow>(`SELECT r.role_id roleId,r.kind,r.parent_role_id parentRoleId,r.task_id taskId,
    t.status taskStatus FROM agent_roles r LEFT JOIN tasks t USING(run_id,task_id)
    WHERE r.run_id=? ORDER BY r.rowid`,runId).map((role):Role=>({
    ...role, state:role.kind === 'coordinator' ? 'static' : 'unassigned',
    agentId:null,dispatchId:null,account:null,history:[]
  }))
  const byRole = new Map(roles.map(r=>[r.roleId,r]))
  function roleOf(id: string) {
    const role = byRole.get(id)
    if (!role) throw new Error('缺少集群角色 '+id)
    return role
  }
  if (plan.dynamic) {
    for (const t of plan.tasks) if (t.coordinator) roleOf('worker:'+t.id).kind = 'decision'
    const root = roleOf('coordinator')
    root.account = plan.handoff?.lead ?? plan.tasks[0].account
    root.state = roles.some(r=>r.kind==='decision' && r.taskStatus==='running') ? 'running' :
      roleOf('worker:'+plan.tasks[plan.tasks.length-1].id).taskStatus
  }
  const attempts = db.all<Attempt>(`SELECT i.role_id roleId,i.agent_id agentId,i.dispatch_id dispatchId,
      i.state,i.ended_at endedAt,i.stop_reason stopReason,d.agent,d.account,d.phase,d.started_at startedAt,
      s.session_id sessionId,s.generation,r.version reportVersion,m.epoch,m.role_id authorityRole,
      a.account_id accountId,a.version bindingVersion
    FROM agent_instances i JOIN dispatches d USING(dispatch_id)
    JOIN role_dispatches m ON m.dispatch_id=i.dispatch_id
    LEFT JOIN run_accounts a ON a.run_id=d.run_id AND a.account_key=d.agent||':'||d.account
    LEFT JOIN sessions s ON s.run_id=i.run_id AND s.dispatch_id=i.dispatch_id AND s.project_id=?
    LEFT JOIN artifacts r ON r.dispatch_id=i.dispatch_id AND r.run_id=i.run_id AND r.slot='report'
      AND EXISTS(SELECT 1 FROM acceptance c WHERE c.artifact_id=r.artifact_id AND c.version=r.version)
    WHERE i.run_id=? ORDER BY d.rowid`,project,runId)
  const inputs = new Map<string,ReportInput[]>()
  for (const row of db.all<ReportInput & {dispatch_id:string}>(`SELECT dispatch_id,needs_id taskId,source_dispatch_id dispatchId,version reportVersion
    FROM artifact_inputs WHERE slot='report' AND run_id=? AND dispatch_id IN (SELECT value FROM json_each(?))
    ORDER BY dispatch_id,rowid`,runId,JSON.stringify(attempts.map(a=>a.dispatchId)))) {
    const { dispatch_id, ...ref } = row
    const refs=inputs.get(dispatch_id)??[]
    refs.push(ref)
    inputs.set(dispatch_id,refs)
  }
  for (const attempt of attempts) {
    const role = roleOf(attempt.roleId)
    attempt.inputs = inputs.get(attempt.dispatchId) ?? []
    role.history.push(attempt)
    if (attempt.endedAt === null) Object.assign(role,attempt)
    else if (!role.agentId && !['ready','pending'].includes(role.taskStatus)) role.state = 'stopped'
  }
  return { projectId:project,runId,planVersion:run.plan_version,sequence,
    activeCount:roles.filter(r=>r.state === 'active').length, roles }
}
