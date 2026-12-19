import { randomUUID } from 'node:crypto'
import { checkCapabilities, getAgent } from './agents.js'
import { accountKey, parsePlan, runPlan } from './workflow.js'

function runtimeError(code, message, details) {
  return Object.assign(new Error(message), { code }, details)
}

async function preflight(plan, resolveAgent) {
  let tasks
  try {
    tasks = parsePlan(plan)
  } catch (error) {
    throw runtimeError('PLAN_INVALID', error.message)
  }

  const adapters = new Map()
  const accounts = new Map()
  for (const task of tasks) {
    const { agent } = task
    if (!adapters.has(agent)) {
      let adapter
      try {
        adapter = resolveAgent(agent)
      } catch (error) {
        throw runtimeError('AGENT_UNAVAILABLE', error?.message || `未接入 Agent "${agent}"`, { agent })
      }
      if (typeof adapter?.manageAccount !== 'function' || typeof adapter.execute !== 'function') {
        throw runtimeError('AGENT_UNAVAILABLE', `未接入 Agent "${agent}"`, { agent })
      }
      adapters.set(agent, adapter)
    }
    checkCapabilities(task, adapters.get(agent))
    accounts.set(accountKey(task), task)
  }
  for (const [key, { agent, account }] of accounts) {
    try {
      await adapters.get(agent).manageAccount('status', account)
    } catch (error) {
      const message = error?.message || '账号状态检查失败'
      throw runtimeError('ACCOUNT_CHECK_FAILED', `[${key}] ${message}`, { accountKey: key })
    }
  }
  return { tasks, adapters }
}

export async function executeShared(plan, { demo = false, requestId = randomUUID(), title = '本地计划', onEvent, onAccepted } = {}) {
  const { client } = await import('./ipc.js')
  const request = client({ live: !demo })
  const { runId } = await request({ action:'submit', kind:'run', plan, requestId, text:title })
  onAccepted?.(runId)
  let diagnostics, after = 0
  for (;;) {
    const run = await request({ action:'inspect', runId })
    const events = await request({ action:'events', runId, after })
    for (const event of events) {
      after = event.sequence
      try { onEvent?.(event) } catch {
        diagnostics = [{ code:'OBSERVER_FAILED', sequence:after, message:'事件观察者异常，已停止通知' }]
        onEvent = undefined
      }
    }
    if (['running','pausing','cancelling'].includes(run.state) && !run.tasks.some(t => t.status === 'uncertain')) {
      await new Promise(resolve => setTimeout(resolve,150))
      continue
    }
    const results = run.tasks.map(({ id, agent, account, status, output, error, blockedBy }) =>
      ({ id, agent, account, status, output, error, blockedBy }))
    const reports = run.tasks.filter(t => t.status === 'completed')
      .map(t => ({ dispatchId:t.dispatchId, taskId:t.id, output:t.output }))
    return { runId, state:run.state, results, dispatches:run.dispatches, reports, ...(diagnostics ? { diagnostics } : {}) }
  }
}

// Explicitly injected adapters preserve the phase-one in-memory test API.
export async function executePlan(plan, { resolveAgent, onEvent } = {}) {
  if (!resolveAgent || resolveAgent === getAgent) return executeShared(plan, { onEvent })
  const { tasks, adapters } = await preflight(plan, resolveAgent)
  const runId = randomUUID()
  const dispatches = new Map()
  const reports = []
  const counts = { completed: 0, failed: 0, blocked: 0 }
  let sequence = 0
  let diagnostics

  function emit(type, fields) {
    if (!onEvent) return
    const event = { runId, sequence: ++sequence, type, ...fields }
    try {
      onEvent(event)
    } catch {
      onEvent = undefined
      diagnostics = [{ code: 'OBSERVER_FAILED', sequence, message: '事件观察者异常，已停止通知' }]
    }
  }

  function dispatch(task, inputs) {
    const { id: taskId, agent, account } = task
    const inputDispatchIds = Object.fromEntries(task.dependsOn.map(id => [id, dispatches.get(id).dispatchId]))
    const dispatchId = randomUUID()
    dispatches.set(taskId, { dispatchId, taskId, agent, account, inputDispatchIds, status: 'running' })
    emit('dispatch.created', { taskId, dispatchId, agent, account })
    return adapters.get(agent).execute({ ...task, dependsOn: [...task.dependsOn] }, inputs)
  }

  function recordResult({ id: taskId, status, blockedBy, output }, code) {
    counts[status]++
    if (status === 'blocked') {
      emit('task.blocked', { taskId, blockedBy: [...blockedBy] })
      return
    }
    const dispatch = dispatches.get(taskId)
    dispatch.status = status
    const { dispatchId } = dispatch
    if (status === 'completed') {
      reports.push({ dispatchId, taskId, output })
      emit('task.completed', { taskId, dispatchId })
    } else {
      emit('task.failed', { taskId, dispatchId, code })
    }
  }

  emit('run.started', { taskCount: tasks.length })
  let results
  try {
    results = await runPlan(tasks, dispatch, recordResult)
  } catch {
    throw runtimeError('RUNTIME_FAILURE', '运行记录或调度异常', { runId })
  }
  emit('run.finished', counts)
  const run = { runId, results, dispatches: [...dispatches.values()], reports }
  if (diagnostics) run.diagnostics = diagnostics
  return run
}
