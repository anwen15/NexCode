import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { externalCli } from '../dist/backend/src/external-cli.js'

// Use a second executable without depending on any account or installed provider.
const cli=externalCli(process.execPath)
const context={cwd:process.cwd(),env:{SystemRoot:process.env.SystemRoot,CLI_TEST:'isolated'}}
const options={...context,timeoutMs:5000}

test('外部 CLI 保持参数边界、工作环境和非零退出码，输出默认丢弃',async()=>{
  const text='中文 路径 & | "quoted" $(echo ignore)'
  const args=['-e',`console.error('private')
    console.log(JSON.stringify([process.argv[1],process.env.CLI_TEST,process.env.NODE_OPTIONS,process.cwd()]))
    process.exitCode=7`,text]
  assert.deepEqual(await cli.run(args,options),{code:7,stdout:''})
  const result=await cli.run(args,{...options,capture:true})
  assert.equal(result.code,7)
  assert.deepEqual(JSON.parse(result.stdout),[text,'isolated',null,context.cwd])
  const sync=cli.runSync(args,options)
  assert.equal(sync.status,7)
  assert.equal(sync.stdout,result.stdout)
})

test('短命令超时、输出超限、程序缺失与主动取消可区分',async()=>{
  const wait=['-e','setInterval(()=>{},1000)']
  await assert.rejects(cli.run(wait,{...options,timeoutMs:50}),{code:'ETIMEDOUT'})
  await assert.rejects(cli.run(['-e',"console.log('private')"],{...options,capture:true,maxBytes:3}),
    error=>error.code==='ENOBUFS' && !error.message.includes('private'))
  await assert.rejects(externalCli('nexcode-missing-cli-fixture').run([],options),{code:'ENOENT'})
  const controller=new AbortController()
  const pending=cli.run(wait,{...options,signal:controller.signal})
  controller.abort()
  await assert.rejects(pending,{code:'ABORT_ERR'})
})

test('长连接 CLI 双向传输，协议调用方可以结束输入并确认退出',async()=>{
  const child=cli.open(['-e','process.stdin.pipe(process.stdout)'],context)
  const closed=once(child,'close')
  let text=''
  child.stdout.setEncoding('utf8').on('data',chunk=>{text+=chunk})
  child.stdin.end('first\nsecond\n')
  assert.deepEqual(await closed,[0,null])
  assert.equal(text,'first\nsecond\n')
  assert.equal(child.stderr,null)
})
