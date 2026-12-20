import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'

// Exercise the production scheduler with test accounts and an in-memory database.
export function fixture(execute, options = {}) {
  const host = new RuntimeHost({ resolveAgent: () => ({ manageAccount() {}, execute }), ...options })
  const project = registerProject(host.db, process.cwd())
  const submit = plan => host.submit(project, { kind:'run', plan, text:'test', requestId:randomUUID() }).id
  const read = (runId, action, after = 0) => host.command(project, { action, runId, after })
  return { host, submit, read }
}

export async function simulate(plan, execute, onEvent) {
  const { host, submit, read } = fixture(execute)
  try {
    const runId = submit(plan)
    let cursor = 0
    for (let i=0; i<500; i++) {
      await delay(5)
      const run = read(runId, 'inspect')
      for (const event of read(runId, 'events', cursor)) {
        cursor = event.sequence
        onEvent?.(event)
      }
      if (run.state !== 'running') {
        const reports = host.db.all('SELECT d.task_id taskId, r.dispatch_id dispatchId, r.output FROM reports r JOIN dispatches d USING(dispatch_id) WHERE d.run_id=?',runId)
        return { ...run, results:run.tasks, reports }
      }
    }
    throw new Error('Host 未完成测试任务')
  } finally {
    host.close()
  }
}
