import type { Account, Command, DesktopCommand, Packet, PlanTask, Session, State, Task, Usage } from '../shared/contracts'
export type * from '../shared/contracts'
export type Send = (msg: Command) => void
export type Appearance = {
  mode: 'light' | 'dark' | 'system'
  palette: 'paper' | 'graphite' | 'slate'
  accent: 'auto' | 'teal' | 'blue' | 'violet' | 'amber' | 'rose'
}
declare global {
  interface Window {
    nex: {
      onAppearance: (handle: (value: Appearance, error: string) => void) => () => void
      setAppearance: (value: Appearance) => Promise<string>
      choose: {
        (kind: 'authFiles' | 'cockpitLocal' | 'cockpitExport'): Promise<import('../shared/contracts').ImportFile[] | undefined>
        (kind: 'project' | 'plan' | 'repository'): Promise<string | undefined>
      }
      command: (msg: DesktopCommand) => void
      subscribe: (handle: (packet: Packet) => void) => () => void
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
export const name = (t: PlanTask & Pick<Task, "evidence">) =>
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
export const runCommand = (s: Session) => {
  if (s.planVersion == null || s.controlSequence == null) throw new Error('缺少协作控制版本')
  return {
    runId: s.id,
    expectedState: s.status,
    planVersion: s.planVersion,
    expectedControlSequence: s.controlSequence
  }
}
export const accountKey = (a: Account) => JSON.stringify([a.account, a.accountId, a.bindingVersion])

// Selection depends on the login and binding. Quota is checked separately at send time.
export function accountIssue(state: State, a: Account): {
  reason: string
  action?: 'login' | 'enable' | 'status'
} | undefined {
  if (a.occupancy === 'uncertain')
    return { reason: a.interruptedOperation ? '上次账号操作中断，请确认原进程已停止。' : '上次任务中断，请在原会话中确认任务已停止。' }
  if (a.occupancy === 'account') return { reason: '正在更改账号设置，请稍后再试。' }
  if (a.health === 'changed') return { reason: '登录身份已变化，原授权已失效。', action: 'login' }
  if (a.health === 'signed-out') return { reason: '授权已失效', action: 'login' }
  if (a.state !== 'enabled') return { reason: '账号已停用。', action: 'enable' }
  if (a.canRecheck) return { reason: '上次登录检查未完成。', action: 'status' }
  if (a.health !== 'signed-in') return { reason: '授权已失效', action: 'status' }
  if (!state.accounts.includes(a.account)) return { reason: '当前无法使用此账号，请选择其他账号。' }
}

export const selectableAccounts = (state: State) =>
  state.managedAccounts?.filter(a => !accountIssue(state, a)) ?? []

export const availableAccounts = (state: State) =>
  selectableAccounts(state).filter(a => !a.quota?.blocked)

export const duration = (m: number) =>
  m % 1440 === 0 ? m / 1440 + ' 天' : m % 60 === 0 ? m / 60 + ' 小时' : m + ' 分钟'

export const quotaLabel = (minutes: number) => minutes === 10080 ? '周额度' : duration(minutes)
export const remainingText = (used: number) =>
  used > 99.9 && used < 100 ? '<0.1%' : +(100 - used).toFixed(1) + '%'

export function currentWindows(a: Account) {
  const q = a.quota
  return !q || q.unavailable ? [] :
    q.buckets.find(b => b.limitId === 'codex')?.windows.filter(w => w.resetsAt * 1000 > Date.now()) ?? []
}

export function quotaNotice(a: Account) {
  const q = a.quota
  if (!q?.blocked) return ''
  const exhausted = currentWindows(a).filter(w => w.usedPercent === 100)
  if (exhausted.length) return exhausted.map(w => {
    const reset = new Date(w.resetsAt * 1000).toLocaleString('zh-CN', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
    })
    const label = quotaLabel(w.windowDurationMins)
    return label + (label.endsWith('额度') ? '' : '额度') + '已用尽，' + reset + ' 重置'
  }).join(' · ')
  if (q.unavailable || q.expired) return '请刷新额度后再发送'
  const reason = q.buckets.find(b => b.limitId === 'codex')?.reason
  if (reason === 'spend_control') return '已达到支出上限'
  if (reason?.startsWith('workspace_')) return '工作区额度已用尽'
  if (reason === 'rate_limit_reached') return '已达到用量上限，请切换账号或刷新额度'
  return '当前账号暂时无法发送，请切换账号或刷新额度'
}
