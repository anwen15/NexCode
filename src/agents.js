import { manageAccount, runCodex } from './codex.js'
import { DEFAULT_AGENT } from './workflow.js'

// Adapters own authentication and execution. Plans can only select registered names.
const agents = new Map([
  ['codex', { manageAccount, execute: runCodex }]
])

export function getAgent(name = DEFAULT_AGENT) {
  const agent = agents.get(name)
  if (!agent) {
    throw new Error(`未接入 Agent "${name}"，当前支持 ${[...agents.keys()].join(', ')}`)
  }
  return agent
}
