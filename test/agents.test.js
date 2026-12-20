import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAgent } from '../dist/backend/src/agents.js'
import { manageAccount, runCodex } from '../dist/backend/src/codex.js'
import { parsePlan } from '../dist/backend/src/workflow.js'

test('NexCode 按别名沿用旧账号目录，新目录优先', t => {
  const home = mkdtempSync(join(tmpdir(), 'nexcode-test-'))
  t.after(() => rmSync(home, { recursive: true }))
  const legacy = join(home, '.coopagent', 'accounts')
  const current = join(home, '.nexcode', 'accounts')
  mkdirSync(join(legacy, 'codex-alpha'), { recursive: true })
  mkdirSync(join(legacy, 'codex-beta'), { recursive: true })
  mkdirSync(join(current, 'codex-beta'), { recursive: true })
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { accountEnv } from './dist/backend/src/codex.js'
    console.log(JSON.stringify(['alpha', 'beta', 'gamma'].map(id => accountEnv(id).CODEX_HOME)))
  `], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } })
  assert.equal(probe.status, 0, probe.stderr)
  assert.deepEqual(JSON.parse(probe.stdout), [
    join(legacy, 'codex-alpha'), join(current, 'codex-beta'), join(current, 'codex-gamma')
  ])
})

test('旧计划和账号命令默认使用 Codex，显式选择时使用同一适配器', () => {
  const [task] = parsePlan({ tasks: [{ id: 'review', account: 'alpha', prompt: 'review' }] })
  assert.equal(task.agent, 'codex')
  assert.equal(getAgent(), getAgent(task.agent))
  assert.equal(getAgent().manageAccount, manageAccount)
  assert.equal(getAgent().execute, runCodex)
  assert.throws(() => parsePlan({ tasks: [{ ...task, agent: '' }] }), /Agent/)
})

test('未接入的 Agent 在账号操作和整份计划预检时均被拒绝', t => {
  const dir = mkdtempSync(join(tmpdir(), 'nexcode-test-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, 'plan.json')
  writeFileSync(file, JSON.stringify({ tasks: [
    { id: 'first', account: 'alpha', prompt: 'review' },
    { id: 'second', account: 'alpha', prompt: 'check', agent: 'claude' }
  ] }))
  assert.throws(()=>getAgent('claude'),/未接入 Agent "claude"/)
  const result = spawnSync(process.execPath, ['dist/backend/src/desktop.js','--live','--plan',file], {
    encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir }
  })
  assert.equal(result.status,1)
  assert.match(JSON.parse(result.stdout).fatal,/未接入 Agent "claude"/)
})
