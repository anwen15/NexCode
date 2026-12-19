export const DEFAULT_AGENT = 'codex'
const namePattern = /^[a-z][a-z0-9_-]{0,47}$/

export function accountKey({ agent, account }) {
  return `${agent}:${account}`
}

export function checkName(name) {
  if (typeof name !== 'string' || !namePattern.test(name)) {
    throw new Error('任务、Agent 和账号名须以小写字母开头，仅含小写字母、数字、_ 或 -，最长 48 位')
  }
}

// Validate the entire graph before any account is used.
export function parsePlan(plan) {
  if (!Array.isArray(plan?.tasks) || !plan.tasks.length) {
    throw new Error('需要非空的 tasks 数组')
  }
  if (Object.keys(plan).some(key => key !== 'tasks')) throw new Error('计划含未支持的字段')
  for (const item of plan.tasks) {
    if (!item || Object.keys(item).some(key => !['id','agent','account','prompt','dependsOn','requires'].includes(key))) {
      throw new Error('任务含未支持的字段')
    }
  }
  const tasks = new Map()
  for (const { id, agent = DEFAULT_AGENT, account, prompt, dependsOn = [], requires = [] } of plan.tasks) {
    checkName(id)
    checkName(agent)
    checkName(account)
    if (tasks.has(id)) throw new Error(`重复任务 ${id}`)
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error(`${id} 缺少 prompt`)
    if (!Array.isArray(dependsOn) || new Set(dependsOn).size !== dependsOn.length) {
      throw new Error(`${id} 的 dependsOn 应为无重复项的数组`)
    }
    if (!Array.isArray(requires) || new Set(requires).size !== requires.length) throw new Error('任务能力须为无重复项的数组')
    requires.forEach(checkName)
    tasks.set(id, { id, agent, account, prompt, dependsOn: [...dependsOn],
      ...(requires.length ? {requires:[...requires].sort()} : {}) })
  }

  const visiting = new Set()
  const done = new Set()
  function visit(id) {
    if (done.has(id)) return
    if (!tasks.has(id)) throw new Error(`未知依赖 ${id}`)
    if (visiting.has(id)) throw new Error(`循环依赖 ${id}`)
    visiting.add(id)
    for (const dep of tasks.get(id).dependsOn) visit(dep)
    visiting.delete(id)
    done.add(id)
  }
  for (const id of tasks.keys()) visit(id)
  return [...tasks.values()]
}

export async function runPlan(tasks, execute, onResult) {
  const pending = new Set(tasks)
  const running = new Map()
  const results = new Map()
  let failure

  function settle(result, code) {
    results.set(result.id, result)
    try {
      onResult?.(result, code)
    } catch (error) {
      failure ??= { error }
    }
  }

  async function runTask(task, inputs) {
    const { id, agent, account } = task
    let output
    try {
      output = await execute(task, inputs)
    } catch (error) {
      const message = typeof error?.message === 'string' ? error.message : '执行器调用失败'
      return settle({ id, agent, account, status: 'failed', error: message }, 'EXECUTION_FAILED')
    }
    if (typeof output !== 'string' || !output.trim()) {
      return settle({ id, agent, account, status: 'failed', error: '执行器未返回内容' }, 'EMPTY_REPORT')
    }
    settle({ id, agent, account, status: 'completed', output })
  }

  function startReadyTasks() {
    for (const task of pending) {
      if (failure || running.size >= 4) break
      const key = accountKey(task)
      if (running.has(key)) continue
      const deps = task.dependsOn.map(id => results.get(id))
      if (deps.some(dep => !dep)) continue
      pending.delete(task)
      const blockedBy = deps.filter(dep => dep.status !== 'completed').map(dep => dep.id)
      if (blockedBy.length) {
        const { id, agent, account } = task
        settle({ id, agent, account, status: 'blocked', blockedBy })
        continue
      }
      const inputs = Object.fromEntries(deps.map(dep => [dep.id, dep.output]))
      running.set(key, runTask(task, inputs).finally(() => running.delete(key)))
    }
  }

  // A recording failure stops new work, but in-flight adapters must finish.
  try {
    while (!failure && (pending.size || running.size)) {
      startReadyTasks()
      if (running.size) await Promise.race(running.values())
    }
  } finally {
    await Promise.allSettled(running.values())
  }
  if (failure) throw failure.error
  return tasks.map(task => results.get(task.id))
}
