import { requireAuthority } from './authority.js'
import type { Store } from './store.js'
import type { ChangeSet } from './worktrees.js'
import type { DispatchRow, TaskSpec, ReportInput, RunRow } from './domain.js'
import { checkBinding } from './accounts.js'
import { accountKey } from './workflow.js'
import { policy } from './projects.js'
import { hasAccess } from './pool.js'
import { verifyRules } from './memory-store.js'
import { failure, reportInputs, taskOf } from './domain.js'
import { createHash, randomUUID } from 'node:crypto'

export type Kind='report'|'patch'|'test-result'
export type ArtifactRef={
  projectId:string;runId:string;taskId:string;dispatchId:string;artifactId:string;version:number
  kind:Kind;digest:string;sizeBytes:number;contentRef:string
}
type Producer={project_id:string;run_id:string;task_id:string;dispatch_id:string;definition:number}
export type Artifact=Producer & {
  artifact_id:string;version:number;slot:string;kind:Kind;content_ref:string;content:Uint8Array
  digest:string;size_bytes:number;verified:number;submission_digest:string;submission:number
}
const hash=(value:string|Uint8Array)=>createHash('sha256').update(value).digest('hex')

export const artifactSchema=`
ALTER TABLE reports RENAME TO legacy_reports;
ALTER TABLE dispatch_inputs RENAME TO legacy_dispatch_inputs;
ALTER TABLE dispatches ADD COLUMN task_version INTEGER;
UPDATE dispatches AS d SET task_version=(SELECT version FROM tasks WHERE run_id=d.run_id AND task_id=d.task_id)
 WHERE released_at IS NULL;
CREATE TABLE artifacts (
  project_id TEXT NOT NULL,run_id TEXT NOT NULL,task_id TEXT NOT NULL,dispatch_id TEXT NOT NULL,
  definition INTEGER NOT NULL CHECK(definition>0),slot TEXT NOT NULL,
  artifact_id TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>0),
  kind TEXT NOT NULL CHECK(kind=slot AND kind IN ('report','patch','test-result')),
  submission INTEGER NOT NULL CHECK(submission>0),submission_digest TEXT NOT NULL,
  content_ref TEXT NOT NULL UNIQUE,content BLOB NOT NULL,digest TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK(size_bytes=length(content)),verified INTEGER NOT NULL CHECK(verified IN (0,1)),
  PRIMARY KEY(artifact_id,version), UNIQUE(dispatch_id,slot,submission),
  UNIQUE(run_id,task_id,definition,slot,artifact_id,version),
  UNIQUE(run_id,task_id,dispatch_id,slot,artifact_id,version,digest),
  FOREIGN KEY(project_id,run_id) REFERENCES runs(project_id,run_id),
  FOREIGN KEY(run_id,task_id,dispatch_id) REFERENCES dispatches(run_id,task_id,dispatch_id)
);
CREATE TABLE acceptance (
  run_id TEXT NOT NULL,task_id TEXT NOT NULL,definition INTEGER NOT NULL,slot TEXT NOT NULL,
  artifact_id TEXT NOT NULL,version INTEGER NOT NULL,current INTEGER NOT NULL CHECK(current IN (0,1)),
  PRIMARY KEY(artifact_id,version),
  FOREIGN KEY(run_id,task_id,definition,slot,artifact_id,version)
    REFERENCES artifacts(run_id,task_id,definition,slot,artifact_id,version)
);
CREATE UNIQUE INDEX current_output ON acceptance(run_id,task_id,definition,slot) WHERE current=1;
CREATE TABLE artifact_inputs (
  run_id TEXT NOT NULL,task_id TEXT NOT NULL,dispatch_id TEXT NOT NULL,needs_id TEXT NOT NULL,
  slot TEXT NOT NULL,source_dispatch_id TEXT NOT NULL,artifact_id TEXT NOT NULL,version INTEGER NOT NULL,digest TEXT NOT NULL,
  candidate_digest TEXT CHECK((slot='patch' AND candidate_digest IS NOT NULL) OR (slot='report' AND candidate_digest IS NULL)),
  PRIMARY KEY(dispatch_id,needs_id,slot),
  FOREIGN KEY(run_id,task_id,dispatch_id) REFERENCES dispatches(run_id,task_id,dispatch_id),
  FOREIGN KEY(run_id,task_id,needs_id) REFERENCES deps(run_id,task_id,needs_id),
  FOREIGN KEY(run_id,needs_id,source_dispatch_id,slot,artifact_id,version,digest)
    REFERENCES artifacts(run_id,task_id,dispatch_id,slot,artifact_id,version,digest)
);
CREATE INDEX artifact_consumers ON artifact_inputs(artifact_id,version);
CREATE TABLE reviews (
  run_id TEXT NOT NULL,task_id TEXT NOT NULL,dispatch_id TEXT NOT NULL,
  candidate_digest TEXT NOT NULL,policy_version INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('pass','fail')),
  evidence_id TEXT NOT NULL,evidence_version INTEGER NOT NULL,
  PRIMARY KEY(dispatch_id,candidate_digest),
  FOREIGN KEY(run_id,task_id,dispatch_id) REFERENCES dispatches(run_id,task_id,dispatch_id),
  FOREIGN KEY(evidence_id,evidence_version) REFERENCES acceptance(artifact_id,version)
);
CREATE TRIGGER preserve_acceptance BEFORE UPDATE ON acceptance WHEN
  OLD.current<>1 OR NEW.current<>0 OR OLD.artifact_id<>NEW.artifact_id OR OLD.version<>NEW.version
  BEGIN SELECT RAISE(ABORT,'immutable acceptance'); END;
CREATE TRIGGER retain_acceptance BEFORE DELETE ON acceptance BEGIN SELECT RAISE(ABORT,'retained acceptance'); END;
CREATE VIEW reports AS
  SELECT a.dispatch_id,a.version,a.content_ref request_id,a.digest payload_digest,CAST(a.content AS TEXT) output,
    a.run_id,a.task_id,a.project_id,a.artifact_id,a.size_bytes
  FROM artifacts a JOIN acceptance c USING(artifact_id,version)
  JOIN agent_roles role ON role.run_id=a.run_id AND role.task_id=a.task_id AND role.plan_version=a.definition
  WHERE a.slot='report' AND c.current=1 AND a.verified=1;
CREATE VIEW dispatch_inputs AS
  SELECT rowid AS rowid,run_id,task_id,dispatch_id,needs_id,source_dispatch_id,version report_version
  FROM artifact_inputs WHERE slot='report';
`+['artifacts','artifact_inputs','reviews'].map(table=>`
CREATE TRIGGER immutable_${table} BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'immutable ${table}'); END;
CREATE TRIGGER retain_${table} BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'retained ${table}'); END;
`).join('')

function producer(db:Store,dispatch:string) {
  const p=db.get<Producer>(`SELECT r.project_id,d.run_id,d.task_id,d.dispatch_id,a.plan_version definition
    FROM dispatches d JOIN runs r USING(run_id) JOIN agent_roles a USING(run_id,task_id)
    WHERE d.dispatch_id=?`,dispatch)
  if (!p) throw new Error('缺少交付来源')
  return p
}

export function reference(a:Artifact):ArtifactRef {
  return {projectId:a.project_id,runId:a.run_id,taskId:a.task_id,dispatchId:a.dispatch_id,
    artifactId:a.artifact_id,version:a.version,kind:a.kind,digest:a.digest,sizeBytes:a.size_bytes,contentRef:a.content_ref}
}

export function contentOf(a:Artifact) {
  if (!a.verified || a.content.byteLength!==a.size_bytes || hash(a.content)!==a.digest) throw new Error('交付物摘要或长度不匹配')
  return Buffer.from(a.content).toString('utf8')
}

// Only Host code allocates storage keys. The producer, slot and sequence identify a retry.
function append(db:Store,p:Producer,kind:Kind,body:string,submission:number,submitted:string,legacy?:{valid:boolean}) {
  if (!db.db.isTransaction || !Number.isSafeInteger(submission) || submission<1) throw new Error('无效交付提交')
  const bytes=Buffer.from(body,'utf8'), digest=hash(bytes)
  const prior=legacy && db.get<Artifact>('SELECT * FROM artifacts WHERE dispatch_id=? AND slot=? AND submission=?',p.dispatch_id,kind,submission)
  if (prior) {
    if (prior.submission_digest!==submitted || prior.digest!==digest) throw new Error('ARTIFACT_CONFLICT')
    return prior
  }
  if (!legacy && db.get('SELECT 1 FROM artifacts WHERE dispatch_id=? AND slot=? AND submission>?',p.dispatch_id,kind,submission))
    throw new Error('交付提交序号已过期')
  const id=hash(JSON.stringify([p.project_id,p.run_id,p.task_id,p.definition,kind,legacy?p.dispatch_id:null]))
  const version=legacy ? submission : db.get<{n:number}>(`SELECT coalesce(max(version),0)+1 n FROM artifacts
    WHERE run_id=? AND task_id=? AND definition=? AND slot=?`,p.run_id,p.task_id,p.definition,kind)!.n
  const key=randomUUID()
  db.run(`INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    p.project_id,p.run_id,p.task_id,p.dispatch_id,p.definition,kind,id,version,kind,submission,submitted,
    key,bytes,digest,bytes.byteLength,legacy && !legacy.valid?0:1)
  return db.get<Artifact>('SELECT * FROM artifacts WHERE content_ref=?',key)!
}

export function submitArtifact(db:Store,project:string,dispatch:string,kind:Kind,body:string,submission=1,submitted=hash(body)) {
  const p=producer(db,dispatch)
  if (p.project_id!==project || typeof body!=='string' || !body.trim() || !body.isWellFormed() ||
      Buffer.byteLength(body)>4*1024*1024) throw new Error('交付来源或正文无效')
  const prior=db.get<Artifact>('SELECT * FROM artifacts WHERE dispatch_id=? AND slot=? AND submission=?',dispatch,kind,submission)
  if (prior) {
    if (prior.submission_digest!==submitted || prior.digest!==hash(body)) throw new Error('ARTIFACT_CONFLICT')
    contentOf(prior)
    return prior
  }
  const d=db.get<DispatchRow>(`SELECT d.* FROM dispatches d JOIN tasks t USING(run_id,task_id) JOIN runs r USING(run_id)
    WHERE dispatch_id=? AND d.task_version=t.version AND t.status='running' AND r.state IN ('running','pausing')`,dispatch)
  if (!d || d.owner_id!==db.ownerId || d.released_at || d.phase!=='running' || !hasAccess(db,dispatch)) throw new Error('STALE_DISPATCH')
  requireAuthority(db,dispatch)
  checkBinding(db,accountKey(d),{runId:p.run_id})
  verifyRules(db,project,dispatch)
  return append(db,p,kind,body,submission,submitted)
}

// Called only by the settlement, review and migration transactions.
export function acceptArtifact(db:Store,ref:ArtifactRef) {
  const a=db.get<Artifact>('SELECT * FROM artifacts WHERE artifact_id=? AND version=?',ref.artifactId,ref.version)
  if (!db.db.isTransaction || !a || !matches(a,ref)) throw new Error('交付引用不匹配')
  contentOf(a)
  if (db.get('SELECT 1 FROM acceptance WHERE artifact_id=? AND version=?',a.artifact_id,a.version)) return
  if (a.kind==='patch') {
    const votes=db.get(`SELECT 1 FROM reviews r JOIN artifact_inputs i ON i.dispatch_id=r.dispatch_id
      AND i.candidate_digest=r.candidate_digest JOIN reports e ON e.artifact_id=r.evidence_id AND e.version=r.evidence_version
      WHERE r.decision='pass' AND i.artifact_id=? AND i.version=? AND i.slot='patch'
      GROUP BY r.candidate_digest,r.policy_version HAVING count(DISTINCT r.task_id)=2`,a.artifact_id,a.version)
    if (!votes) throw new Error('补丁尚未通过两份独立复核')
  }
  const args=[a.run_id,a.task_id,a.definition,a.slot] as const
  if (db.get('SELECT 1 FROM acceptance WHERE run_id=? AND task_id=? AND definition=? AND slot=? AND current=1 AND version>=?',...args,a.version))
    throw new Error('不能覆盖已接受的新版本')
  db.run('UPDATE acceptance SET current=0 WHERE run_id=? AND task_id=? AND definition=? AND slot=? AND current=1',...args)
  db.run('INSERT INTO acceptance VALUES(?,?,?,?,?,?,1)',...args,a.artifact_id,a.version)
}

function matches(a:Artifact,ref:ArtifactRef) {
  const expected=reference(a)
  return (Object.keys(expected) as (keyof ArtifactRef)[]).every(k=>expected[k]===ref[k])
}

export function readAccepted(db:Store,project:string,ref:ArtifactRef) {
  const a=db.get<Artifact>(`SELECT a.* FROM artifacts a JOIN acceptance c USING(artifact_id,version)
    WHERE a.project_id=? AND a.artifact_id=? AND a.version=?`,project,ref.artifactId,ref.version)
  if (!a || !matches(a,ref)) throw new Error('未获准的交付引用')
  const d=db.get<DispatchRow>('SELECT * FROM dispatches WHERE dispatch_id=?',a.dispatch_id)
  if (!d || !hasAccess(db,a.dispatch_id)) throw new Error('交付授权已撤销')
  checkBinding(db,accountKey(d),{runId:a.run_id})
  verifyRules(db,project,a.dispatch_id)
  return contentOf(a)
}

// An independent review is a separate candidate on an already reported source.
// It cannot rewrite the report, replace local test evidence or contribute patch votes.
export function stageDelegatedReview(db:Store,id:string,source:ArtifactRef,body:string) {
  const row=db.get(`SELECT 1 FROM delegations WHERE id=? AND project_id=? AND run_id=? AND source_id=?
    AND source_version=? AND cancelled=0 AND (terminal IS NULL OR (state='evidence' AND terminal='completed'))`,
    id,source.projectId,source.runId,source.artifactId,source.version)
  const current=currentReport(db,source.runId,source.taskId)
  if (!row || !matches(current,source) || !body.trim() || !body.isWellFormed() || Buffer.byteLength(body)>65536 ||
      db.get("SELECT 1 FROM artifacts WHERE run_id=? AND task_id=? AND slot='test-result'",source.runId,source.taskId))
    throw new Error('复核来源或候选已变化')
  readAccepted(db,source.projectId,source)
  return reference(append(db,producer(db,source.dispatchId),'test-result',body,1,hash(body)))
}

export function backfillArtifacts(db:Store) {
  const rows=db.all<{dispatch_id:string;version:number;output:string;payload_digest:string;phase:string;status:string;copies:number}>(`
    SELECT r.*,d.phase,t.status,count(*) OVER (PARTITION BY d.run_id,d.task_id) copies FROM legacy_reports r
    JOIN dispatches d USING(dispatch_id) JOIN tasks t USING(run_id,task_id) ORDER BY r.rowid`)
  for (const row of rows) {
    const valid=!!row.output.trim() && hash(row.output)===row.payload_digest
    const a=append(db,producer(db,row.dispatch_id),'report',row.output,row.version,row.payload_digest,{valid})
    if (valid && row.copies===1 && row.phase==='reported' && row.status==='completed') acceptArtifact(db,reference(a))
  }
  db.run(`INSERT INTO artifact_inputs
    SELECT i.run_id,i.task_id,i.dispatch_id,i.needs_id,'report',i.source_dispatch_id,a.artifact_id,a.version,a.digest,NULL
    FROM legacy_dispatch_inputs i JOIN artifacts a ON a.dispatch_id=i.source_dispatch_id AND a.version=i.report_version AND a.slot='report'
    ON CONFLICT(dispatch_id,needs_id,slot) DO NOTHING`)
  if (db.get(`SELECT 1 FROM legacy_dispatch_inputs i LEFT JOIN artifact_inputs b ON b.dispatch_id=i.dispatch_id AND
      b.needs_id=i.needs_id AND b.slot='report' AND b.source_dispatch_id=i.source_dispatch_id AND b.version=i.report_version
      WHERE b.artifact_id IS NULL`)) throw new Error('历史交付边迁移不完整')
  // Old approvals do not prove that a particular immutable copy was reviewed.
  for (const row of db.all<{run_id:string;body:string}>('SELECT * FROM changes')) {
    const changes:ChangeSet=JSON.parse(row.body)
    if (!Array.isArray(changes?.items)) continue
    for (const item of changes.items) {
      if (typeof item?.patch!=='string' || !item.dispatch) continue
      const p=producer(db,item.dispatch)
      if (p.run_id!==row.run_id || p.task_id!==item.task) throw new Error('历史补丁来源不匹配')
      append(db,p,'patch',item.patch,1,hash(item.patch),{valid:!!item.patch && hash(item.patch)===item.digest})
    }
  }
}

export function pinInput(db:Store,runId:string,taskId:string,id:string,a:Artifact,candidate:string|null=null) {
  db.run('INSERT INTO artifact_inputs VALUES(?,?,?,?,?,?,?,?,?,?)',
    runId,taskId,id,a.task_id,a.slot,a.dispatch_id,a.artifact_id,a.version,a.digest,candidate)
}

export function inputError(edge:string,reason:string) {
  return Object.assign(new Error('输入 '+edge+'：'+reason),{code:'ARTIFACT_INPUT'})
}

export function verifySource(db:Store,run:RunRow,task:TaskSpec,a:Artifact) {
  const source=db.get<DispatchRow>('SELECT * FROM dispatches WHERE dispatch_id=?',a.dispatch_id)
  if (!source || a.project_id!==run.project_id || a.run_id!==run.run_id || !hasAccess(db,a.dispatch_id))
    throw inputError(a.task_id,'原授权已撤销')
  try {
    checkBinding(db,accountKey(source),{runId:run.run_id})
    verifyRules(db,run.project_id,a.dispatch_id)
  } catch (cause) {
    const error=failure(cause)
    if (error.code?.startsWith('ERR_SQLITE')) throw error
    throw inputError(a.task_id,error.message)
  }
  if (accountKey(source)!==accountKey(task) &&
      (!policy(db,run.project_id).allowCrossAccount || !JSON.parse(run.policy_json)?.allowCrossAccount))
    throw inputError(a.task_id,'跨账号授权已撤销')
}

export function verifyPinned(db:Store,dispatch:string,previous?:string|null) {
  const d=db.get<DispatchRow & RunRow>(`SELECT d.*,r.project_id,r.plan_json,r.policy_json FROM dispatches d
    JOIN runs r USING(run_id) WHERE dispatch_id=?`,dispatch)
  if (!d) throw new Error('缺少交付目标')
  const task=taskOf(JSON.parse(d.plan_json),d.task_id)
  for (const a of checkedInputs(db,d,task)) verifySource(db,d,{...task,account:d.account},a)
  if (previous && db.get(`SELECT 1 FROM artifact_inputs i WHERE i.dispatch_id IN (?,?) AND NOT EXISTS (
      SELECT 1 FROM artifact_inputs old WHERE old.dispatch_id IN (?,?) AND old.dispatch_id<>i.dispatch_id AND old.needs_id=i.needs_id AND old.slot=i.slot
      AND old.artifact_id=i.artifact_id AND old.version=i.version AND old.digest=i.digest
      AND old.candidate_digest IS i.candidate_digest)`,dispatch,previous,dispatch,previous)) throw new Error('接替输入版本已变化')
}

export function checkedInputs(db:Store,d:DispatchRow,task:TaskSpec) {
  const expected=reportInputs(d.inputs_json)
  const rows=db.all<Artifact & {seen:string}>(`SELECT a.*,i.digest seen
    FROM artifact_inputs i JOIN artifacts a USING(artifact_id,version)
    JOIN acceptance c USING(artifact_id,version) JOIN dispatches p ON p.dispatch_id=a.dispatch_id
    WHERE i.dispatch_id=? AND i.run_id=? AND i.task_id=? AND i.slot='report' AND p.phase='reported'`,
    d.dispatch_id,d.run_id,d.task_id)
  for (const edge of task.dependsOn) {
    const a=rows.find(row=>row.task_id===edge)
    if (!a || !expected.some(i=>i.taskId===edge && i.dispatchId===a.dispatch_id && i.reportVersion===a.version) ||
        a.digest!==a.seen) throw inputError(edge,'报告来源不一致或缺少已接受版本')
    try {contentOf(a)} catch {throw inputError(edge,'报告摘要不一致')}
  }
  if (rows.length!==task.dependsOn.length || expected.length!==rows.length) throw inputError(task.id,'输入清单不一致')
  return rows
}

export function currentReport(db:Store,runId:string,taskId:string) {
  const a=db.get<Artifact>(`SELECT a.* FROM reports r JOIN artifacts a USING(artifact_id,version)
    JOIN dispatches d ON d.dispatch_id=a.dispatch_id WHERE r.run_id=? AND r.task_id=? AND d.phase='reported'`,runId,taskId)
  if (!a) throw inputError(taskId,'缺少有效上游报告')
  try {contentOf(a)} catch {throw inputError(taskId,'报告摘要不一致')}
  return a
}

export function reportInput(a:Artifact):ReportInput {
  return {taskId:a.task_id,dispatchId:a.dispatch_id,reportVersion:a.version}
}

// A complete revision replaces the previous candidate, never individual bytes in a published artifact.
// The local caller supplies the target and submission. No remote path, URL or credential is interpreted.
type Manifest={kind:'report'|'test-result';parts:number;sizeBytes:number;digest:string}
type Fragment={index:number;bytes:Uint8Array}
export function stageExternal(db:Store,project:string,dispatch:string,submission:number,manifest:Manifest,parts:Fragment[]) {
  if (!manifest || !['report','test-result'].includes(manifest.kind) ||
      Object.keys(manifest).some(k=>!['kind','parts','sizeBytes','digest'].includes(k)) ||
      !Number.isSafeInteger(manifest.parts) || manifest.parts<1 || manifest.parts>4096 ||
      !Number.isSafeInteger(manifest.sizeBytes) || manifest.sizeBytes<1 || manifest.sizeBytes>4*1024*1024 ||
      !Array.isArray(parts) || parts.length>8192) throw new Error('外部交付清单无效')
  const chunks:Buffer[]=[]
  let total=0
  for (const part of parts) {
    if (!part || !Number.isSafeInteger(part.index) || part.index<0 || part.index>=manifest.parts ||
        !(part.bytes instanceof Uint8Array) || !part.bytes.length || Object.keys(part).some(k=>k!=='index' && k!=='bytes'))
      throw new Error('外部交付分片无效')
    const prior=chunks[part.index]
    if (prior) {
      if (!prior.equals(part.bytes)) throw new Error('同序号分片内容冲突')
      continue
    }
    total+=part.bytes.byteLength
    if (total>manifest.sizeBytes) throw new Error('外部交付长度错误')
    chunks[part.index]=Buffer.from(part.bytes)
  }
  if (total!==manifest.sizeBytes || Object.keys(chunks).length!==manifest.parts) throw new Error('外部交付分片不完整')
  const bytes=Buffer.concat(chunks,total)
  if (hash(bytes)!==manifest.digest) throw new Error('外部交付摘要错误')
  const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
  return reference(submitArtifact(db,project,dispatch,manifest.kind,text,submission))
}
