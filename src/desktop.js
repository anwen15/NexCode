import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { client } from './ipc.js'
import { submission } from './workspace.js'
import { parsePlan } from './workflow.js'
import { digest } from './store.js'

const send = value => process.stdout.write(JSON.stringify(value) + '\n')
process.stdout.on('error', () => process.exit(1))

async function main() {
  const { values } = parseArgs({ options: { live: { type: 'boolean' }, plan: { type: 'string' } } })
  const raw = JSON.parse(await readFile(values.plan ?? new URL('../examples/review.json', import.meta.url), 'utf8'))
  const plan = { tasks: parsePlan(raw) }
  const request = client({ live: values.live })
  let selected = null, state, disconnected = false, closed = false
  async function refresh(force = false) {
    const next = await request({ action:'state', plan, id:selected, ownerId:force ? null : state?.instance, revision:state?.revision })
    if (!next) return
    if (selected && !next.session) throw new Error('会话不存在')
    state = next
    send({ state })
  }
  const initial = await request({ action:'state', plan })
  selected = initial.sessions[0]?.id
  if (!values.live && !selected) {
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
  // Serialize selection, submission and refresh so a delayed snapshot cannot replace a new selection.
  let pending = Promise.resolve()
  function poll() {
    if (closed) return
    pending = pending.then(async () => {
      try { await refresh(disconnected); disconnected = false }
      catch (error) {
        if (!disconnected) send({ error: error.message })
        disconnected = true
      }
    }).finally(() => {
      if (!closed) setTimeout(poll, state.busy ? 250 : 1000).unref()
    })
  }
  setTimeout(poll, 250).unref()
  for await (const line of input) {
    pending = pending.then(async () => {
      try {
        const message = JSON.parse(line)
        if (message.action === 'select') {
          const before = selected
          selected = message.id
          try { await refresh(true) } catch (error) { selected = before; throw error }
        } else if (message.action === 'submit') {
          if (disconnected || message.instance !== state.instance) throw new Error('主机状态已变化，请核对后再提交')
          const requestId = message.requestId || randomUUID()
          const body = submission(plan, { ...message, requestId,
            expectedEventSequence:message.id ? message.eventSequence : undefined,
            expectedPolicyVersion:message.policyVersion ?? state.policyVersion })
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
