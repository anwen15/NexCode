import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { getAgent } from './agents.js'
import { accountKey, parsePlan, runPlan } from './workflow.js'

const usage = `node src/cli.js login|status|logout <账号名> [--agent <类型>]
node src/cli.js run <计划.json>
node src/cli.js demo`

async function main([command, ...args]) {
  if (!command || command === '--help') return console.log(usage)
  if (['login', 'status', 'logout'].includes(command)) {
    const { values, positionals } = parseArgs({
      args, options: { agent: { type: 'string' } }, allowPositionals: true
    })
    if (positionals.length !== 1) throw new Error(usage)
    return getAgent(values.agent).manageAccount(command, positionals[0])
  }
  const demo = command === 'demo'
  if (demo ? args.length !== 0 : command !== 'run' || args.length !== 1) throw new Error(usage)
  const file = demo ? new URL('../examples/review.json', import.meta.url) : args[0]
  const tasks = parsePlan(JSON.parse(await readFile(file, 'utf8')))
  if (!demo) {
    // Resolve the entire plan before touching any account.
    const accounts = new Map()
    for (const task of tasks) {
      accounts.set(accountKey(task), { adapter: getAgent(task.agent), account: task.account })
    }
    for (const { adapter, account } of accounts.values()) {
      await adapter.manageAccount('status', account)
    }
  }
  const results = await runPlan(tasks, (task, inputs) => {
    console.error(`[${accountKey(task)}] 启动 ${task.id}`)
    if (!demo) return getAgent(task.agent).execute(task, inputs)
    return task.dependsOn.length
      ? `模拟汇总：${Object.values(inputs).join('、')}`
      : `模拟报告 ${task.id} (${task.account})`
  })
  console.log(JSON.stringify({ demo, results }, null, 2))
  if (results.some(result => result.status !== 'completed')) process.exitCode = 1
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
