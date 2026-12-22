import type { AgentAdapter, BoundTask, ExecutionOptions } from '../src/agents.js'
import type { Command, DesktopCommand, Task } from '../shared/contracts.js'

import type { AccountTarget } from '../src/accounts.js'
import type { memoryChannel, MemoryChannel } from '../src/mem.js'
import type { Store } from '../src/store.js'
import type { Binding } from '../shared/contracts.js'

// Compile-time regression tests. Missing approval and dispatch identifiers must never type-check.
type MustReject<T extends false> = T
type Accepted<C> = C extends Command ? true : false
type Steering = Extract<Command, {kind:'steer'}>
type Approval = Extract<Command, {action:'changes.merge'|'changes.cleanup'}>
type Control = Extract<Command, {action:'cancel'|'resume'}>

export type ContractChecks = [
  MustReject<Omit<BoundTask,'account'> & {account:null} extends Parameters<AgentAdapter['execute']>[0] ? true : false>,
  MustReject<Omit<ExecutionOptions,'memory'> extends Parameters<AgentAdapter['execute']>[2] ? true : false>,
  MustReject<Promise<void> extends ReturnType<AgentAdapter['execute']> ? true : false>,
  MustReject<Accepted<{action:'unknown'}>>,
  MustReject<Accepted<Omit<Extract<Command,{action:'execution.resolve'}>,'version'>>>,
  MustReject<Accepted<Omit<Extract<Command,{action:'execution.resolve'}>,'holder'>>>,
  MustReject<Accepted<Omit<Extract<Command,{action:'delegation.control'}>,'epoch'>>>,
  MustReject<Accepted<Omit<Steering, 'dispatchId'>>>,
  MustReject<Accepted<Omit<Steering, 'generation'>>>,
  MustReject<Accepted<Omit<Approval, 'version'>>>,
  MustReject<Accepted<Omit<Control, 'expectedControlSequence'>>>,
  MustReject<{action:'select';id:string} extends DesktopCommand ? true : false>,
  MustReject<{} extends AccountTarget ? true : false>,
  MustReject<{automatic:true; account:string; poolVersion:string} extends Binding ? true : false>,
  MustReject<{dispatchId:string; turnId:string} extends Parameters<typeof memoryChannel>[1] ? true : false>,
  MustReject<{ticket:string;version:number} extends Parameters<MemoryChannel['confirm']>[1] ? true : false>,
  MustReject<undefined extends Parameters<Store['run']>[1] ? true : false>,
  MustReject<'typo' extends Task['status'] ? true : false>
]
