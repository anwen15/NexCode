import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAgent } from '../src/agents.js'
import { manageAccount, runCodex } from '../src/codex.js'
import { parsePlan } from '../src/workflow.js'

test('旧计划和账号命令默认使用 Codex，显式选择时使用同一适配器', () => {
  const [task] = parsePlan({ tasks: [{ id: 'review', account: 'alpha', prompt: 'review' }] })
  assert.equal(task.agent, 'codex')
  assert.equal(getAgent(), getAgent(task.agent))
  assert.equal(getAgent().manageAccount, manageAccount)
  assert.equal(getAgent().execute, runCodex)
  assert.throws(() => parsePlan({ tasks: [{ ...task, agent: '' }] }), /Agent/)
})

test('未接入的 Agent 在账号操作和整份计划预检时均被拒绝', t => {
  const dir = mkdtempSync(join(tmpdir(), 'coopagent-test-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, 'plan.json')
  writeFileSync(file, JSON.stringify({ tasks: [
    { id: 'first', account: 'alpha', prompt: 'review' },
    { id: 'second', account: 'alpha', prompt: 'check', agent: 'claude' }
  ] }))
  for (const args of [['status', 'alpha', '--agent', 'claude'], ['run', file]]) {
    const result = spawnSync(process.execPath, ['src/cli.js', ...args], {
      encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir }
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /未接入 Agent "claude"/)
    assert.equal(result.stdout, '')
  }
})
