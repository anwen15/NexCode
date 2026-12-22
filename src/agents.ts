import { ACP_AGENT, createAcpAdapter, type AcpInstallation } from './acp.js'
import { manageAccount, readIdentity, runCodex } from './codex.js'
import { DEFAULT_AGENT } from './workflow.js'
import type { TaskSpec } from './domain.js'
import type { Observation } from './quota.js'
import type { MemoryChannel } from './mem.js'
import type { Observe } from './execution.js'

export type ExecutorProfile = {
  provider:string; transport:'codex-app-server'|'demo'|'acp'
  implementationVersion:string; protocolVersion:string; schemaRevision:string
  executorVersion?:string; clientVersion?:string
  declared:readonly string[]; confirmed:readonly string[]; extensions:string[]; observedAt:number
}
export type DirectoryPort={kind:'project'|'worktree';cwd:string;verify(path:unknown):void}
export type WorkspacePort={cwd:string;directory:DirectoryPort;write(input:{content:string}):void}
export type HandoffAck={id:string;digest:string;epoch:number;sequence:number}
export type Progress={mode:'save'|'request';completed:string;pending:string;nextAction:string}
type ProgressPort={
  save(input:Progress):Promise<{version:number;accepted?:boolean}>
  listen(stop:()=>void):void
  observe():boolean
  terminal():boolean
}
export type HandoffPort=ProgressPort | (ProgressPort & {
  claim():{body:string;ack:HandoffAck}
  confirm(input:HandoffAck):void
})

export type BoundTask = TaskSpec & {account:string}
export type Steer = (text:string)=>Promise<void>
export type IdentityScope = 'identity'|'quota'|'full'
export type AccountAction = 'login'|'logout'|'status'
export type ExecutionOptions = {
  model?:string
  cwd:string
  directory:DirectoryPort
  demoInteractive?:boolean
  handoff?:HandoffPort
  workspace?:WorkspacePort
  memory:MemoryChannel
  observe?:Observe
  onGeneration?(generation:number):void
  signal?:AbortSignal
  verifyCapabilities?(confirmed:readonly string[]):void
  beforeResume():Promise<void>
  onRotating?():void
  onProfile?(model:string|null,effort:string|null):false|void
  onLimitsChanged?():void
  onReady?(send:Steer):void
  onMessage?(text:string):void
}
export interface AgentAdapter {
  readonly capabilities:readonly string[]
  readonly transport?:ExecutorProfile['transport']
  manageAccount(action:'status',account:string):void|Promise<void>
  manageAccount(action:AccountAction,account:string,options:{signal:AbortSignal}):void|Promise<void>
  readIdentity?(account:string,scope:IdentityScope):Promise<Observation>
  execute(task:BoundTask,inputs:Record<string,string>,options:ExecutionOptions):string|Promise<string>
}

// Adapters own authentication and execution. Plans can only select registered names.
const agents = new Map<string,AgentAdapter>([
  [DEFAULT_AGENT, { transport:'codex-app-server',manageAccount, readIdentity, execute: runCodex, capabilities: ['read-only', 'text-report'] }]
])

// Host-local registration. No IPC message or plan can install a provider.
export function registerAcp(installation:AcpInstallation) {
  return {...createAcpAdapter(installation),name:ACP_AGENT}
}

export function checkCapabilities(task:TaskSpec, adapter:AgentAdapter|undefined,confirmed?:readonly string[]) {
  if (typeof adapter?.execute !== 'function' || typeof adapter.manageAccount !== 'function') {
    throw new Error('执行器接口不完整')
  }
  if (task.agent===ACP_AGENT && adapter.transport!=='acp') throw new Error('ACP 不能转发给其他执行器')
  if (adapter.transport==='acp' && (task.agent!==ACP_AGENT || task.automatic || task.budget ||
      task.coordinator || task.replyTo || task.writer || task.files || task.candidateReview))
    throw new Error('ACP 只读 Worker 不支持自动分配、预算、协调或写入')
  for (const capability of task.requires ?? []) {
    if (!adapter.capabilities?.includes(capability) || (confirmed && !confirmed.includes(capability)))
      throw new Error(`${task.agent} 未支持任务 ${task.id} 所需能力 ${capability}`)
  }
}

export function getAgent(name:string = DEFAULT_AGENT) {
  if (name===ACP_AGENT) throw new Error('ACP 尚未验证账号与只读隔离，未启用')
  const agent = agents.get(name)
  if (!agent) {
    throw new Error(`未接入 Agent "${name}"，当前支持 ${[...agents.keys()].join(', ')}`)
  }
  return agent
}
