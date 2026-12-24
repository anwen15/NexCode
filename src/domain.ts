import type { Binding, DesktopCommand, Item, PlanTask, TaskStatus } from '../shared/contracts.js'
import type { Store } from './store.js'

export type FileScope = {repo:string; file:string}
export type TaskSpec = Omit<PlanTask,'account'> & {
  account:string|null
  automatic?:boolean
  grants?:string[]
  resumed?:boolean
  replyTo?:string
  resumePrompt?:string
  review?:string
  writer?:FileScope
  files?:FileScope[]
  candidateReview?:boolean
  budget?:Record<string,number>
  estimate?:Record<string,number>
  acceptance?:string
  deliverable?:string
}
export type Plan = {tasks:TaskSpec[]}
export type Decision = {
  action:'add'|'finish'
  taskId:string
  planVersion:number
  added:string[]
  evidence?:string[]
}
export type InboxEntry = Item & {
  dispatchId:string
  planVersion:number
  deadline?:number
  digest?:string
  replyId?:string
  answerDispatch?:string
  replies?:Record<string,string>
  peer?:string|null
  taken?:boolean
  returned?:boolean
}
export type Dynamic = {
  worker:TaskSpec
  decisions:(Decision & {dispatchId:string; digest:string})[]
  review:boolean
  inbox:InboxEntry[]
  candidate?:{topic:string;body:string}
}
export type HandoffPolicy = {demo?:boolean; grants:string[]; epoch:number; lead?:string; leadGrant?:string}
export type RunPlan = Plan & {dynamic?:Dynamic; handoff?:HandoffPolicy}
export type DynamicPlan = RunPlan & {dynamic:Dynamic}
export function isDynamic(plan: RunPlan): plan is DynamicPlan {
  return plan.dynamic != null
}
export type InsertTasks = (db:Store,runId:string,tasks:TaskSpec[],version:number)=>void

export type RunState = 'running'|'pausing'|'paused'|'cancelling'|'cancelled'|'completed'|'failed'|'partial'
export type RunRow = {
  run_id:string; project_id:string; state:RunState; goal:string; plan_json:string
  plan_version:number; policy_json:string; control_sequence:number
}
export type TaskRow = {task_id:string; status:TaskStatus; version:number; error:string|null}
export type DispatchPhase = 'claimed'|'starting'|'running'|'uncertain'|'reported'|'cancelled'|'failed'|'answered'|'question'|'replaced'|'deferred'
export type DispatchRow = {
  run_id:string; task_id:string; dispatch_id:string; phase:DispatchPhase; agent:string; account:string
  inputs_json:string; task_version:number|null; owner_id:string; released_at:string|null; started_at:number
}
export type ReportInput = {taskId:string; dispatchId:string; reportVersion:number}

// The same persisted references are consumed by migration, dispatch and inspection.
export function reportInputs(json:string):ReportInput[] {
  const list:unknown=JSON.parse(json)
  if (!Array.isArray(list)) throw new Error('输入清单不是数组')
  for (const item of list) {
    if (!item || typeof item.taskId!=='string' || !item.taskId ||
        typeof item.dispatchId!=='string' || !item.dispatchId ||
        !Number.isSafeInteger(item.reportVersion) || item.reportVersion<=0)
      throw new Error('无效的输入引用')
  }
  return list
}
export type AccountRow = {
  account_id:string; account_key:string; version:number; operation:string|null
  state:'enabled'|'disabled'|'removed'; health:'unknown'|'signed-in'|'signed-out'|'changed'
  identity_hash:string|null; observation_json:string|null
}
export type TurnRow = {
  requested_model:string|null
  turn_id:string; session_id:string; state:string; input:string; output:string|null; error:string|null
}
export type ChatTurn = TurnRow & {
  generation:number
  project_id:string; agent:string; account:string; source_run_id:string|null; source_dispatch:string|null; source_version:number|null
}
export type RepoRow = {repo_id:string; checkout_path:string; binding_version:number; dirty:number; base_ref:string|null}
export type Baseline = Omit<RepoRow,'base_ref'> & {ref:string|null}
export type SubmitRequest = {
  shareHistory?:boolean
  model?:string
  kind:'chat'|'run'|'steer'; text:string; requestId:string; plan?:Plan; instance?:string; id?:string
  bindings?:Binding[]; account?:string; taskId?:string; dispatchId?:string; generation?:number; sessionId?:string
  expectedPolicyVersion?:number; expectedEventSequence?:number; dynamic?:boolean; review?:boolean
  correction?:{visibility:'local'|'shared'|'withdrawn';supersedes?:number}
  handoff?:{poolVersion?:string}; development?:string; demoInteractive?:boolean
}
export type Control = {
  action:'inbox.respond'|'pause'|'resume'|'cancel'|'resolve'|'retry'
  runId:string; requestId:string; expectedState:string; expectedControlSequence:number; planVersion:number
  dispatchId?:string; evidence?:string; taskId?:string; expectedStatus?:string
} & Partial<Pick<Extract<DesktopCommand,{action:'inbox.respond'}>, 'itemId'|'revision'|'choice'|'text'|'instance'>>

export function taskOf(plan: Plan, id: string): TaskSpec {
  const task = plan.tasks.find(t=>t.id===id)
  if (!task) throw new Error('缺少计划任务 '+id)
  return task
}

export function failure(value:unknown): NodeJS.ErrnoException & {unknown?:boolean; unavailable?:boolean; rejected?:boolean} {
  return value instanceof Error ? value : new Error(String(value))
}
