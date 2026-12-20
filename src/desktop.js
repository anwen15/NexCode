import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { client, upgradeWaitMs } from './ipc.js'
import { submission } from './workspace.js'
import { parsePlan } from './workflow.js'
import { digest } from './store.js'
import { getAgent } from './agents.js'

async function accountCommand(request, {operation,account,accountId,bindingVersion,instance,holder:interrupted,evidence,poolVersion,weight}, signal) {
  const expected = {accountId,bindingVersion,instance}
  if (operation==='pool') return request({action:'pool.set',expected,account,poolVersion,weight,requestId:randomUUID()})
  if (operation === 'refresh') {
    const result = await request({action:'account.refresh',account,expected})
    if (result.error) throw new Error(result.error)
    return
  }
  if (operation === 'resolve') {
    return request({action:'resolve-claim',account,expected,holder:interrupted,evidence,requestId:randomUUID()})
  }
  if (operation === 'disable' || operation === 'remove') {
    return request({action:'account.'+operation,account,expected})
  }
  if (!['login','status','logout','enable'].includes(operation)) throw new Error('未知账号操作')
  const {holder} = await request({action:'account.acquire',operation,account,pid:process.pid,expected})
  let success = false
  try {
    await getAgent().manageAccount(operation==='enable' ? 'status' : operation,account,{signal})
    success = true
  } finally {
    const result = await request({action:'account.release',holder,success})
    if (success && result.error) throw new Error(result.error)
  }
}

const send = value => process.stdout.write(JSON.stringify(value) + '\n')
process.stdout.on('error', () => process.exit(1))

async function main() {
  const { values } = parseArgs({ options: { live: { type: 'boolean' }, plan: { type: 'string' } } })
  const raw = JSON.parse(await readFile(values.plan ?? new URL('../examples/review.json', import.meta.url), 'utf8'))
  const plan = { tasks: parsePlan(raw) }
  for (const task of plan.tasks) getAgent(task.agent)
  const connect = client({ live: values.live })
  let initial
  while (!initial) {
    try { initial = await connect({ action:'state', plan }) }
    catch (error) {
      if (error.code !== 'OLD_HOST') throw error
      send({ waitingForHost:error.message })
      // Only retry the initial read. Keep the bridge alive only while its window is open.
      process.stdin.resume()
      await delay(upgradeWaitMs, undefined, { ref:false })
      process.stdin.pause()
    }
  }
  const request = cmd => connect({ ...cmd, projectId:initial.projectId })
  let selected = null, state, disconnected = false, closed = false
  async function refresh(force = false) {
    if (state?.nextQuotaReset && Date.now() >= state.nextQuotaReset) force = true
    const next = await request({ action:'state', plan, id:selected, ownerId:force ? null : state?.instance, revision:state?.revision })
    if (!next) return
    if (selected && !next.session) throw new Error('会话不存在')
    state = next
    send({ state })
  }
  selected = initial.sessions[0]?.id
  if (!values.live && !initial.archived && !selected) {
    const seed = await request({ action:'submit', kind:'run', plan,
      requestId:'sample-' + digest(JSON.stringify(plan)), text:values.plan ? '按本地计划执行协作' : '并行审查架构和测试，汇总改进建议' })
    selected = seed.id
    for (let i = 0; i < 40; i++) {
      const current = await request({ action:'state', plan, id:selected })
      if (!current.busy) break
      await delay(25)
    }
  }
  await refresh(true)
  const input = createInterface({ input:process.stdin, crlfDelay:Infinity })
  let authorization
  input.on('close',()=>authorization?.abort())
  // Serialize selection, submission and refresh so a delayed snapshot cannot replace a new selection.
  let pending = Promise.resolve()
  function poll() {
    if (closed) return
    pending = pending.then(async () => {
      try { await refresh(disconnected); disconnected = false }
      catch (error) {
        if (error.message === 'PROJECT_CHANGED' || /ENOENT|ENOTDIR/.test(error.message)) {
          closed = true
          send({ invalidated:true, fatal:'项目目录已变化，请重新打开项目。' })
        } else if (!disconnected) send({ error: error.message })
        disconnected = true
      }
    }).finally(() => {
      if (!closed) setTimeout(poll, state.busy ? 250 : 1000).unref()
    })
  }
  setTimeout(poll, 250).unref()
  for await (const line of input) {
    let message
    try { message = JSON.parse(line) } catch { send({error:'无效桌面请求'}); continue }
    if (message.action === 'cancelLogin') { authorization?.abort(); continue }
    if (message.action === 'account') {
      if (!values.live || authorization || message.instance !== state.instance) {
        send({accountResult:'请在已连接的 Codex 窗口操作账号。',accountFailed:true})
        continue
      }
      authorization = new AbortController()
      const done = error => {
        authorization = null
        if (closed) return
        pending = pending.then(async ()=>{
          try { await refresh(true) } catch (e) { error ??= e }
          const notice=message.operation==='pool' ? '当前项目的账号池已更新' :
            message.operation==='refresh' ? '额度与执行能力已重新核对' : '账号状态已更新'
          send({accountResult:error?.message ?? notice,accountFailed:!!error})
        })
      }
      accountCommand(request,message,authorization.signal).then(()=>done(),done)
      continue
    }
    pending = pending.then(async () => {
      try {
        if (message.action === 'archive' || message.action === 'restore') {
          await request({ action:message.action, requestId:message.requestId,
            expectedPolicyVersion:message.expectedPolicyVersion })
          await refresh(true)
        } else if (['inbox.respond','changes.merge','changes.cleanup'].includes(message.action)) {
          if (disconnected || !selected || selected!==message.runId || message.instance!==state.instance)
            throw new Error('协作已变化，请重新选择')
          await request(message)
          await refresh(true)
        } else if (message.action==='repository.add') {
          if (!values.live || disconnected || message.instance!==state.instance || message.projectId!==state.projectId ||
              message.expectedPolicyVersion!==state.policyVersion) throw new Error('请重新核对项目与仓库')
          await request(message)
          await refresh(true)
        } else if (message.action === 'memory.set') {
          if (disconnected || message.instance!==state.instance || message.projectId!==state.projectId)
            throw new Error('主机或项目已变化，请重新核对')
          await request(message)
          await refresh(true)
        } else if (message.action === 'select') {
          const before = selected
          selected = message.id
          try { await refresh(true) } catch (error) { selected = before; throw error }
        } else if (message.action === 'quota.confirm') {
          if (!values.live || message.instance !== state.instance || selected !== message.runId ||
              !state.session?.tasks?.some(t=>t.dispatchId===message.dispatchId)) throw new Error('请先选择要核对的任务')
          await request({action:'quota.confirm',instance:message.instance,dispatchId:message.dispatchId,
            slot:message.slot,delta:message.delta,requestId:message.requestId})
          await refresh(true)
        } else if (message.action === 'resume' || message.action === 'cancel') {
          if (!selected || selected !== message.runId || message.instance !== state.instance) throw new Error('请重新选择协作')
          await request({action:message.action,runId:selected,requestId:randomUUID(),expectedState:message.expectedState,
            planVersion:message.planVersion,expectedControlSequence:message.controlSequence})
          await refresh(true)
        } else if (message.action === 'submit') {
          if (disconnected || message.instance !== state.instance) throw new Error('主机状态已变化，请核对后再提交')
          const requestId = message.requestId || randomUUID()
          let assigned = plan
          if (values.live && !message.id) {
            if (!Array.isArray(message.bindings)) throw new Error('请先选择账号')
            if (message.kind === 'run') assigned = {tasks:plan.tasks.map(t=>({
              ...t, account:message.bindings.find(b=>b.taskId===t.id)?.account ?? t.account
            }))}
            else if (message.kind !== 'chat') throw new Error('请重新选择可用账号')
          }
          const body = submission(assigned, { ...message, requestId,
            demoInteractive: !values.live && message.kind === 'run',
            expectedEventSequence:message.id ? message.eventSequence : undefined,
            expectedPolicyVersion:message.policyVersion ?? state.policyVersion },state.accounts)
          let result
          try {
            result = await request({ action:'desktop.submit', plan, message:body })
          } catch (error) {
            if (!error.unknown) throw error
            // Never re-submit an ambiguous input. Recover the original receipt first.
            const receipt = await request({ action:'receipt', scope:body.kind, requestId })
            if (!receipt) throw new Error('未确认投递，请先核对历史。请求 ' + requestId)
            result = { id:receipt.id, state:await request({ action:'state',id:receipt.id,plan }) }
          }
          selected = result.id
          state = result.state
          send({ accepted:selected, requestId })
          send({ state })
        } else throw new Error('未知桌面请求')
      } catch (error) {
        send({ error:error.message })
        send({ state })
      }
    })
    await pending
  }
  closed = true
}

main().catch(error => {
  send({ fatal:error.message })
  process.exitCode = 1
})
