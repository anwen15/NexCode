import { manageAccount, readIdentity, runCodex } from './codex.js'
import { DEFAULT_AGENT } from './workflow.js'

// Adapters own authentication and execution. Plans can only select registered names.
const agents = new Map([
  ['codex', { manageAccount, readIdentity, execute: runCodex, capabilities: ['read-only', 'text-report'] }]
])

export function checkCapabilities(task, adapter) {
  if (typeof adapter?.execute !== 'function' || typeof adapter.manageAccount !== 'function') {
    throw new Error('执行器接口不完整')
  }
  for (const capability of task.requires ?? []) {
    if (!adapter.capabilities?.includes(capability)) throw new Error(`${task.agent} 未支持任务 ${task.id} 所需能力 ${capability}`)
  }
}

export function getAgent(name = DEFAULT_AGENT) {
  const agent = agents.get(name)
  if (!agent) {
    throw new Error(`未接入 Agent "${name}"，当前支持 ${[...agents.keys()].join(', ')}`)
  }
  return agent
}
