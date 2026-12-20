import { manageAccount, readIdentity, runCodex } from './codex.js'
import { DEFAULT_AGENT } from './workflow.js'
import type { TaskSpec } from './domain.js'
import type { Observation } from './quota.js'
import type { MemoryChannel } from './mem.js'
import type { handoffChannel } from './handoff.js'
import type { openTree } from './worktrees.js'

export type BoundTask = TaskSpec & {account:string}
export type Steer = (text:string)=>Promise<void>
export type IdentityScope = 'identity'|'quota'|'full'
export type AccountAction = 'login'|'logout'|'status'
export type ExecutionOptions = {
  cwd:string
  demoInteractive?:boolean
  handoff?:ReturnType<typeof handoffChannel>
  workspace?:ReturnType<typeof openTree>
  memory:MemoryChannel
  beforeResume():Promise<void>
  onRotating?():void
  onProfile?(model:string|null,effort:string|null):false|void
  onLimitsChanged?():void
  onReady?(send:Steer):void
  onMessage?(text:string):void
}
export interface AgentAdapter {
  readonly capabilities:readonly string[]
  manageAccount(action:'status',account:string):undefined
  manageAccount(action:AccountAction,account:string,options:{signal:AbortSignal}):void|Promise<void>
  readIdentity?(account:string,scope:IdentityScope):Promise<Observation>
  execute(task:BoundTask,inputs:Record<string,string>,options:ExecutionOptions):string|Promise<string>
}

// Adapters own authentication and execution. Plans can only select registered names.
const agents = new Map<string,AgentAdapter>([
  ['codex', { manageAccount, readIdentity, execute: runCodex, capabilities: ['read-only', 'text-report'] }]
])

export function checkCapabilities(task:TaskSpec, adapter:AgentAdapter|undefined) {
  if (typeof adapter?.execute !== 'function' || typeof adapter.manageAccount !== 'function') {
    throw new Error('执行器接口不完整')
  }
  for (const capability of task.requires ?? []) {
    if (!adapter.capabilities?.includes(capability)) throw new Error(`${task.agent} 未支持任务 ${task.id} 所需能力 ${capability}`)
  }
}

export function getAgent(name:string = DEFAULT_AGENT) {
  const agent = agents.get(name)
  if (!agent) {
    throw new Error(`未接入 Agent "${name}"，当前支持 ${[...agents.keys()].join(', ')}`)
  }
  return agent
}
