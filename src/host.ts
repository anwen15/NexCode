import type { Plan, RunPlan, RunRow, TaskRow, TaskSpec, AccountRow, TurnRow, ChatTurn, SubmitRequest, DispatchRow } from './domain.js'
import type { Account, State } from '../shared/contracts.js'
import { failure, taskOf } from './domain.js'
import type { HostCommand } from './protocol.js'
import { developmentPlan, openTree, finishTree, reviewInput, changeCommand, repositoryRoot } from './worktrees.js'
import { randomUUID } from 'node:crypto'
import { Store } from './store.js'
import { getAgent, checkCapabilities } from './agents.js'
import { inspectCluster, markUncertain, transition } from './cluster.js'
import { resolveDemoAgent } from './demo.js'
import { accountKey, parsePlan } from './workflow.js'
import { coordinationPlan } from './coordinator.js'
import { checkWaits } from './inbox.js'
import { authorizeHandoff, handoffChannel, prepareStandby } from './handoff.js'
import { memoryChannel } from './mem.js'
import { attachRules, changeRule, projectRules, verifyRules } from './memory-store.js'
import { accountLease, acquireAccount, changeAccount, checkBinding, checkEnabled, listAccounts,
  checkSelection, occupied, releaseAccount, updateObservation, verifyIdentity } from './accounts.js'
import { baselines, configure, policy } from './projects.js'
import { snapshotOf } from './quota.js'
import { quote, startBudget, matchProfile, confirmBudget } from './ledger.js'
import { budgetOf } from './estimation.js'
import { authorizePool, changeMember, choose, evaluate, hasAccess, leadTask, members,
  poolVersion, protectLead, recordDecision } from './pool.js'
import { createRun, getRun, claim, deferForQuota, prepare, control, settle, advance } from './runs.js'
import { createTurn, prepareTurn, finishTurn, turnEvent, snapshot, inspect } from './sessions.js'

type Identity = Pick<TaskSpec,'agent'|'account'>
type AccountTarget = {runId?:string;sessionId?:string}
type Quota = NonNullable<Account['quota']>
type Steer = (text:string)=>Promise<unknown>
type ScheduledRun = RunRow & {tasks:TaskSpec[];lead?:TaskSpec;protected?:boolean}
type Adapter = {
  manageAccount(action:'status',account:string):void
  readIdentity?(account:string,scope:'quota'|'full'|'identity'):Promise<unknown>
  execute(task:TaskSpec,inputs:Record<string,string>,options:{
    cwd:string
    demoInteractive?:boolean
    handoff?:ReturnType<typeof handoffChannel>
    workspace?:ReturnType<typeof openTree>
    memory:ReturnType<typeof memoryChannel>
    beforeResume():Promise<void>
    onRotating?():void
    onProfile?(model:string,effort:string):false|void
    onLimitsChanged?():void
    onReady?(send:Steer):void
    onMessage?(text:string):void
  }):unknown
}
export type HostOptions = {
  dir?:string
  live?:boolean
  resolveAgent?:(name:string)=>Adapter
  onFatal?:(error:unknown)=>void
}

export class RuntimeHost {
  readonly db: Store
  readonly live: boolean
  private readonly resolve: (name:string)=>Adapter
  private readonly onFatal?: HostOptions['onFatal']
  readonly active = new Set<string>()
  private readonly workers = new Map<string,Steer>()
  private readonly demoRuns = new Set<string>()
  private readonly accountClients = new Map<string,number>()
  readonly refreshes = new Map<string,Promise<{error?:string|null}> & {followUp?:boolean}>()
  private readonly handoffObservers = new Map<string,()=>void>()
  readonly resets = new Map<string,NodeJS.Timeout & {at:number}>()
  private inboxTimer?:NodeJS.Timeout
  scheduled?:NodeJS.Immediate|null
  closed=false

  constructor({ dir, live = false, resolveAgent = live ? getAgent : resolveDemoAgent, onFatal }: HostOptions = {}) {
    this.db = new Store(dir)
    this.live = live
    this.resolve = resolveAgent
    this.onFatal = onFatal
    this.reconcile()
  }

  reconcile() {
    const db = this.db
    // A missing acknowledgement is not evidence that a process never ran.
    db.write(() => {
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
      const managed:Account[] = listAccounts(this.db)
      view.managedAccounts = managed
      const pool:{account_id:string;weight:number}[]=members(this.db,project)
      view.poolVersion=poolVersion(pool)
      for (const a of managed) a.poolWeight=pool.find(m=>m.account_id===a.accountId)?.weight ?? 0
      const now = Date.now()
      for (const a of managed) {
        if (!a.quota) continue
        for (const w of a.quota.buckets.flatMap(b=>b.windows)) {
          const time = w.resetsAt*1000
          if (time>now && (!view.nextQuotaReset || time<view.nextQuotaReset)) view.nextQuotaReset=time
        }
      }
      if (view.session?.status==='running') for (const task of view.session.tasks ?? []) {
        if (task.status!=='ready') continue
        if (task.allocation) {
          view.session.waitingForQuota=true
          continue
        }
        if (task.automatic) continue
        const a=this.db.get<AccountRow>("SELECT * FROM managed_accounts WHERE account_key=? AND state='enabled'",accountKey(task))
        if (!a) continue
        const q=snapshotOf(a)
        const run={project_id:project,run_id:view.session.id}
        if (q?.blocked || !quote(this.db,run,task,a,q)) view.session.waitingForQuota=true
      }
      view.accounts = managed.filter(a=>a.agent==='codex' && a.state==='enabled' &&
        a.health==='signed-in' && !['uncertain','account'].includes(a.occupancy)).map(a=>a.account)
    }
    for (const task of view.session?.tasks ?? []) {
      task.canSteer = !view.archived && view.session?.status === 'running' && !!task.dispatchId && this.workers.has(task.dispatchId) && hasAccess(this.db,task.dispatchId) &&
        !task.messages?.some(m => m.delivery === 'steering' || m.delivery === 'steer_unknown')
    }
    return view
  }

  steer(project: string, config: {version:number}, command: SubmitRequest) {
    const { id, taskId, dispatchId, sessionId, text, requestId, expectedPolicyVersion, instance } = command
    const db = this.db
    if (!id || !sessionId || !taskId || !dispatchId) throw new Error('缺少介入目标')
    let send:Steer|undefined
    const result = db.receipt(project, 'steer', requestId, [id, taskId, dispatchId, sessionId, text, expectedPolicyVersion,command.generation], () => {
      if (instance !== db.ownerId || expectedPolicyVersion !== config.version) throw new Error('项目或主机已变化，请重新选择 Worker')
      send = this.workers.get(dispatchId)
      const target = db.get<Identity & {generation:number}>(`SELECT d.agent,d.account,s.generation FROM sessions s JOIN dispatches d USING(dispatch_id,run_id)
        JOIN runs r ON r.run_id=s.run_id AND r.project_id=s.project_id WHERE s.project_id=? AND s.run_id=? AND s.session_id=?
        AND s.kind='worker' AND s.state='active' AND d.task_id=? AND d.dispatch_id=? AND d.phase='running'
        AND d.released_at IS NULL AND r.state='running' AND d.owner_id=?`, project,id,sessionId,taskId,dispatchId,instance)
      if (!send || !target || target.generation!==(command.generation??1)) {
        throw new Error('Worker 已结束或派发已变化，未插入消息')
      }
      checkBinding(db,accountKey(target),{runId:id})
      verifyRules(db,project,dispatchId)
      if (!hasAccess(db,dispatchId)) throw new Error('项目账号池授权已撤销')
      if (db.get("SELECT 1 FROM turns WHERE session_id=? AND state IN ('steering','steer_unknown')",sessionId)) {
        throw new Error('上一条介入消息尚未确认')
      }
      const turnId = randomUUID()
      db.run("INSERT INTO turns(turn_id,session_id,state,input,started_at) VALUES(?,?,'steering',?,?)",turnId,sessionId,text,Date.now())
      turnEvent(db,sessionId,turnId,'worker.steering')
      return { id, sessionId, turnId, requestId }
    })
    // A replayed receipt must never repeat a write to an external turn.
    if (send) {
      const finish = (status:string) => {
        if (!this.closed) db.write(() => {
          db.run("UPDATE turns SET state=? WHERE turn_id=? AND state='steering'",status,result.turnId)
          turnEvent(db,sessionId,result.turnId,'worker.' + status)
        })
      }
      const steer = send
      Promise.resolve().then(() => steer(text)).then(() => finish('steered'),
        error => finish(error?.rejected ? 'steer_rejected' : 'steer_unknown')).catch(error => this.fail(error))
    }
    return result
  }

  submit(project: string, command: SubmitRequest) {
    const db = this.db
    const config = policy(db, project)
    const { kind, requestId, id, account, expectedPolicyVersion, expectedEventSequence } = command
    const text = command.text
    if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('请输入 1 至 8000 个字符')
    if (kind === 'steer') return this.steer(project, config, command)
    if (!['run','chat'].includes(kind)) throw new Error('未知操作')
    const dynamic = command.dynamic === true
    if (dynamic && (kind !== 'run' || command.plan)) throw new Error('自主协作由平台创建计划')
    const tasks = dynamic ? coordinationPlan(text,command.bindings,this.live) : kind === 'run' ? parsePlan(command.plan) : null
    if (tasks && id) throw new Error('不允许指定新运行 ID')
    const payload:unknown[] = [id, kind === 'chat' ? account : null, text, tasks, expectedPolicyVersion, expectedEventSequence]
    if (command.bindings) payload.push(command.bindings)
    if (dynamic) payload.push('dynamic')
    if (dynamic && command.review===true) payload.push('review')
    let changes: ReturnType<typeof developmentPlan>|undefined
    if (command.development!=null) {
      if (!dynamic) throw new Error('隔离开发仅在自主协作中开放')
      payload.push({development:command.development})
    }
    if (command.handoff) payload.push(command.handoff)
    const result = db.receipt(project, kind, requestId, payload, (hash, repositories) => {
      if (kind === 'chat') return createTurn(db, project, { id, account, text, expectedEventSequence })
      if (command.handoff && !dynamic) throw new Error('自动接替只在自主协作中开放')
      if (!tasks || !repositories) throw new Error('缺少协作计划或仓库')
      const handoff=command.handoff ? authorizeHandoff(db,project,config,tasks,command.handoff,this.live) : undefined
      return createRun(db, project, tasks, text, requestId, hash, repositories, expectedPolicyVersion, dynamic, command.review===true,handoff,changes)
    }, () => {
      if (expectedPolicyVersion != null && config.version !== expectedPolicyVersion) throw new Error('STALE_POLICY')
      if (command.bindings) {
        const requested:(Identity & {id?:string;budget?:TaskSpec['budget']})[] = tasks ?? [{agent:'codex',account:account??''}]
        if (!Array.isArray(command.bindings) || command.bindings.length!==requested.length ||
            command.bindings.some(b=>!b || typeof b!=='object')) throw new Error('请逐项核对账号')
        for (const task of requested) {
          const selected = command.bindings.find(b=>tasks ? b.taskId===task.id : b.account===task.account)
          if (selected?.automatic===true) {
            if (!tasks || !this.live || selected.account!=null) throw new Error('只有真实协作任务可使用自动分配')
            authorizePool(db,project,task,selected)
            const budget=budgetOf(selected.budget)
            if (budget) task.budget=budget
            continue
          }
          const a = checkEnabled(db,accountKey(task))
          if (!a || a.health!=='signed-in' || !selected || selected.account!==task.account || selected.accountId!==a.account_id || selected.bindingVersion!==a.version) {
            throw new Error('账号已变化，请重新选择后再发送')
          }
          const budget=budgetOf(selected.budget)
          if (tasks && budget) task.budget=budget
        }
      }
      if (!tasks) return
      const unique = new Map(tasks.filter(t=>!t.automatic).map(t => [accountKey(t), t]))
      const adapters=new Map<string,Adapter>()
      for (const t of tasks) {
        if (!adapters.has(t.agent)) adapters.set(t.agent,this.resolve(t.agent))
        checkCapabilities(t,adapters.get(t.agent))
      }
      for (const [key,t] of unique) {
        checkEnabled(db,key)
        if (!occupied(db,key)) adapters.get(t.agent)!.manageAccount('status', t.account)
      }
      const repos=baselines(db, project)
      if (command.development!=null) changes=developmentPlan(db,command.development,repos,this.resolve===resolveDemoAgent)
      return repos
    })
    if (!this.live && tasks && command.demoInteractive && getRun(db,project,result.id).state === 'running') this.demoRuns.add(result.id)
    this.wake()
    return result
  }

  command(project: string, message: Extract<HostCommand,{action:'submit'}>): ReturnType<RuntimeHost['submit']>
  command(project: string, message: HostCommand): unknown
  command(project: string, message: HostCommand) {
    const db = this.db
    const { action } = message
    if ('expected' in message && message.expected && ['account.acquire','account.disable','account.remove'].includes(action)) {
      checkSelection(db,message.account,message.expected)
    }
    policy(db, project, ['policy','state','runs','inspectCluster','inspect','events','receipt','recover','history'].includes(action))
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
      case 'resolve-claim': {
        const { holder, evidence, requestId } = message
        const result = db.receipt(project, 'resolve-claim', requestId, [holder,evidence], () => {
          const entry = db.get<{kind:string;account_key:string}>("SELECT * FROM claims WHERE holder=? AND uncertain=1 AND kind!='dispatch'", holder)
          if (!entry || !evidence?.trim()) throw new Error('需要待核对的会话或账号操作与停止证据')
          if (message.expected) {
            checkSelection(db,message.account,message.expected)
            if (entry.kind!=='account' || entry.account_key!=='codex:'+message.account) throw new Error('账号操作不匹配')
          }
          if (entry.kind === 'turn') {
            const t = db.get<TurnRow>(`SELECT t.* FROM turns t JOIN sessions s USING(session_id)
              WHERE s.project_id=? AND t.turn_id=? AND t.state='uncertain'`, project, holder)
            if (!t) throw new Error('无效的会话目标')
            db.run("UPDATE turns SET state='failed',error='已确认停止，未自动重投' WHERE turn_id=?", holder)
            db.run("UPDATE sessions SET state='idle' WHERE session_id=?", t.session_id)
            turnEvent(db,t.session_id,holder,'turn.resolved')
          }
          if (entry.kind === 'account') {
            db.run(`UPDATE managed_accounts SET state='disabled',operation=NULL,health='unknown',version=version+1
              WHERE account_key=? AND state!='removed' AND operation IS NOT NULL`,entry.account_key)
          }
          db.run('DELETE FROM claims WHERE holder=?',holder)
          return { holder, evidence, released:true }
        })
        this.wake()
        return result
      }
      case 'account.refresh': {
        if (!this.live || !message.expected) throw new Error('请在 Codex 模式选择账号')
        checkSelection(db,message.account,message.expected)
        const a = checkEnabled(db,'codex:'+message.account)
        if (!a || a.health!=='signed-in') throw new Error('请先核实登录状态')
        return this.refreshAccount(a)
      }
      case 'accounts':
        this.checkAccountClients()
        return listAccounts(db)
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
          const result = db.write(() => releaseAccount(db,holder,observation))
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
      case 'inbox.respond':
      case 'pause':
      case 'resume':
      case 'retry':
      case 'resolve':
      case 'cancel': {
        const result = control(db, project, message)
        this.wake()
        return result
      }
      default: throw new Error('未知主机命令')
    }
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
    const request = Promise.resolve().then(()=>this.resolve(agent).readIdentity?.(alias,'full'))
      .catch(()=>null).then(observation=>{
        if (this.closed) return {error:'主机已关闭'}
        const error = this.db.write(()=>updateObservation(this.db,a,observation))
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
    if (!this.live || this.closed || !snapshotOf(a)) return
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

  scheduleReset(a: AccountRow,q: Quota,pool=false) {
    const now = Date.now()
    const at = Math.min(...q.buckets.flatMap(b=>b.windows.map(w=>w.resetsAt*1000)).filter(t=>t>q.checkedAt),
      pool ? q.checkedAt+(q.unavailable ? 60000 : 300000) : Infinity)
    if (!Number.isFinite(at)) return
    const key = a.account_id
    if ((this.resets.get(key)?.at??Infinity)<=at) return
    clearTimeout(this.resets.get(key))
    const timer = setTimeout(()=>{
      this.resets.delete(key)
      if (at>Date.now()) this.wake()
      else this.refreshAfterEvent(a)
    },Math.max(1,Math.min(2147483647,at-now)))
    this.resets.set(key,Object.assign(timer,{at}))
  }

  pump() {
    clearTimeout(this.inboxTimer)
    for (const timer of this.resets.values()) clearTimeout(timer)
    this.resets.clear()
    const db = this.db
    for (const t of db.all<ChatTurn>(`SELECT t.*,s.project_id,s.account,s.source_run_id,s.source_dispatch,s.source_version
      FROM turns t JOIN sessions s USING(session_id) WHERE t.state='queued' ORDER BY t.rowid`)) {
      if (this.active.size >= 4) return
      const key = 'codex:' + t.account
      if (occupied(db,key)) continue
      const claimed = db.write(() => {
        try { checkBinding(db,key,{runId:t.source_run_id,sessionId:t.session_id}) }
        catch (cause) {
          const error = failure(cause)
          if (error.code !== 'STALE_ACCOUNT') throw error
          finishTurn(db,t,null,error.message)
          return
        }
        db.run("INSERT INTO claims VALUES(?,?,'turn',?,0)",key,t.turn_id,Date.now())
        db.run("UPDATE turns SET state='starting',started_at=? WHERE turn_id=?", Date.now(),t.turn_id)
        turnEvent(db,t.session_id,t.turn_id,'turn.starting')
        return true
      })
      if (claimed) this.start(t.turn_id, () => this.chat(t))
    }
    const rows=db.all<RunRow>("SELECT * FROM runs WHERE state='running' ORDER BY rowid")
    const schedule=(a:AccountRow,q:Quota)=>{
      if (!a.operation && a.health==='signed-in') this.scheduleReset(a,q,true)
    }
    let deadline=Infinity
    const runs:ScheduledRun[]=[]
    for (const row of rows) {
      const plan:RunPlan=JSON.parse(row.plan_json)
      const r:ScheduledRun={...row,tasks:plan.tasks}
      try { prepareStandby(db,r,plan) }
      catch (cause) {
        const e = failure(cause)
        if (e.code!=='STALE_ACCOUNT' && e.message!=='PROJECT_CHANGED') throw e
      }
      deadline=Math.min(deadline,checkWaits(db,r,plan,Date.now()))
      runs.push(r)
      r.lead=leadTask(r.tasks.filter(t=>!t.replyTo))
      if (r.lead) r.protected=db.write(()=>protectLead(db,r,r.lead,schedule))
    }
    if (Number.isFinite(deadline)) this.inboxTimer=setTimeout(()=>this.wake(),Math.max(1,deadline-Date.now())).unref()
    for (const r of runs) {
      let current
      try { current = policy(db, r.project_id) } catch (cause) {
        const error = failure(cause)
        if (error.message !== 'PROJECT_CHANGED') throw error
        db.write(() => {
          const sequence = db.event(r.run_id, 'control.projectChanged')
          db.run("UPDATE runs SET state='pausing',control_sequence=? WHERE run_id=?",sequence,r.run_id)
          advance(db,r.run_id)
        })
        continue
      }
      const max = Math.min(current.maxParallel, JSON.parse(r.policy_json)?.maxParallel ?? 4)
      let n = db.all<{dispatch_id:string}>('SELECT dispatch_id FROM dispatches WHERE run_id=? AND released_at IS NULL',r.run_id)
        .filter(row => this.active.has(row.dispatch_id)).length
      for (const task of r.tasks) {
        if (this.active.size >= 4) return
        if (n >= max) break
        const t = db.get<Pick<TaskRow,'status'>>('SELECT status FROM tasks WHERE run_id=? AND task_id=?',r.run_id,task.id)
        if (!t) throw new Error('缺少任务记录')
        let id
        if (t.status==='ready' && task.automatic) {
          id=db.write(()=>{
            const decision=r.lead && !r.protected && task.id!==r.lead.id ?
              {reason:'汇总额度不足或估算未知，请刷新额度。若上界缺失，请取消后填写汇总预算再提交。',details:[]} : choose(db,r,task,{schedule})
            const winner='winner' in decision ? decision.winner : undefined
            const id=winner && claim(db,r,{...task,account:winner.entry.account},winner.rows)
            recordDecision(db,r,task,decision,id)
            return id
          })
        } else if (t.status === 'ready' && !occupied(db,accountKey(task))) {
          id = db.write(() => {
            try {
              const a = checkBinding(db,accountKey(task),{runId:r.run_id})
              const q = snapshotOf(a)
              const lines=q?.blocked ? null : quote(db,r,task,a,q)
              if (!lines) {
                if (q && !this.resets.has(a.account_id)) this.scheduleReset(a,q)
                return
              }
              return claim(db,r,task,lines)
            } catch (cause) {
              const error = failure(cause)
              if (error.code !== 'STALE_ACCOUNT') throw error
              db.run("UPDATE tasks SET status='failed',error=?,version=version+1 WHERE run_id=? AND task_id=?",
                error.message,r.run_id,task.id)
              if (task.replyTo) this.wake()
              db.event(r.run_id,'task.failed',{taskId:task.id,code:error.code})
              advance(db,r.run_id)
              return
            }
          })
        } else if (t.status === 'running') {
          id = db.get<{dispatch_id:string}>(`SELECT dispatch_id FROM dispatches WHERE run_id=? AND task_id=?
            AND phase='claimed' AND released_at IS NULL`, r.run_id,task.id)?.dispatch_id
        }
        if (!id || this.active.has(id)) continue
        n++
        this.start(id, () => this.execute(id, r.run_id))
      }
    }
  }

  async verifyAccount(adapter: Adapter,binding: Identity,target: AccountTarget) {
    const key = accountKey(binding)
    const prior = checkBinding(this.db,key,target)
    let observation
    try {
      await adapter.manageAccount('status', binding.account)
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
    const error = this.db.write(() => verifyIdentity(this.db,key,target,observation,prior))
    if (error) throw new Error(error)
    return checkBinding(this.db,key,target)
  }

  async beforeResume(adapter: Adapter,binding: Identity,target: AccountTarget) {
    if (this.closed) throw new Error('主机已经关闭')
    const account=await this.verifyAccount(adapter,binding,target)
    if (this.closed || (account && snapshotOf(account)?.blocked)) throw new Error('恢复前账号不可用或额度已受限')
  }

  async execute(id: string, runId: string) {
    const db = this.db
    let running:unknown, account:AccountRow|undefined, handoff:ReturnType<typeof handoffChannel>, observerKey:string|undefined, workspace:ReturnType<typeof openTree>|undefined
    try {
      const binding = db.get<Identity>("SELECT agent,account FROM dispatches WHERE dispatch_id=? AND phase='claimed'", id)
      if (!binding) return
      if (!hasAccess(db,id)) return db.write(()=>deferForQuota(db,id))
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
      handoff=handoffChannel(db,id,refresh,()=>this.workers.delete(id),()=>this.closed)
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
      running = adapter.execute(task, inputs, {
        handoff,
        workspace, cwd:workspace?.cwd??cwd, demoInteractive:this.demoRuns.has(runId),
        memory:memoryChannel(db,{dispatchId:id}),
        beforeResume:()=>this.beforeResume(adapter,binding,{runId}),
        onRotating:()=>this.workers.delete(id),
        onProfile: (model,effort) => {
          if (this.closed || !this.active.has(id) || !hasAccess(db,id)) return false
          db.write(()=>matchProfile(db,id,model,effort))
        },
        onLimitsChanged: () => {
          if (!this.active.has(id) || !account) return
          this.refreshAfterEvent(account)
        },
        onReady: send => {
          if (this.closed || !this.active.has(id)) return
          if (task.coordinator || task.candidateReview || db.get(`SELECT 1 FROM handoffs WHERE source=? OR (target=? AND state!='confirmed')`,id,id)) return
          this.workers.set(id,send)
          db.write(() => db.event(runId,'worker.ready',{ taskId:task.id },id))
        },
        onMessage: text => {
          if (this.closed || !this.active.has(id)) return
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
      const e = failure(cause)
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
    let output:string|undefined, error:string|undefined
    try {
      const report = await running
      if (typeof report === "string") output=report
      if (typeof output !== 'string' || !output.trim()) error = '执行器未返回内容'
    } catch (cause) {
      let e = failure(cause)
      if (e.code==='USAGE_LIMIT' && handoff && 'terminal' in handoff && !this.closed) {
        try {
          if (!handoff.terminal()) e=new Error('额度已耗尽，缺少可核实的共享进度或独立额度范围，未自动重做')
        }
        catch (cause) {
          const issue=failure(cause)
          if (issue.code?.startsWith('ERR_SQLITE')) throw issue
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
      error = e.message || '执行器调用失败'
    } finally {
      if (observerKey) this.handoffObservers.delete(observerKey)
      this.workers.delete(id)
    }
    if (this.closed) return
    if (workspace) error=finishTree(db,runId,id,error)
    settle(db,id,output,error,true)
    if (account) this.refreshAfterEvent(account)
    if (this.demoRuns.has(runId) && db.get<RunRow>("SELECT state FROM runs WHERE run_id=?",runId)?.state !== 'running') this.demoRuns.delete(runId)
  }

  async chat(t: ChatTurn) {
    const db = this.db
    let output:string|undefined, error:string|undefined, account:AccountRow|undefined
    try {
      const adapter = this.resolve('codex')
      const target = {runId:t.source_run_id,sessionId:t.session_id}
      account = await this.verifyAccount(adapter,{agent:'codex',account:t.account},target)
      if (this.closed) return
      const prepared = prepareTurn(db,t)
      const { cwd, report } = prepared
      db.write(() => {
        const a = checkBinding(db,'codex:'+t.account,target)
        if (snapshotOf(a)?.blocked) throw new Error('账号额度受限，本轮未发送。请在账号管理中刷新额度后重试。')
        prepared.task=attachRules(db,t.project_id,t.turn_id,prepared.task)
        db.run("UPDATE turns SET state='running' WHERE turn_id=?", t.turn_id)
        db.run(`UPDATE sessions SET generation=generation+1, external_ref=NULL
          WHERE session_id=? AND (external_ref IS NOT NULL OR EXISTS (
            SELECT 1 FROM mem_rotations r WHERE r.session_id=sessions.session_id AND r.generation=sessions.generation))`,t.session_id)
        turnEvent(db,t.session_id,t.turn_id,'turn.running')
      })
      try {
        const response = await adapter.execute(prepared.task, {}, { cwd, memory:memoryChannel(db,{turnId:t.turn_id}),
          beforeResume:()=>this.beforeResume(adapter,{agent:'codex',account:t.account},target) })
        if (typeof response==="string") output=response
      }
      finally { if (account) this.refreshAfterEvent(account) }
      if (typeof output !== 'string' || !output.trim()) throw new Error('执行器未返回内容')
      if (!this.live) output = `离线演示收到「${t.input}」。${report || '启用 Codex 模式后可获得真实回复。'}`
    } catch (cause) {
      const e = failure(cause)
      if (e.code === 'EXECUTION_UNCERTAIN') {
        if (!this.closed) db.write(() => {
          db.run("UPDATE turns SET state='uncertain',error='退出未确认，请核对' WHERE turn_id=?",t.turn_id)
          db.run("UPDATE sessions SET state='uncertain' WHERE session_id=?",t.session_id)
          db.run('UPDATE claims SET uncertain=1 WHERE holder=?',t.turn_id)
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
    clearTimeout(this.inboxTimer)
    for (const timer of this.resets.values()) clearTimeout(timer)
    this.resets.clear()
    if (this.scheduled) clearImmediate(this.scheduled)
    this.db.close()
  }
}
