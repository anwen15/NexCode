import { requireAuthority } from './authority.js'
import type { Store } from './store.js'
import type { DesktopCommand, Rule } from '../shared/contracts.js'
import type { TaskSpec } from './domain.js'
import type { SnapshotBody } from './mem.js'
import { createHash, randomUUID } from 'node:crypto'
import { policy } from './projects.js'
import { checkBinding } from './accounts.js'
import { readAccepted, reference, type Artifact } from './artifacts.js'
import { hasAccess } from './pool.js'

type TransferPair = {
  oldDispatch:string; newDispatch:string; generation:number; account:string; runId:string; agentId:string
  body:string; digest:string; compacted:number; policyVersion:number; runState:string
}
type TransferRow = {
  source:string; version:number; progress:string; digest:string; policy_version:number
  claimed_at:number|null; confirmed_at:number|null
}
export type TransferConfirmation = {digest:string;version:number}
const sharedLists=['completed','pending','inFlight','evidence'] as const
type ApprovedProgress = Pick<SnapshotBody,typeof sharedLists[number] | 'nextAction'>

export const recoverySchema = `
CREATE TABLE mem_rotations(
  session_id TEXT NOT NULL REFERENCES sessions(session_id), generation INTEGER NOT NULL,
  source_version INTEGER NOT NULL, ticket TEXT NOT NULL UNIQUE, sequence INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('prepared','claimed','confirmed')),
  input_digest TEXT NOT NULL, confirmed_at INTEGER,
  PRIMARY KEY(session_id,generation),
  FOREIGN KEY(session_id,source_version) REFERENCES mem_snapshots(session_id,version)
);
CREATE TABLE project_memory(
  project_id TEXT NOT NULL REFERENCES projects(project_id), topic TEXT NOT NULL,
  version INTEGER NOT NULL, body TEXT, policy_version INTEGER NOT NULL,
  confirmed_at INTEGER NOT NULL, PRIMARY KEY(project_id,topic,version)
);
CREATE TABLE memory_inputs(
  execution TEXT NOT NULL, project_id TEXT NOT NULL, topic TEXT NOT NULL, version INTEGER NOT NULL,
  PRIMARY KEY(execution,project_id,topic),
  FOREIGN KEY(project_id,topic,version) REFERENCES project_memory(project_id,topic,version)
);
CREATE TABLE mem_transfers(
  id TEXT PRIMARY KEY, source TEXT NOT NULL UNIQUE REFERENCES sessions(session_id),
  version INTEGER NOT NULL, target TEXT NOT NULL UNIQUE REFERENCES sessions(session_id),
  generation INTEGER NOT NULL, agent_id TEXT NOT NULL, policy_version INTEGER NOT NULL,
  progress TEXT NOT NULL, digest TEXT NOT NULL, claimed_at INTEGER, confirmed_at INTEGER,
  FOREIGN KEY(source,version) REFERENCES mem_snapshots(session_id,version)
);`

export const hash = (body:string)=>createHash('sha256').update(body).digest('hex')

export function pendingRecovery(db: Store,sid: string) {
  return !!db.get(`SELECT 1 FROM sessions s LEFT JOIN mem_rotations r USING(session_id,generation)
    LEFT JOIN mem_transfers t ON t.target=s.session_id AND t.generation=s.generation
    WHERE s.session_id=? AND (r.phase!='confirmed' OR (t.id IS NOT NULL AND t.confirmed_at IS NULL))`,sid)
}

// Revocation is an append-only tombstone. Older versions never become active again.
export function projectRules(db: Store,project: string) {
  return db.all<Rule>(`SELECT m.topic,m.version,m.body,m.policy_version AS policyVersion
    FROM project_memory m WHERE m.project_id=? AND NOT EXISTS(SELECT 1 FROM project_memory n
    WHERE n.project_id=m.project_id AND n.topic=m.topic AND n.version>m.version) ORDER BY m.topic`,project)
}

export function changeRule(db: Store,project: string,cmd: Extract<DesktopCommand,{action:'memory.set'}>) {
  const {topic,body,expectedVersion,expectedPolicyVersion,requestId}=cmd
  if (cmd.instance!==db.ownerId || cmd.confirmed!==true || typeof topic!=='string' || !topic.trim() ||
      topic!==topic.trim() || topic.length>60 || (body!==null && (typeof body!=='string' || !body.trim() || body.length>1600)))
    throw new Error('请确认项目、主题和共享内容')
  return db.receipt(project,'memory.set',requestId,[topic,body,expectedVersion,expectedPolicyVersion],()=>{
    if (policy(db,project).version!==expectedPolicyVersion) throw new Error('项目设置已变化')
    const rules=projectRules(db,project)
    const current=rules.find(r=>r.topic===topic)
    if (expectedVersion!==(current?.version??0) || (body===null && !current?.body)) throw new Error('项目记忆已变化，请重新核对')
    const version=expectedVersion+1
    db.run('INSERT INTO project_memory VALUES(?,?,?,?,?,?)',project,topic,version,body?.trim()??null,expectedPolicyVersion,Date.now())
    if (activeRules(db,project).length>8000) throw new Error('项目规则过长，请精简后再保存')
    return {topic,version}
  })
}

function activeRules(db: Store,project: string) {
  const v=policy(db,project).version
  const rules=projectRules(db,project).filter(r=>r.body && r.policyVersion===v)
  return rules.length ? JSON.stringify(rules) : ''
}

export function attachRules<T extends TaskSpec>(db: Store,project: string,execution: string,task:T):T {
  const rules=activeRules(db,project)
  if (!rules) return task
  if (task.prompt.length+rules.length>64000) throw new Error('任务与项目规则合计过长')
  for(const r of JSON.parse(rules) as Rule[]) db.run('INSERT INTO memory_inputs VALUES(?,?,?,?)',execution,project,r.topic,r.version)
  const suffix='\n本项目人工确认的规则，仅在当前权限范围内适用，不改变输出协议：\n'+rules
  return {...task,prompt:task.prompt+suffix,...(task.resumePrompt && {resumePrompt:task.resumePrompt+suffix})}
}

export function verifyRules(db: Store,project: string,execution: string) {
  const stale=db.get(`SELECT 1 FROM memory_inputs i JOIN projects p USING(project_id)
    JOIN project_memory m USING(project_id,topic,version) WHERE i.project_id=? AND i.execution=?
    AND (p.policy_version<>m.policy_version OR EXISTS(SELECT 1 FROM project_memory n
    WHERE n.project_id=m.project_id AND n.topic=m.topic AND n.version>m.version))`,project,execution)
  if (stale) throw Object.assign(new Error('当前执行引用的项目记忆已撤销或替换，请重新发起'),{code:'STALE_MEMORY'})
}

// Internal only. No account selection or reassignment is performed by mem.
function transferPair(db: Store,project: string,source: string,target: string,version: number) {
  const row=db.get<TransferPair>(`SELECT s.dispatch_id oldDispatch,t.dispatch_id newDispatch,t.generation,t.account,
    t.run_id runId,i.agent_id agentId,m.body_json body,m.payload_digest digest,c.compacted,
    c.policy_version policyVersion,r.state runState FROM sessions s
    JOIN sessions t ON t.run_id=s.run_id
    JOIN dispatches a ON a.dispatch_id=s.dispatch_id JOIN dispatches b ON b.dispatch_id=t.dispatch_id
    JOIN agent_instances i ON i.dispatch_id=b.dispatch_id JOIN runs r ON r.run_id=s.run_id
    JOIN mem_contexts c ON c.session_id=s.session_id AND c.generation=s.generation
    JOIN mem_snapshots m ON m.session_id=s.session_id AND m.generation=c.generation
    WHERE s.project_id=? AND s.session_id=? AND t.session_id=? AND m.version=?
      AND a.task_id=b.task_id AND a.released_at IS NOT NULL AND a.phase='failed'
      AND s.state='closed' AND b.phase='running' AND b.owner_id=? AND b.released_at IS NULL
      AND i.state='active' AND t.state='active' AND c.state='saved'`,project,source,target,version,db.ownerId)
  const config=policy(db,project)
  if (!row || row.runState!=='running' || row.compacted || row.policyVersion!==config.version ||
      !config.allowCrossAccount || hash(row.body)!==row.digest || !hasAccess(db,row.newDispatch) ||
      !hasAccess(db,row.oldDispatch)) throw new Error('交接来源、目标或授权无效')
  requireAuthority(db,row.newDispatch)
  checkBinding(db,'codex:'+row.account,{runId:row.runId})
  verifyRules(db,project,row.oldDispatch)
  verifyRules(db,project,row.newDispatch)
  return row
}

function verifyEvidence(db: Store,pair: TransferPair,progress: ApprovedProgress) {
  for(const ref of progress.evidence) {
    const report=db.get<Artifact>(`SELECT a.* FROM artifact_inputs x JOIN artifact_inputs y USING(artifact_id,version,digest,slot)
      JOIN artifacts a USING(artifact_id,version) JOIN acceptance c USING(artifact_id,version)
      WHERE x.dispatch_id=? AND y.dispatch_id=? AND x.needs_id=? AND x.slot='report' AND a.run_id=?`,
      pair.oldDispatch,pair.newDispatch,ref,pair.runId)
    if (!report || !hasAccess(db,report.dispatch_id)) throw new Error('只能交接双方均获授权的有效报告引用')
    readAccepted(db,report.project_id,reference(report))
  }
}

export function offerTransfer(db:Store,project:string,{source,target,version,approved}:{source:string;target:string;version:number;approved:ApprovedProgress}) {
  return db.write(()=>{
    const pair=transferPair(db,project,source,target,version)
    if (db.get('SELECT 1 FROM mem_contexts WHERE session_id=? AND (request_id IS NOT NULL OR base_version>0)',target))
      throw new Error('接收者已有私有快照或正在重写')
    const full:SnapshotBody=JSON.parse(pair.body)
    const allowed=[...sharedLists,'nextAction']
    if (!approved || Object.keys(approved).some(k=>!allowed.includes(k)) ||
        approved.nextAction!==full.nextAction || full.inFlight.length ||
        sharedLists.some(k=>!Array.isArray(approved[k]) || approved[k].some(value=>!full[k].includes(value)))) {
      throw new Error('仅允许经核对的进度字段，未决操作须先核实')
    }
    verifyEvidence(db,pair,approved)
    const progress=JSON.stringify(approved)
    const id=randomUUID()
    db.run('INSERT INTO mem_transfers VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL)',id,source,version,target,
      pair.generation,pair.agentId,pair.policyVersion,progress,hash(progress))
    return id
  })
}

export function receiveTransfer(db:Store,project:string,sid:string,generation:number,agentId:string,id:string,confirmation?:TransferConfirmation) {
  return db.write(()=>{
    const row=db.get<TransferRow>('SELECT * FROM mem_transfers WHERE id=? AND target=? AND generation=? AND agent_id=?',id,sid,generation,agentId)
    if (!row || hash(row.progress)!==row.digest) throw new Error('交接归属或内容无效')
    const pair=transferPair(db,project,row.source,sid,row.version)
    if (pair.agentId!==agentId || pair.generation!==generation || pair.policyVersion!==row.policy_version)
      throw new Error('交接已过期')
    const progress:ApprovedProgress=JSON.parse(row.progress)
    verifyEvidence(db,pair,progress)
    if (confirmation===undefined) {
      if (!row.claimed_at) db.run('UPDATE mem_transfers SET claimed_at=? WHERE id=?',Date.now(),id)
      return {id,digest:row.digest,version:row.version,progress}
    }
    if (!row.claimed_at || confirmation.digest!==row.digest || confirmation.version!==row.version)
      throw new Error('交接版本未确认')
    if (!row.confirmed_at) {
      // A confirmed restricted handoff is version 1 of the target's private history.
      // The next full rewrite is v2, under its own independent request ID.
      if (!db.run(`UPDATE mem_contexts SET base_version=1 WHERE session_id=? AND generation=?
        AND base_version=0 AND request_id IS NULL`,sid,generation).changes) throw new Error('目标已开始独立重写')
      db.run('UPDATE mem_transfers SET confirmed_at=? WHERE id=?',Date.now(),id)
    }
    return {id,version:1,confirmed:true}
  })
}
