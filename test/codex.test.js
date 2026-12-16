import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { accountEnv, runCodex } from '../src/codex.js'

test('Codex 调用固定账号和只读参数，提示及上游内容经 stdin 传递', async t => {
  const exec = childProcess.execFile
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    assert.equal(file, 'codex')
    assert.deepEqual(args, ['-c', 'cli_auth_credentials_store="keyring"', 'exec', '--sandbox', 'read-only', '--ephemeral', '-'])
    assert.equal(options.env.CODEX_HOME, accountEnv('alpha').CODEX_HOME)
    assert.ok(!options.shell)
    return exec(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], options, callback)
  })
  const task = { account: 'alpha', prompt: '合并两个报告', dependsOn: ['one', 'two'] }
  const inputs = { one: '审查 A', two: '审查 B\n"$HOME"' }
  const output = await runCodex(task, inputs)
  assert.ok(output.startsWith(task.prompt))
  assert.ok(output.endsWith(JSON.stringify(inputs)))
})

test('子进程报错时不把 stderr 里的敏感内容写入结果', async t => {
  const exec = childProcess.execFile
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) =>
    exec(process.execPath, ['-e', 'console.error("private"); process.exitCode = 1'], options, callback)
  )
  await assert.rejects(runCodex({ account: 'alpha', prompt: 'test', dependsOn: [] }, {}),
    { message: 'Codex 执行失败 (1)' })
})
