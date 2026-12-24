import { ACP_AGENT, type AcpInstallation } from './acp.js'
import { Delegations } from './delegations.js'
import type { ReviewService } from './a2a.js'
import { permits, recordCorrection, recoverAuthority, corrections, roleOf, authority, changeAuthority } from './authority.js'
import type { Control, Plan, RunPlan, RunRow, TaskRow, TaskSpec, AccountRow, TurnRow, ChatTurn, SubmitRequest, DispatchRow } from './domain.js'
import type { Account, State } from '../shared/contracts.js'
import { failure, taskOf } from './domain.js'
import type { HostCommand } from './protocol.js'
import { developmentPlan, openTree, finishTree, reviewInput, changeCommand, repositoryRoot } from './worktrees.js'
import { randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { Preflight, type Check, type ProbeResult } from './preflight.js'
import { Store, digest } from './store.js'
import { getAgent, registerAcp, checkCapabilities, type AgentAdapter, type Steer, type HandoffPort, type WorkspacePort } from './agents.js'
import { intent, startEffect, finishEffects, recoverEffects, supervise } from './execution.js'
import { inspectCluster, markUncertain, transition } from './cluster.js'
import { resolveDemoAgent } from './demo.js'
import { accountKey, defaultAccountKey, DEFAULT_AGENT, parsePlan } from './workflow.js'
import { coordinationPlan } from './coordinator.js'
import { checkWaits } from './inbox.js'
import { authorizeHandoff, handoffChannel, prepareStandby } from './handoff.js'
import { memoryChannel } from './mem.js'
import { attachRules, changeRule, projectRules, verifyRules } from './memory-store.js'
import { type AccountTarget, bindAcpAccount, accountLease, acquireAccount, changeAccount, checkBinding, checkEnabled, listAccounts, managedAccounts,
  accountClaims, bindingMatches, canRecheck, checkSelection, occupied, releaseAccount, updateObservation, verifyIdentity } from './accounts.js'
import { baselines, repositories, configure, policy, pinExecutionDirectory } from './projects.js'
import { snapshotOf, readObservation, type QuotaSnapshot } from './quota.js'
import { quote, startBudget, matchProfile, confirmBudget, waitingForQuota } from './ledger.js'
import { budgetOf } from './estimation.js'
import { authorizePool, changeMember, choose, evaluate, hasAccess, leadTask, members,
  poolVersion, protectLead, recordDecision, revokedDispatches } from './pool.js'
import { createRun, getRun, claim, deferForQuota, prepare, control, settle, advance, resolveDispatch, type QueueWait } from './runs.js'
import { createTurn, prepareTurn, finishTurn, turnEvent, snapshot, inspect, recoveryTargets, resolveTurn } from './sessions.js'

type Identity = {agent:string; account:string}
type Quota = QuotaSnapshot
const capacity=4
type Schedule=(account:AccountRow,quota:Quota,pool?:boolean)=>void
export type HostOptions = {
  dir?:string
  live?:boolean
  acp?:AcpInstallation
  a2a?:ReviewService
  resolveAgent?:(name:string)=>AgentAdapter
  onFatal?:(error:unknown)=>void
}

export class RuntimeHost {
  readonly delegations:Delegations
  readonly db: Store
  readonly live: boolean
  private readonly acp?:ReturnType<typeof registerAcp>
  private readonly resolve: (name:string)=>AgentAdapter
  private readonly onFatal?: HostOptions['onFatal']
  readonly preflight=new Preflight()
  readonly active = new Set<string>()
  private readonly workers = new Map<string,Steer>()
  private readonly stops = new Map<string,AbortController>()
  private readonly demoRuns = new Set<string>()
  private readonly accountClients = new Map<string,number>()
  readonly refreshes = new Map<string,Promise<{error?:string|null}> & {followUp?:boolean}>()
  private readonly handoffObservers = new Map<string,()=>void>()
  readonly resets = new Map<string,NodeJS.Timeout & {at:number;version:number}>()
  private inboxTimer?:NodeJS.Timeout
  get hasBackgroundWork() {
    return !!(this.scheduled || this.active.size || this.preflight.busy || this.delegations.busy ||
      this.refreshes.size || this.resets.size || this.inboxTimer)
  }
  // Only queue order and timing survive a pump. Never reuse an earlier authorization.
  private readonly rotation=new Map<string,Set<string>>()
  private readonly readyOrder=new Map<string,Map<string,QueueWait>>()
  scheduled?:NodeJS.Immediate|null
  closed=false

  constructor({ dir, live = false, acp, a2a, resolveAgent = live ? getAgent : resolveDemoAgent, onFatal }: HostOptions = {}) {
    const pilot=live && acp ? registerAcp(acp) : undefined
    this.acp=pilot
    this.db = new Store(dir)
    this.live = live
    this.resolve = pilot ? name=>name===pilot.name ? pilot.adapter : resolveAgent(name) : resolveAgent
    this.onFatal = onFatal
    try {
      this.delegations=new Delegations(this.db,a2a)
      this.reconcile()
      if (pilot) this.db.write(()=>{
        for (const binding of pilot.bindings) bindAcpAccount(this.db,pilot.name,binding)
      })
      this.delegations.recover()
    } catch (error) {this.db.close();throw error}
  }

  reconcile() {
    const db = this.db
    // A missing acknowledgement is not evidence that a process never ran.
    db.write(() => {
      recoverEffects(db)
      recoverAuthority(db)
      db.run("UPDATE turns SET state='steer_unknown' WHERE state='steering'")
      // Only unstarted claims are safe for the new owner to settle after a failed preflight.
      db.run("UPDATE dispatches SET owner_id=? WHERE released_at IS NULL AND phase='claimed'", db.ownerId)
      for (const d of db.all<DispatchRow>("SELECT * FROM dispatches WHERE released_at IS NULL AND phase IN ('starting','running')")) {
        markUncertain(db, d.dispatch_id, 'host-restart')
      }
      db.run(`UPDATE claims SET uncertain=1 WHERE kind!='dispatch' OR holder IN
        (SELECT dispatch_id FROM dispatches WHERE phase!='claimed')`)
      for (const t of db.all<TurnRow>("SELECT * FROM turns WHERE state IN ('starting','running','queued')")) {
        if (t.state === 'queued') finishTurn(db, t, null, '主机中断，未投递。请确认后重新发送。')
        else {
          db.run("UPDATE turns SET state='uncertain',error='发送结果未知，请核对' WHERE turn_id=?", t.turn_id)
          db.run("UPDATE sessions SET state='uncertain' WHERE session_id=?", t.session_id)
          turnEvent(db, t.session_id, t.turn_id, 'turn.uncertain')
        }
      }
      for (const r of db.all<RunRow>("SELECT * FROM runs WHERE state IN ('running','pausing','cancelling')")) {
        if (r.state !== 'cancelling') {
          const seq = db.event(r.run_id, 'control.recoveryPause')
          db.run("UPDATE runs SET state='pausing', control_sequence=? WHERE run_id=?", seq, r.run_id)
        }
        advance(db, r.run_id)
      }
    })
  }

  state(project: string, id: string | null | undefined, plan: Plan) {
    const view:State = {...snapshot(this.db, project, id, plan, this.live),workerInput:true,projectRules:projectRules(this.db,project)}
    if (this.live) {
      this.checkAccountClients()
      const pool=members(this.db,project)
      view.poolVersion=poolVersion(pool)
      const weights=new Map(pool.map(m=>[m.account_id,m.weight]))
      const rows=managedAccounts(this.db)
      const claims=accountClaims(this.db,rows)
      // Identity hashes include the provider. A claim on any alias blocks the same verified identity.
      const uncertain=new Set<string>()
      if (this.acp) for (const row of rows) {
        if (row.identity_hash && claims.get(row.account_key)?.uncertain) uncertain.add(row.identity_hash)
      }
      const bindings=rows.flatMap(row=>{
        const [agent,account]=row.account_key.split(':')
        if (agent!==ACP_AGENT || !this.acp?.available(account) || row.state!=='enabled' || row.health!=='signed-in' ||
            !row.identity_hash || row.operation || uncertain.has(row.identity_hash)) return []
        return [{account,accountId:row.account_id,bindingVersion:row.version}]
      })
      view.acp={agent:ACP_AGENT,name:'Claude Code · ACP',bindings,
        reason:bindings.length ? undefined : '尚未验证执行器、账号绑定与只读隔离'}
      const managed:Account[] = listAccounts(this.db,rows.filter(r=>!r.account_key.startsWith(ACP_AGENT+':')),claims).map(a=>({
        ...a,poolWeight:weights.get(a.accountId) ?? 0
      }))
      view.managedAccounts = managed
      // Logging in again can restore the alias without restoring an old conversation.
      const session = view.session
      if (session?.account && session.sessionId) {
        const key = defaultAccountKey(session.account)
        const row = rows.find(a=>a.account_key===key)
        if (row && !bindingMatches(this.db,key,{runId:session.runId,sessionId:session.sessionId},row))
          session.bindingExpired = true
      }
      const now = Date.now()
      for (const a of managed) {
        if (!a.quota) continue
        for (const w of a.quota.buckets.flatMap(b=>b.windows)) {
          const time = w.resetsAt*1000
          if (time>now && (!view.nextQuotaReset || time<view.nextQuotaReset)) view.nextQuotaReset=time
        }
      }
      if (view.session?.status==='running') {
        const ready=view.session.tasks?.filter(t=>t.status==='ready') ?? []
        const enabled=new Map(rows.filter(a=>a.state==='enabled').map(a=>[a.account_key,a]))
        const demands=ready.flatMap(task=>{
          const account=!task.automatic && enabled.get(accountKey(task))
          return account ? [{task,account,q:snapshotOf(account)}] : []
        })
        if (ready.some(t=>t.allocation) || waitingForQuota(this.db,{project_id:project,run_id:view.session.id},demands))
          view.session.waitingForQuota=true
      }
      view.accounts = managed.filter(a=>a.agent===DEFAULT_AGENT && a.state==='enabled' &&
        a.health==='signed-in' && !['uncertain','account'].includes(a.occupancy)).map(a=>a.account)
    }
    if (view.session?.kind==='run') {
      const reviews=this.delegations.view(project,view.session.id)
      if (reviews.length) view.session.delegations=reviews
    }
    const tasks=view.session?.tasks ?? []
    const candidates=!view.archived && view.session?.status==='running' ?
      tasks.flatMap(t=>t.dispatchId && this.workers.has(t.dispatchId)?[t.dispatchId]:[]) : []
    const allowed=new Set(candidates)
    if (candidates.length) for(const id of revokedDispatches(this.db,candidates)) allowed.delete(id)
    for (const task of tasks) {
      task.canSteer = !!task.dispatchId && allowed.has(task.dispatchId) &&
        !task.messages?.some(m => m.delivery === 'steering' || m.delivery === 'steer_unknown')
    }
    return view
  }

  steer(project: string, config: {version:number}, command: SubmitRequest) {
    const { id, taskId, dispatchId, sessionId, text, requestId, expectedPolicyVersion, instance } = command
    const db = this.db
    if (!id || !sessionId || !taskId || !dispatchId) throw new Error('缺少介入目标')
    let send:Steer|undefined
    const payload:unknown[]=[id,taskId,dispatchId,sessionId,text,expectedPolicyVersion,command.generation]
    if (command.correction!==undefined) payload.push(command.correction)
    let visibility:'local'|'shared'|'withdrawn'='local'
    const supersedes=command.correction?.supersedes
    const result = db.receipt(project, 'steer', requestId,payload, () => {
      if (instance !== db.ownerId || expectedPolicyVersion !== config.version) throw new Error('项目或主机已变化，请重新选择 Worker')
      send = this.workers.get(dispatchId)
      const target = db.get<Identity & {generation:number}>(`SELECT d.agent,d.account,s.generation FROM sessions s JOIN dispatches d USING(dispatch_id,run_id)
        JOIN runs r ON r.run_id=s.run_id AND r.project_id=s.project_id WHERE s.project_id=? AND s.run_id=? AND s.session_id=?
        AND s.kind='worker' AND s.state='active' AND d.task_id=? AND d.dispatch_id=? AND d.phase='running'
        AND d.released_at IS NULL AND r.state='running' AND d.owner_id=?`, project,id,sessionId,taskId,dispatchId,instance)
      if (!send || !target || !permits(db,dispatchId) || target.generation!==(command.generation??1)) {
        throw new Error('Worker 已结束或派发已变化，未插入消息')
      }
      checkBinding(db,accountKey(target),{runId:id})
      verifyRules(db,project,dispatchId)
      if (!hasAccess(db,dispatchId)) throw new Error('项目账号池授权已撤销')
      if (db.get("SELECT 1 FROM turns WHERE session_id=? AND state IN ('steering','steer_unknown')",sessionId)) {
        throw new Error('上一条介入消息尚未确认')
      }
      const shared=!!db.get("SELECT 1 FROM runs WHERE run_id=? AND json_extract(plan_json,'$.handoff') IS NOT NULL",id)
      visibility=command.correction?.visibility??(shared?'shared':'local')
      if (command.correction!==undefined && (!command.correction || !['shared','local','withdrawn'].includes(command.correction.visibility) ||
          (visibility==='shared' && !shared) || (visibility==='withdrawn' && supersedes===undefined) ||
          (supersedes!==undefined && (!Number.isSafeInteger(supersedes) ||
            !corrections(db,id,'worker:'+taskId).active.some(r=>r.sequence===supersedes))))) throw new Error('职责修正引用或可见范围无效')
      const turnId = randomUUID()
      intent(db,dispatchId,target.generation,'input',turnId,sessionId)
      db.run("INSERT INTO turns(turn_id,session_id,state,input,started_at) VALUES(?,?,'steering',?,?)",turnId,sessionId,text,Date.now())
      turnEvent(db,sessionId,turnId,'worker.steering')
      return { id, sessionId, turnId, requestId }
    })
    // A replayed receipt must never repeat a write to an external turn.
    if (send) {
      const finish = (status:string) => {
        if (!this.closed) db.write(() => {
          if (!db.run("UPDATE turns SET state=? WHERE turn_id=? AND state='steering'",status,result.turnId).changes) return
          db.run("UPDATE effects SET state=?,updated_at=? WHERE target_id=? AND kind='input' AND operation_key=? AND state='pending'",
            status==='steer_unknown'?'uncertain':status,Date.now(),dispatchId,result.turnId)
          if (status==='steered') recordCorrection(db,result.turnId,visibility,supersedes)
          turnEvent(db,sessionId,result.turnId,'worker.' + status)
        })
      }
      const steer = send
      Promise.resolve().then(() => {
        if (this.closed || this.workers.get(dispatchId)!==steer || !permits(db,dispatchId) || !hasAccess(db,dispatchId))
          throw Object.assign(new Error('介入授权已失效'),{rejected:true})
        return steer(text)
      }).then(() => finish('steered'),
        error => finish(error?.rejected ? 'steer_rejected' : 'steer_unknown')).catch(error => this.fail(error))
    }
    return result
  }

  submit(project: string, command: SubmitRequest, shared=this.resolve===getAgent): {id:string}|Promise<{id:string}> {
    command=structuredClone(command)
    const db = this.db
    const config = policy(db, project)
    const { kind, requestId, id, account, expectedPolicyVersion, expectedEventSequence } = command
    const text = command.text
    const model = command.model
    if (model !== undefined && (kind !== 'chat' || !this.live || typeof model !== 'string' || !model))
      throw new Error('请选择有效的对话模型')
    if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('请输入 1 至 8000 个字符')
    if (kind === 'steer') return this.steer(project, config, command)
    if (!['run','chat'].includes(kind)) throw new Error('未知操作')
    const dynamic = command.dynamic === true
    if (dynamic && (kind !== 'run' || command.plan)) throw new Error('自主协作由平台创建计划')
    const tasks = dynamic ? coordinationPlan(text,command.bindings,this.live) : kind === 'run' ? parsePlan(command.plan) : null
    if (tasks && id) throw new Error('不允许指定新运行 ID')
    const payload:unknown[] = [id, kind === 'chat' ? account : null, text, tasks, expectedPolicyVersion, expectedEventSequence]
    if (command.bindings) payload.push(command.bindings)
    if (command.shareHistory===true) payload.push({shareHistory:true})
    if (model) payload.push({model})
    if (dynamic) payload.push('dynamic')
    if (dynamic && command.review===true) payload.push('review')
    if (command.development!=null) {
      if (!dynamic) throw new Error('隔离开发仅在自主协作中开放')
      payload.push({development:command.development})
    }
    if (command.handoff) payload.push(command.handoff)
    const validateBindings=()=>{
      if (policy(db,project).version!==config.version) throw new Error('STALE_POLICY')
      if (expectedPolicyVersion != null && config.version !== expectedPolicyVersion) throw new Error('STALE_POLICY')
      if (tasks?.some(t=>t.agent===ACP_AGENT) && (!this.acp || !command.bindings || dynamic || command.handoff || command.development!=null))
        throw new Error('ACP 仅允许显式选择已验证的固定计划 Worker')
      const accounts=new Map<string,AccountRow>()
      if (command.bindings) {
        const requested:(Pick<TaskSpec,"agent"|"account"> & {id?:string;budget?:TaskSpec['budget']})[] = tasks ?? [{agent:DEFAULT_AGENT,account:account??''}]
        if (!Array.isArray(command.bindings) || command.bindings.length!==requested.length ||
            command.bindings.some(b=>!b || typeof b!=='object')) throw new Error('请逐项核对账号')
        for (const task of requested) {
          const selected = command.bindings.find(b=>tasks ? b.taskId===task.id : b.account===task.account)
          if (!selected) throw new Error('账号已变化，请重新选择后再发送')
          if (selected.automatic===true) {
            if (!tasks || !this.live || selected.account!=null || 'agent' in selected) throw new Error('只有真实协作任务可使用自动分配')
            authorizePool(db,project,task,selected)
          } else {
            if (selected.agent!==undefined && selected.agent!==task.agent) throw new Error('执行器与账号绑定不匹配')
            if (task.agent===ACP_AGENT && (selected.agent!==ACP_AGENT || !task.account || !this.acp?.available(task.account)))
              throw new Error('ACP 执行器或账号绑定不匹配')
            const key=accountKey(task)
            const a=accounts.get(key) ?? checkEnabled(db,key)
            if (!a || a.health!=='signed-in' || selected.account!==task.account || selected.accountId!==a.account_id || selected.bindingVersion!==a.version)
              throw new Error('账号已变化，请重新选择后再发送')
            accounts.set(key,a)
          }
          const budget=tasks && budgetOf(selected.budget)
          if (budget) task.budget=budget
        }
      }
      return accounts
    }
    if (!tasks) {
      const result=db.receipt(project,kind,requestId,payload,()=>{
        const accounts=validateBindings()
        const key=defaultAccountKey(account??'')
        const selected=accounts.get(key)
        if (model && !snapshotOf(selected ?? checkEnabled(db,key))?.inventory?.models?.includes(model))
          throw new Error('当前账号不支持所选模型，请刷新模型列表或重新选择。')
        return createTurn(db,project,command,config,selected)
      })
      this.wake()
      return result
    }
    if (typeof requestId!=='string' || !requestId.trim() || requestId.length>200) throw new Error('缺少有效 requestId')
    // Freeze the caller's payload before attaching grants or derived budgets.
    const encoded=JSON.stringify(payload), hash=digest(encoded)
    const args=[project,kind,requestId] as const
    const key=JSON.stringify(args)
    const saved=db.get<{digest:string;decision:string}>('SELECT digest,decision FROM receipts WHERE project_id=? AND scope=? AND request_id=?',...args)
    if (saved) {
      if (saved.digest!==hash) throw new Error('REQUEST_CONFLICT')
      const result=JSON.parse(saved.decision)
      if (typeof result?.id!=='string') throw new Error('请求回执格式错误')
      return result
    }
    const previous=db.get<{payload_digest:string;reason:string|null}>('SELECT payload_digest,reason FROM command_intents WHERE project_id=? AND scope=? AND request_id=?',...args)
    if (previous) {
      if (previous.payload_digest!==hash) throw new Error('REQUEST_CONFLICT')
      const pending=this.preflight.requests.get(key)
      if (pending) return pending
      throw new Error(previous.reason??'请核对原请求')
    }
    const inspect=()=>{
      const accounts=validateBindings()
      if (command.handoff && !dynamic) throw new Error('自动接替只在自主协作中开放')
      const adapters=new Map<string,AgentAdapter>()
      for (const t of tasks) {
        if (!adapters.has(t.agent)) adapters.set(t.agent,this.resolve(t.agent))
        checkCapabilities(t,adapters.get(t.agent))
      }
      const checks:Check[]=[]
      const bindings:string[]=[]
      for (const [name,t] of new Map(tasks.filter(t=>!t.automatic).map(t=>[accountKey(t),t]))) {
        if (!t.account) throw new Error('缺少固定账号')
        const a=accounts.get(name) ?? checkEnabled(db,name)
        const adapter=adapters.get(t.agent)!
        const binding=digest(JSON.stringify([name,a?.account_id,a?.version,a?.identity_hash,adapter.transport,adapter.capabilities]))
        bindings.push(binding)
        if (!occupied(db,name)) checks.push({key:binding,adapter,account:t.account})
      }
      const repos=repositories(db,project)
      return {repos,checks,versions:JSON.stringify({policy:config.version,bindings,repositories:digest(JSON.stringify(repos))})}
    }
    const {repos,checks,versions}=inspect()
    db.write(()=>db.run(`INSERT INTO command_intents(project_id,scope,request_id,payload_digest,owner_id,expected_versions,state)
      VALUES(?,?,?,?,?,?,'checking')`,...args,hash,db.ownerId,versions))
    const complete=({baselines:base,changes}:ProbeResult)=>{
      if (this.closed) throw new Error('主机已关闭')
      if (inspect().versions!==versions) throw new Error('预检期间账号、能力或仓库绑定已变化')
      const result=db.receipt(project,kind,requestId,JSON.parse(encoded),()=>{
        const handoff=command.handoff ? authorizeHandoff(db,project,config,tasks,command.handoff,this.live) : undefined
        const created=createRun(db,project,tasks,text,requestId,hash,base,expectedPolicyVersion,dynamic,command.review===true,handoff,changes)
        if (!db.run(`UPDATE command_intents SET state='created',result_ref=? WHERE project_id=? AND scope=? AND request_id=?
          AND owner_id=? AND state='checking'`,created.id,...args,db.ownerId).changes) throw new Error('预检持有者已变化')
        return created
      })
      if (!this.live && command.demoInteractive && getRun(db,project,result.id).state==='running') this.demoRuns.add(result.id)
      this.wake()
      return result
    }
    const reject=(cause:unknown):never=>{
      if (!this.closed) db.write(()=>{
        // A failed receipt transaction has rolled back createRun and its scheduling facts.
        if (failure(cause).code?.startsWith('ERR_SQLITE')) {
          db.run("DELETE FROM command_intents WHERE project_id=? AND scope=? AND request_id=? AND owner_id=? AND state='checking'",...args,db.ownerId)
        } else db.run(`UPDATE command_intents SET state='rejected',reason='预检未通过，请刷新后重新提交'
          WHERE project_id=? AND scope=? AND request_id=? AND owner_id=? AND state='checking'`,...args,db.ownerId)
      })
      throw cause
    }
    const demo=this.resolve===resolveDemoAgent
    try {
      // Only the offline embedding may complete inline. Shared windows always yield.
      const pending:Promise<void>[]=[]
      for (const check of checks) {
        const p=shared ? this.preflight.status(check) : check.adapter.manageAccount('status',check.account)
        if (p) pending.push(p)
      }
      if (!shared && !pending.length) {
        const base=baselines(db,project)
        return complete({baselines:base,changes:command.development==null ? undefined : developmentPlan(db,command.development,base,demo)})
      }
      // Inspect Git last so slow account checks cannot age a previously read HEAD.
      // complete() compares the registered checkout versions again before committing.
      const promise=Promise.all(pending)
        .then(()=>this.preflight.probe(db,repos,command.development,demo))
        .then(complete).catch(reject).finally(()=>this.preflight.requests.delete(key))
      this.preflight.requests.set(key,promise)
      return promise
    } catch (cause) { return reject(cause) }
  }

  command(project: string, message: Extract<HostCommand,{action:'submit'}>): ReturnType<RuntimeHost['submit']>
  command(project: string, message: HostCommand): unknown
  command(project: string, message: HostCommand) {
    const db = this.db
    const { action } = message
    if ('expected' in message && message.expected && ['account.acquire','account.disable','account.remove'].includes(action)) {
      checkSelection(db,message.account,message.expected)
    }
    policy(db, project, ['policy','state','runs','inspectCluster','inspect','events','submission.status','receipt','recover','history'].includes(action))
    switch (action) {
      case 'changes.merge':
      case 'changes.cleanup': return changeCommand(db,project,message)
      case 'memory.set': return changeRule(db,project,message)
      case 'pool.set': {
        if (!this.live) throw new Error('请在 Codex 模式管理项目账号池')
        const result=changeMember(db,project,message)
        this.wake()
        return result
      }
      case 'quota.confirm': {
        if (!this.live || message.instance!==db.ownerId) throw new Error('请重新选择任务核对额度')
        const receipt=confirmBudget(db,project,message)
        this.wake()
        return receipt
      }
      case 'policy': return policy(db, project, true)
      case 'history': return this.state(project, null, { tasks:[] }).sessions
      case 'submit': return this.submit(project, message)
      case 'configure': return configure(db, project, message)
      case 'repository.add': {
        if (!this.live || message.instance!==db.ownerId || message.projectId!==project) throw new Error('请重新核对项目与仓库')
        const existing=db.all<{id:string;path:string}>('SELECT repo_id id,checkout_path path FROM repositories WHERE project_id=?',project)
        const path=repositoryRoot(message.path)
        if (existing.some(r=>r.path===path)) throw new Error('此仓库已登记')
        const repositories=[...existing.filter(r=>r.id!=='main'),{id:message.repo,path}]
        return configure(db,project,{...message,settings:{repositories}})
      }
      case 'state': return this.state(project, message.id, { tasks: parsePlan(message.plan) })
      case 'runs': return db.all('SELECT run_id runId,state,goal,control_sequence controlSequence FROM runs WHERE project_id=? ORDER BY rowid DESC', project)
      case 'inspectCluster': return inspectCluster(db, project, message.runId)
      case 'inspect':
      case 'recover': return inspect(db, project, message.runId)
      case 'events': {
        const {runId,after=0}=message
        if (!Number.isSafeInteger(after) || after < 0) throw new Error('无效游标')
        if (message.sessionId) {
          return db.all(`SELECT e.* FROM session_events e JOIN sessions s USING(session_id)
            WHERE s.project_id=? AND e.session_id=? AND sequence>? ORDER BY sequence`, project, message.sessionId, after)
        }
        getRun(db, project, runId)
        return db.all<{kind:string;sequence:number;dispatch_id:string;data_json:string}>('SELECT * FROM events WHERE run_id=? AND sequence>? ORDER BY sequence',runId,after)
          .map(({kind,sequence,dispatch_id,data_json}) => ({ type:kind, sequence, runId, dispatchId:dispatch_id, ...JSON.parse(data_json) }))
      }
      case 'submission.status': {
        const {scope,requestId}=message
        if (!['run','chat','steer'].includes(scope)) throw new Error('请求范围无效')
        const saved=db.get<{decision:string}>('SELECT decision FROM receipts WHERE project_id=? AND scope=? AND request_id=?',project,scope,requestId)
        if (saved) return {state:'created',id:JSON.parse(saved.decision).id}
        return db.get('SELECT state,reason FROM command_intents WHERE project_id=? AND scope=? AND request_id=?',project,scope,requestId)??null
      }
      case 'receipt': {
        const { requestId } = message
        const row = db.get<{decision:string}>('SELECT decision FROM receipts WHERE project_id=? AND scope=? AND request_id=?', project, message.scope, requestId)
        return row ? JSON.parse(row.decision) : null
      }
      case 'backup':
        if (this.active.size || db.get("SELECT 1 FROM claims WHERE uncertain=0 AND kind!='dispatch'")) throw new Error('请等待在途操作结束')
        return { file: db.backup() }
      case 'claims':
        this.checkAccountClients()
        return db.all(`SELECT c.* FROM claims c
          LEFT JOIN turns t ON c.holder=t.turn_id LEFT JOIN sessions s ON t.session_id=s.session_id
          LEFT JOIN dispatches d ON c.holder=d.dispatch_id LEFT JOIN runs r ON d.run_id=r.run_id
          WHERE c.kind='account' OR s.project_id=? OR r.project_id=?`, project,project)
      case 'execution.resolve': {
        const {entryId,holder,version,evidence,instance,requestId}=message
        if (instance!==db.ownerId || !entryId || !holder || !version) throw new Error('请重新选择原会话的待核对记录')
        if (typeof evidence!=='string' || !evidence.trim() || evidence.length>500)
          throw new Error('请填写 1 至 500 字的停止依据')
        const result=db.receipt(project,action,requestId,[instance,entryId,holder,version,evidence],()=>{
          const target=recoveryTargets(db,project,entryId).find(t=>t.holder===holder)
          if (!target || target.version!==version || this.active.has(holder)) throw new Error('待核对目标已变化，请刷新会话')
          const proof={holder,entryId,version,instance,evidence:evidence.trim(),operator:userInfo().username,at:Date.now()}
          if (target.kind==='turn') resolveTurn(db,project,holder)
          else {
            const run=getRun(db,project,entryId)
            resolveDispatch(db,run,holder,target.taskId!)
            const sequence=db.event(entryId,'control.resolve',{dispatchId:holder,requestId,evidence:proof.evidence},holder)
            db.run('UPDATE runs SET control_sequence=? WHERE run_id=?',sequence,entryId)
            advance(db,entryId)
          }
          return {...proof,released:true}
        })
        this.wake()
        return result
      }
      case 'resolve-claim': {
        const { holder, evidence, requestId } = message
        const result = db.receipt(project, 'resolve-claim', requestId, [holder,evidence], () => {
          const entry = db.get<{kind:string;account_key:string}>("SELECT * FROM claims WHERE holder=? AND uncertain=1 AND kind!='dispatch'", holder)
          if (!entry || !evidence?.trim()) throw new Error('需要待核对的会话或账号操作与停止证据')
          if (message.expected) {
            checkSelection(db,message.account,message.expected)
            if (entry.kind!=='account' || !message.account || entry.account_key!==defaultAccountKey(message.account)) throw new Error('账号操作不匹配')
          }
          if (entry.kind === 'turn') resolveTurn(db,project,holder)
          if (entry.kind === 'account') {
            db.run(`UPDATE managed_accounts SET state='disabled',operation=NULL,health='unknown',version=version+1
              WHERE account_key=? AND state!='removed' AND operation IS NOT NULL`,entry.account_key)
            db.run('DELETE FROM claims WHERE holder=?',holder)
          }
          return { holder, evidence, released:true }
        })
        this.wake()
        return result
      }
      case 'account.refresh': {
        if (!this.live || !message.expected) throw new Error('请在 Codex 模式选择账号')
        checkSelection(db,message.account,message.expected)
        const a = checkEnabled(db,defaultAccountKey(message.account))
        if (!a || (a.health!=='signed-in' && (!canRecheck(a) || occupied(db,a.account_key))))
          throw new Error('请先检查登录。')
        return this.refreshAccount(a)
      }
      case 'accounts':
        this.checkAccountClients()
        return listAccounts(db).filter(a=>a.agent!==ACP_AGENT)
      case 'account.disable':
      case 'account.remove': {
        const result = db.write(() => changeAccount(db,message.account,action === 'account.remove'))
        this.wake()
        return result
      }
      case 'account.acquire': {
        this.checkAccountClients()
        const {holder} = db.write(() => acquireAccount(db,message.account,message.operation))
        if (Number.isInteger(message.pid) && message.pid > 0) this.accountClients.set(holder, message.pid)
        return { holder }
      }
      case 'account.release': {
        const {holder,success} = message
        const lease = accountLease(db,holder)
        const finish = (observation?:unknown) => {
          const result = db.write(() => releaseAccount(db,holder,readObservation(observation)))
          this.accountClients.delete(holder)
          this.wake()
          return result
        }
        if (!lease.operation || success !== true) return finish()
        // Only the host observes identity, never trust client-supplied IDs.
        const [agent,account] = lease.account_key.split(':')
        return Promise.resolve().then(() => this.resolve(agent).readIdentity?.(account,lease.operation==='logout'?'identity':'full'))
          .then(finish, () => finish())
      }
      case 'delegation.control': return this.delegations.control(project,message)
      case 'inbox.respond':
      case 'pause':
      case 'resume':
      case 'retry':
      case 'resolve':
      case 'cancel': {
        const result = control(db, project, message)
        if (action==='cancel') {
          this.delegations.cancelRun(message.runId)
          for (const d of db.all<{dispatch_id:string}>("SELECT dispatch_id FROM dispatches WHERE run_id=? AND released_at IS NULL",message.runId)) {
            this.workers.delete(d.dispatch_id)
            this.stops.get(d.dispatch_id)?.abort()
          }
        }
        this.wake()
        return result
      }
      default: throw new Error('未知主机命令')
    }
  }

  async resume(project:string,message:Control) {
    const db=this.db
    if (db.get("SELECT 1 FROM receipts WHERE project_id=? AND scope='control' AND request_id=?",project,message.requestId))
      return control(db,project,message)
    const repos=repositories(db,project)
    const {baselines}=await this.preflight.probe(db,repos,undefined,false)
    if (this.closed || JSON.stringify(repos)!==JSON.stringify(repositories(db,project))) throw new Error('仓库绑定已变化')
    const result=control(db,project,message,baselines)
    this.wake()
    return result
  }

  checkAccountClients() {
    for (const [holder, pid] of this.accountClients) {
      try { process.kill(pid, 0) } catch {
        // A missing process is a reason to investigate, never proof that its children are gone.
        this.db.write(() => this.db.run("UPDATE claims SET uncertain=1 WHERE kind='account' AND holder=?", holder))
        this.accountClients.delete(holder)
      }
    }
  }

  wake() {
    if (this.scheduled || this.closed) return
    this.scheduled = setImmediate(() => {
      this.scheduled = null
      try { this.pump() } catch (error) { this.fail(error) }
    })
  }

  fail(error: unknown) {
    this.closed = true
    this.delegations.close()
    this.preflight.close()
    if (this.onFatal) this.onFatal(error)
    else throw error
  }

  start(id: string, fn: ()=>unknown) {
    this.active.add(id)
    setImmediate(async () => {
      try {
        if (!this.closed) await fn()
      } catch (error) {
        this.fail(error)
      } finally {
        this.stops.delete(id)
        this.active.delete(id)
        this.wake()
      }
    })
  }

  // Only merge reads for the same binding. Different profiles can share a user
  // while seeing different workspaces, model lists or usage buckets.
  refreshAccount(a: AccountRow) {
    const key = a.account_id + ':' + a.version
    const existing = this.refreshes.get(key)
    if (existing) return existing
    const [agent,alias] = a.account_key.split(':')
    let readError: string|undefined
    const request = Promise.resolve().then(()=>this.resolve(agent).readIdentity?.(alias,'full'))
      .catch(cause=>{
        // Only expose known failure categories. CLI errors may contain private data.
        switch (failure(cause).code) {
          case 'CODEX_NOT_FOUND': readError='找不到 Codex CLI，请安装 Codex 后重启 NexCode。'; break
          case 'CODEX_START': readError='无法启动 Codex，请检查安装和运行权限。'; break
          case 'CODEX_TIMEOUT': readError='Codex 响应超时，请重新刷新额度。'; break
          case 'CODEX_IDENTITY': readError='Codex 未返回账号信息，请检查登录。'; break
        }
        return null
      }).then(observation=>{
        if (this.closed) return {error:'主机已关闭'}
        const error = this.db.write(()=>updateObservation(this.db,a,readObservation(observation),readError))
        if (!error) {
          const observer=this.handoffObservers.get(key)
          if (observer) observer()
        }
        return {error}
      }).finally(()=>{
        this.refreshes.delete(key)
        this.wake()
      })
    this.refreshes.set(key,request)
    return request
  }

  refreshAfterEvent(a: AccountRow) {
    if (!this.live || this.closed || a.account_key.startsWith(ACP_AGENT+':') || !snapshotOf(a)) return
    const next = this.db.get<AccountRow>('SELECT * FROM managed_accounts WHERE account_id=? AND version=?',a.account_id,a.version)
    if (next?.state!=='enabled' || next.operation) return
    const inFlight = this.refreshes.get(a.account_id + ':' + a.version)
    if (inFlight) {
      // A turn can finish while a previous change is being sampled. Read once
      // more after the outstanding result instead of losing the final change.
      if (!inFlight.followUp) {
        inFlight.followUp = true
        inFlight.then(()=>this.refreshAfterEvent(a),()=>{})
      }
      return
    }
    this.refreshAccount(next).catch(e=>this.fail(e))
  }

  private scheduleReset(a: AccountRow,q: Quota,pool:boolean) {
    const now = Date.now()
    const at = Math.min(...q.buckets.flatMap(b=>b.windows.map(w=>w.resetsAt*1000)).filter(t=>t>q.checkedAt),
      pool ? q.checkedAt+(q.unavailable ? 60000 : 300000) : Infinity)
    const key = a.account_id
    const previous=this.resets.get(key)
    if (previous?.at===at && previous.version===a.version && at>now) return
    clearTimeout(previous)
    this.resets.delete(key)
    if (!Number.isFinite(at)) return
    if (at<=now) {
      if (!this.refreshes.has(key+':'+a.version)) this.refreshAfterEvent(a)
      return
    }
    const timer = setTimeout(()=>{
      this.resets.delete(key)
      if (at>Date.now()) this.wake()
      else this.refreshAfterEvent(a)
    },Math.max(1,Math.min(2147483647,at-now)))
    this.resets.set(key,Object.assign(timer,{at,version:a.version}))
  }

  private queueTurn(t:ChatTurn) {
    const db=this.db
    const key=accountKey(t)
    if (occupied(db,key)) return false
    const claimed=db.write(()=>{
      try { checkBinding(db,key,{runId:t.source_run_id??undefined,sessionId:t.session_id}) }
      catch (cause) {
        const error=failure(cause)
        if (error.code!=='STALE_ACCOUNT') throw error
        finishTurn(db,t,null,error.message)
        return false
      }
      if (!db.run("UPDATE turns SET state='starting',started_at=? WHERE turn_id=? AND state='queued'",Date.now(),t.turn_id).changes)
        return false
      db.run("INSERT INTO claims VALUES(?,?,'turn',?,0)",key,t.turn_id,Date.now())
      intent(db,t.turn_id,t.generation,'start','',t.session_id)
      turnEvent(db,t.session_id,t.turn_id,'turn.starting')
      return true
    })
    if (claimed) this.start(t.turn_id,()=>this.chat(t))
    return claimed
  }

  private claimTask(run:RunRow,task:TaskSpec,leadBlocked:boolean,wait:QueueWait) {
    const db=this.db
    function skip(reason:NonNullable<QueueWait['reason']>) {
      wait.blockedAt??=Date.now()
      wait.reason=reason
    }
    const waiting=db.get<{id:string;epoch:number}>("SELECT id,epoch FROM handoffs WHERE run_id=? AND task_id=? AND state='waiting'",run.run_id,task.id)
    const failClaim=(error:Error,code:string)=>{
      db.write(()=>{
        db.run("UPDATE tasks SET status='failed',error=?,version=version+1 WHERE run_id=? AND task_id=? AND status='ready'",
          error.message,run.run_id,task.id)
        if (waiting) {
          const a=authority(db,run.run_id,roleOf(task))
          if (a.phase!=='waiting' || a.epoch!==waiting.epoch ||
              !db.run("UPDATE handoffs SET state='failed' WHERE id=? AND epoch=? AND state='waiting'",waiting.id,a.epoch).changes)
            throw new Error('接替状态已变化')
          changeAuthority(db,a,'idle',null)
        }
        db.event(run.run_id,'task.failed',{taskId:task.id,code})
        advance(db,run.run_id,task.id)
        if (task.replyTo) this.wake()
      })
    }
    if (waiting && corrections(db,run.run_id,roleOf(task)).restricted) return
    try {checkCapabilities(task,this.resolve(task.agent))}
    catch (cause) { return failClaim(failure(cause),'CAPABILITY_CHANGED') }
    if (!task.automatic && occupied(db,accountKey(task))) {
      skip('occupied')
      return
    }
    try {
      return db.write(()=>{
        if (task.automatic) {
          const decision=leadBlocked ?
            {reason:'汇总额度不足或估算未知，请刷新额度。若上界缺失，请取消后填写汇总预算再提交。',details:[]} : choose(db,run,task)
          const winner='winner' in decision ? decision.winner : undefined
          const id=winner && claim(db,run,{...task,account:winner.entry.account},winner.rows,wait)
          if (!id) skip(leadBlocked?'lead':'pool')
          recordDecision(db,run,task,decision,id)
          return id
        }
        const account=checkBinding(db,accountKey(task),{runId:run.run_id})
        const q=snapshotOf(account)
        const lines=q?.blocked ? null : quote(db,run,task,account,q)
        if (lines) return claim(db,run,task,lines,wait)
        skip('quota')
      })
    } catch (cause) {
      const error=failure(cause)
      if (error.code!=='STALE_ACCOUNT' && error.code!=='ARTIFACT_INPUT') throw error
      // Record the failed edge only after rolling back the entire attempted claim.
      failClaim(error,error.code)
    }
  }

  private runQueue(run:RunRow,plan:RunPlan,schedule:Schedule) {
    const db=this.db
    let current
    try { current=policy(db,run.project_id) }
    catch (cause) {
      const error=failure(cause)
      if (error.message!=='PROJECT_CHANGED') throw error
      db.write(()=>{
        const sequence=db.event(run.run_id,'control.projectChanged')
        db.run("UPDATE runs SET state='pausing',control_sequence=? WHERE run_id=?",sequence,run.run_id)
        advance(db,run.run_id)
      })
      return
    }
    const max=Math.min(current.maxParallel,JSON.parse(run.policy_json)?.maxParallel ?? capacity)
    const lead=leadTask(plan.tasks.filter(t=>!t.replyTo))
    const leadBlocked=!!lead && !db.write(()=>protectLead(db,run,lead,schedule))
    const rows=db.all<Pick<TaskRow,'task_id'|'status'> & {dispatch_id:string|null;phase:string|null}>(`SELECT t.task_id,t.status,d.dispatch_id,d.phase
      FROM tasks t LEFT JOIN dispatches d ON d.run_id=t.run_id AND d.task_id=t.task_id AND d.released_at IS NULL
      WHERE t.run_id=? ORDER BY t.rowid`,run.run_id)
    const tasks=new Map(plan.tasks.map(task=>[task.id,task]))
    if (tasks.size!==rows.length) throw new Error('缺少任务记录')
    const candidates=new Map<string,string|null>()
    let active=0
    for (const row of rows) {
      if (!tasks.has(row.task_id)) throw new Error('缺少任务记录')
      if (row.dispatch_id && this.active.has(row.dispatch_id)) active++
      else if (row.status==='ready') candidates.set(row.task_id,null)
      else if (row.status==='running' && row.phase==='claimed') candidates.set(row.task_id,row.dispatch_id)
    }
    if (!candidates.size) return

    // Eligibility can change while every slot is busy. Watch only the bindings
    // and grants available to this run, even when no claim can be made yet.
    if (this.live) {
      const fixed=new Set<string>(), grants=new Set<string>()
      for (const taskId of candidates.keys()) {
        const task=tasks.get(taskId)!
        if (task.automatic) for (const grant of task.grants ?? []) grants.add(grant)
        else fixed.add(accountKey(task))
      }
      if (fixed.size) for (const a of db.all<AccountRow>(`SELECT a.* FROM run_accounts b JOIN managed_accounts a
          ON a.account_id=b.account_id AND a.version=b.version WHERE b.run_id=? AND a.state='enabled'
          AND b.account_key IN (SELECT value FROM json_each(?))`,run.run_id,JSON.stringify([...fixed]))) {
        const q=snapshotOf(a)
        if (q) schedule(a,q,false)
      }
      if (grants.size) for (const a of members(db,run.project_id)) {
        if (!grants.has(a.grant_id)) continue
        const q=snapshotOf(a)
        if (q) schedule(a,q)
      }
    }

    // Older ready tasks stay ahead of newly unblocked tasks, even for a reverse-ordered plan.
    const order=this.readyOrder.get(run.run_id) ?? new Map<string,QueueWait>()
    for (const id of order.keys()) if (!candidates.has(id)) order.delete(id)
    for (const id of candidates.keys()) if (!order.has(id)) order.set(id,{since:Date.now()})
    this.readyOrder.set(run.run_id,order)
    const next=order.entries()
    return ()=>{
      if (active>=max) return false
      for (let step=next.next();!step.done;step=next.next()) {
        const [taskId,wait]=step.value
        const task=tasks.get(taskId)!
        const id=candidates.get(taskId) ?? this.claimTask(run,task,leadBlocked && task!==lead,wait)
        if (!id) continue
        order.delete(task.id)
        active++
        this.start(id,()=>this.execute(id,run.run_id))
        return true
      }
      return false
    }
  }

  // Build a single-use snapshot even at capacity. No work is claimed until
  // deadlines, standby eligibility and quota wakeups have all been checked.
  private scanQueues() {
    const db=this.db
    const queues=new Map<string,()=>boolean>()
    const add=(project:string,key:string,take:()=>boolean)=>{
      const group=this.rotation.get(project) ?? new Set<string>()
      group.add(key)
      this.rotation.set(project,group)
      queues.set(key,take)
    }
    clearTimeout(this.inboxTimer)
    this.inboxTimer=undefined
    const watches=new Map<string,{a:AccountRow;q:Quota;pool:boolean}>()
    const schedule:Schedule=(a,q,pool=true)=>{
      if (this.live && !a.operation && a.health==='signed-in' && (pool || !watches.has(a.account_id)))
        watches.set(a.account_id,{a,q,pool})
    }
    let deadline=Infinity
    for (const run of db.all<RunRow>("SELECT * FROM runs WHERE state='running' ORDER BY rowid")) {
      const plan:RunPlan=JSON.parse(run.plan_json)
      deadline=Math.min(deadline,checkWaits(db,run,plan,Date.now()))
      try { prepareStandby(db,run,plan) }
      catch (cause) {
        const e=failure(cause)
        if (e.code!=='STALE_ACCOUNT' && e.message!=='PROJECT_CHANGED') throw e
      }
      const take=this.runQueue(run,plan,schedule)
      if (take) add(run.project_id,run.run_id,take)
    }
    if (Number.isFinite(deadline)) this.inboxTimer=setTimeout(()=>this.wake(),Math.max(1,deadline-Date.now())).unref()
    for (const [key,timer] of this.resets) if (!watches.has(key)) {
      clearTimeout(timer)
      this.resets.delete(key)
    }
    for (const {a,q,pool} of watches.values()) this.scheduleReset(a,q,pool)
    for (const key of this.readyOrder.keys()) if (!queues.has(key)) this.readyOrder.delete(key)
    for (const t of db.all<ChatTurn>(`SELECT t.*,s.project_id,s.agent,s.account,s.source_run_id,s.source_dispatch,s.source_version,
      s.generation + (s.external_ref IS NOT NULL OR EXISTS (SELECT 1 FROM mem_rotations m
        WHERE m.session_id=s.session_id AND m.generation=s.generation)) generation
      FROM turns t JOIN sessions s USING(session_id) WHERE t.state='queued' ORDER BY t.rowid`)) {
      const key='chat:'+t.session_id
      add(t.project_id,key,()=>{
        queues.delete(key)
        return this.queueTurn(t)
      })
    }
    for (const [project,group] of this.rotation) {
      for (const key of group) if (!queues.has(key)) group.delete(key)
      if (!group.size) this.rotation.delete(project)
    }
    return queues
  }

  pump() {
    if (this.closed) return
    const queues=this.scanQueues()
    // A successful queue goes to the tail at both levels. Failed candidates
    // are skipped for this pump only. No asynchronous work runs between picks.
    while (this.active.size<capacity) {
      let started=false
      for (const [project,group] of this.rotation) {
        for (const key of group) {
          const take=queues.get(key)
          if (!take) continue
          if (!take()) { queues.delete(key);continue }
          group.delete(key)
          group.add(key)
          this.rotation.delete(project)
          this.rotation.set(project,group)
          started=true
          break
        }
        if (started) break
      }
      if (!started) break
    }
  }

  async verifyAccount(adapter: AgentAdapter,binding: Identity,target: AccountTarget) {
    const key = accountKey(binding)
    const prior = checkBinding(this.db,key,target)
    let observation
    try {
      await this.preflight.status({adapter,account:binding.account,key:digest(JSON.stringify([
        key,prior.account_id,prior.version,prior.identity_hash,adapter.transport,adapter.capabilities
      ]))})
      if (!adapter.readIdentity || this.closed) return
      observation = await adapter.readIdentity(binding.account,'quota')
    } catch (error) {
      if (!this.closed) this.db.write(() => {
        const a = checkBinding(this.db,key,target)
        this.db.run("UPDATE managed_accounts SET health='unknown' WHERE account_id=?",a.account_id)
      })
      throw error
    }
    if (this.closed) return
    const error = this.db.write(() => verifyIdentity(this.db,key,target,readObservation(observation),prior))
    if (error) throw new Error(error)
    return checkBinding(this.db,key,target)
  }

  async beforeResume(adapter: AgentAdapter,binding: Identity,target: AccountTarget) {
    if (this.closed) throw new Error('主机已经关闭')
    const account=await this.verifyAccount(adapter,binding,target)
    if (this.closed || (account && snapshotOf(account)?.blocked)) throw new Error('恢复前账号不可用或额度已受限')
  }

  async execute(id: string, runId: string) {
    const db = this.db
    let running:ReturnType<AgentAdapter['execute']>, account:AccountRow|undefined, handoff:HandoffPort|undefined, observerKey:string|undefined, workspace:WorkspacePort|undefined
    let supervisor:ReturnType<typeof supervise>|undefined
    let requireExit=false
    try {
      const binding = db.get<Identity>("SELECT agent,account FROM dispatches WHERE dispatch_id=? AND phase='claimed'", id)
      if (!binding) return
      if (!hasAccess(db,id)) return db.write(()=>deferForQuota(db,id))
      if (binding.agent===ACP_AGENT && !this.acp?.available(binding.account)) throw new Error('ACP 绑定不可用，禁止转发')
      const adapter = this.resolve(binding.agent)
      account = await this.verifyAccount(adapter,binding,{runId})
      if (this.closed) return
      const call = db.write(() => {
        const a = checkBinding(db,accountKey(binding),{runId})
        const q=snapshotOf(a)
        const run=db.get<RunRow>('SELECT * FROM runs WHERE run_id=?',runId)
        const dispatch=db.get<{task_id:string}>("SELECT task_id FROM dispatches WHERE dispatch_id=? AND phase='claimed'",id)
        if (!dispatch || !run || run.state!=='running') return
        const task=taskOf(JSON.parse(run.plan_json),dispatch.task_id)
        if (!hasAccess(db,id)) return deferForQuota(db,id)
        const lines=task.automatic ? evaluate(db,run,task,a,id).rows :
          q?.blocked ? null : quote(db,run,task,a,q,id)
        if (!lines) return deferForQuota(db,id)
        const prepared=prepare(db,id)
        if (prepared) {
          prepared.task=attachRules(db,run.project_id,id,prepared.task)
          startBudget(db,id,lines)
        }
        return prepared
      })
      if (!call) return
      const { task, inputs, cwd } = call
      if (task.writer) workspace=openTree(db,runId,id,task)
      if (task.candidateReview) {
        task.prompt+=reviewInput(db,runId,id,task)
        if (task.prompt.length+JSON.stringify(inputs).length>64000) throw new Error('复核资料超过 64000 字符，请拆分任务')
      }
      checkCapabilities(task, adapter)
      const refresh=async()=>{
        if (!account || this.closed) return false
        const latest=checkBinding(db,accountKey(binding),{runId})
        const result=await this.refreshAccount(latest)
        return !result.error && !this.closed && this.active.has(id)
      }
      handoff=handoffChannel(db,id,refresh,()=>this.workers.delete(id),()=>this.closed,
        ()=>this.delegations.references(runId))
      if (handoff && 'observe' in handoff && account) {
        const {observe}=handoff
        observerKey=account.account_id+':'+account.version
        this.handoffObservers.set(observerKey,()=>{
          if (!this.active.has(id) || !db.get("SELECT 1 FROM dispatches WHERE dispatch_id=? AND phase='running' AND released_at IS NULL",id)) return
          try { observe() }
          catch (cause) {
            const error = failure(cause)
            if (error.code?.startsWith('ERR_SQLITE')) throw error
            db.write(()=>db.event(runId,'handoff.skipped',{taskId:task.id,reason:error.message},id))
          }
        })
      }
      const directory=workspace ? workspace.directory : pinExecutionDirectory(cwd,'project')
      const stop=new AbortController()
      this.stops.set(id,stop)
      supervisor=supervise(db,id,call.sid,1,()=>this.closed)
      requireExit=adapter.transport==='codex-app-server' || adapter.transport==='acp'
      running = adapter.execute(task, inputs, {
        observe:supervisor.observe,onGeneration:supervisor.rotate,signal:stop.signal,
        verifyCapabilities:confirmed=>checkCapabilities(task,adapter,confirmed),
        handoff,
        workspace, cwd:directory.cwd, directory, demoInteractive:this.demoRuns.has(runId),
        memory:memoryChannel(db,{dispatchId:id}),
        beforeResume:()=>this.beforeResume(adapter,binding,{runId}),
        onRotating:()=>this.workers.delete(id),
        onProfile: (model,effort) => {
          if (this.closed || !this.active.has(id) || !permits(db,id,true) || !hasAccess(db,id)) return false
          db.write(()=>matchProfile(db,id,model,effort))
        },
        onLimitsChanged: () => {
          if (!this.active.has(id) || !account) return
          this.refreshAfterEvent(account)
        },
        onReady: send => {
          if (this.closed || !this.active.has(id)) return
          if (task.coordinator || task.candidateReview || !permits(db,id)) return
          this.workers.set(id,send)
          db.write(() => db.event(runId,'worker.ready',{ taskId:task.id },id))
        },
        onMessage: text => {
          if (this.closed || !this.active.has(id) || !permits(db,id)) return
          db.write(() => {
            const session = db.get<{session_id:string}>('SELECT session_id FROM sessions WHERE dispatch_id=?', id)
            if (!session) throw new Error('缺少派发会话')
            const turn = randomUUID()
            db.run("INSERT INTO turns(turn_id,session_id,state,input,output,started_at) VALUES(?,?,'commentary','',?,?)",
              turn,session.session_id,text,Date.now())
            turnEvent(db,session.session_id,turn,'worker.commentary')
          })
        }
      })
    } catch (cause) {
      let e = failure(cause)
      try {supervisor?.check(false)} catch (unknown) {e=failure(unknown)}
      if (observerKey) this.handoffObservers.delete(observerKey)
      this.workers.delete(id)
      if (!this.closed && e.code!=='EXECUTION_UNCERTAIN' &&
          db.get("SELECT 1 FROM pool_decisions JOIN dispatches USING(dispatch_id) WHERE dispatch_id=? AND phase='claimed'",id) &&
          (e.code==='STALE_ACCOUNT' || !hasAccess(db,id) || (!account && db.get(`SELECT 1 FROM managed_accounts a
            JOIN dispatches d ON a.account_key=d.agent||':'||d.account
            WHERE d.dispatch_id=? AND a.state!='removed' AND a.health!='signed-in'`,id)))) {
        return db.write(()=>deferForQuota(db,id))
      }
      if (!this.closed && db.get('SELECT 1 FROM dispatches WHERE dispatch_id=? AND released_at IS NULL',id)) {
        if (e.code === 'EXECUTION_UNCERTAIN') {
          db.write(() => {
            markUncertain(db,id,'start-unconfirmed')
            advance(db,runId)
          })
          return
        }
        settle(db,id,null,e.message || '执行器未启动')
      }
      return
    }
    // A storage error after spawn is not an execution failure. Stop the host and
    // leave the durable starting record for reconciliation, without releasing it.
    db.write(() => {
      db.run("UPDATE dispatches SET phase='running' WHERE dispatch_id=?", id)
      transition(db,id,'active')
      db.event(runId,'dispatch.running',{},id)
    })
    let output:string|undefined, error:string|undefined, neverStarted=false
    try {
      const report = await running
      if (this.closed) return
      supervisor.check(requireExit)
      if (typeof report === "string") output=report
      if (typeof output !== 'string' || !output.trim()) error = '执行器未返回内容'
    } catch (cause) {
      let e = failure(cause)
      try {supervisor.check(false)} catch (unknown) {e=failure(unknown)}
      if (e.code==='USAGE_LIMIT' && handoff && 'terminal' in handoff && !this.closed) {
        try {
          if (!handoff.terminal()) e=new Error('额度已耗尽，缺少可核实的共享进度或独立额度范围，未自动重做')
        }
        catch (cause) {
          const issue=failure(cause)
          if (issue.code?.startsWith('ERR_SQLITE')) throw issue
          e=issue
          db.write(()=>db.event(runId,'handoff.skipped',{reason:issue.message},id))
        }
      }
      if (!workspace && e.code==='POOL_REVOKED_BEFORE_TURN' && !this.closed && !hasAccess(db,id)) {
        db.write(()=>deferForQuota(db,id,true))
        return
      }
      if (e.code === 'EXECUTION_UNCERTAIN') {
        if (!this.closed) db.write(() => {
          markUncertain(db,id,'exit-unconfirmed')
          advance(db,runId)
        })
        return
      }
      neverStarted='neverStarted' in e && e.neverStarted===true
      error = e.message || '执行器调用失败'
    } finally {
      if (observerKey) this.handoffObservers.delete(observerKey)
      this.workers.delete(id)
    }
    if (this.closed) return
    if (workspace) error=finishTree(db,runId,id,error)
    settle(db,id,output,error,neverStarted?'not-sent':'ended')
    if (account) this.refreshAfterEvent(account)
    if (this.demoRuns.has(runId) && db.get<RunRow>("SELECT state FROM runs WHERE run_id=?",runId)?.state !== 'running') this.demoRuns.delete(runId)
  }

  async chat(t: ChatTurn) {
    const db = this.db
    let output:string|undefined, error:string|undefined, account:AccountRow|undefined
    let supervisor:ReturnType<typeof supervise>|undefined
    try {
      const adapter = this.resolve(t.agent)
      const target = {runId:t.source_run_id??undefined,sessionId:t.session_id}
      account = await this.verifyAccount(adapter,t,target)
      if (this.closed) return
      const prepared = prepareTurn(db,t)
      const { cwd, report } = prepared
      db.write(() => {
        const a = checkBinding(db,accountKey(t),target)
        if (t.requested_model && !snapshotOf(a)?.inventory?.models?.includes(t.requested_model))
          throw new Error('所选模型已不可用，本轮未发送，请重新选择。')
        if (snapshotOf(a)?.blocked) throw new Error('账号额度受限，本轮未发送。请在账号管理中刷新额度后重试。')
        prepared.task=attachRules(db,t.project_id,t.turn_id,prepared.task)
        db.run("UPDATE turns SET state='running' WHERE turn_id=?", t.turn_id)
        db.run('UPDATE sessions SET generation=?,external_ref=NULL WHERE session_id=?',t.generation,t.session_id)
        startEffect(db,t.turn_id,t.generation,t.session_id)
        turnEvent(db,t.session_id,t.turn_id,'turn.running')
      })
      try {
        checkCapabilities(prepared.task,adapter)
        supervisor=supervise(db,t.turn_id,t.session_id,t.generation,()=>this.closed)
        const response = await adapter.execute(prepared.task, {}, { cwd, directory:pinExecutionDirectory(cwd,'project'),
          model:t.requested_model ?? undefined,
          observe:supervisor.observe,onGeneration:supervisor.rotate,
          verifyCapabilities:confirmed=>checkCapabilities(prepared.task,adapter,confirmed),
          memory:memoryChannel(db,{turnId:t.turn_id}),
          beforeResume:()=>this.beforeResume(adapter,t,target) })
        supervisor.check(adapter.transport==='codex-app-server')
        if (typeof response==="string") output=response
      }
      finally { if (account) this.refreshAfterEvent(account) }
      if (typeof output !== 'string' || !output.trim()) throw new Error('执行器未返回内容')
      if (!this.live) output = `离线演示收到「${t.input}」。${report || '启用 Codex 模式后可获得真实回复。'}`
    } catch (cause) {
      let e = failure(cause)
      try {supervisor?.check(false)} catch (unknown) {e=failure(unknown)}
      if (e.code === 'EXECUTION_UNCERTAIN') {
        if (!this.closed) db.write(() => {
          db.run("UPDATE turns SET state='uncertain',error='退出未确认，请核对' WHERE turn_id=?",t.turn_id)
          db.run("UPDATE sessions SET state='uncertain' WHERE session_id=?",t.session_id)
          db.run('UPDATE claims SET uncertain=1 WHERE holder=?',t.turn_id)
          finishEffects(db,t.turn_id,'uncertain')
          turnEvent(db,t.session_id,t.turn_id,'turn.uncertain')
        })
        return
      }
      error = e.message || '执行器调用失败'
    }
    if (!this.closed) db.write(() => finishTurn(db,t,error ? null : output,error))
  }

  close() {
    this.closed = true
    this.delegations.close()
    this.preflight.close()
    for (const stop of this.stops.values()) stop.abort()
    clearTimeout(this.inboxTimer)
    for (const timer of this.resets.values()) clearTimeout(timer)
    this.resets.clear()
    if (this.scheduled) clearImmediate(this.scheduled)
    this.db.close()
  }
}
