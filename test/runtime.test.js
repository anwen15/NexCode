import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { simulate, fixture } from '../support/host-fixture.mjs'

const review = JSON.parse(await readFile(new URL('../examples/review.json', import.meta.url), 'utf8'))

test('两份审查重叠执行，逆序完成后汇总一次并保留输入来源', { timeout: 3000 }, async () => {
  const architecture = Promise.withResolvers()
  const testing = Promise.withResolvers()
  const bothStarted = Promise.withResolvers()
  const betaDone = Promise.withResolvers()
  const calls = []
  const events = []
  const pending = simulate(review, ({ id }, inputs) => {
    calls.push({ id, inputs })
    if (calls.length === 2) bothStarted.resolve()
    if (id === 'architecture') return architecture.promise
    if (id === 'testing') return testing.promise
    return 'summary'
  }, event => {
    events.push(event)
    if (event.type === 'task.completed' && event.taskId === 'testing') betaDone.resolve()
  })

  await bothStarted.promise
  assert.deepEqual(calls.map(call => call.id), ['architecture', 'testing'])
  testing.resolve('tests')
  await betaDone.promise
  assert.equal(calls.length, 2)
  architecture.resolve('design')
  const { runId, results, dispatches, reports } = await pending
  assert.ok(runId)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2], { id: 'lead', inputs: { architecture: 'design', testing: 'tests' } })
  assert.deepEqual(results.map(row => row.id), ['architecture', 'testing', 'lead'])
  assert.deepEqual(results.map(row => row.output), ['design', 'tests', 'summary'])
  assert.deepEqual(dispatches.map(d => d.taskId), ['architecture', 'testing', 'lead'])
  const [a, b, lead] = dispatches
  assert.deepEqual(lead.inputDispatchIds, { architecture: a.dispatchId, testing: b.dispatchId })
  assert.equal(reports.length, 3)
  for (const dispatch of dispatches) {
    const result = results.find(row => row.id === dispatch.taskId)
    assert.equal(result.status, 'completed')
    assert.equal(dispatch.status, 'completed')
    assert.equal(dispatch.account, result.account)
    assert.equal(dispatch.agent, result.agent)
    const report = reports.find(row => row.dispatchId === dispatch.dispatchId)
    assert.equal(report.taskId, result.id)
    assert.equal(report.output, result.output)
  }

  const lifecycle = events.filter(e=>['run.started','dispatch.created','task.completed','run.finished'].includes(e.type))
  assert.deepEqual(lifecycle.map(e => e.type), [
    'run.started', 'dispatch.created', 'dispatch.created', 'task.completed',
    'task.completed', 'dispatch.created', 'task.completed', 'run.finished'
  ])
  assert.equal(events[0].taskCount, 3)
  assert.deepEqual(lifecycle.slice(1, -1).map(e => e.dispatchId),
    [a, b, b, a, lead, lead].map(d => d.dispatchId))
  events.forEach((event, i) => {
    assert.equal(event.sequence, i + 1)
    assert.equal(event.runId, runId)
  })
  assert.equal(events.at(-1).state, 'completed')
})

for (const code of ['EXECUTION_FAILED', 'EMPTY_REPORT']) {
  test(`beta 失败时汇总只有阻断事件，没有派发或报告（${code}）`, async () => {
    const events = []
    const started = []
    const run = await simulate(review, ({ id }) => {
      started.push(id)
      if (id !== 'testing') return id
      if (code === 'EMPTY_REPORT') return ' \n\t'
      throw new Error('offline')
    }, event => events.push(event))
    assert.deepEqual(started, ['architecture', 'testing'])
    assert.deepEqual(run.results.map(row => row.status), ['completed', 'failed', 'blocked'])
    assert.deepEqual(run.results[2].blockedBy, ['testing'])
    assert.deepEqual(run.dispatches.map(d => d.status), ['completed', 'failed'])
    assert.deepEqual(run.reports.map(r => r.taskId), ['architecture'])
    const failure = events.find(e => e.type === 'task.failed')
    assert.equal(run.results[1].error, code==='EMPTY_REPORT' ? '执行器未返回内容' : 'offline')
    assert.equal(failure.dispatchId, run.dispatches[1].dispatchId)
    const blocked = events.at(-2)
    assert.equal(blocked.type, 'task.blocked')
    assert.equal(blocked.taskId, 'lead')
    assert.deepEqual(blocked.blockedBy, ['testing'])
    assert.equal(blocked.dispatchId, null)
    assert.notEqual(blocked.blockedBy, run.results[2].blockedBy)
    const end = events.at(-1)
    assert.deepEqual([end.type, end.state], ['run.finished', 'partial'])
  })
}

test('无效依赖和末项未知 Agent 均在首次账号操作前拒绝', async () => {
  const calls = []
  const options = {
    resolveAgent(name) {
      if (name === 'unknown') throw new Error('unknown agent')
      return {
        manageAccount() { calls.push('status') },
        execute() { calls.push('execute') }
      }
    }
  }
  const {host,submit} = fixture(null,options)
  const plan = structuredClone(review)
  plan.tasks[2].dependsOn = ['missing']
  assert.throws(()=>submit(plan), /未知依赖/)
  plan.tasks[2].dependsOn = []
  plan.tasks[2].agent = 'unknown'
  assert.throws(()=>submit(plan), /unknown agent/)
  assert.equal(host.db.get('SELECT count(*) n FROM runs').n,0)
  host.close()
  assert.deepEqual(calls, [])
})

test('先解析所有类型，再按账号键串行去重预检，末项失败时不创建运行', async () => {
  const calls = []
  const tasks = [...review.tasks, { id: 'extra', account: 'alpha', agent: 'stub', prompt: 'review' }]
  const {host,submit} = fixture(null,{
    resolveAgent(name) {
      calls.push(name)
      return {
        manageAccount(action, account) {
          calls.push(`${action} ${name}:${account}`)
          if (name === 'stub') throw new Error('offline')
          calls.push('ok')
        },
        execute() { calls.push('execute') }
      }
    }
  })
  assert.throws(()=>submit({tasks}), /offline/)
  assert.equal(host.db.get('SELECT count(*) n FROM runs').n,0)
  host.close()
  assert.deepEqual(calls, [
    'codex', 'stub', 'status codex:alpha', 'ok', 'status codex:beta', 'ok', 'status stub:alpha'
  ])
})

test('重复计划的运行、派发、事件序号和输入互相独立', async () => {
  const ids = new Set()
  for (const label of ['first', 'second']) {
    const events = []
    const run = await simulate(review, ({ id }, inputs) =>
      id === 'lead' ? JSON.stringify(inputs) : label, event => events.push(event))
    assert.equal(events[0].sequence, 1)
    assert.deepEqual(JSON.parse(run.results[2].output), { architecture: label, testing: label })
    for (const id of [run.runId, ...run.dispatches.map(d => d.dispatchId)]) {
      assert.ok(id)
      ids.add(id)
    }
  }
  assert.equal(ids.size, 8)
})

test('事件观察者断开后可从游标补读，不影响运行与交付', async t => {
  const {host,submit,read}=fixture(({id})=>id)
  t.after(()=>host.close())
  const id=submit(review)
  const first=read(id,'events')
  assert.equal(first[0].type,'run.started')
  assert.throws(()=>read(id,'events',-1),/无效游标/)
  for (let i=0;i<200 && read(id,'inspect').state==='running';i++)
    await new Promise(resolve=>setTimeout(resolve,5))
  const rest=read(id,'events',first.at(-1).sequence)
  assert.deepEqual(first.concat(rest),read(id,'events'))
  assert.equal(rest.filter(e=>e.type==='task.completed').length,3)
  assert.equal(rest.at(-1).state,'completed')
})

test('五个账号就绪时只启动四项，释放其中一项后立即补位', { timeout: 3000 }, async () => {
  const tasks = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id, account: id, prompt: 'review' }))
  const gates = new Map(tasks.map(({ id }) => [id, Promise.withResolvers()]))
  const fourStarted = Promise.withResolvers()
  const fiveStarted = Promise.withResolvers()
  const started = []
  const pending = simulate({ tasks }, ({ id }) => {
    started.push(id)
    if (started.length === 4) fourStarted.resolve()
    if (started.length === 5) fiveStarted.resolve()
    return gates.get(id).promise
  })
  await fourStarted.promise
  assert.deepEqual(started, ['a', 'b', 'c', 'd'])
  gates.get('c').resolve('done')
  await fiveStarted.promise
  assert.equal(started[4], 'e')
  for (const gate of gates.values()) gate.resolve('done')
  assert.equal((await pending).reports.length, 5)
})
