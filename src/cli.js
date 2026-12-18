import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { parseArgs } from 'node:util'
import { executeShared } from './runtime.js'
import { getAgent } from './agents.js'
import { parsePlan } from './workflow.js'
import { client } from './ipc.js'
import { inspectBackup } from './store.js'

const usage = `node src/cli.js login|status|logout <账号名> [--agent codex]
node src/cli.js run <计划.json> [--demo] [--request-id ID]
node src/cli.js demo
node src/cli.js runs|hello|policy|backup|claims [--demo]
node src/cli.js resolve-claim <holder> --evidence 说明
node src/cli.js inspect-backup <副本.sqlite>
node src/cli.js inspect|events|recover|pause|resume|cancel <runId> [--demo] [--after N]
node src/cli.js resolve|retry <runId> --dispatch ID --evidence 说明
node src/cli.js receipt <requestId> [--scope run|chat|control]
node src/cli.js configure <设置.json> --version N`

async function main([command, ...args]) {
  if (!command || command === '--help') return console.log(usage)
  const { values, positionals } = parseArgs({ args, allowPositionals:true, options: {
    agent:{type:'string'}, 'request-id':{type:'string'}, demo:{type:'boolean'}, after:{type:'string'},
    dispatch:{type:'string'}, evidence:{type:'string'}, scope:{type:'string'}, version:{type:'string'}
  } })
  const demo = command === 'demo' || !!values.demo
  const call = client({ live: !demo })
  const [first] = positionals
  const requestId = values['request-id'] ?? randomUUID()
  const print = value => console.log(JSON.stringify(value, null, 2))
  if (['login','status','logout'].includes(command)) {
    if (demo || positionals.length !== 1) throw new Error(usage)
    const adapter = getAgent(values.agent)
    const lease = await call({ action:'account.acquire', account:first, pid:process.pid })
    try { await adapter.manageAccount(command, first) }
    finally { await call({ action:'account.release', holder:lease.holder }) }
    return
  }
  if (['hello','runs','policy','backup','claims'].includes(command)) return print(await call({ action:command }))
  if (command !== 'demo' && positionals.length !== 1) throw new Error(usage)
  if (command === 'inspect-backup') return print(inspectBackup(first))
  if (command === 'resolve-claim') return print(await call({action:command,requestId,holder:first,evidence:values.evidence}))
  if (command === 'receipt') return print(await call({ action:command, requestId:first, scope:values.scope || 'run' }))
  if (command === 'configure') return print(await call({ action:command, requestId,
    expectedPolicyVersion:Number(values.version), settings:JSON.parse(await readFile(first, 'utf8')) }))
  if (['inspect','events','recover'].includes(command)) return print(await call({
    action:command, runId:first, after:Number(values.after || 0)
  }))
  if (['pause','resume','resolve','retry','cancel'].includes(command)) {
    const saved = await call({ action:'receipt', scope:'control', requestId })
    if (saved) {
      if (saved.id !== first || saved.action !== command || saved.dispatchId !== values.dispatch ||
          saved.evidence !== values.evidence) throw new Error('REQUEST_CONFLICT')
      return print(saved)
    }
    const seen = await call({ action:'inspect', runId:first })
    const task = values.dispatch && seen.tasks.find(t => t.dispatchId === values.dispatch)
    if (values.dispatch && !task) throw new Error('STALE_TARGET')
    return print(await call({ action:command, runId:first, requestId, planVersion:seen.planVersion,
      taskId:task?.id, expectedStatus:task?.status,
      expectedState:seen.state, expectedControlSequence:seen.controlSequence, dispatchId:values.dispatch, evidence:values.evidence }))
  }
  if (command === 'demo' ? args.length : command !== 'run') throw new Error(usage)
  const file = command === 'demo' ? new URL('../examples/review.json',import.meta.url) : first
  const plan = JSON.parse(await readFile(file,'utf8'))
  for (const task of parsePlan(plan)) getAgent(task.agent)
  console.error('requestId', requestId)
  const { state, results } = await executeShared(plan, {
    demo, requestId, title: '执行 ' + basename(file instanceof URL ? file.pathname : file),
    onAccepted: runId => console.error('runId', runId),
    onEvent(e) {
      if (e.type === 'dispatch.created') console.error(`[${e.agent}:${e.account}] 启动 ${e.taskId}`)
    }
  })
  print({ demo, results })
  if (state !== 'completed') process.exitCode = 1
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
