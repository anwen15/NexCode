import type { Store } from './store.js'
import type { TaskSpec } from './domain.js'
import { checkBinding } from './accounts.js'
import { hasAccess } from './pool.js'
import { verifyRules } from './memory-store.js'

export const authoritySchema=`
CREATE TABLE role_authority(
  run_id TEXT NOT NULL, role_id TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch>0),
  phase TEXT NOT NULL CHECK(phase IN ('idle','active','draining','waiting','restoring','uncertain','cancelled')),
  holder_dispatch TEXT UNIQUE, owner_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY(run_id,role_id),
  FOREIGN KEY(run_id,role_id) REFERENCES agent_roles(run_id,role_id),
  FOREIGN KEY(run_id,holder_dispatch) REFERENCES dispatches(run_id,dispatch_id)
);
CREATE TABLE task_roles(
  run_id TEXT NOT NULL, task_id TEXT NOT NULL, role_id TEXT NOT NULL,
  PRIMARY KEY(run_id,task_id), UNIQUE(run_id,task_id,role_id),
  FOREIGN KEY(run_id,task_id) REFERENCES tasks(run_id,task_id),
  FOREIGN KEY(run_id,role_id) REFERENCES role_authority(run_id,role_id)
);
CREATE TABLE role_dispatches(
  run_id TEXT NOT NULL,task_id TEXT NOT NULL,role_id TEXT NOT NULL,dispatch_id TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL CHECK(epoch>0), UNIQUE(run_id,role_id,dispatch_id),
  FOREIGN KEY(run_id,task_id,role_id) REFERENCES task_roles(run_id,task_id,role_id),
  FOREIGN KEY(run_id,task_id,dispatch_id) REFERENCES dispatches(run_id,task_id,dispatch_id)
);
CREATE TABLE role_corrections(
  run_id TEXT NOT NULL, role_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>0),
  origin_dispatch TEXT NOT NULL, message_ref TEXT NOT NULL UNIQUE REFERENCES turns(turn_id),
  visibility TEXT NOT NULL CHECK(visibility IN ('shared','local','withdrawn')), supersedes INTEGER,
  PRIMARY KEY(run_id,role_id,sequence), UNIQUE(run_id,role_id,supersedes),
  FOREIGN KEY(run_id,role_id,origin_dispatch) REFERENCES role_dispatches(run_id,role_id,dispatch_id),
  FOREIGN KEY(run_id,role_id,supersedes) REFERENCES role_corrections(run_id,role_id,sequence),
  CHECK(supersedes IS NULL OR supersedes<sequence)
);
ALTER TABLE handoffs RENAME TO previous_handoffs;
CREATE TABLE handoffs(
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, role TEXT NOT NULL,
  source TEXT UNIQUE, original TEXT NOT NULL, source_identity TEXT NOT NULL, source_scope TEXT NOT NULL,
  target TEXT UNIQUE, cause TEXT NOT NULL, state TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch>1),
  plan_version INTEGER NOT NULL, progress_version INTEGER, sequence INTEGER, claim_digest TEXT, created_at INTEGER NOT NULL,
  legacy_epoch INTEGER, correction_sequence INTEGER, authority_revision INTEGER,
  UNIQUE(run_id,role,epoch),
  FOREIGN KEY(run_id,task_id,role) REFERENCES task_roles(run_id,task_id,role_id),
  FOREIGN KEY(run_id,task_id,source) REFERENCES dispatches(run_id,task_id,dispatch_id),
  FOREIGN KEY(run_id,task_id,target) REFERENCES dispatches(run_id,task_id,dispatch_id)
);
CREATE UNIQUE INDEX one_active_handoff ON handoffs(run_id,role)
  WHERE state IN ('draining','waiting','restoring','uncertain');
CREATE TRIGGER confirmed_history BEFORE UPDATE ON handoffs WHEN OLD.state='confirmed'
  BEGIN SELECT RAISE(ABORT,'confirmed handoff is immutable'); END;
`

export function roleOf(task:Pick<TaskSpec,'id'|'coordinator'|'replyTo'>) {
  return task.coordinator && !task.replyTo ? 'coordinator' : 'worker:'+task.id
}

export function mapRole(db:Store,run:string,task:Pick<TaskSpec,'id'|'coordinator'|'replyTo'>) {
  const role=roleOf(task)
  db.run(`INSERT INTO role_authority(run_id,role_id,epoch,phase,owner_id) VALUES(?,?,1,'idle',?)
    ON CONFLICT(run_id,role_id) DO NOTHING`,run,role,db.ownerId)
  db.run('INSERT INTO task_roles VALUES(?,?,?)',run,task.id,role)
}

export function migrateAuthority(db:Store) {
  for (const run of db.all<{run_id:string;plan_json:string}>('SELECT run_id,plan_json FROM runs')) {
    const tasks:TaskSpec[]=JSON.parse(run.plan_json).tasks??[]
    const byId=new Map(tasks.map(task=>[task.id,task]))
    for (const row of db.all<{task_id:string}>('SELECT task_id FROM tasks WHERE run_id=?',run.run_id))
      mapRole(db,run.run_id,byId.get(row.task_id)??{id:row.task_id})
  }
  // V15 numbered the first Worker replacement 1 and the coordinator replacement 2.
  db.db.exec(`INSERT INTO handoffs
    SELECT h.id,h.run_id,h.task_id,h.role,h.source,h.original,h.source_identity,h.source_scope,h.target,
      h.cause,h.state,max(h.epoch,2),h.plan_version,h.progress_version,h.sequence,h.claim_digest,h.created_at,h.epoch,NULL,NULL
    FROM previous_handoffs h;
    DROP TABLE previous_handoffs;
    INSERT INTO role_dispatches
    SELECT d.run_id,d.task_id,m.role_id,d.dispatch_id,CASE WHEN d.rowid>=target.rowid THEN h.epoch ELSE 1 END
    FROM dispatches d JOIN task_roles m USING(run_id,task_id)
    LEFT JOIN handoffs h ON h.run_id=m.run_id AND h.role=m.role_id
    LEFT JOIN dispatches target ON target.dispatch_id=h.target;
    UPDATE role_authority AS a SET epoch=h.epoch,phase=CASE WHEN h.state IN ('draining','waiting','restoring','uncertain')
      THEN h.state ELSE 'idle' END FROM handoffs h WHERE a.run_id=h.run_id AND a.role_id=h.role;
    UPDATE role_authority AS a SET holder_dispatch=d.dispatch_id,owner_id=coalesce(d.owner_id,''),
      phase=CASE WHEN d.phase='uncertain' THEN 'uncertain' WHEN a.phase='idle' THEN 'active' ELSE a.phase END
      FROM dispatches d JOIN role_dispatches m USING(dispatch_id,run_id,task_id)
      WHERE d.released_at IS NULL AND a.run_id=m.run_id AND a.role_id=m.role_id;
    INSERT INTO role_corrections
    SELECT m.run_id,m.role_id,row_number() OVER (PARTITION BY m.run_id,m.role_id ORDER BY t.rowid),
      m.dispatch_id,t.turn_id,'local',NULL FROM turns t JOIN sessions s USING(session_id)
      JOIN role_dispatches m USING(dispatch_id,run_id)
      WHERE t.state='steered' AND EXISTS(SELECT 1 FROM session_events e WHERE e.session_id=t.session_id
        AND e.turn_id=t.turn_id AND e.kind='worker.steered');`)
}

export type Authority={run_id:string;role_id:string;epoch:number;phase:string;holder_dispatch:string|null;owner_id:string;revision:number}

export function authority(db:Store,run:string,role:string) {
  const a=db.get<Authority>('SELECT * FROM role_authority WHERE run_id=? AND role_id=?',run,role)
  if (!a) throw new Error('缺少职责授权')
  return a
}

export function changeAuthority(db:Store,a:Authority,phase:string,holder:string|null,epoch=a.epoch) {
  if (!db.run(`UPDATE role_authority SET phase=?,holder_dispatch=?,owner_id=?,epoch=?,revision=revision+1
    WHERE run_id=? AND role_id=? AND epoch=? AND revision=? AND phase=? AND holder_dispatch IS ? AND owner_id=?`,
    phase,holder,db.ownerId,epoch,a.run_id,a.role_id,a.epoch,a.revision,a.phase,a.holder_dispatch,a.owner_id).changes)
    throw new Error('职责授权已变化')
}

export function bindAuthority(db:Store,run:string,task:string,id:string) {
  const mapped=db.get<{role_id:string}>('SELECT role_id FROM task_roles WHERE run_id=? AND task_id=?',run,task)
  if (!mapped) throw new Error('职责映射缺失')
  const a=authority(db,run,mapped.role_id)
  const restoring=a.phase==='waiting'
  if (a.owner_id!==db.ownerId || a.holder_dispatch || (!restoring && a.phase!=='idle')) throw new Error('职责已占用或冻结')
  const retry=!restoring && db.get('SELECT 1 FROM role_dispatches WHERE run_id=? AND task_id=?',run,task)
  const epoch=a.epoch+(retry?1:0)
  db.run('INSERT INTO role_dispatches VALUES(?,?,?,?,?)',run,task,a.role_id,id,epoch)
  changeAuthority(db,a,restoring?'restoring':'active',id,epoch)
  return {authorityRole:a.role_id,epoch}
}

export function permits(db:Store,id:string,allowClaim=false) {
  return !!db.get(`SELECT 1 FROM role_authority a JOIN role_dispatches m USING(run_id,role_id,epoch)
    JOIN dispatches d USING(dispatch_id,run_id,task_id) WHERE m.dispatch_id=? AND a.holder_dispatch=m.dispatch_id
    AND a.owner_id=? AND d.owner_id=a.owner_id AND d.released_at IS NULL
    AND (a.phase='active' OR (? AND a.phase='restoring'))`,id,db.ownerId,+allowClaim)
}

export function requireAuthority(db:Store,id:string,allowClaim=false) {
  if (!permits(db,id,allowClaim)) throw new Error('当前派发的职责任期已失效')
}

export function releaseAuthority(db:Store,id:string) {
  const a=db.get<Authority>('SELECT * FROM role_authority WHERE holder_dispatch=?',id)
  if (!a) throw new Error('缺少派发持有记录')
  changeAuthority(db,a,a.phase==='cancelled'?'cancelled':'idle',null)
}

export function recoverAuthority(db:Store) {
  db.run(`UPDATE role_authority SET owner_id=?,revision=revision+1 WHERE phase IN ('waiting','idle') OR
    holder_dispatch IN (SELECT dispatch_id FROM dispatches WHERE phase='claimed' AND released_at IS NULL)`,db.ownerId)
}

// A retraction is a new event, not an edit of history.
export function recordCorrection(db:Store,message:string,visibility:'shared'|'local'|'withdrawn',supersedes?:number) {
  const origin=db.get<{run_id:string;role_id:string;dispatch_id:string}>(`SELECT m.* FROM turns t JOIN sessions s USING(session_id)
    JOIN role_dispatches m USING(run_id,dispatch_id) WHERE t.turn_id=? AND t.state='steered'`,message)
  if (!origin || (visibility==='withdrawn' && !supersedes)) throw new Error('缺少已确认的职责修正')
  const {run_id,role_id,dispatch_id}=origin
  const prior=db.get<{sequence:number;visibility:string;supersedes:number|null}>('SELECT * FROM role_corrections WHERE message_ref=?',message)
  if (prior) {
    if (prior.visibility!==visibility || prior.supersedes!==(supersedes??null)) throw new Error('修正回执冲突')
    return prior.sequence
  }
  if (supersedes!==undefined && !corrections(db,run_id,role_id).active.some(r=>r.sequence===supersedes))
    throw new Error('不能取代已失效的修正')
  const sequence=db.get<{n:number}>('SELECT coalesce(max(sequence),0)+1 n FROM role_corrections WHERE run_id=? AND role_id=?',run_id,role_id)!.n
  db.run('INSERT INTO role_corrections VALUES(?,?,?,?,?,?,?)',run_id,role_id,sequence,dispatch_id,message,visibility,supersedes??null)
  return sequence
}

export function corrections(db:Store,run:string,role:string) {
  const rows=db.all<{sequence:number;input:string;visibility:string;origin_dispatch:string;supersedes:number|null;state:string}>(`SELECT c.sequence,c.visibility,c.origin_dispatch,
    c.supersedes,t.input,t.state FROM role_corrections c JOIN turns t ON t.turn_id=c.message_ref
    WHERE c.run_id=? AND c.role_id=? ORDER BY c.sequence`,run,role)
  const removed=new Set(rows.map(r=>r.supersedes))
  const active=rows.filter(r=>!removed.has(r.sequence) && r.visibility!=='withdrawn')
  return {through:rows.at(-1)?.sequence??0,active,restricted:active.some(r=>r.visibility!=='shared'||r.state!=='steered')}
}

// A question resumes on its original account. A replacement may inherit shared corrections only.
export function effectiveCorrections(db:Store,project:string,run:string,role:string,dispatch:string) {
  const notes=corrections(db,run,role).active
  for (const origin of new Set(notes.map(n=>n.origin_dispatch))) {
    if (origin===dispatch) continue
    const source=db.get<{key:string;local:number}>(`SELECT p.agent||':'||p.account AS key,
      (p.phase='question' AND p.agent=d.agent AND p.account=d.account) AS local
      FROM dispatches p JOIN dispatches d USING(run_id,task_id)
      WHERE p.run_id=? AND p.dispatch_id=? AND d.dispatch_id=?`,run,origin,dispatch)
    if (!source || !hasAccess(db,origin)) throw new Error('修正来源授权已失效')
    checkBinding(db,source.key,{runId:run})
    verifyRules(db,project,origin)
    if (!source.local && notes.some(n=>n.origin_dispatch===origin && n.visibility!=='shared'))
      throw new Error('修正无共享许可，暂停恢复')
  }
  if (notes.some(n=>n.state!=='steered')) throw new Error('修正尚未确认，暂停恢复')
  return notes.map(({input,sequence})=>({input,sequence}))
}
