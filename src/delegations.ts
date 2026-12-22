import { randomUUID } from 'node:crypto'
import type { Delegation, DesktopCommand } from '../shared/contracts.js'
import { authority, requireAuthority } from './authority.js'
import { acceptArtifact, currentReport, readAccepted, stageDelegatedReview, verifyPinned, reference, type Artifact } from './artifacts.js'
import { AccessError, completeReport, exchange, packet, validateService, type Operation, type ReviewRequest,
  type ReviewService, type PartialReport, type Reply } from './a2a.js'
import { intent } from './execution.js'
import { delegationInbox } from './inbox.js'
import { policy } from './projects.js'
import { digest, type Store } from './store.js'

export const delegationSchema=`
CREATE TABLE delegations(
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL, dispatch_id TEXT NOT NULL,
  role_id TEXT NOT NULL, epoch INTEGER NOT NULL, service TEXT NOT NULL,tenant TEXT NOT NULL,
  grant_version INTEGER NOT NULL, contract TEXT NOT NULL, principal TEXT NOT NULL, endpoint TEXT NOT NULL,
  message_id TEXT NOT NULL UNIQUE, request TEXT NOT NULL, source_id TEXT NOT NULL,source_version INTEGER NOT NULL,
  input_digest TEXT NOT NULL, cost_limit INTEGER NOT NULL CHECK(cost_limit>0), charged INTEGER CHECK(charged BETWEEN 0 AND cost_limit),
  created_at INTEGER NOT NULL, deadline INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  state TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,attempt INTEGER NOT NULL DEFAULT 0,
  remote_id TEXT,context_id TEXT,terminal TEXT,cancelled INTEGER NOT NULL DEFAULT 0,
  UNIQUE(service,tenant,remote_id),UNIQUE(source_id,source_version),
  FOREIGN KEY(project_id,run_id) REFERENCES runs(project_id,run_id),
  FOREIGN KEY(run_id,role_id,dispatch_id) REFERENCES role_dispatches(run_id,role_id,dispatch_id),
  FOREIGN KEY(source_id,source_version) REFERENCES acceptance(artifact_id,version)
);
CREATE INDEX delegation_run ON delegations(project_id,run_id);
CREATE TABLE delegation_artifacts(
  delegation TEXT PRIMARY KEY REFERENCES delegations(id),remote_artifact TEXT NOT NULL,
  content TEXT NOT NULL,digest TEXT NOT NULL,complete INTEGER NOT NULL,
  local_id TEXT,version INTEGER, FOREIGN KEY(local_id,version) REFERENCES artifacts(artifact_id,version)
);`

type Row={
  tenant:string;principal:string;endpoint:string;grant_version:number
  id:string;project_id:string;run_id:string;dispatch_id:string;role_id:string;epoch:number;contract:string
  request:string;state:string;service:string;remote_id:string|null;context_id:string|null;message_id:string
  attempt:number;revision:number;cancelled:number;terminal:string|null;deadline:number;expires_at:number
  cost_limit:number;charged:number|null;input_digest:string
}
type Control=Extract<DesktopCommand,{action:'delegation.control'}>
type Attempt={op:Operation;id:string;payload:string}
const denied=()=>new Error('外部复核授权、输入版本或职责任期已变化')
const conflict=()=>new Error('委托状态已变化，请刷新后核对')
type StoredRequest=ReviewRequest & {reviewEpoch?:number}
const inputOf=(row:Row):StoredRequest=>JSON.parse(row.request)
type Permission=Parameters<ReviewService['authorize']>[1]
function contract(s:ReviewService) {
  return digest(JSON.stringify(['1.0','JSONRPC',s.service,s.tenant,s.endpoint,s.principal,s.project,s.policyVersion,
    s.grantVersion,s.skill,s.material,s.costLimit,s.budget,s.parallel,s.expiresAt,s.immediate,s.retentionMs,s.reconcileMs,
    s.card.capabilities.streaming===true]))
}
function summarize(db:Store,project:string,q:ReviewRequest) {
  const a=q.input
  if (a.projectId!==project || a.kind!=='report' || currentReport(db,a.runId,a.taskId).content_ref!==a.contentRef) throw denied()
  const raw=readAccepted(db,project,a)
  let value
  try {value=JSON.parse(raw)} catch {throw denied()}
  if (!value || ![value.passed,value.failed].every(n=>Number.isSafeInteger(n) && n>=0 && n<=1000000)) throw denied()
  return JSON.stringify({passed:value.passed,failed:value.failed})
}

export class Delegations {
  private readonly active=new Map<string,AbortController>()
  private readonly timers=new Map<string,NodeJS.Timeout>()
  private readonly deadlines=new Map<string,NodeJS.Timeout>()
  private closed=false
  private hasHistory=false
  constructor(private db:Store,private service?:ReviewService) {
    if (service) validateService(service)
  }
  get busy() {return this.active.size>0 || this.timers.size>0}
  private row(id:string) {
    const d=this.db.get<Row>('SELECT * FROM delegations WHERE id=?',id)
    if (!d) throw conflict()
    return d
  }
  private change(d:Row,state:string,terminal:string|null=null) {
    this.db.run('UPDATE delegations SET state=?,terminal=coalesce(?,terminal),revision=revision+1 WHERE id=?',state,terminal,d.id)
    this.db.event(d.run_id,'delegation.'+state,{delegationId:d.id},d.dispatch_id)
  }
  private check(d:Row,op:Permission) {
    const s=this.service,q=inputOf(d),db=this.db
    if (!s || s.project!==d.project_id || s.service!==d.service || s.tenant!==d.tenant ||
        s.endpoint!==d.endpoint || s.principal!==d.principal || s.expiresAt<=Date.now() ||
        s.policyVersion!==policy(db,d.project_id).version) throw denied()
    validateService(s)
    const approved=contract(s)
    if (op==='rebind') {
      if (s.grantVersion<=d.grant_version || s.costLimit!==d.cost_limit) throw denied()
    } else if (approved!==d.contract || s.grantVersion!==d.grant_version) throw denied()
    const a=authority(db,d.run_id,d.role_id)
    const sending=op==='send' || op==='input'
    if (sending || op==='accept' || op==='review') {
      if (a.owner_id!==db.ownerId || !['idle','active'].includes(a.phase)) throw denied()
      if (op==='accept' && a.epoch!==(q.reviewEpoch??d.epoch)) throw denied()
      if (!db.get("SELECT 1 FROM runs WHERE run_id=? AND state IN ('running','completed','partial')",d.run_id)) throw denied()
      if (sending && (a.epoch!==d.epoch || !s.enabled || Date.now()>=d.deadline ||
          (a.holder_dispatch && a.holder_dispatch!==d.dispatch_id))) throw denied()
      if (op!=='send' && digest(summarize(db,d.project_id,q))!==d.input_digest) throw denied()
    }
    const request={dispatchId:q.dispatchId,epoch:q.epoch,input:q.input,grantVersion:s.grantVersion}
    if (s.authorize(request,op,a.epoch)!==true || contract(s)!==approved) throw denied()
    return s
  }
  private allowed(d:Row,op:Permission) {
    try {this.check(d,op);return true}
    catch (error) {
      if ((error as NodeJS.ErrnoException)?.code?.startsWith('ERR_SQLITE')) throw error
      return false
    }
  }
  references(run:string) {
    if (!this.service || !this.hasHistory) return []
    return this.db.all<Row>(`SELECT * FROM delegations WHERE run_id=? AND role_id='coordinator'
      AND (terminal IS NULL OR charged IS NULL OR state IN ('candidate','evidence')) ORDER BY id`,run)
      .filter(d=>this.allowed(d,'get')).map(d=>d.id)
  }
  // Waiting for a person must not keep an idle Host alive or cause a send on restart.
  private watchDeadline(d:Row) {
    clearTimeout(this.deadlines.get(d.id))
    this.deadlines.delete(d.id)
    if (d.terminal || !['input-required','auth-required','unauthorized'].includes(d.state)) return
    const remaining=Math.min(d.deadline,d.expires_at)-Date.now()
    if (remaining<=0) {
      this.db.write(()=>this.change(d,'reconcile'))
      return
    }
    const timer=setTimeout(()=>{
      if (!this.closed) this.watchDeadline(this.row(d.id))
    },Math.min(remaining,2147483647))
    this.deadlines.set(d.id,timer.unref())
  }
  // Only Host code can register a service or initiate an approved review.
  start(project:string,request:ReviewRequest) {
    const s=this.service,db=this.db
    if (this.closed || !s || s.enabled!==true || project!==s.project || request.grantVersion!==s.grantVersion) throw denied()
    const {input,dispatchId,epoch}=request
    const created=db.write(()=>{
      const summary=summarize(db,project,request)
      const approved={input:reference(currentReport(db,input.runId,input.taskId)),dispatchId,epoch,grantVersion:s.grantVersion}
      const prior=db.get<Row>('SELECT * FROM delegations WHERE source_id=? AND source_version=?',input.artifactId,input.version)
      if (prior) {
        if (prior.contract!==contract(s) || prior.dispatch_id!==dispatchId || prior.epoch!==epoch) throw conflict()
        return {id:prior.id}
      }
      const role=db.get<{role_id:string}>(`SELECT m.role_id FROM role_dispatches m JOIN dispatches d USING(dispatch_id,run_id)
        JOIN runs r USING(run_id) WHERE m.dispatch_id=? AND m.epoch=? AND m.run_id=? AND r.project_id=?
        AND r.state IN ('running','completed','partial') AND d.phase IN ('reported','running')`,dispatchId,epoch,input.runId,project)
      if (!role || db.get("SELECT 1 FROM artifacts WHERE run_id=? AND task_id=? AND slot='test-result'",input.runId,input.taskId))
        throw denied()
      if (dispatchId!==input.dispatchId) {
        requireAuthority(db,dispatchId)
        verifyPinned(db,dispatchId)
        if (!db.get('SELECT 1 FROM artifact_inputs WHERE dispatch_id=? AND artifact_id=? AND version=?',
            dispatchId,input.artifactId,input.version)) throw denied()
      }
      const usage=db.get<{cost:number;pending:number}>(`SELECT coalesce(sum(coalesce(charged,cost_limit)),0) cost,
        count(*) FILTER (WHERE terminal IS NULL) pending FROM delegations WHERE project_id=?`,project)!
      if (usage.cost+s.costLimit>s.budget || usage.pending>=s.parallel) throw new Error('外部费用或并发额度不足')
      const id=randomUUID(),now=Date.now()
      db.run(`INSERT INTO delegations(id,project_id,run_id,dispatch_id,role_id,epoch,service,tenant,grant_version,
        contract,principal,endpoint,message_id,request,source_id,source_version,input_digest,cost_limit,created_at,deadline,expires_at,state)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'sending')`,
        id,project,input.runId,dispatchId,role.role_id,epoch,s.service,s.tenant,s.grantVersion,contract(s),s.principal,s.endpoint,
        randomUUID(),JSON.stringify(approved),input.artifactId,input.version,digest(summary),s.costLimit,now,now+s.reconcileMs,now+s.retentionMs)
      const attempt=this.prepare(this.row(id),'send',summary)
      db.event(input.runId,'delegation.created',{delegationId:id,costLimit:s.costLimit},dispatchId)
      return {id,attempt}
    })
    this.hasHistory=true
    if (created.attempt) this.launch(created.id,created.attempt)
    return created.id
  }
  private prepare(d:Row,op:Operation,summary?:string):Attempt {
    const s=this.check(d,op)
    if (d.terminal || Date.now()>=d.expires_at || (op!=='send' && !d.remote_id)) throw conflict()
    const id=op==='send'?d.message_id:randomUUID()
    const payload=packet(s.tenant,op,id,d,summary)
    const kind=`a2a.${op}` as const
    intent(this.db,d.id,d.attempt+1,kind,id)
    this.db.run('UPDATE delegations SET attempt=attempt+1 WHERE id=?',d.id)
    return {op,id,payload}
  }

  private stage(id:string,p:PartialReport,local?:{artifactId:string;version:number}) {
    this.db.run(`INSERT INTO delegation_artifacts VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(delegation) DO UPDATE SET remote_artifact=excluded.remote_artifact,content=excluded.content,
      digest=excluded.digest,complete=excluded.complete,local_id=excluded.local_id,version=excluded.version
      WHERE delegation_artifacts.local_id IS NULL`,id,p.id,p.body,digest(p.body),+!!local,local?.artifactId??null,local?.version??null)
  }
  private receive(d:Row,reply:Reply,op:Operation):Operation|void {
    if ('stream' in reply) return 'get'
    let report
    if ('message' in reply) {
      if (!this.service!.immediate) return this.change(d,'uncertain')
      report=reply.message
    } else {
      const t=reply.task
      if (d.remote_id && (t.id!==d.remote_id || t.contextId!==d.context_id)) throw conflict()
      if (!d.remote_id) this.db.run('UPDATE delegations SET remote_id=?,context_id=? WHERE id=?',t.id,t.contextId,d.id)
      if (['failed','canceled','rejected'].includes(t.state)) return this.change(d,t.state,t.state)
      if (t.state!=='completed') {
        if (d.cancelled) {
          this.change(d,'cancel-pending')
          return this.db.get("SELECT 1 FROM effects WHERE target_id=? AND kind='a2a.cancel'",d.id)?'get':'cancel'
        }
        if (Date.now()>=d.deadline || (t.state==='input-required' &&
            (authority(this.db,d.run_id,d.role_id).epoch!==d.epoch ||
            this.db.get("SELECT 1 FROM effects WHERE target_id=? AND kind='a2a.input'",d.id))))
          return this.change(d,'reconcile')
        this.change(d,t.state)
        if (t.state==='input-required' || t.state==='auth-required') return
        return op==='get' && this.service!.card.capabilities.streaming?'subscribe':'get'
      }
      if (d.cancelled) return this.change(d,'late','completed')
      try {report=completeReport(t)} catch {
        this.change(d,'incomplete')
        return 'get'
      }
    }
    if (d.cancelled) return this.change(d,'late','completed')
    const q=inputOf(d)
    this.stage(d.id,{...report,last:true})
    if (!this.allowed(d,'accept')) return this.change(d,'evidence','completed')
    const ref=stageDelegatedReview(this.db,d.id,q.input,report.body)
    this.stage(d.id,{...report,last:true},ref)
    this.change(d,'candidate','completed')
  }
  private stopTimer(id:string) {
    clearTimeout(this.timers.get(id))
    this.timers.delete(id)
  }
  private schedule(id:string,op:Operation,round:number) {
    this.stopTimer(id)
    const d=this.row(id)
    if (this.closed || d.terminal || !d.remote_id) return
    if (op!=='cancel' && (round>6 || Date.now()>=d.deadline)) {
      this.db.write(()=>this.change(d,'reconcile'))
      return
    }
    this.timers.set(id,setTimeout(()=>{
      this.timers.delete(id)
      const current=this.row(id)
      if (current.revision!==d.revision || this.active.has(id)) return
      if (op!=='cancel' && Date.now()>=current.deadline) return this.db.write(()=>this.change(current,'reconcile'))
      try {
        const attempt=this.db.write(()=>this.prepare(current,op))
        this.launch(id,attempt,round)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code?.startsWith('ERR_SQLITE')) throw error
        this.db.write(()=>this.change(current,'unauthorized'))
        this.watchDeadline(this.row(id))
      }
    },op==='cancel'?0:Math.min(1000,40*2**round)))
  }
  private launch(id:string,a:Attempt,round=0) {
    this.stopTimer(id)
    const d=this.row(id),controller=new AbortController(),db=this.db
    this.active.set(id,controller)
    const finish=(next:Operation|void)=>{
      this.active.delete(id)
      if (next) this.schedule(id,next,round+1)
      else this.watchDeadline(this.row(id))
    }
    const mark=(state:string,evidence:string)=>db.run(`UPDATE effects SET state=?,evidence=?,updated_at=?
      WHERE target_id=? AND generation=? AND operation_key=?`,state,evidence,Date.now(),id,d.attempt,a.id)
    const stage=(p:PartialReport)=>{
      if (!this.closed && !controller.signal.aborted && !this.row(id).cancelled) db.write(()=>this.stage(id,p))
    }
    void exchange(this.service!,a.op,a.id,d,a.payload,controller.signal,
      Math.min(d.expires_at,this.service!.expiresAt)-Date.now(),stage).then(reply=>{
      if (this.closed) return
      const next=db.write(()=>{
        const current=this.row(id)
        const result=this.receive(current,reply,a.op)
        mark('settled',this.row(id).state)
        return result
      })
      finish(next)
    }).catch(error=>{
      if (this.closed) return
      const current=this.row(id)
      const blocked=current.remote_id && error instanceof AccessError
      db.write(()=>{
        mark('uncertain','no-valid-receipt')
        this.change(current,blocked ? error.status===401 || error.status===403 ? 'auth-required':'reconcile' : 'uncertain')
      })
      if (blocked) return finish()
      const cancel=current.cancelled && !db.get("SELECT 1 FROM effects WHERE target_id=? AND kind='a2a.cancel'",id)
      finish(current.remote_id ? cancel?'cancel':'get' : undefined)
    })
  }
  recover() {
    this.hasHistory=!!this.db.get('SELECT 1 FROM delegations LIMIT 1')
    const rows=this.db.all<Row>('SELECT * FROM delegations WHERE terminal IS NULL')
    for (const d of rows) {
      if (!d.remote_id) this.db.write(()=>this.change(d,'uncertain'))
      else if (['input-required','auth-required','unauthorized'].includes(d.state)) this.watchDeadline(d)
      else if (this.service && d.state!=='reconcile') this.schedule(d.id,'get',0)
    }
  }
  cancelRun(run:string) {
    for (const d of this.db.all<Row>("SELECT * FROM delegations WHERE run_id=? AND cancelled=1 AND terminal IS NULL",run)) {
      if (!d.remote_id || this.db.get("SELECT 1 FROM effects WHERE target_id=? AND kind='a2a.cancel'",d.id)) continue
      const active=this.active.get(d.id)
      if (active) active.abort()
      else this.schedule(d.id,'cancel',0)
    }
  }
  control(project:string,c:Control) {
    const db=this.db,d=this.row(c.id)
    if (this.closed || c.instance!==db.ownerId || c.runId!==d.run_id || project!==d.project_id ||
        d.revision!==c.revision || c.epoch!==authority(db,d.run_id,d.role_id).epoch) throw conflict()
    if (c.operation==='reconcile') {
      const s=this.check(d,'settlement')
      if (this.active.has(d.id) || d.charged!==null || !s.settlement) throw conflict()
      const proof=s.settlement(d.id,d.message_id,d.remote_id)
      if (!proof || proof.delegationId!==d.id || proof.messageId!==d.message_id || proof.remoteId!==d.remote_id)
        throw new Error('未取得匹配原委托的最终结算凭证，继续保留费用')
      this.reconcile(project,d.id,proof.cost,proof.receipt)
      return
    }
    if (c.operation==='rebind') {
      if (this.active.has(d.id) || (d.terminal && d.charged!==null && !['candidate','evidence'].includes(d.state)))
        throw conflict()
      db.write(()=>{
        const s=this.check(d,'rebind')
        db.run('UPDATE delegations SET grant_version=?,contract=? WHERE id=?',s.grantVersion,contract(s),d.id)
        db.event(d.run_id,'delegation.rebound',{delegationId:d.id,previous:d.grant_version,grant:s.grantVersion},d.dispatch_id)
        this.change(d,d.terminal ? d.state : 'reconcile')
      })
      this.stopTimer(d.id)
      this.watchDeadline(this.row(d.id))
      return
    }
    if (c.operation==='discard' || c.operation==='review') {
      if (d.terminal!=='completed' || !['candidate','evidence'].includes(d.state) || d.cancelled) throw conflict()
      db.write(()=>{
        if (c.operation==='discard') return this.change(d,'discarded')
        this.check(d,'review')
        const q=inputOf(d)
        if (d.state==='candidate' && (q.reviewEpoch??d.epoch)===c.epoch) throw conflict()
        const item=db.get<{content:string;digest:string;remote_artifact:string;local_id:string|null}>(
          'SELECT * FROM delegation_artifacts WHERE delegation=?',d.id)
        if (!item || digest(item.content)!==item.digest) throw conflict()
        if (!item.local_id) {
          if (d.state!=='evidence') throw conflict()
          const ref=stageDelegatedReview(db,d.id,q.input,item.content)
          this.stage(d.id,{id:item.remote_artifact,body:item.content,last:true},ref)
        }
        db.run('UPDATE delegations SET request=? WHERE id=?',JSON.stringify({...q,reviewEpoch:c.epoch}),d.id)
        this.change(d,'candidate')
      })
      return
    }
    if (c.operation==='accept') {
      if (d.state!=='candidate' || d.cancelled) throw conflict()
      db.write(()=>{
        this.check(d,'accept')
        const q=inputOf(d)
        const a=db.get<Artifact>(`SELECT a.* FROM delegation_artifacts e JOIN artifacts a
          ON a.artifact_id=e.local_id AND a.version=e.version AND e.digest=a.digest
          WHERE e.delegation=? AND e.complete=1 AND a.slot='test-result' AND a.dispatch_id=?`,d.id,q.input.dispatchId)
        if (!a) throw conflict()
        acceptArtifact(db,reference(a))
        this.change(d,'accepted')
      })
      return
    }
    if (d.terminal || d.expires_at<=Date.now()) throw conflict()
    if (c.operation==='cancel') {
      if (d.cancelled || (!d.remote_id && !this.active.has(d.id))) throw conflict()
      if (d.remote_id) this.check(d,'cancel')
      db.write(()=>{
        db.run('UPDATE delegations SET cancelled=1 WHERE id=?',d.id)
        this.change(d,'cancel-pending')
      })
      if (!d.remote_id) return
      const active=this.active.get(d.id)
      if (active) active.abort()
      else this.schedule(d.id,'cancel',0)
      return
    }
    if (this.active.has(d.id) || !['input','query'].includes(c.operation)) throw conflict()
    const op=c.operation==='input'?'input':'get'
    const attempt=db.write(()=>{
      if (op==='input' && (d.state!=='input-required' || d.cancelled ||
          db.get("SELECT 1 FROM effects WHERE target_id=? AND kind='a2a.input'",d.id))) throw conflict()
      const send=this.prepare(d,op)
      this.change(d,op==='get'?'checking':'sending')
      return send
    })
    this.launch(d.id,attempt)
  }
  // Trusted cost evidence, separate from task status. Never a desktop-supplied charge.
  reconcile(project:string,id:string,cost:number,receipt:string) {
    this.db.write(()=>{
      const d=this.row(id)
      if (this.active.has(id) || d.project_id!==project || !receipt.trim() || !Number.isSafeInteger(cost) || cost<0 ||
          cost>d.cost_limit || d.charged!==null) throw conflict()
      this.db.run(`UPDATE delegations SET charged=?,revision=revision+1,
        terminal=coalesce(terminal,'reconciled'),state=CASE WHEN terminal IS NULL THEN 'reconciled' ELSE state END WHERE id=?`,cost,id)
      this.db.event(d.run_id,'delegation.reconciled',{delegationId:id,cost,proof:digest(receipt)},d.dispatch_id)
    })
    this.stopTimer(id)
    this.watchDeadline(this.row(id))
  }
  view(project:string,run:string):Delegation[] {
    if (!this.hasHistory) return []
    return this.db.all<Row & {report:string|null}>(`SELECT d.*,CAST(a.content AS TEXT) report FROM delegations d
      LEFT JOIN delegation_artifacts e ON e.delegation=d.id AND e.complete=1
      LEFT JOIN artifacts a ON a.artifact_id=e.local_id AND a.version=e.version AND a.digest=e.digest
      WHERE d.project_id=? AND d.run_id=? ORDER BY d.created_at`,project,run).map(d=>{
      const epoch=authority(this.db,run,d.role_id).epoch
      const retained=!!d.remote_id && !d.terminal && Date.now()<d.expires_at
      const waiting=retained && Date.now()<d.deadline
      const local=d.terminal==='completed' && !d.cancelled && ['candidate','evidence'].includes(d.state)
      const busy=this.active.has(d.id)
      const canQuery=retained && !busy && this.allowed(d,'get')
      const canCancel=!d.cancelled && (retained ? this.allowed(d,'cancel') : busy && !d.remote_id && !d.terminal)
      const canRebind=!busy && (local || !d.terminal || d.charged===null) && this.allowed(d,'rebind')
      const canReconcile=!busy && d.charged===null && !!this.service?.settlement && this.allowed(d,'settlement')
      const canRead=(local || d.state==='accepted') && this.allowed(d,'accept')
      const canAccept=d.state==='candidate' && canRead && !!d.report
      const canReview=local && (d.state==='evidence' || (inputOf(d).reviewEpoch??d.epoch)!==epoch) && this.allowed(d,'review')
      const authorizationRequired=(retained && !busy && !canQuery) || (local && !canAccept && !canReview)
      const pending=canAccept || canReview ? 'review' as const :
        canRebind || (waiting && authorizationRequired) ? 'auth' as const :
        waiting && canQuery && !d.cancelled && (d.state!=='input-required' || this.allowed(d,'input'))
          ? delegationInbox(d.state) : undefined
      return {
        id:d.id,revision:d.revision,epoch,taskId:inputOf(d).input.taskId,service:d.service,state:d.state,
        reserved:d.charged==null?d.cost_limit:0,charged:d.charged,deadline:d.deadline,expiresAt:d.expires_at,
        canQuery,canCancel,canRebind,canReview,canAccept,canDiscard:local,canReconcile,authorizationRequired,
        pending,report:canRead?d.report??undefined:undefined
      }
    })
  }
  close() {
    this.closed=true
    for (const controller of this.active.values()) controller.abort()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const timer of this.deadlines.values()) clearTimeout(timer)
    this.deadlines.clear()
    this.active.clear()
  }
}
