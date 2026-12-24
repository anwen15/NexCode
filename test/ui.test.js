import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorkspace } from '../dist/backend/src/workspace.js'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { isolate, seedHistory } from '../support/isolated-host.js'

const plan = { tasks: [
  { id: 'a', account: 'alpha', prompt: 'review' },
  { id: 'b', account: 'beta', prompt: 'test' },
  { id: 'c', account: 'alpha', prompt: 'combine', dependsOn: ['a', 'b'] }
] }

function submit(workspace, fields) {
  const { instance, revision } = workspace.snapshot()
  return workspace.submit({ instance, revision, ...fields })
}

test('集群按实际派发建立上下文，追问只发送最终报告和同一会话的历史', async () => {
  const calls = []
  const workspace = createWorkspace(plan, {
    live: true,
    resolveAgent: () => ({
      manageAccount() {},
      execute(task, inputs) {
        calls.push({ task, inputs })
        return 'result-' + task.id
      }
    })
  })
  const first = submit(workspace, { kind: 'run', text: '本次目标' })
  assert.throws(() => submit(workspace, { kind: 'run', text: '重复' }), /正在执行/)
  await first.done
  const { session } = workspace.snapshot(first.id)
  const [a, b, c] = session.tasks
  assert.ok(session.runId)
  assert.equal(session.account, 'alpha')
  assert.deepEqual(a.inputs, [])
  assert.deepEqual(b.inputs, [])
  assert.deepEqual(c.inputs, [{ id: 'a', dispatchId: a.dispatchId, reportVersion: 1 }, { id: 'b', dispatchId: b.dispatchId, reportVersion: 1 }])
  assert.deepEqual(calls[2].inputs, { a: 'result-a', b: 'result-b' })
  assert.ok(calls.every(({ task }) => task.prompt.includes('本次目标')))
  const follow = { id: first.id, kind: 'chat', text: '为什么？', account: 'alpha' }
  assert.throws(() => submit(workspace, { ...follow, account: 'beta' }), /重新选择账号/)
  await submit(workspace, follow).done
  assert.match(calls[3].task.prompt, /result-c/)
  assert.doesNotMatch(calls[3].task.prompt, /result-b/)
  await submit(workspace, { ...follow, text: '再问一次' }).done
  assert.match(calls[4].task.prompt, /为什么？/)
  const other = submit(workspace, { kind: 'chat', text: '另一段对话', account: 'beta' })
  await other.done
  assert.doesNotMatch(calls[5].task.prompt, /result-|为什么/)
  assert.equal(workspace.snapshot(other.id).session.runId, undefined)
  assert.equal(workspace.snapshot().sessions.length, 2)
  assert.equal(workspace.snapshot().session, null)
})

test('单项失败时保留独立报告，阻断分支没有派发或可追问的账号', async () => {
  const workspace = createWorkspace(plan, {
    resolveAgent: () => ({
      manageAccount() {},
      execute(task) {
        if (task.id === 'b') throw new Error('failed b')
        return 'done'
      }
    })
  })
  const { id, done } = submit(workspace, { kind: 'run', text: '检查' })
  await done
  const { session, busy } = workspace.snapshot(id)
  assert.equal(busy, null)
  assert.equal(session.status, 'failed')
  assert.deepEqual(session.tasks.map(t => t.status), ['completed', 'failed', 'blocked'])
  assert.equal(session.tasks[0].output, 'done')
  assert.deepEqual(session.tasks[2].blockedBy, ['b'])
  assert.equal(session.tasks[2].dispatchId, undefined)
  assert.equal(session.tasks[2].inputs, undefined)
  assert.throws(() => submit(workspace, { kind: 'chat', id, account: 'alpha', text: '追问' }), /不匹配/)
})

test('预检失败、未知账号和旧页面请求不会启动额外执行', async () => {
  const workspace = createWorkspace(plan, {
    resolveAgent: () => ({
      manageAccount() { throw new Error('login required') },
      execute() { assert.fail('预检失败不应执行') }
    })
  })
  assert.throws(() => submit(workspace, { kind: 'chat', text: 'hi', account: 'unknown' }), /账号/)
  const { instance, revision } = workspace.snapshot()
  const request = { instance, revision, kind: 'run', text: '检查' }
  const { id, done } = workspace.submit(request)
  await done
  const { session } = workspace.snapshot(id)
  assert.match(session.messages[0].text, /login required/)
  assert.ok(session.tasks.every(t => t.status === 'skipped' && !t.dispatchId))
  assert.throws(() => workspace.submit(request), /状态已变化/)
  assert.throws(() => workspace.submit({ ...request, instance: 'other', revision: workspace.snapshot().revision }), /状态已变化/)
})

test('桌面管道支持启动、选择和追问，关闭输入后窗口桥接进程退出', async t => {
  isolate(t)
  await seedHistory()
  const child = spawn(process.execPath, ['support/fixture-desktop.mjs'], { stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => { if (child.exitCode === null) child.kill() })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function read() {
    const line = await lines.next()
    assert.equal(line.done, false)
    return JSON.parse(line.value)
  }
  const { state } = await read()
  assert.equal(state.live, false)
  child.stdin.write(JSON.stringify({action:'account',operation:'login',account:'work',instance:state.instance})+'\n')
  assert.equal((await read()).accountFailed,true)
  assert.equal(state.session.tasks[2].inputs.length, 2)
  const send = message => child.stdin.write(JSON.stringify(message) + '\n')
  send({ action: 'submit', kind: 'chat', account: 'alpha', id: state.session.id, text: '用中文解释',
    revision: state.revision, instance: state.instance })
  assert.equal((await read()).accepted, state.session.id)
  assert.ok((await read()).state.busy)
  const finished = (await read()).state
  assert.match(finished.session.messages[1].text, /用中文解释/)
  send({ action:'archive', requestId:'archive', expectedPolicyVersion:finished.policyVersion })
  const archived = (await read()).state
  assert.equal(archived.archived,true)
  assert.equal(archived.session.cluster.runId,state.session.id)
  send({ action:'restore', requestId:'restore', expectedPolicyVersion:archived.policyVersion })
  assert.equal((await read()).state.archived,false)
  send({ action: 'select', id: 'missing' })
  assert.match((await read()).error, /不存在/)
  assert.equal((await read()).state.session.id, state.session.id)
  const exit = once(child, 'exit')
  child.stdin.end()
  assert.equal((await exit)[0], 0)
})

test('桌面默认进入正式工作区，不自动提交计划或访问账号', t => {
  isolate(t)
  const result = spawnSync(process.execPath, ['dist/backend/src/desktop.js'], { input: '', encoding: 'utf8' })
  assert.equal(result.status, 0)
  const { state } = JSON.parse(result.stdout)
  assert.equal(state.live, true)
  assert.deepEqual(state.managedAccounts,[])
  assert.deepEqual(state.accounts,[])
  assert.equal(state.busy, null)
  assert.deepEqual(state.sessions, [])
})
