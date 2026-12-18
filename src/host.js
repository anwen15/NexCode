import { randomUUID } from 'node:crypto'
import { Store } from './store.js'
import { getAgent } from './agents.js'
import { resolveDemoAgent } from './demo.js'
import { accountKey, checkName, parsePlan } from './workflow.js'
import { baselines, configure, policy } from './projects.js'
import { createRun, getRun, claim, prepare, control, settle, advance } from './runs.js'
import { createTurn, prepareTurn, finishTurn, turnEvent, snapshot, inspect } from './sessions.js'

export class RuntimeHost {
  constructor({ dir, live = false, resolveAgent = live ? getAgent : resolveDemoAgent, onFatal } = {}) {
    this.db = new Store(dir)
    this.live = live
    this.resolve = resolveAgent
    this.onFatal = onFatal
    this.active = new Set()
    this.accountClients = new Map()
    this.reconcile()
  }

  reconcile() {
    const db = this.db
    // A missing acknowledgement is not evidence that a process never ran.
    db.write(() => {
      for (const d of db.all("SELECT * FROM dispatches WHERE released_at IS NULL AND phase IN ('starting','running')")) {
        db.run("UPDATE dispatches SET phase='uncertain' WHERE dispatch_id=?", d.dispatch_id)
        db.run("UPDATE tasks SET status='uncertain' WHERE run_id=? AND task_id=?", d.run_id, d.task_id)
        db.event(d.run_id, 'dispatch.uncertain', { taskId: d.task_id }, d.dispatch_id)
      }
      db.run(`UPDATE claims SET uncertain=1 WHERE kind!='dispatch' OR holder IN
        (SELECT dispatch_id FROM dispatches WHERE phase!='claimed')`)
      for (const t of db.all("SELECT * FROM turns WHERE state IN ('starting','running','queued')")) {
        if (t.state === 'queued') finishTurn(db, t, null, '主机中断，未投递。请确认后重新发送。')
        else {
          db.run("UPDATE turns SET state='uncertain',error='发送结果未知，请核对' WHERE turn_id=?", t.turn_id)
          db.run("UPDATE sessions SET state='uncertain' WHERE session_id=?", t.session_id)
          turnEvent(db, t.session_id, t.turn_id, 'turn.uncertain')
        }
      }
      for (const r of db.all("SELECT * FROM runs WHERE state IN ('running','pausing','cancelling')")) {
        if (r.state !== 'cancelling') {
          const seq = db.event(r.run_id, 'control.recoveryPause')
          db.run("UPDATE runs SET state='pausing', control_sequence=? WHERE run_id=?", seq, r.run_id)
        }
        advance(db, r.run_id)
      }
    })
  }

  state(project, id, plan) {
    return snapshot(this.db, project, id, plan, this.live)
  }

  submit(project, command) {
    const db = this.db
    const { kind, requestId, id, account, expectedPolicyVersion, expectedEventSequence } = command
    const text = command.text
    if (typeof text !== 'string' || !text.trim() || text.length > 8000) throw new Error('请输入 1 至 8000 个字符')
    if (!['run','chat'].includes(kind)) throw new Error('未知操作')
    const tasks = kind === 'run' ? parsePlan(command.plan) : null
    if (tasks && id) throw new Error('不允许指定新运行 ID')
    const payload = [id, kind === 'chat' ? account : null, text, tasks, expectedPolicyVersion, expectedEventSequence]
    const result = db.receipt(project, kind, requestId, payload, (hash, repositories) => {
      if (kind === 'chat') return createTurn(db, project, { id, account, text, expectedEventSequence })
      return createRun(db, project, tasks, text, requestId, hash, repositories, expectedPolicyVersion)
    }, () => {
      if (expectedPolicyVersion != null && policy(db, project).version !== expectedPolicyVersion) throw new Error('STALE_POLICY')
      if (!tasks) return
      const unique = new Map(tasks.map(t => [accountKey(t), t]))
      for (const t of unique.values()) this.resolve(t.agent)
      for (const [key,t] of unique) {
        if (!db.get('SELECT 1 FROM claims WHERE account_key=?', key)) this.resolve(t.agent).manageAccount('status', t.account)
      }
      return baselines(db, project)
    })
    this.wake()
    return result
  }

  command(project, message) {
    const db = this.db
    const { action, runId, after = 0, requestId } = message
    policy(db, project)
    switch (action) {
      case 'policy': return policy(db, project)
      case 'submit': return this.submit(project, message)
      case 'configure': return configure(db, project, message)
      case 'state': return this.state(project, message.id, { tasks: parsePlan(message.plan) })
      case 'runs': return db.all('SELECT run_id runId,state,goal,control_sequence controlSequence FROM runs WHERE project_id=? ORDER BY rowid DESC', project)
      case 'inspect':
      case 'recover': return inspect(db, project, runId)
      case 'events': {
        if (!Number.isSafeInteger(after) || after < 0) throw new Error('无效游标')
        if (message.sessionId) {
          return db.all(`SELECT e.* FROM session_events e JOIN sessions s USING(session_id)
            WHERE s.project_id=? AND e.session_id=? AND sequence>? ORDER BY sequence`, project, message.sessionId, after)
        }
        getRun(db, project, runId)
        return db.all('SELECT * FROM events WHERE run_id=? AND sequence>? ORDER BY sequence',runId,after)
          .map(({kind,sequence,dispatch_id,data_json}) => ({ type:kind, sequence, runId, dispatchId:dispatch_id, ...JSON.parse(data_json) }))
      }
      case 'receipt': {
        const row = db.get('SELECT decision FROM receipts WHERE project_id=? AND scope=? AND request_id=?', project, message.scope, requestId)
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
        const { holder, evidence } = message
        const result = db.receipt(project, 'resolve-claim', requestId, [holder,evidence], () => {
          const entry = db.get("SELECT * FROM claims WHERE holder=? AND uncertain=1 AND kind!='dispatch'", holder)
          if (!entry || !evidence?.trim()) throw new Error('需要待核对的会话或账号操作与停止证据')
          if (entry.kind === 'turn') {
            const t = db.get(`SELECT t.* FROM turns t JOIN sessions s USING(session_id)
              WHERE s.project_id=? AND t.turn_id=? AND t.state='uncertain'`, project, holder)
            if (!t) throw new Error('无效的会话目标')
            db.run("UPDATE turns SET state='failed',error='已确认停止，未自动重投' WHERE turn_id=?", holder)
            db.run("UPDATE sessions SET state='idle' WHERE session_id=?", t.session_id)
            turnEvent(db,t.session_id,holder,'turn.resolved')
          }
          db.run('DELETE FROM claims WHERE holder=?',holder)
          return { holder, evidence, released:true }
        })
        this.wake()
        return result
      }
      case 'account.acquire': {
        checkName(message.account)
        this.checkAccountClients()
        const key = 'codex:' + message.account
        const holder = randomUUID()
        db.write(() => {
          if (db.get('SELECT 1 FROM claims WHERE account_key=?', key)) throw new Error('账号占用中或待核对')
          db.run("INSERT INTO claims VALUES(?,?,'account',?,0)",key,holder,Date.now())
        })
        if (Number.isInteger(message.pid) && message.pid > 0) this.accountClients.set(holder, message.pid)
        return { holder }
      }
      case 'account.release': {
        db.write(() => {
          if (!db.run("DELETE FROM claims WHERE holder=? AND kind='account' AND uncertain=0",message.holder).changes) throw new Error('原账号占用已失效')
        })
        this.accountClients.delete(message.holder)
        this.wake()
        return { released:true }
      }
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

  fail(error) {
    this.closed = true
    if (this.onFatal) this.onFatal(error)
    else throw error
  }

  start(id, fn) {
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

  pump() {
    const db = this.db
    const available = key => !db.get('SELECT 1 FROM claims WHERE account_key=?', key)
    for (const t of db.all(`SELECT t.*,s.project_id,s.account,s.source_run_id,s.source_dispatch,s.source_version
      FROM turns t JOIN sessions s USING(session_id) WHERE t.state='queued' ORDER BY t.rowid`)) {
      if (this.active.size >= 4) return
      const key = 'codex:' + t.account
      if (!available(key)) continue
      db.write(() => {
        db.run("INSERT INTO claims VALUES(?,?,'turn',?,0)",key,t.turn_id,Date.now())
        db.run("UPDATE turns SET state='starting',started_at=? WHERE turn_id=?", Date.now(),t.turn_id)
        turnEvent(db,t.session_id,t.turn_id,'turn.starting')
      })
      this.start(t.turn_id, () => this.chat(t))
    }
    for (const r of db.all("SELECT * FROM runs WHERE state='running' ORDER BY rowid")) {
      const max = Math.min(policy(db, r.project_id).maxParallel, JSON.parse(r.policy_json)?.maxParallel ?? 4)
      let n = db.all('SELECT dispatch_id FROM dispatches WHERE run_id=? AND released_at IS NULL',r.run_id)
        .filter(row => this.active.has(row.dispatch_id)).length
      for (const task of JSON.parse(r.plan_json).tasks) {
        if (this.active.size >= 4) return
        if (n >= max) break
        const t = db.get('SELECT status FROM tasks WHERE run_id=? AND task_id=?',r.run_id,task.id)
        let id
        if (t.status === 'ready' && available(accountKey(task))) {
          id = db.write(() => claim(db,r,task))
        } else if (t.status === 'running') {
          id = db.get(`SELECT dispatch_id FROM dispatches WHERE run_id=? AND task_id=?
            AND phase='claimed' AND released_at IS NULL`, r.run_id,task.id)?.dispatch_id
        }
        if (!id || this.active.has(id)) continue
        n++
        this.start(id, () => this.execute(id, r.run_id))
      }
    }
  }

  async execute(id, runId) {
    const db = this.db
    let running
    try {
      const binding = db.get("SELECT agent,account FROM dispatches WHERE dispatch_id=? AND phase='claimed'", id)
      if (!binding) return
      const adapter = this.resolve(binding.agent)
      await adapter.manageAccount('status', binding.account)
      if (this.closed) return
      const call = db.write(() => prepare(db, id))
      if (!call) return
      const { task, inputs, cwd } = call
      running = adapter.execute(task, inputs, { cwd })
    } catch (e) {
      if (!this.closed && db.get('SELECT 1 FROM dispatches WHERE dispatch_id=? AND released_at IS NULL',id)) {
        settle(db,id,null,e.message || '执行器未启动')
      }
      return
    }
    // A storage error after spawn is not an execution failure. Stop the host and
    // leave the durable starting record for reconciliation, without releasing it.
    db.write(() => {
      db.run("UPDATE dispatches SET phase='running' WHERE dispatch_id=?", id)
      db.event(runId,'dispatch.running',{},id)
    })
    let output, error
    try {
      output = await running
      if (typeof output !== 'string' || !output.trim()) error = '执行器未返回内容'
    } catch (e) { error = e.message || '执行器调用失败' }
    if (this.closed) return
    settle(db,id,output,error)
  }

  async chat(t) {
    const db = this.db
    let output, error
    try {
      const { task, cwd, report } = prepareTurn(db,t)
      const adapter = this.resolve('codex')
      await adapter.manageAccount('status', t.account)
      if (this.closed) return
      db.write(() => {
        db.run("UPDATE turns SET state='running' WHERE turn_id=?", t.turn_id)
        turnEvent(db,t.session_id,t.turn_id,'turn.running')
      })
      output = await adapter.execute(task, {}, { cwd })
      if (typeof output !== 'string' || !output.trim()) throw new Error('执行器未返回内容')
      if (!this.live) output = `离线演示收到「${t.input}」。${report || '启用 Codex 模式后可获得真实回复。'}`
    } catch (e) { error = e.message || '执行器调用失败' }
    if (!this.closed) db.write(() => finishTurn(db,t,error ? null : output,error))
  }

  close() {
    this.closed = true
    clearImmediate(this.scheduled)
    this.db.close()
  }
}
