import type { TaskSpec } from './domain.js'

export const DEFAULT_AGENT = 'codex'
export const defaultAccountKey=(account:string)=>accountKey({agent:DEFAULT_AGENT,account})
const namePattern = /^[a-z][a-z0-9_-]{0,47}$/

export function accountKey({ agent, account }: Pick<TaskSpec, "agent" | "account">) {
  return `${agent}:${account}`
}

export function checkName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !namePattern.test(name)) {
    throw new Error('任务、Agent 和账号名须以小写字母开头，仅含小写字母、数字、_ 或 -，最长 48 位')
  }
}

// Validate the entire graph before any account is used.
export function parsePlan(plan: unknown): TaskSpec[] {
  if (!plan || typeof plan!=='object' || !('tasks' in plan) || !Array.isArray(plan.tasks) || !plan.tasks.length) {
    throw new Error('需要非空的 tasks 数组')
  }
  if (Object.keys(plan).some(key => key !== 'tasks')) throw new Error('计划含未支持的字段')
  for (const item of plan.tasks) {
    if (!item || Object.keys(item).some(key => !['id','agent','account','prompt','dependsOn','requires'].includes(key))) {
      throw new Error('任务含未支持的字段')
    }
  }
  const tasks = new Map<string, TaskSpec>()
  for (const { id, agent = DEFAULT_AGENT, account, prompt, dependsOn = [], requires = [] } of plan.tasks) {
    checkName(id)
    checkName(agent)
    checkName(account)
    if (tasks.has(id)) throw new Error(`重复任务 ${id}`)
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error(`${id} 缺少 prompt`)
    if (!Array.isArray(dependsOn) || new Set(dependsOn).size !== dependsOn.length) {
      throw new Error(`${id} 的 dependsOn 应为无重复项的数组`)
    }
    dependsOn.forEach(checkName)
    if (!Array.isArray(requires) || new Set(requires).size !== requires.length) throw new Error('任务能力须为无重复项的数组')
    requires.forEach(checkName)
    tasks.set(id, { id, agent, account, prompt, dependsOn: [...dependsOn],
      ...(requires.length ? {requires:[...requires].sort()} : {}) })
  }

  const visiting = new Set()
  const done = new Set()
  function visit(id: string) {
    if (done.has(id)) return
    const task = tasks.get(id)
    if (!task) throw new Error(`未知依赖 ${id}`)
    if (visiting.has(id)) throw new Error(`循环依赖 ${id}`)
    visiting.add(id)
    for (const dep of task.dependsOn) visit(dep)
    visiting.delete(id)
    done.add(id)
  }
  for (const id of tasks.keys()) visit(id)
  return [...tasks.values()]
}
