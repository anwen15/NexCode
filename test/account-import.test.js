import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { previewCockpit, readCockpit } from '../dist/backend/src/login-files.js'
import { importAccounts, detectLogin } from '../dist/backend/src/account-import.js'
import { accountEnv, manageAccount, readIdentity, runCodex } from '../dist/backend/src/codex.js'
import { RuntimeHost } from '../dist/backend/src/host.js'
import { registerProject } from '../dist/backend/src/projects.js'
import { isolate } from '../support/isolated-host.js'

const fixture = JSON.stringify({ tokens: { access_token:'fixture-only-not-a-real-token' } })
const cockpitRow = {
  id:'codex_abc',email:'sample-account@example.test',auth_mode:'oauth',account_id:'workspace-test',
  tokens:{access_token:'synthetic-access',refresh_token:'synthetic-refresh',id_token:'synthetic-id'},
  api_provider_mode:'openai_builtin',token_updated_at:1700000000,notes:'private-notes'
}

test('Cockpit 1.6.3 优先读取 SQLite 活跃索引，忽略旧 JSON 和其他来源，未完成时拒绝回退',async t=>{
  const {dir,cockpit,mock}=setup(t)
  mock()
  const root=join(dir,'.cockpit_tools')
  mkdirSync(join(root,'codex_accounts'),{recursive:true})
  writeFileSync(join(root,'codex_accounts.json'),JSON.stringify({accounts:[{id:'stale',email:'old@example.test'}]}))
  writeFileSync(join(root,'codex_accounts',cockpitRow.id+'.json'),JSON.stringify(cockpitRow))
  const db=new DatabaseSync(join(root,'codex_accounts.sqlite'))
  try {
    db.exec('CREATE TABLE account_index_state(singleton INTEGER,state TEXT); CREATE TABLE summaries(source INTEGER,position INTEGER,account_id TEXT,email TEXT)')
    db.prepare('INSERT INTO account_index_state VALUES(1,?)').run(JSON.stringify({source:0,current_id:cockpitRow.id,complete:true}))
    const add=db.prepare('INSERT INTO summaries VALUES(?,?,?,?)')
    add.run(1,0,'inactive','inactive@example.test')
    add.run(0,1,cockpitRow.id,cockpitRow.email)
    add.run(0,0,'other','other@example.test')
    const items=previewCockpit()
    assert.equal(items.length,2)
    assert.match(items[1].name,/当前/)
    assert.doesNotMatch(JSON.stringify(items),/sample-account|codex_abc|inactive|stale/)
    assert.equal((await cockpit([items[1]],['current']))[0].status,'ok')
    db.exec("UPDATE account_index_state SET state=json_set(state,'$.current_id','other')")
    assert.throws(()=>readCockpit(items[1]))
    db.exec("UPDATE account_index_state SET state=json_set(state,'$.complete',0)")
    assert.throws(()=>previewCockpit())
  } finally { db.close() }
})

test('Cockpit 1.6.3 扁平导出仅转换 Codex 登录字段，保留刷新时间和工作区',async t=>{
  const {source}=setup(t)
  const flat={...cockpitRow.tokens,type:'codex',account_id:'workspace-test',email:'private@example.test',
    last_refresh:'2026-12-01T10:00:00+08:00',account_structure:'private'}
  for (const data of [flat,[flat]]) {
    const [entry]=previewCockpit(source('flat',JSON.stringify(data)))
    assert.deepEqual(JSON.parse(readCockpit(entry)),{auth_mode:'chatgpt',OPENAI_API_KEY:null,
      tokens:{...cockpitRow.tokens,account_id:'workspace-test'},last_refresh:'2026-12-01T02:00:00.000Z'})
  }
  assert.throws(()=>previewCockpit(source('other',JSON.stringify([{...flat,type:'other'}]))))
  const [custom]=previewCockpit(source('custom',JSON.stringify([{...flat,base_url:'https://example.invalid'}])))
  assert.throws(()=>readCockpit(custom))
})

test('Cockpit 本机预览仅读索引，确认后核对详情并转换所选账号',async t=>{
  const {dir,cockpit,accounts,mock,messages,notices}=setup(t)
  mock()
  const root=join(dir,'.cockpit_tools')
  mkdirSync(root)
  const rows=[{id:'codex_missing',email:'other@example.test'},
    {id:cockpitRow.id,email:cockpitRow.email},{id:'../escape'},{id:'CON'},{id:cockpitRow.id}]
  writeFileSync(join(root,'codex_accounts.json'),JSON.stringify({accounts:rows}))
  const preview=previewCockpit()
  assert.equal(preview.length,2)
  assert.match(preview[1].name,/s\*\*\*@example.test/)
  assert.doesNotMatch(JSON.stringify(preview),/sample-account|codex_abc|synthetic-access/)
  mkdirSync(join(root,'codex_accounts'))
  const path=join(root,'codex_accounts',cockpitRow.id+'.json')
  writeFileSync(path,JSON.stringify(cockpitRow))
  const result=await cockpit([preview[1]],['selected'])
  assert.equal(result[0].status,'ok')
  assert.deepEqual(accounts().map(a=>a.account),['selected'])
  const file=join(accountEnv('selected').CODEX_HOME,'auth.json')
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{
    auth_mode:'chatgpt',OPENAI_API_KEY:null,last_refresh:'2023-11-14T22:13:20.000Z',
    tokens:{...cockpitRow.tokens,account_id:'workspace-test'}
  })
  assert.equal(readFileSync(path,'utf8'),JSON.stringify(cockpitRow))
  assert.doesNotMatch(JSON.stringify([messages,notices,result]),/sample-account|synthetic-|private-notes|cockpit_tools/)
})

test('Cockpit 导出支持原生数组、对象和按勾选顺序导入，拒绝自定义服务商',async t=>{
  const {mock,source,cockpit,accounts}=setup(t)
  mock()
  const api={id:'codex_api',auth_mode:'apikey',openai_api_key:'synthetic-key',api_provider_mode:'openai_builtin'}
  const custom={...api,id:'custom',api_provider_mode:'custom',api_base_url:'https://example.invalid'}
  const rows=previewCockpit(source('bundle',JSON.stringify([cockpitRow,custom,api])))
  const result=await cockpit([rows[2],rows[1],rows[0]],['api','custom','oauth'])
  assert.deepEqual(result.map(r=>r.status),['ok','failed','ok'])
  assert.deepEqual(JSON.parse(readFileSync(join(accountEnv('api').CODEX_HOME,'auth.json'),'utf8')),
    {auth_mode:'apikey',OPENAI_API_KEY:'synthetic-key'})
  assert.equal(accounts().length,2)
  assert.equal(existsSync(accountEnv('custom').CODEX_HOME),false)
  const one=previewCockpit(source('single',JSON.stringify(api)))
  assert.equal(JSON.parse(readCockpit(one[0])).OPENAI_API_KEY,'synthetic-key')
  assert.throws(()=>previewCockpit(source('empty','[]')))
})

test('Cockpit 拒绝过期预览、伪造选择、详情换绑、加密记录和链接',async t=>{
  const {dir,source,cockpit,accounts,run}=setup(t)
  const path=source('export',JSON.stringify([cockpitRow]))
  const [item]=previewCockpit(path)
  await assert.rejects(run({source:'cockpit',accounts:['forged'],ids:[item.id]}))
  writeFileSync(path,JSON.stringify([{...cockpitRow,account_id:'changed'}]))
  assert.equal((await cockpit([item],['changed']))[0].status,'failed')
  const root=join(dir,'.cockpit_tools')
  mkdirSync(join(root,'codex_accounts'),{recursive:true})
  writeFileSync(join(root,'codex_accounts.json'),JSON.stringify({accounts:[{id:cockpitRow.id,email:cockpitRow.email}]}))
  const [local]=previewCockpit()
  const detail=join(root,'codex_accounts',cockpitRow.id+'.json')
  linkSync(source('link',JSON.stringify(cockpitRow)),detail)
  assert.throws(()=>readCockpit(local))
  const secondary=join(root,'codex_accounts','second.json')
  writeFileSync(join(root,'codex_accounts.json'),JSON.stringify({accounts:[{id:'second',email:cockpitRow.email}]}))
  assert.throws(()=>readCockpit(local))
  const [second]=previewCockpit()
  writeFileSync(secondary,JSON.stringify(cockpitRow))
  assert.throws(()=>readCockpit(second))
  writeFileSync(secondary,'{"encrypted":true}')
  assert.throws(()=>readCockpit(second))
  writeFileSync(secondary,'{"ciphertext":"fixture","algorithm":"protected"}')
  const [result]=await cockpit([second],['protected'])
  assert.match(result.message,/本机账号已加密/)
  assert.deepEqual(accounts(),[])
})

function setup(t) {
  const dir=isolate(t)
  const previous=process.env.CODEX_HOME
  process.env.CODEX_HOME=join(dir,'local')
  mkdirSync(process.env.CODEX_HOME)
  t.after(()=>{
    if (previous===undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME=previous
  })
  const local=join(process.env.CODEX_HOME,'auth.json')
  const host=new RuntimeHost({live:true, resolveAgent:()=>({
    readIdentity:account=>({loggedIn:account!=='denied',userId:'identity-'+account})
  })})
  const project=registerProject(host.db,process.cwd())
  t.after(()=>host.close())
  const messages=[],calls=[],notices=[]
  const request=async message=>{
    messages.push(message)
    return host.command(project,message)
  }
  const run=(batch,paths,signal=new AbortController().signal)=>importAccounts(request,host.db.ownerId,
    batch,paths,signal,progress=>notices.push(progress))
  const mock=(status=()=>0)=>t.mock.method(childProcess,'spawn',(file,args,options)=>{
    const child=new EventEmitter()
    calls.push({file,args,options})
    child.kill=()=>setImmediate(()=>child.emit('close',null))
    setImmediate(()=>child.emit('close',status(args,options)))
    return child
  })
  const source=(name,data=fixture)=>{
    const path=join(dir,name+'.json')
    writeFileSync(path,data)
    return path
  }
  const cockpit=(rows,aliases)=>importAccounts(request,host.db.ownerId,
    {source:'cockpit',accounts:aliases,ids:rows.map(row=>row.id)},undefined,new AbortController().signal,
    progress=>notices.push(progress),rows)
  return {dir,cockpit,local,messages,calls,notices,run,mock,source,host,project,accounts:()=>host.command(project,{action:'accounts'})}
}

test('本机发现不复制文件，确认后独立保存，身份由 Host 核验，消息不包含路径和正文',async t=>{
  const {local,messages,calls,notices,run,mock,accounts}=setup(t)
  mock()
  writeFileSync(local,fixture)
  assert.equal(await detectLogin(),'file')
  assert.equal(calls.length,0)
  const target=join(accountEnv('work').CODEX_HOME,'auth.json')
  assert.equal(existsSync(target),false)
  const result=await run({source:'local',accounts:['work']})
  assert.equal(result[0].status,'ok',JSON.stringify(result))
  assert.equal(readFileSync(target,'utf8'),fixture)
  writeFileSync(local,'updated')
  assert.equal(readFileSync(target,'utf8'),fixture)
  assert.equal(accounts()[0].identityVerified,true)
  assert.equal(accounts()[0].occupancy,'idle')
  assert.equal(calls[0].args[1],'cli_auth_credentials_store="file"')
  assert.deepEqual(calls[0].args.slice(-2),['login','status'])
  assert.equal(calls[0].options.stdio,'ignore')
  assert.equal(calls[0].options.env.CODEX_HOME,accountEnv('work').CODEX_HOME)
  const wire=JSON.stringify([result,messages,notices,accounts()])
  assert.doesNotMatch(wire,/fixture-only|access_token|auth\.json|identity-work/)
  assert.equal(messages.some(m=>m.action==='pool.set'),false)
})

test('无文件的已有登录只报告状态，不从系统凭据库导出',async t=>{
  const {mock,calls,run,accounts}=setup(t)
  mock()
  assert.equal(await detectLogin(),'system')
  assert.deepEqual(calls[0].args,['login','status'])
  assert.equal(calls[0].options.stdio,'ignore')
  assert.equal((await run({source:'local',accounts:['local']}))[0].status,'failed')
  assert.equal(accounts().length,0)
})

test('批量逐项核验，拒绝覆盖、无效 JSON、链接、超限文件和未核实账号，其余继续',async t=>{
  const {run,source,accounts,mock}=setup(t)
  mock()
  const original=accountEnv('existing').CODEX_HOME
  mkdirSync(original,{recursive:true})
  writeFileSync(join(original,'auth.json'),'old')
  const file=source('original')
  const hardlink=join(original,'linked.json')
  linkSync(file,hardlink)
  const paths=[source('a'),source('b','{"other":true}'),hardlink,source('d','x'.repeat(1024*1024+1)),
    source('e'),source('f','{"OPENAI_API_KEY":"fixture-api"}')]
  const result=await run({source:'files',accounts:['existing','bad','linked','large','denied','work']},paths)
  assert.deepEqual(result.map(r=>r.status),['failed','failed','failed','failed','failed','ok'])
  assert.deepEqual(accounts().map(a=>a.account),['work'])
  assert.equal(readFileSync(join(original,'auth.json'),'utf8'),'old')
  assert.equal(existsSync(join(accountEnv('denied').CODEX_HOME,'auth.json')),false)
  assert.equal(readFileSync(paths[4],'utf8'),fixture)
})

test('导入失败释放占用，允许重试。拒绝重复别名、越界输入与缺失文件授权',async t=>{
  const {run,source,mock,accounts,calls}=setup(t)
  const path=source('first')
  mock(()=>calls.length===1?1:0)
  await assert.rejects(run({source:'files',accounts:['first','first']},[path,source('second')]),/重复/)
  await assert.rejects(run({source:'files',accounts:['first']},[]))
  await assert.rejects(run({source:'browser',accounts:['../outside']}))
  await assert.rejects(run({source:'browser',accounts:Array(21).fill('test')}))
  assert.equal(calls.length,0)
  const batch={source:'files',accounts:['first']}
  assert.equal((await run(batch,[path]))[0].status,'failed')
  assert.equal(accounts().length,0)
  assert.equal((await run(batch,[path]))[0].status,'ok')
})

test('批量浏览器登录保留凭据库方式，取消不启动后面的账号',async t=>{
  const {run,mock,calls}=setup(t)
  const abort=new AbortController()
  mock(()=>{abort.abort();return 1})
  const result=await run({source:'browser',accounts:['alpha','beta']},undefined,abort.signal)
  assert.deepEqual(result.map(r=>r.status),['failed','skipped'])
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].args,['-c','cli_auth_credentials_store="keyring"','login'])
})

test('导入后预检、身份查询与执行线程都从同一受管文件读取',async t=>{
  const {run,mock,source}=setup(t)
  const stub=mock()
  const [result]=await run({source:'files',accounts:['work']},[source('test')])
  assert.equal(result.status,'ok')
  stub.mock.restore()
  const verify=(args,opts)=>{
    assert.equal(args[1],'cli_auth_credentials_store="file"')
    assert.equal(opts.env.CODEX_HOME,accountEnv('work').CODEX_HOME)
  }
  t.mock.method(childProcess,'spawn',(_,args,opts)=>{
    verify(args,opts)
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
    if (args.at(-1)==='status') {setImmediate(()=>child.emit('close',0));return child}
    child.stdin.on('data',data=>{
      const {id,method}=JSON.parse(data)
      if (!id) return
      const packet=method==='thread/start'?{id,error:{message:'stop'}}:
        {id,result:method==='account/read'?{account:{type:'chatgpt'},userId:'user'}:{userAgent:'nexcode/0.179.0'}}
      setImmediate(()=>child.stdout.write(JSON.stringify(packet)+'\n'))
    })
    child.stdin.on('end',()=>child.emit('close',0))
    return child
  })
  await manageAccount('status','work')
  assert.equal((await readIdentity('work')).loggedIn,true)
  await assert.rejects(runCodex({account:'work',prompt:'test',dependsOn:[]},{},{cwd:process.cwd(),memory:{}}),{code:'CODEX_TOOLS'})
})
