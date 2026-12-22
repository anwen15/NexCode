import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { fixture, simulate } from '../support/host-fixture.mjs'
import { parsePlan } from '../dist/backend/src/workflow.js'
import { accountEnv } from '../dist/backend/src/codex.js'

async function runTasks(tasks, execute) {
  return (await simulate({tasks},execute)).results
}

function task(id, account, ...dependsOn) {
  return { id, account, prompt: 'review', dependsOn }
}

test('账号目录稳定且独立，不继承外部密钥或父会话', () => {
  const alpha = accountEnv('alpha')
  const beta = accountEnv('beta')
  assert.notEqual(alpha.CODEX_HOME, beta.CODEX_HOME)
  assert.equal(alpha.CODEX_HOME, accountEnv('alpha').CODEX_HOME)
  for (const key of ['CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_ACCESS_TOKEN', 'CODEX_THREAD_ID']) {
    assert.equal(alpha[key], undefined)
  }
  for (const name of ['../alpha', 'a/b', 'A', '', 'a\\b', 'a.b']) {
    assert.throws(() => accountEnv(name), /账号名/)
  }
})

test('不同账号并发，同账号串行，汇总只接收声明的直接依赖', async () => {
  const tasks = parsePlan({ tasks: [
    task('lead', 'a', 'left', 'right'),
    task('left', 'a'),
    task('other', 'a'),
    task('right', 'b')
  ] })
  const started = []
  let finishLeft
  const left = new Promise(resolve => { finishLeft = resolve })
  const result = runTasks(tasks, ({ id }, inputs) => {
    started.push(id)
    if (id === 'left') return left
    if (id === 'lead') return JSON.stringify(inputs)
    return id
  })
  for (let i=0;i<100 && started.length<2;i++) await setImmediate()
  assert.deepEqual(started, ['left', 'right'])
  finishLeft('left')
  const report = await result
  assert.deepEqual(JSON.parse(report[0].output), { left: 'left', right: 'right' })
  assert.ok(report.every(row => row.status === 'completed'))
})

test('不同 Agent 下同名账号互不阻塞，依赖结果可以跨 Agent 传递', async () => {
  const tasks = parsePlan({ tasks: [
    task('first', 'alpha'),
    { ...task('second', 'alpha'), agent: 'stub' },
    task('lead', 'alpha', 'first', 'second')
  ] })
  const started = []
  let release
  const wait = new Promise(resolve => { release = resolve })
  const report = runTasks(tasks, async ({ id, agent }, inputs) => {
    started.push(id)
    if (id === 'first') await wait
    return id === 'lead' ? JSON.stringify(inputs) : agent
  })
  for (let i=0;i<100 && started.length<2;i++) await setImmediate()
  assert.deepEqual(started, ['first', 'second'])
  release()
  const results = await report
  assert.deepEqual(results.map(row => row.agent), ['codex', 'stub', 'codex'])
  assert.deepEqual(JSON.parse(results[2].output), { first: 'codex', second: 'stub' })
})

test('上游失败只阻断关联分支，空结果视为失败', async () => {
  const tasks = parsePlan({ tasks: [
    task('final', 'a', 'dependent'), task('dependent', 'b', 'broken'),
    task('broken', 'a'), task('ok', 'a'), task('empty', 'b')
  ] })
  const result = await runTasks(tasks, ({ id }) => {
    if (id === 'broken') throw new Error('offline')
    return id === 'empty' ? ' ' : id
  })
  assert.deepEqual(result.map(row => row.status), ['blocked', 'blocked', 'failed', 'completed', 'failed'])
  assert.deepEqual(result[1].blockedBy, ['broken'])
  assert.ok(result.every(row => row.agent === 'codex'))
  assert.equal(result[2].error, 'offline')
})

test('记录结果失败时停止派发，已有任务的占用保留供重启核对', async t => {
  const active=Promise.withResolvers(), fatal=Promise.withResolvers()
  const started=[]
  const {host,submit}=fixture(({id})=>{
    started.push(id)
    return id==='active' ? active.promise : 'report'
  },{onFatal:fatal.resolve})
  t.after(()=>host.close())
  const run=host.db.run.bind(host.db)
  host.db.run=(sql,...args)=>{
    if (sql.startsWith('INSERT INTO artifacts')) throw new Error('记录失败')
    return run(sql,...args)
  }
  submit({tasks:[task('active','a'),task('broken','b'),task('queued','b')]})
  assert.match((await fatal.promise).message,/记录失败/)
  active.resolve('done')
  await setImmediate()
  assert.deepEqual(started,['active','broken'])
  assert.equal(host.db.get('SELECT count(*) n FROM claims').n,2)
  assert.equal(host.db.get('SELECT count(*) n FROM reports').n,0)
})

test('无效任务图在执行前被拒绝', () => {
  assert.throws(() => parsePlan({ tasks: [] }), /非空/)
  assert.throws(() => parsePlan({ tasks: [task('a', 'a', 'b')] }), /未知依赖/)
  assert.throws(() => parsePlan({ tasks: [task('a', 'a'), task('a', 'b')] }), /重复任务/)
  assert.throws(() => parsePlan({ tasks: [task('a', 'a', 'b'), task('b', 'b', 'a')] }), /循环依赖/)
  assert.throws(() => parsePlan({ tasks: [task('a', 'a', 'a', 'a')] }), /重复项/)
})
