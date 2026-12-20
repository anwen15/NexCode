export type Message = { role: string; text: string; delivery?: string }
export type Usage = {
  used?: number
  capacity?: number
  threshold?: number
  state?: string
  version?: number
  generation?: number
  restoredVersion?: number
  recovery?: string
  compacted?: boolean
}
export type Task = {
  id: string
  title?: string
  agent: string
  account: string
  prompt: string
  dependsOn: string[]
  status: string
  coordinator?: boolean
  round?: number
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
    successor?: string
    state: string
    cause: string
    epoch: number
    progressVersion?: number
  }
  allocation?: string
  budget?: Record<string, number>
  estimate?: Record<string, number>
  costs?: {
    minutes: number
    slot: string
    actual?: number
    predicted?: number
    source: string
    count: number
    low?: number
    high?: number
    floor: number
    learnable: number
    started?: number
    delta?: number
    ended?: number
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
  commit: string
  base: string
  state: string
  patch?: string
}
export type Session = Entry & {
  account?: string
  messages: Message[]
  eventSequence?: number
  turnStatus?: string
  runId?: string
  goal?: string
  finalId?: string
  autonomous?: boolean
  tasks?: Task[]
  inbox?: Item[]
  planVersion: number
  controlSequence: number
  waitingForQuota?: boolean
  candidate?: Rule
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
    version: string
    targets: Target[]
    reviews: { task: string; pass?: boolean }[]
    items: { repo: string; task: string; file: string; path: string; patch: string; state: string }[]
  }
}
export type Account = {
  account: string
  accountId: string
  bindingVersion: number
  state: string
  health: string
  occupancy: string
  identityVerified: boolean
  sharedWith: string[]
  interruptedOperation?: string
  poolWeight: number
  quota?: {
    checkedAt: number
    observedAt?: number
    partial: boolean
    status: string
    unavailable: boolean
    expired: boolean
    blocked: boolean
    inventory?: {
      models: string[] | null
      servers: { name: string; connected: boolean; tools: number }[] | null
    }
    buckets: {
      limitId: string
      reason?: string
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
  busy?: string
  policyVersion: number
  revision: number
  accounts: string[]
  managedAccounts?: Account[]
  poolVersion?: string
  workerInput: boolean
  plan: Task[]
  projectRules: Rule[]
  repositories: { id: string; path: string }[]
  sessions: Entry[]
  session?: Session
}
export type Packet = {
  initialView?: 'accounts' | 'plan'
  state?: State
  error?: string
  fatal?: string
  invalidated?: boolean
  waitingForHost?: string
  accepted?: string
  requestId?: string
  accountResult?: string
  accountFailed?: boolean
}
export type Command = { action: string; [field: string]: unknown }
export type Send = (msg: Command) => void
declare global {
  interface Window {
    nex: {
      command: Send
      subscribe: (handle: (packet: Packet) => void) => () => void
      choose: (kind: 'project' | 'mode' | 'accounts' | 'plan' | 'repository') => Promise<string | undefined>
    }
  }
}
const labels: Record<string, string> = {
  running: '执行中',
  pending: '待派发',
  ready: '待领取',
  completed: '已交付',
  failed: '失败',
  skipped: '未启动',
  blocked: '已阻断',
  cancelled: '已取消',
  paused: '已暂停',
  uncertain: '待核对',
  waiting: '等待答复',
  approval: '等待审批',
  review: '待核对',
  merged: '已合入',
  cleaned: '已清理',
  active: '执行中',
  stopped: '已结束',
  approved: '已批准',
  answered: '已答复',
  rejected: '已拒绝',
  coordinator: '等待总 Agent',
  steered: '已接收',
  steering: '发送中',
  steer_rejected: '未接收',
  steer_unknown: '投递未确认，请勿重发',
  confirmed: '已接替',
  unassigned: '未派发',
  bound: '已绑定',
  starting: '启动中',
  draining: '收尾中',
  restoring: '等待认领确认',
  merging: '合入结果待核实',
  cleaning: '清理待核实',
  writing: '开发中',
  frozen: '交接中',
  retained: '已保留',
  allocating: '分配中',
  unknown: '结果未知',
  reported: '报告已交付',
  claimed: '已领取',
  'execution-ended': '执行结束',
  'handoff-stopped': '已停止并交出执行权',
  'not-started': '未能启动',
  'cancelled-before-start': '启动前取消',
  'operator-confirmed': '已人工确认停止',
  'exit-unconfirmed': '退出未确认',
  'start-unconfirmed': '启动未确认',
  'host-restart': '主机重启后待核对',
  partial: '部分完成'
}
const names: Record<string, string> = { architecture: '架构审查', testing: '测试审查', lead: '结果汇总' }
export const status = (s: string) => labels[s] || s
export const taskStatus = (task: Task) =>
  task.handoff?.state === 'waiting'
    ? '等待替补'
    : task.handoff?.state === 'restoring'
      ? '认领中'
      : status(task.status)
export function handoffLabel(move: NonNullable<Task['handoff']>) {
  const reason = move.cause === 'proactive' ? '主动交接' : '额度耗尽'
  const state =
    move.state === 'waiting'
      ? '等待可用替补'
      : move.state === 'draining'
        ? '正在停止原执行'
        : status(move.state)
  return reason + ' · ' + move.original + (move.successor ? ' → ' + move.successor : '') + ' · ' + state
}
export const name = (t: Task) =>
  t.title ||
  (t.coordinator
    ? !t.round
      ? '总 Agent · 规划'
      : t.evidence
        ? '总 Agent · 最终交付'
        : '总 Agent · 第 ' + t.round + ' 批验收'
    : names[t.id] || t.id)
export const workersOf = (s: Session) => s.tasks?.filter((t) => !t.coordinator) || []
export const tone = (index: number) => 'tone' + (index % 3)
export const context = (c?: Usage) =>
  !c
    ? '尚无用量数据'
    : [
        c.capacity && c.used != null
          ? c.used.toLocaleString() + ' / ' + c.capacity.toLocaleString() + ' tokens'
          : '用量或窗口未知',
        c.threshold && '重写阈值 ' + c.threshold,
        c.state === 'saved' && '快照 v' + c.version + ' 已校验',
        c.state === 'requested' && '已请求重写',
        c.state === 'missed' && '本轮未收到有效快照',
        c.state === 'insufficient' && '重写余量不足',
        c.recovery === 'unconfirmed' && '恢复未确认',
        c.recovery === 'confirmed' && '从快照 v' + c.restoredVersion + ' 恢复',
        c.compacted && '已检测到底层压缩'
      ]
        .filter(Boolean)
        .join(' · ')
export const runCommand = (s: Session) => ({
  runId: s.id,
  expectedState: s.status,
  planVersion: s.planVersion,
  expectedControlSequence: s.controlSequence
})
export const accountKey = (a: Account) => JSON.stringify([a.account, a.accountId, a.bindingVersion])
export const duration = (m: number) =>
  m % 1440 === 0 ? m / 1440 + ' 天' : m % 60 === 0 ? m / 60 + ' 小时' : m + ' 分钟'
