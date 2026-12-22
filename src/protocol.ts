import type { AccountOperation, DesktopCommand, State } from '../shared/contracts.js'
import type { Control, Plan, SubmitRequest } from './domain.js'

export type Expected = { accountId?:string; bindingVersion:number; instance:string }
type Scoped = { projectId?:string }
type AccountAction = {account:string; expected:Expected}
type ReadState = { action:'state'; plan:Plan; id?:string|null; ownerId?:string|null; revision?:number }
type Submit = {action:'submit'} & SubmitRequest
type ClientAction = Extract<DesktopCommand,{action:'memory.set'|'changes.merge'|'changes.cleanup'|'repository.add'|'inbox.respond'|'delegation.control'|'execution.resolve'}>
export type HostCommand = Scoped & (
  | ClientAction
  | Submit
  | ReadState
  | Control
  | {action:'policy'|'history'|'runs'|'backup'|'claims'|'accounts'}
  | {action:'configure'; requestId:string; expectedPolicyVersion:number; settings:import('./projects.js').Settings}
  | {action:'inspect'|'inspectCluster'|'recover'; runId:string}
  | {action:'events'; runId:string; sessionId?:string; after?:number}
  | {action:'submission.status'; scope:SubmitRequest['kind']; requestId:string}
  | {action:'receipt'; scope:string; requestId:string}
  | {action:'resolve-claim'; holder:string; evidence:string; requestId:string; expected?:Expected; account?:string}
  | (AccountAction & {action:'account.refresh'|'account.disable'|'account.remove'})
  | (AccountAction & {action:'pool.set'; weight:number; poolVersion:string; requestId:string})
  | (AccountAction & {action:'account.acquire'; operation:AccountOperation; pid:number})
  | {action:'account.release'; holder:string; success:boolean}
  | Extract<DesktopCommand,{action:'quota.confirm'}>
)
export type Request = HostCommand | (Scoped & (
  | {action:'desktop.submit'; plan:Plan; message:SubmitRequest}
  | {action:'archive'|'restore'; requestId:string; expectedPolicyVersion:number}
  | {action:'hello'}
  | {action:'projects'}
  | {action:'preview'|'import';path:string;directoryId?:string}
  | {action:'relocate';projectId:string;path:string;directoryId?:string;requestId:string;expectedPolicyVersion:number}
  | {action:'shutdown'; ownerId:string}
))
type Submitted = {id:string}
export type Response<C extends Request> =
  C extends ReadState ? (C extends {ownerId:string|null} ? State|null : State) :
  C extends {action:'desktop.submit'} ? Submitted & {state:State} :
  C extends {action:'submit'} ? Submitted :
  C extends {action:'submission.status'} ? {state:'created';id:string}|{state:'checking'|'uncertain'|'rejected';reason:string|null}|null :
  C extends {action:'receipt'} ? Submitted|null :
  C extends {action:'account.acquire'} ? {holder:string} :
  C extends {action:'account.release'|'account.refresh'} ? {error?:string|null} :
  unknown
export type Connection = <C extends Request>(command:C)=>Promise<Response<C>>
