import { authoritySchema,migrateAuthority } from './authority.js'
import type { DispatchRow } from './domain.js'
import { reportInputs } from './domain.js'
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clusterSchema } from './cluster.js'
import { accountSchema } from './accounts.js'
import { ledgerSchema } from './ledger.js'
import { poolSchema } from './pool.js'
import { memorySchema } from './mem.js'
import { recoverySchema } from './memory-store.js'
import { handoffSchema } from './handoff.js'
import { artifactSchema, backfillArtifacts } from './artifacts.js'
import { executionSchema } from './execution.js'
import { delegationSchema } from './delegations.js'

type SqlRow = Record<string,SQLOutputValue>

const schemaVersion = 19
// Pre-v19 direct chats never changed accounts. Recover only existing pins.
const turnAccounts = `
CREATE TABLE turn_accounts (
  turn_id TEXT PRIMARY KEY REFERENCES turns(turn_id),
  account TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES managed_accounts(account_id),
  version INTEGER NOT NULL, shared_policy INTEGER
);
INSERT INTO turn_accounts
  SELECT t.turn_id,s.account,coalesce(p.account_id,r.account_id),coalesce(p.version,r.version),NULL
  FROM turns t JOIN sessions s USING(session_id)
  LEFT JOIN session_accounts p USING(session_id)
  LEFT JOIN run_accounts r ON r.run_id=s.source_run_id AND r.account_key=s.agent||':'||s.account
  WHERE s.kind='direct' AND coalesce(p.account_id,r.account_id) IS NOT NULL;`
const turnModels = 'ALTER TABLE turns ADD COLUMN requested_model TEXT;'
const changesSchema = 'CREATE TABLE changes(run_id TEXT PRIMARY KEY REFERENCES runs(run_id), body TEXT NOT NULL)'
const observations = 'ALTER TABLE managed_accounts ADD COLUMN observation_json TEXT'

export const digest = (input:string|Buffer) => createHash('sha256').update(input).digest('hex')

export const baseSchema = `CREATE TABLE projects (
  project_id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'archived')),
  policy_version INTEGER NOT NULL DEFAULT 1 CHECK (policy_version > 0)
);
CREATE TABLE repositories (
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  repo_id TEXT NOT NULL,
  checkout_path TEXT NOT NULL,
  binding_version INTEGER NOT NULL DEFAULT 1 CHECK (binding_version > 0),
  PRIMARY KEY (project_id, repo_id)
);
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  plan_version INTEGER NOT NULL CHECK (plan_version > 0),
  plan_json TEXT NOT NULL,
  state TEXT NOT NULL,
  UNIQUE (project_id, run_id)
);
CREATE TABLE run_repositories (
  run_id TEXT NOT NULL, project_id TEXT NOT NULL, repo_id TEXT NOT NULL,
  binding_version INTEGER NOT NULL CHECK (binding_version > 0),
  base_ref TEXT, checkout_path TEXT NOT NULL, dirty INTEGER NOT NULL CHECK (dirty IN (0, 1)),
  PRIMARY KEY (run_id, repo_id),
  FOREIGN KEY (project_id, run_id) REFERENCES runs(project_id, run_id),
  FOREIGN KEY (project_id, repo_id) REFERENCES repositories(project_id, repo_id)
);
CREATE TABLE tasks (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  task_id TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (run_id, task_id)
);
CREATE TABLE deps (
  run_id TEXT NOT NULL, task_id TEXT NOT NULL, needs_id TEXT NOT NULL,
  PRIMARY KEY (run_id, task_id, needs_id),
  FOREIGN KEY (run_id, task_id) REFERENCES tasks(run_id, task_id),
  FOREIGN KEY (run_id, needs_id) REFERENCES tasks(run_id, task_id),
  CHECK (task_id <> needs_id)
);
CREATE INDEX downstream ON deps(run_id, needs_id);
CREATE TABLE dispatches (
  dispatch_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL, task_id TEXT NOT NULL,
  agent TEXT NOT NULL, account TEXT NOT NULL,
  phase TEXT NOT NULL,
  inputs_json TEXT NOT NULL,
  released_at TEXT,
  FOREIGN KEY (run_id, task_id) REFERENCES tasks(run_id, task_id),
  UNIQUE (run_id, dispatch_id)
);
CREATE UNIQUE INDEX one_attempt ON dispatches(run_id, task_id)
  WHERE released_at IS NULL;
CREATE UNIQUE INDEX one_account ON dispatches(agent, account)
  WHERE released_at IS NULL;
CREATE TABLE sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  kind TEXT NOT NULL CHECK (kind IN ('direct', 'worker')),
  run_id TEXT, dispatch_id TEXT UNIQUE,
  agent TEXT NOT NULL, account TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation > 0),
  external_ref TEXT, state TEXT NOT NULL,
  CHECK ((kind = 'direct' AND run_id IS NULL AND dispatch_id IS NULL)
      OR (kind = 'worker' AND run_id IS NOT NULL AND dispatch_id IS NOT NULL)),
  FOREIGN KEY (project_id, run_id) REFERENCES runs(project_id, run_id),
  FOREIGN KEY (run_id, dispatch_id) REFERENCES dispatches(run_id, dispatch_id)
);
CREATE INDEX project_sessions ON sessions(project_id, state);
CREATE TABLE reports (
  dispatch_id TEXT NOT NULL REFERENCES dispatches(dispatch_id),
  version INTEGER NOT NULL CHECK (version > 0),
  request_id TEXT NOT NULL UNIQUE,
  payload_digest TEXT NOT NULL,
  output TEXT NOT NULL,
  PRIMARY KEY (dispatch_id, version)
);
CREATE TABLE events (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  dispatch_id TEXT, kind TEXT NOT NULL, data_json TEXT NOT NULL,
  PRIMARY KEY (run_id, sequence),
  FOREIGN KEY (run_id, dispatch_id) REFERENCES dispatches(run_id, dispatch_id)
);
`
const inputs = `CREATE UNIQUE INDEX dispatch_task_identity
  ON dispatches(run_id, task_id, dispatch_id);

CREATE TABLE dispatch_inputs (
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  needs_id TEXT NOT NULL,
  source_dispatch_id TEXT NOT NULL,
  report_version INTEGER NOT NULL CHECK (report_version > 0),
  PRIMARY KEY (dispatch_id, needs_id),
  FOREIGN KEY (run_id, task_id, dispatch_id)
    REFERENCES dispatches(run_id, task_id, dispatch_id),
  FOREIGN KEY (run_id, task_id, needs_id)
    REFERENCES deps(run_id, task_id, needs_id),
  FOREIGN KEY (run_id, needs_id, source_dispatch_id)
    REFERENCES dispatches(run_id, task_id, dispatch_id),
  FOREIGN KEY (source_dispatch_id, report_version)
    REFERENCES reports(dispatch_id, version)
);
CREATE INDEX report_consumers
  ON dispatch_inputs(source_dispatch_id, report_version);`
const submissions = `CREATE TABLE run_submissions (
  caller_id TEXT NOT NULL CHECK (length(caller_id) > 0),
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL CHECK (length(request_id) > 0),
  api_version INTEGER NOT NULL CHECK (api_version > 0),
  payload_digest TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (caller_id, project_id, request_id),
  FOREIGN KEY (project_id, run_id) REFERENCES runs(project_id, run_id)
);`
const host = `
ALTER TABLE projects ADD COLUMN root TEXT;
UPDATE projects SET root=(SELECT checkout_path FROM repositories r WHERE r.project_id=projects.project_id AND r.repo_id='main');
CREATE UNIQUE INDEX project_root ON projects(root);
ALTER TABLE projects ADD COLUMN policy_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE runs ADD COLUMN policy_json TEXT;
ALTER TABLE runs ADD COLUMN goal TEXT NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN control_sequence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN error TEXT;
ALTER TABLE dispatches ADD COLUMN started_at INTEGER;
ALTER TABLE dispatches ADD COLUMN owner_id TEXT;
ALTER TABLE sessions ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN source_run_id TEXT REFERENCES runs(run_id);
ALTER TABLE sessions ADD COLUMN source_dispatch TEXT;
ALTER TABLE sessions ADD COLUMN source_version INTEGER;
ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX followup_run ON sessions(source_run_id);
CREATE TABLE turns (
  turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(session_id),
  state TEXT NOT NULL, input TEXT NOT NULL, output TEXT, error TEXT, started_at INTEGER
);
CREATE UNIQUE INDEX one_turn ON turns(session_id) WHERE state IN ('queued','starting','running','uncertain');
CREATE TABLE session_events (
  session_id TEXT REFERENCES sessions(session_id), sequence INTEGER NOT NULL,
  kind TEXT NOT NULL, turn_id TEXT REFERENCES turns(turn_id), PRIMARY KEY(session_id,sequence)
);
CREATE TABLE claims (
  account_key TEXT PRIMARY KEY, holder TEXT UNIQUE NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('dispatch','turn','account')), acquired_at INTEGER NOT NULL,
  uncertain INTEGER NOT NULL DEFAULT 0
);
INSERT INTO claims(account_key,holder,kind,acquired_at)
  SELECT agent||':'||account,dispatch_id,'dispatch',0 FROM dispatches WHERE released_at IS NULL;
CREATE TABLE receipts (
  project_id TEXT NOT NULL REFERENCES projects(project_id), request_id TEXT NOT NULL,
  scope TEXT NOT NULL, digest TEXT NOT NULL, decision TEXT NOT NULL,
  PRIMARY KEY(project_id,scope,request_id)
);
CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO receipts(project_id,request_id,scope,digest,decision)
  SELECT project_id,request_id,'run',payload_digest,
    json_object('id',run_id,'runId',run_id,'requestId',request_id,'decision','accepted')
  FROM run_submissions WHERE caller_id='local';
CREATE INDEX run_project ON runs(project_id);
CREATE INDEX dispatch_lookup ON dispatches(run_id,task_id);
CREATE INDEX thread_history ON turns(session_id);
CREATE INDEX active_tasks ON tasks(status,run_id);
`

function migrate(store: Store) {
  const { db } = store
  const version = store.get<{user_version:number}>('PRAGMA user_version')?.user_version
  if (version===undefined || !Number.isSafeInteger(version) || version > schemaVersion || version < 0) throw new Error('不支持的数据库版本 ' + version)
  if (!version && store.get("SELECT 1 FROM sqlite_master WHERE type='table'")) throw new Error('拒绝覆盖未登记的数据库')
  if (version && version < schemaVersion && store.dir) store.backup('before-v' + version)
  for (let n = version + 1; n <= schemaVersion; n++) {
    store.transaction(() => {
      db.exec([baseSchema, inputs, submissions, host, clusterSchema, accountSchema, observations, ledgerSchema, poolSchema, memorySchema, recoverySchema, handoffSchema, changesSchema,executionSchema,artifactSchema,authoritySchema,delegationSchema,turnModels,turnAccounts][n - 1])
      if (n===16) migrateAuthority(store)
      if (n===15) backfillArtifacts(store)
      if (n === 2) {
        for (const d of store.all<DispatchRow>('SELECT * FROM dispatches')) {
          for (const { taskId, dispatchId, reportVersion } of reportInputs(d.inputs_json)) {
            store.run('INSERT INTO dispatch_inputs VALUES(?,?,?,?,?,?)',
              d.run_id, d.task_id, d.dispatch_id, taskId, dispatchId, reportVersion)
          }
        }
        const missing = store.get(`SELECT 1 FROM dispatches d JOIN deps x USING(run_id,task_id)
          LEFT JOIN dispatch_inputs i ON i.dispatch_id=d.dispatch_id AND i.needs_id=x.needs_id
          WHERE i.dispatch_id IS NULL LIMIT 1`)
        if (missing) throw new Error('输入清单缺少上游报告')
      }
      if (store.get('PRAGMA foreign_key_check') || store.get('PRAGMA integrity_check')?.integrity_check !== 'ok') {
        throw new Error('数据库完整性校验失败')
      }
      db.exec('PRAGMA user_version=' + n)
    })
  }
}

// A separate, permanently open transaction owns the scheduler. Business writes are short.
export class Store {
  readonly dir?:string
  readonly ownerId:string
  readonly db:DatabaseSync
  private readonly lock?:DatabaseSync

  constructor(dir?:string) {
    this.dir = dir
    this.ownerId = randomUUID()
    try {
      if (dir) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        this.lock = new DatabaseSync(join(dir, 'owner.sqlite'))
        try { this.lock.exec('BEGIN IMMEDIATE') } catch (e) {
          if (e instanceof Error && 'errcode' in e && e.errcode===5) throw new Error('SCHEDULER_BUSY')
          throw e
        }
      }
      this.db = new DatabaseSync(dir ? join(dir, 'workspace.sqlite') : ':memory:')
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000')
      migrate(this)
      this.run("INSERT OR IGNORE INTO metadata VALUES('revision','0')")
    } catch (error) {
      this.close()
      throw error
    }
  }

  get<Row=SqlRow>(sql:string, ...args:SQLInputValue[]):Row|undefined {
    return this.db.prepare(sql).get(...args) as Row|undefined
  }

  all<Row=SqlRow>(sql:string, ...args:SQLInputValue[]):Row[] {
    return this.db.prepare(sql).all(...args) as Row[]
  }

  run(sql:string, ...args:SQLInputValue[]) { return this.db.prepare(sql).run(...args) }

  get revision() {
    const row=this.get<{value:string}>("SELECT value FROM metadata WHERE key='revision'")
    const value=Number(row?.value)
    if (!Number.isSafeInteger(value) || value<0) throw new Error('运行记录版本无效')
    return value
  }

  transaction<T>(fn:()=>T, bump = false):T {
    if (this.lock && this.lock.isTransaction === false) throw new Error('调度权已丢失')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      if (bump) this.run("UPDATE metadata SET value=CAST(value AS INTEGER)+1 WHERE key='revision'")
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction !== false) this.db.exec('ROLLBACK')
      throw error
    }
  }

  write<T>(fn:()=>T) { return this.transaction(fn, true) }

  event(id:string, kind:string, details:object = {}, dispatch:string|null = null) {
    const sequence = this.get<{n:number}>('SELECT coalesce(max(sequence),0)+1 n FROM events WHERE run_id=?', id)!.n
    this.run('INSERT INTO events VALUES(?,?,?,?,?)', id, sequence, dispatch, kind, JSON.stringify(details))
    return sequence
  }

  receipt<T extends object>(project:string, scope:string, requestId:string, payload:unknown,
    fn:(hash:string)=>T): T
  receipt<T extends object,P>(project:string, scope:string, requestId:string, payload:unknown,
    fn:(hash:string,prepared:P)=>T, prepare:()=>P): T
  receipt<T extends object,P>(project:string, scope:string, requestId:string, payload:unknown,
    fn:(hash:string,prepared:P)=>T, prepare?:()=>P): T {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 200) throw new Error('缺少有效 requestId')
    const hash = digest(JSON.stringify(payload))
    const saved = this.get<{decision:string;digest:string}>('SELECT * FROM receipts WHERE project_id=? AND scope=? AND request_id=?', project, scope, requestId)
    if (saved) {
      if (saved.digest !== hash) throw new Error('REQUEST_CONFLICT')
      const decision=JSON.parse(saved.decision)
      if (!decision || typeof decision!=='object' || Array.isArray(decision)) throw new Error('请求回执格式错误')
      return decision as T
    }
    // The owner serializes commands. Never keep the write transaction open
    // across external account checks or repository inspection.
    const prepared = prepare?.()
    return this.write(() => {
      const result = fn(hash, prepared as P)
      this.run('INSERT INTO receipts VALUES(?,?,?,?,?)', project, requestId, scope, hash, JSON.stringify(result))
      return result
    })
  }

  backup(prefix = 'backup') {
    if (!this.dir) throw new Error('内存库不可备份')
    const file = join(this.dir, `${prefix}-${randomUUID()}.sqlite`)
    this.run('VACUUM INTO ?', file)
    const info = checkCopy(file)
    const manifest = { createdAt: new Date().toISOString(), ...info, digest: digest(readFileSync(file)), attachments: [] }
    writeFileSync(file + '.json', JSON.stringify(manifest, null, 2), { flag:'wx', mode:0o600 })
    return file
  }

  close() {
    this.db?.close()
    this.lock?.close()
  }
}

function checkCopy(file: string) {
  const copy = new DatabaseSync(file, { readOnly:true })
  try {
    const version = copy.prepare('PRAGMA user_version').get()?.user_version
    if (typeof version!=='number' || version < 1 || version > schemaVersion || copy.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
        copy.prepare('PRAGMA foreign_key_check').get()) throw new Error('副本版本或完整性异常')
    const positions = copy.prepare('SELECT run_id,max(sequence) sequence FROM events GROUP BY run_id ORDER BY run_id').all()
    const runs = copy.prepare('SELECT run_id,state FROM runs ORDER BY run_id').all()
    return { version, positions, runs }
  } finally {
    copy.close()
  }
}

// Inspection never installs a backup over live data or starts a scheduler.
export function inspectBackup(file: string) {
  const manifest = JSON.parse(readFileSync(file + '.json', 'utf8'))
  if (!manifest || typeof manifest!=='object' || manifest.digest !== digest(readFileSync(file))) throw new Error('备份内容与清单不匹配')
  if (!Array.isArray(manifest.attachments) || manifest.attachments.length) throw new Error('附件缺失或未核实，不能恢复')
  const info = checkCopy(file)
  if (manifest.version !== info.version || JSON.stringify(manifest.positions) !== JSON.stringify(info.positions) ||
      JSON.stringify(manifest.runs) !== JSON.stringify(info.runs)) {
    throw new Error('备份位置或版本不匹配')
  }
  return { ...info, readOnly:true, requiresReconciliation:true, warning:'备份后可能已发生启动、撤权或交付，禁止自动续跑' }
}
