import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { isolate } from '../support/isolated-host.js'

test('demo 只向 stdout 输出 JSON，进度写入 stderr，汇总包含两份审查报告', t => {
  isolate(t)
  const { status, stdout, stderr } = spawnSync(process.execPath, ['src/cli.js', 'demo'], {
    encoding: 'utf8'
  })
  assert.equal(status, 0, stderr)
  const { demo, results } = JSON.parse(stdout)
  assert.equal(demo, true)
  assert.deepEqual(results.map(result => result.id), ['architecture', 'testing', 'lead'])
  for (const result of results) {
    assert.equal(result.status, 'completed')
    assert.ok(stderr.includes(`[${result.agent}:${result.account}] 启动 ${result.id}`))
  }
  const [architecture, testing, lead] = results
  assert.equal(architecture.output, '模拟报告 architecture (alpha)')
  assert.equal(testing.output, '模拟报告 testing (beta)')
  assert.equal(lead.output, `模拟汇总：${architecture.output}、${testing.output}`)
})
