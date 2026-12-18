import { getAgent } from './agents.js'

export function resolveDemoAgent(name) {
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
