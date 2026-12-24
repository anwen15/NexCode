export type Message = { role: string; text: string; delivery?: string; account?: string }
export type Usage = {
  used?: number | null
  capacity?: number | null
  threshold?: number | null
  state?: string
  version?: number | null
  generation?: number
  restoredVersion?: number
  recovery?: string
  compacted?: boolean
}
export type TaskStatus = 'pending' | 'ready' | 'running' | 'waiting' | 'approval' | 'blocked' | 'failed' | 'completed' | 'cancelled' | 'uncertain' | 'skipped'
export type PlanTask = {
  id: string
  title?: string
  agent: string
  account: string
  prompt: string
  dependsOn: string[]
  requires?: string[]
  coordinator?: boolean
  round?: number
}
export type Task = PlanTask & {
  phase?: string
  version?: number
  status: TaskStatus
  output?: string
  error?: string
  diagnostic?: string
  canSteer?: boolean
  sessionId?: string
  dispatchId?: string
  context?: Usage
  messages?: Message[]
  acceptance?: string
  deliverable?: string
  inputs?: { id: string; dispatchId: string; reportVersion: number }[]
  reportVersion?: number
  automatic?: boolean
  blockedBy?: string[]
  review?: string
  replyTo?: string
  evidence?: string[]
  handoff?: {
    original: string
    successor?: string | null
    state: string
    cause: string
    epoch: number
    progressVersion?: number | null
  }
  handoffHistory?: NonNullable<Task['handoff']>[]
  allocation?: string
  budget?: Record<string, number>
  estimate?: Record<string, number>
  costs?: {
    minutes: number
    slot: string
    actual?: number | null
    predicted?: number | null
    source: string
    count: number
    low?: number | null
    high?: number | null
    floor: number
    learnable: number
    started?: number | null
    delta?: number | null
    ended?: number | null
    resets: number
    pending: number
    future: number
    buffer: number
  }[]
}
export type Entry = { id: string; title: string; status: string; kind: 'run' | 'chat' }
export type Item = {
  id: string
  taskId: string
  revision: number
  body: string
  kind: string
  state: string
  by?: string
  answer?: string
  progress?: string
  reason?: string
  canReturn?: boolean
  targets?: string[]
}
export type Rule = { topic: string; body: string | null; version: number; policyVersion: number }
export type Target = {
  repo: string
  branch: string
  root: string
  commit?: string
  base: string
  state: string
  patch?: string
}
export type Delegation = {
  id: string; revision: number; service: string; taskId: string; state: string
  reserved: number; charged: number | null; deadline: number; canQuery: boolean; canCancel: boolean
  expiresAt: number; canAccept: boolean; canReview: boolean; canDiscard: boolean
  canRebind: boolean; canReconcile: boolean; authorizationRequired: boolean; epoch: number
  pending?: 'input' | 'auth' | 'review'; report?: string
}
export type RecoveryTarget = {
  holder: string; version: string; kind: 'dispatch' | 'turn'; taskId: string | null
  agent: string; account: string; lastEventAt: number | null; startedAt: number | null
  unresolved: string[]
}
export type Session = Entry & {
  allowAccountSwitch?: boolean
  sharedHistory?: boolean
  historyGrants?: { accountId:string; bindingVersion:number }[]
  bindingExpired?: boolean
  requestedModel?: string
  recovery?: RecoveryTarget[]
  delegations?: Delegation[]
  account?: string
  messages: Message[]
  eventSequence?: number
  turnStatus?: string
  runState?: string
  sequence?: number
  runId?: string
  goal?: string
  finalId?: string
  autonomous?: boolean
  tasks?: Task[]
  inbox?: Item[]
  sessionId?: string
  planVersion?: number
  controlSequence?: number
  waitingForQuota?: boolean
  candidate?: Pick<Rule, "topic" | "body">
  context?: Usage
  cluster?: {
    roles: {
      roleId: string
      taskId: string
      kind: string
      state: string
      history: {
        agentId: string
        dispatchId: string
        state: string
        account: string
        phase: string
        sessionId?: string
        generation?: number
        authorityRole?: string
        epoch?: number
        reportVersion?: number
        endedAt?: string
        stopReason?: string
      }[]
    }[]
  }
  changes?: {
    ready: boolean
    demo: boolean
    problem?: string
    version?: string
    targets: Target[]
    reviews: { task: string; pass?: boolean }[]
    items: { repo: string; task: string; file: string; path: string; patch?: string; state: string }[]
  }
}
export type Account = {
  agent: string
  account: string
  accountId: string
  bindingVersion: number
  state: string
  health: string
  occupancy: string
  identityVerified: boolean
  canRecheck?: boolean
  sharedWith: string[]
  interruptedOperation?: string | null
  poolWeight: number
  quota?: null | {
    checkedAt: number
    observedAt?: number | null
    partial: boolean
    status: string
    unavailable: boolean
    expired: boolean
    blocked: boolean
    inventory?: null | {
      model?: string | null
      models: string[] | null
      servers: { name: string; connected: boolean; tools: number }[] | null
    }
    buckets: {
      limitId: string
      reason?: string | null
      windows: {
        type: string
        windowDurationMins: number
        usedPercent: number
        resetsAt: number
        balance?: { available: number; reserved: number; pending: number }
      }[]
    }[]
  }
}
export type State = {
  project: string
  projectId: string
  live: boolean
  archived: boolean
  instance: string
  nextQuotaReset?: number
  busy?: string | null
  policyVersion: number
  revision: number
  accounts: string[]
  managedAccounts?: Account[]
  acp?: {
    agent: 'claude-acp'
    name: string
    reason?: string
    bindings: { account: string; accountId: string; bindingVersion: number }[]
  }
  poolVersion?: string
  workerInput: boolean
  plan: PlanTask[]
  projectRules: Rule[]
  repositories: { id: string; path: string }[]
  sessions: Entry[]
  session?: Session | null
}
export type Packet = {
  localLogin?: 'file' | 'system' | 'none' | 'unavailable'
  importProgress?: string
  imported?: ImportResult[]
  initialView?: 'accounts' | 'plan'
  state?: State
  error?: string
  fatal?: string
  invalidated?: boolean
  waitingForHost?: string
  accepted?: string
  requestId?: string
  quotaResult?: { requestId: string; error?: string }
  accountResult?: string
  accountFailed?: boolean
}

export type ImportResult = { account: string; status: 'ok' | 'failed' | 'skipped'; message: string }
export type ImportFile = { id: string; name: string }
export type AccountImport =
  | { source: 'local'; accounts: [string] }
  | { source: 'files' | 'cockpit'; accounts: string[]; ids: string[] }
  | { source: 'browser'; accounts: string[] }

export type AccountOperation = 'login' | 'logout' | 'enable' | 'disable' | 'remove' | 'status' | 'refresh' | 'pool' | 'resolve'
export type Choice = 'takeover' | 'answer' | 'return' | 'approve' | 'reject'
export type Binding = { taskId?: string; budget?: Record<string, number> } & (
  | { automatic: true; poolVersion: string; account?: never }
  | { automatic?: false; agent?: 'codex' | 'claude-acp'; account: string; accountId: string; bindingVersion: number }
)
type RunControl = { runId: string; expectedState: string; planVersion: number; expectedControlSequence: number }
type ProjectEdit = { projectId: string; expectedPolicyVersion: number }
type Submit = { action: 'submit'; text: string; policyVersion: number; revision: number } & (
  | { kind: 'steer'; id: string; taskId: string; sessionId: string; dispatchId: string; generation: number }
  | { kind: 'chat'; account: string; model?: string; id?: string; bindings?: Binding[]; eventSequence: number; shareHistory?: boolean }
  | { kind: 'run'; dynamic: boolean; review: boolean; bindings?: Binding[]; development?: string; handoff?: { poolVersion?: string }; id?: never }
)
export type Command =
  | Submit
  | { action: 'execution.resolve'; entryId: string; holder: string; version: string; evidence: string }
  | { action: 'delegation.control'; runId: string; id: string; revision: number; epoch: number
      operation: 'query' | 'cancel' | 'input' | 'accept' | 'review' | 'discard' | 'rebind' | 'reconcile' }
  | { action: 'select'; id: string }
  | { action: 'archive' | 'restore'; expectedPolicyVersion: number }
  | { action: 'account'; operation: AccountOperation; account: string; accountId?: string; bindingVersion: number;
      holder?: string; evidence?: string; poolVersion?: string; weight?: number }
  | { action: 'cancelLogin' }
  | { action: 'account.detect' }
  | ({ action: 'account.import' } & AccountImport)
  | ({ action: 'memory.set'; topic: string; body: string | null; confirmed: true; expectedVersion: number; instance: string } & ProjectEdit)
  | ({ action: 'repository.add'; repo: string; path: string } & ProjectEdit)
  | ({ action: 'inbox.respond'; itemId: string; revision: number; choice: Choice; text: string | null } & RunControl)
  | { action: 'changes.merge' | 'changes.cleanup'; runId: string; repo: string; version: string; instance: string }
  | { action: 'quota.confirm'; runId: string; dispatchId: string; slot: string; delta: number }
  | ({ action: 'cancel' | 'resume' } & RunControl)

export type DesktopCommand = Command & { instance: string; requestId: string }
