import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { getAgent } from './agents.js'
import { executePlan } from './runtime.js'

const usage = `node src/cli.js login|status|logout <账号名> [--agent <类型>]
node src/cli.js run <计划.json>
node src/cli.js demo`

function resolveDemoAgent(name) {
  getAgent(name) // Validate the registered name without using the real adapter.
  return {
    manageAccount() {},
    execute(task, inputs) {
      return task.dependsOn.length
        ? `模拟汇总：${Object.values(inputs).join('、')}`
        : `模拟报告 ${task.id} (${task.account})`
    }
  }
}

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
  const plan = JSON.parse(await readFile(file, 'utf8'))
  const { results } = await executePlan(plan, {
    resolveAgent: demo ? resolveDemoAgent : getAgent,
    onEvent(event) {
      if (event.type === 'dispatch.created') {
        console.error(`[${event.agent}:${event.account}] 启动 ${event.taskId}`)
      }
    }
  })
  console.log(JSON.stringify({ demo, results }, null, 2))
  if (results.some(result => result.status !== 'completed')) process.exitCode = 1
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
