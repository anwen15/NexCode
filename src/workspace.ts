import { failure } from './domain.js'
import type { Plan, SubmitRequest } from './domain.js'
import type { Session } from '../shared/contracts.js'
import type { HostOptions } from './host.js'
import { randomUUID } from 'node:crypto'
import { parsePlan } from './workflow.js'
import { registerProject } from './projects.js'
import { RuntimeHost } from './host.js'

export function submission(plan: Plan, message: SubmitRequest, accounts?: string[]) {
  if (message.kind === 'run' && message.dynamic === true) return message
  const tasks = parsePlan(plan)
  const text = message.text?.trim()
  if (message.kind === 'run') {
    return { ...message, plan: { tasks: tasks.map(t => ({ ...t, prompt: `${t.prompt}\n\n本次协作目标：${text}` })) } }
  }
  if (!message.id && !(accounts ?? tasks.map(t=>t.account)).includes(message.account??'')) throw new Error('请重新选择可用账号')
  return message
}

// In-process embedding for offline adapters and tests. Desktop windows connect to the shared host.
export function createWorkspace(plan: Plan, options: HostOptions & {host?:RuntimeHost} = {}) {
  if (options.live && !options.host && !options.resolveAgent) throw new Error('真实执行需要连接共享主机')
  const host = options.host ?? new RuntimeHost(options)
  const project = registerProject(host.db, process.cwd())
  const instance = randomUUID()
  let revision = 0, busy:string|null = null, rejected:Session|null = null
  function snapshot(id?:string) {
    const result = host.state(project, id, plan)
    if (rejected && rejected.id === id) result.session = rejected
    if (result.session?.status === 'partial') result.session.status = 'failed'
    return { ...result, busy, revision, instance }
  }
  function submit(message:SubmitRequest & {revision:number;instance:string}) {
    if (busy || message.instance !== instance || message.revision !== revision) {
      throw new Error('工作区状态已变化或正在执行，请刷新后确认。')
    }
    const request = submission(plan, message)
    let result: ReturnType<RuntimeHost['submit']>
    try {
      result = host.submit(project, { ...request, requestId: randomUUID() })
    } catch (err) {
      if (request.kind !== 'run') throw err
      revision++
      rejected = { id: randomUUID(), kind:'run', title:message.text, status: 'failed', messages: [{ role:'error', text:failure(err).message }],
        tasks: plan.tasks.map(t => ({ ...t, account:t.account??'自动分配', status: 'skipped' })) }
      return { id: rejected.id, done: Promise.resolve() }
    }
    if (!(result instanceof Promise)) return begin(result)
    busy='checking'
    return result.then(begin,error=>{busy=null;throw error})
  }
  function begin(result:{id:string}) {
    busy = result.id
    revision++
    async function wait() {
      while (host.state(project, result.id, plan).busy) await new Promise(resolve => setTimeout(resolve, 5))
      busy = null
      revision++
    }
    return { id: result.id, done: wait() }
  }
  return { host, snapshot, submit }
}
