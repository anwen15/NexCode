import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { isolate } from '../support/isolated-host.js'

test('客户端演示通过桌面管道收到完整 JSON，汇总包含两份审查报告', t => {
  isolate(t)
  const { status, stdout, stderr } = spawnSync(process.execPath, ['src/desktop.js'], {
    encoding: 'utf8', input:''
  })
  assert.equal(status, 0, stderr)
  const {state} = JSON.parse(stdout)
  assert.equal(state.live,false)
  const results=state.session.tasks
  assert.deepEqual(results.map(result => result.id), ['architecture', 'testing', 'lead'])
  for (const result of results) {
    assert.equal(result.status, 'completed')
    assert.ok(result.dispatchId)
  }
  const [architecture, testing, lead] = results
  assert.equal(architecture.output, '模拟报告 architecture (alpha)')
  assert.equal(testing.output, '模拟报告 testing (beta)')
  assert.equal(lead.output, `模拟汇总：${architecture.output}、${testing.output}`)
})
