import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkspace } from '../dist/backend/src/workspace.js'

const plan = { tasks: [{ id: 'check', account: 'alpha', prompt: 'review' }] }
function send(w, fields) {
  const { instance, revision } = w.snapshot()
  return w.submit({ instance, revision, ...fields })
}

test('A1 同一主机的两个工作区在普通对话与协作之间互斥账号', async () => {
  let active = 0, peak = 0
  const adapter = {
    manageAccount() {},
    async execute() {
      peak = Math.max(peak, ++active)
      await new Promise(resolve => setTimeout(resolve, 15))
      active--
      return 'done'
    }
  }
  const options = { live: true, resolveAgent: () => adapter }
  const a = createWorkspace(plan, options)
  const b = createWorkspace(plan, { ...options, host: a.host })
  const run = send(a, { kind: 'run', text: 'review' })
  const turn = send(b, { kind: 'chat', account: 'alpha', text: 'hello' })
  await Promise.all([run.done, turn.done])
  assert.equal(peak, 1)
  assert.equal(b.snapshot(turn.id).session.messages.at(-1).text, 'done')
})

test('A2 预检失败的正文不能混入下一轮提示', async () => {
  let first = true
  const inputs = []
  const w = createWorkspace(plan, { live: true, resolveAgent: () => ({
    manageAccount() {
      if (first) { first = false; throw new Error('not logged in') }
    },
    execute(task) { inputs.push(task.prompt); return 'done' }
  }) })
  const msg = { kind: 'chat', account: 'alpha', text: 'never-sent' }
  const failed = send(w, msg)
  await failed.done
  await send(w, { ...msg, id: failed.id, text: 'second' }).done
  assert.equal(inputs.length, 1)
  assert.doesNotMatch(inputs[0], /never-sent/)
  assert.match(inputs[0], /second/)
})

test('A3 追问独立于 Run，失败不影响终态与交付版本', async () => {
  const w = createWorkspace(plan, { live: true, resolveAgent: () => ({
    manageAccount() {},
    execute(task) { if (task.id === 'chat') throw new Error('follow-up failed'); return 'report' }
  }) })
  const run = send(w, { kind: 'run', text: 'review' })
  await run.done
  const dispatch = w.snapshot(run.id).session.tasks[0].dispatchId
  const turn = send(w, { id: run.id, kind: 'chat', account: 'alpha', text: 'why?' })
  assert.equal(w.snapshot(run.id).session.status, 'completed')
  await turn.done
  const session = w.snapshot(run.id).session
  assert.equal(session.status, 'completed')
  assert.equal(session.turnStatus, 'failed')
  assert.equal(session.tasks[0].dispatchId, dispatch)
  assert.equal(session.tasks[0].output, 'report')
})
