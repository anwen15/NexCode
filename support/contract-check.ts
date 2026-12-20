import type { Command, DesktopCommand, Task } from '../shared/contracts.js'

// Compile-time regression tests. Missing approval and dispatch identifiers must never type-check.
type MustReject<T extends false> = T
type Accepted<C> = C extends Command ? true : false
type Steering = Extract<Command, {kind:'steer'}>
type Approval = Extract<Command, {action:'changes.merge'|'changes.cleanup'}>
type Control = Extract<Command, {action:'cancel'|'resume'}>

export type ContractChecks = [
  MustReject<Accepted<{action:'unknown'}>>,
  MustReject<Accepted<Omit<Steering, 'dispatchId'>>>,
  MustReject<Accepted<Omit<Steering, 'generation'>>>,
  MustReject<Accepted<Omit<Approval, 'version'>>>,
  MustReject<Accepted<Omit<Control, 'expectedControlSequence'>>>,
  MustReject<{action:'select';id:string} extends DesktopCommand ? true : false>,
  MustReject<'typo' extends Task['status'] ? true : false>
]
