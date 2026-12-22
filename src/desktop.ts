import type { Packet, DesktopCommand, State } from '../shared/contracts.js'
import { failure } from './domain.js'
import type { Connection } from './protocol.js'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { client, WaitingForHost } from './ipc.js'
import { submission } from './workspace.js'
import { parsePlan } from './workflow.js'
import { digest } from './store.js'
import { getAgent } from './agents.js'
import type { CockpitSelection } from './login-files.js'
import { detectLogin, importAccounts } from './account-import.js'
import type { ImportResult } from '../shared/contracts.js'

async function accountCommand(request:Connection, {operation,account,accountId,bindingVersion,instance,holder:interrupted,evidence,poolVersion,weight}: Extract<DesktopCommand,{action:'account'}>, signal: AbortSignal) {
  const expected = {accountId,bindingVersion,instance}
  if (operation==='pool') {
    if (weight==null || !poolVersion) throw new Error('缺少账号池版本或权重')
    return request({action:'pool.set',expected,account,poolVersion,weight,requestId:randomUUID()})
  }
  if (operation === 'resolve') {
    if (!interrupted || !evidence) throw new Error('缺少停止依据')
    return request({action:'resolve-claim',account,expected,holder:interrupted,evidence,requestId:randomUUID()})
  }
  if (operation === 'disable' || operation === 'remove') {
    return request({action:operation==='disable'?'account.disable':'account.remove',account,expected})
  }
  if (operation!=='login' && operation!=='status' && operation!=='logout' && operation!=='enable') throw new Error('未知账号操作')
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

const send = (value:Packet) => process.stdout.write(JSON.stringify(value) + '\n')
process.stdout.on('error', () => process.exit(1))

async function main() {
  const { values } = parseArgs({ options: { live: { type: 'boolean' }, plan: { type: 'string' } } })
  const raw = JSON.parse(await readFile(values.plan ?? new URL('../examples/review.json', import.meta.url), 'utf8'))
  const plan = { tasks: parsePlan(raw) }
  for (const task of plan.tasks) getAgent(task.agent)
  const connect = client({ live: values.live })
  let initial:State|undefined
  let waitingForHost: string | undefined
  while (!initial) {
    try { initial = await connect({ action:'state', plan }) }
    catch (error) {
      if (!(error instanceof WaitingForHost)) throw error
      if (waitingForHost !== error.message) {
        waitingForHost = error.message
        send({ waitingForHost })
      }
      // Only retry the initial read. Keep the bridge alive only while its window is open.
      process.stdin.resume()
      await delay(error.retryMs, undefined, { ref:false })
      process.stdin.pause()
    }
  }
  const projectId=initial.projectId
  const request:Connection = cmd => connect({ ...cmd, projectId })
  let selected:string|null|undefined, state:State=initial, disconnected = false, closed = false
  async function refresh(force = false) {
    if (state?.nextQuotaReset && Date.now() >= state.nextQuotaReset) force = true
    // A grant or the retention window can expire without a local database write.
    if (state?.session?.delegations?.some(d=>d.charged==null || d.canDiscard || d.state==='accepted')) force=true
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
  let authorization:AbortController|null=null
  input.on('close',()=>authorization?.abort())
  // Serialize selection, submission and refresh so a delayed snapshot cannot replace a new selection.
  let pending = Promise.resolve()
  function poll() {
    if (closed) return
    pending = pending.then(async () => {
      try { await refresh(disconnected); disconnected = false }
      catch (cause) {
        const error = failure(cause)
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
    // File paths are added by the main process after native selection and confirmation.
    let message:DesktopCommand & {filePaths?:string[];cockpit?:CockpitSelection[]}
    try {
      message = JSON.parse(line)
      if (typeof message?.action!=='string') throw new Error('缺少操作名称')
    } catch { send({error:'无效桌面请求'}); continue }
    if (message.action === 'cancelLogin') { authorization?.abort(); continue }
    if (message.action === 'account.detect') {
      if (values.live && !state.archived && message.instance===state.instance)
        void detectLogin().then(localLogin=>send({localLogin}))
      continue
    }
    if (message.action === 'account' && message.operation === 'refresh') {
      // Read independently of browser authorization. Only the final snapshot joins the selection queue.
      const { requestId, account, accountId, bindingVersion, instance } = message
      const target = state.managedAccounts?.find(a => a.accountId === accountId && a.bindingVersion === bindingVersion)
      if (!values.live || disconnected || state.archived || instance !== state.instance ||
          !target || target.account !== account || ['account','uncertain'].includes(target.occupancy)) {
        send({quotaResult:{requestId,error:'账号暂不可用，请检查连接和账号状态。'}})
        continue
      }
      const finish = (error?:string) => {
        if (closed) return
        pending = pending.then(async () => {
          try { await refresh(true) } catch (e) { error ??= failure(e).message }
          const current = state.managedAccounts?.find(a => a.accountId === accountId && a.bindingVersion === bindingVersion)
          const q = current?.quota
          if (!current || instance !== state.instance) error ??= '账号绑定已变化，请重新选择。'
          else if (!q || q.unavailable) error ??= '未能读取最新额度，请稍后重试。'
          else if (q.expired) error ??= '服务仍返回已过期的额度窗口，请稍后重试。'
          else if (!q.buckets.some(b => b.windows.length)) error ??= '服务未提供额度窗口。'
          send({quotaResult:{requestId,error}})
        })
      }
      request({action:'account.refresh',account,expected:{accountId,bindingVersion,instance}})
        .then(result => finish(result.error ?? undefined), e => finish(failure(e).message))
      continue
    }
    if (message.action === 'account' || message.action==='account.import') {
      if (!values.live || disconnected || state.archived || authorization || message.instance !== state.instance) {
        send({accountResult:'请在已连接的 Codex 窗口操作账号。',accountFailed:true})
        continue
      }
      authorization = new AbortController()
      const done = (error?:unknown,imported?:ImportResult[]) => {
        if (closed) return
        pending = pending.then(async ()=>{
          try { await refresh(true) } catch (e) { error ??= e }
          authorization=null
          if (message.action==='account.import') {
            const count=imported?.filter(item=>item.status==='ok').length ?? 0
            send({imported,accountFailed:!!error || count!==imported?.length,
              accountResult:error?'导入未完成，请重新核对账号状态。':'已添加 '+count+' / '+imported?.length+' 个账号'})
            return
          }
          const notice=message.operation==='pool' ? '当前项目的账号池已更新' : '账号状态已更新'
          send({accountResult:error ? failure(error).message : notice,accountFailed:!!error})
        })
      }
      if (message.action==='account.import') {
        importAccounts(request,state.instance,message,message.filePaths,authorization.signal,
          importProgress=>send({importProgress}),message.cockpit).then(results=>done(undefined,results),done)
      } else accountCommand(request,message,authorization.signal).then(()=>done(),done)
      continue
    }
    pending = pending.then(async () => {
      try {
        if (message.action === 'archive' || message.action === 'restore') {
          await request({ action:message.action, requestId:message.requestId,
            expectedPolicyVersion:message.expectedPolicyVersion })
          await refresh(true)
        } else if (message.action==='execution.resolve') {
          if (disconnected || !selected || selected!==message.entryId || message.instance!==state.instance ||
              !state.session?.recovery?.some(item=>item.holder===message.holder && item.version===message.version))
            throw new Error('待核对目标已变化，请刷新会话')
          try {await request(message)} finally {await refresh(true)}
        } else if (message.action==='inbox.respond'||message.action==='delegation.control'||message.action==='changes.merge'||message.action==='changes.cleanup') {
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
          await request({action:'quota.confirm',runId:selected,instance:message.instance,dispatchId:message.dispatchId,
            slot:message.slot,delta:message.delta,requestId:message.requestId})
          await refresh(true)
        } else if (message.action === 'resume' || message.action === 'cancel') {
          if (!selected || selected !== message.runId || message.instance !== state.instance) throw new Error('请重新选择协作')
          await request(message)
          await refresh(true)
        } else if (message.action === 'submit') {
          if (disconnected || message.instance !== state.instance) throw new Error('主机状态已变化，请核对后再提交')
          if (message.kind==='steer' && (!message.id || !message.dispatchId || !message.taskId || !message.sessionId ||
              !Number.isSafeInteger(message.generation) || message.generation<1)) throw new Error('缺少介入目标或上下文代次')
          const requestId = message.requestId || randomUUID()
          let assigned = plan
          if (values.live && !message.id) {
            const bindings='bindings' in message ? message.bindings : undefined
            if (!Array.isArray(bindings)) throw new Error('请先选择账号')
            if (message.kind === 'run') assigned = {tasks:plan.tasks.map(t=>{
              const selected=bindings.find(b=>b.taskId===t.id)
              if (selected && !selected.automatic && selected.agent!==undefined && selected.agent!=='codex') {
                if (message.dynamic || selected.agent!==state.acp?.agent || !state.acp.bindings.some(b=>
                    b.account===selected.account && b.accountId===selected.accountId && b.bindingVersion===selected.bindingVersion))
                  throw new Error('请重新选择可用的 ACP 执行器')
                return {...t,agent:selected.agent,account:selected.account}
              }
              return {...t,account:selected?.account??t.account}
            })}
            else if (message.kind !== 'chat') throw new Error('请重新选择可用账号')
          }
          const body = submission(assigned, { ...message, requestId,
            demoInteractive: !values.live && message.kind === 'run',
            expectedEventSequence:message.kind==="chat" && message.id ? message.eventSequence : undefined,
            expectedPolicyVersion:message.policyVersion ?? state.policyVersion },state.accounts)
          let result
          try {
            result = await request({ action:'desktop.submit', plan, message:body })
          } catch (cause) {
            const error = failure(cause)
            if (!error.unknown) throw error
            // Never re-submit an ambiguous input. Recover the original receipt first.
            const query=()=>request({action:'submission.status',scope:body.kind,requestId})
            let receipt=await query()
            for (let i=0;receipt?.state==='checking' && i<30;i++) {
              await new Promise(resolve=>setTimeout(resolve,500))
              receipt=await query()
            }
            if (receipt?.state!=='created') {
              const reason=receipt?.state==='checking'?'仍在预检，请先核对历史':receipt?.reason??'未确认投递，请先核对历史'
              throw new Error(reason+'。请求 '+requestId)
            }
            result = { id:receipt.id, state:await request({ action:'state',id:receipt.id,plan }) }
          }
          selected = result.id
          state = result.state
          send({ accepted:selected, requestId })
          send({ state })
        } else throw new Error('未知桌面请求')
      } catch (cause) {
        const error = failure(cause)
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
