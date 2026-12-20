import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { accountEnv, manageAccount, readIdentity, runCodex } from '../dist/backend/src/codex.js'
import { isolate } from '../support/isolated-host.js'

test('桌面授权在后台执行，取消时先等子进程关闭，输出与桌面消息隔离',async t=>{
  isolate(t)
  const child = new EventEmitter()
  let killed=false
  child.kill=()=>{killed=true}
  t.mock.method(childProcess,'spawn',(file,args,options)=>{
    assert.equal(file,'codex')
    assert.equal(args.at(-1),'login')
    assert.equal(options.stdio,'ignore')
    assert.equal(options.windowsHide,true)
    assert.equal(options.cwd,accountEnv('work').CODEX_HOME)
    return child
  })
  const controller=new AbortController()
  const pending=manageAccount('login','work',{signal:controller.signal})
  let finished=false
  const checked=assert.rejects(pending,/取消登录/).then(()=>{finished=true})
  controller.abort()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(killed,true)
  assert.equal(finished,false)
  child.emit('close',null)
  await checked
})

test('只通过账号专属 CLI 核对身份，忽略邮箱和显示名，不创建模型线程', async t => {
  const requests = []
  let response
  t.mock.method(childProcess,'spawn',(file,args,options)=>{
    assert.equal(file,'codex')
    assert.deepEqual(args,['-c','cli_auth_credentials_store="keyring"','app-server','--listen','stdio://'])
    assert.equal(options.cwd,accountEnv('beta').CODEX_HOME)
    assert.equal(options.cwd,options.env.CODEX_HOME)
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
    child.stdin.on('data',data=>{
      const msg=JSON.parse(data)
      requests.push(msg.method)
      if (msg.id) setImmediate(()=>child.stdout.write(JSON.stringify({id:msg.id,result:msg.id===1?{}:response})+'\n'))
    })
    child.stdin.on('end',()=>child.emit('close',0))
    return child
  })
  response={account:{type:'chatgpt',email:'private@example.invalid',workspaceName:'Team'},userId:'user'}
  assert.deepEqual(await readIdentity('beta'),{loggedIn:true,userId:'user'})
  assert.deepEqual(requests,['initialize','initialized','account/read'])
  delete response.userId
  assert.equal((await readIdentity('beta')).userId,undefined)
  response={account:null}
  assert.deepEqual(await readIdentity('beta'),{loggedIn:false})
  response={}
  await assert.rejects(readIdentity('beta'),/核实账号/)
})

test('Worker 只向原 App Server 轮次插话，区分拒绝、接收与正文，结束后不可再投', async t => {
  const child = Object.assign(new EventEmitter(), { stdin:new PassThrough(), stdout:new PassThrough() })
  const requests = [], notes = []
  child.stdin.on('data', data => requests.push(JSON.parse(data)))
  child.stdin.on('end', () => child.emit('close',0))
  t.mock.method(childProcess,'spawn',(file,args,options) => {
    assert.equal(file,'codex')
    assert.deepEqual(args.slice(-3),['app-server','--listen','stdio://'])
    assert.equal(options.env.CODEX_HOME,accountEnv('alpha').CODEX_HOME)
    return child
  })
  let steer, changes=0
  const result = runCodex({account:'alpha',prompt:'初始要求',dependsOn:[]},{},{
    cwd:process.cwd(), memory:{verify(){},open(){}}, onReady:fn => { steer=fn }, onMessage:msg => notes.push(msg), onLimitsChanged:()=>changes++
  })
  const send = value => child.stdout.write(JSON.stringify(value)+'\n')
  send({id:1,result:{}})
  assert.equal(requests.at(-1).params.sandbox,'read-only')
  assert.equal(requests.at(-1).params.ephemeral,true)
  send({id:2,result:{thread:{id:'thread'},sandbox:{type:'readOnly'},approvalPolicy:'never'}})
  send({id:3,result:{turn:{id:'turn'}}})
  send({method:'account/rateLimits/updated',params:{rateLimits:{limitId:'codex'}}})
  assert.equal(changes,1)
  const failed = steer('第一次')
  send({id:4,error:{code:-1,message:'private details'}})
  await assert.rejects(failed,{rejected:true})
  const accepted = steer('第二次')
  assert.equal(requests.at(-1).method,'turn/steer')
  assert.deepEqual(requests.at(-1).params,{threadId:'thread',expectedTurnId:'turn',input:[{type:'text',text:'第二次',text_elements:[]}]})
  send({id:5,result:{turnId:'turn'}})
  await accepted
  const message = (turnId,phase,text) => send({method:'item/completed',params:{threadId:'thread',turnId,item:{type:'agentMessage',phase,text}}})
  message('other','commentary','其他轮次')
  message('turn','commentary','进度')
  message('turn','final_answer','最终报告')
  send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}})
  assert.equal(await result,'最终报告')
  assert.deepEqual(notes,['进度'])
  assert.throws(() => steer('迟到'),{rejected:true})
})

function memoryWorker(t,handoff) {
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
  const packets=[], notes=[], saved=[]
  child.stdin.on('data',data=>packets.push(JSON.parse(data)))
  child.stdin.on('end',()=>child.emit('close',0))
  t.mock.method(childProcess,'spawn',()=>child)
  const memory={
    verify(){}, checkRecovery(){},
    open(thread,turn){assert.deepEqual([thread,turn],['th','t'])},
    usage(info){assert.equal(info.last.totalTokens,71000);return 'private-request'},
    canRewrite(id){return id==='private-request'},
    save(input){saved.push(input);return {version:1}},
    compacted(){this.compressed=true},
    missed(){this.failed=true}
  }
  const done=runCodex({account:'alpha',prompt:'review',dependsOn:[]},{},{cwd:process.cwd(),memory,handoff,onMessage:note=>notes.push(note)})
  const send=packet=>child.stdout.write(JSON.stringify(packet)+'\n')
  const notify=(method,params={})=>send({method,params:{threadId:'th',turnId:'t',...params}})
  const tool=(turnId='t',requestId='private-request')=>send({id:90,method:'item/tool/call',params:{
    threadId:'th',turnId,tool:'nexcode_save_context',callId:'call',arguments:{requestId,goal:'私有目标'}}})
  const final=()=>{
    notify('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:'正式报告'}})
    notify('turn/completed',{turn:{id:'t',status:'completed'}})
    return done
  }
  assert.equal(packets[0].params.capabilities.experimentalApi,true)
  send({id:1,result:{}})
  assert.equal(packets.at(-1).params.dynamicTools[0].name,'nexcode_save_context')
  send({id:2,result:{thread:{id:'th'},sandbox:{type:'readOnly'},approvalPolicy:'never'}})
  send({id:3,result:{turn:{id:'t'}}})
  const update=()=>notify('thread/tokenUsage/updated',{tokenUsage:{last:{totalTokens:71000}}})
  return {notify,update,tool,final,send,packets,notes,saved,memory,child,done}
}

for (const [kind,retry,turn,expected] of [
  ['usageLimitExceeded',false,'t',true],['usageLimitExceeded',true,'t',false],
  ['rateLimitExceeded',false,'t',false],['usageLimitExceeded',false,'old',false]
]) test('6 结构化额度通知 '+kind+' retry='+retry+' turn='+turn,async t=>{
  const {notify,done}=memoryWorker(t)
  notify('error',{turnId:turn,willRetry:retry,error:{codexErrorInfo:kind}})
  notify('turn/completed',{turn:{id:'t',status:'failed'}})
  await assert.rejects(done,err=>expected ? err.code==='USAGE_LIMIT' : err.code!=='USAGE_LIMIT')
})

test('6 额度耗尽但工具尚未确认停止，禁止推断可接替',async t=>{
  const {notify,done}=memoryWorker(t)
  notify('item/started',{item:{id:'cmd',type:'commandExecution'}})
  notify('turn/completed',{turn:{id:'t',status:'failed',error:{codexErrorInfo:'usageLimitExceeded'}}})
  await assert.rejects(done,{code:'EXECUTION_UNCERTAIN'})
})

test('6 平台被动中断不要求原 Agent 再写快照，等待工具和轮次退出',async t=>{
  let stop
  const {notify,send,packets,done}=memoryWorker(t,{listen:fn=>{stop=fn},save:()=>assert.fail('禁止补写')})
  notify('item/started',{item:{id:'read',type:'commandExecution'}})
  stop()
  stop()
  const interrupts=packets.filter(p=>p.method==='turn/interrupt')
  assert.equal(interrupts.length,1)
  send({id:interrupts[0].id,result:{}})
  notify('turn/completed',{turn:{id:'t',status:'interrupted'}})
  notify('item/completed',{item:{id:'read',type:'commandExecution'}})
  await assert.rejects(done,{code:'HANDOFF_STOPPED'})
  assert.equal(packets.filter(p=>p.method==='turn/start').length,1)
  assert.equal(packets.filter(p=>p.method==='turn/steer').length,0)
})

for (const lost of [true,false]) test('4F 中断后等待轮次和工具退出，'+(lost?'丢失回执时不重放':'撤权时拒绝恢复'),async t=>{
  const {notify,update,send,tool,packets,memory,child,done}=memoryWorker(t)
  let verified=false
  memory.verify=()=>{verified=true;throw new Error('策略已变更')}
  memory.rotate=()=>assert.fail('结果未知或撤权后禁止换代')
  update()
  send({id:4,result:{turnId:'t'}})
  const item={type:'dynamicToolCall',id:'save'}
  notify('item/started',{item})
  tool()
  const interrupt=packets.at(-1)
  assert.equal(interrupt.method,'turn/interrupt')
  send({id:interrupt.id,result:{}})
  assert.equal(child.stdin.writableEnded,false)
  notify('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:'旧报告'}})
  notify('turn/completed',{turn:{id:'t',status:'interrupted'}})
  assert.equal(child.stdin.writableEnded,false)
  assert.equal(verified,false)
  if (lost) {
    child.emit('close',1)
    await assert.rejects(done,{code:'EXECUTION_UNCERTAIN'})
  } else {
    notify('item/completed',{item:{...item,status:'completed'}})
    await assert.rejects(done,/策略已变更/)
    assert.equal(verified,true)
  }
  assert.equal(packets.filter(p=>p.method==='turn/start').length,1)
})

test('4B 等工具结束后向原轮次请求重写，私有快照不能替代报告或发送给其他轮次',async t=>{
  const {notify,update,tool,final,send,packets,notes,saved,memory}=memoryWorker(t)
  memory.checkRecovery=()=>{throw new Error('恢复材料不完整')}
  notify('thread/tokenUsage/updated',{turnId:'old'})
  notify('thread/tokenUsage/updated',{threadId:'foreign'})
  const item={type:'commandExecution',id:'cmd'}
  notify('item/started',{item})
  update()
  assert.equal(packets.at(-1).method,'turn/start')
  notify('item/completed',{item})
  assert.equal(packets.at(-1).method,'turn/steer')
  assert.equal(packets.at(-1).params.expectedTurnId,'t')
  assert.match(packets.at(-1).params.input[0].text,/private-request/)
  tool()
  assert.equal(packets.at(-1).result.success,false)
  send({id:4,result:{turnId:'t'}})
  tool('old')
  assert.ok(packets.at(-1).error)
  tool('t','wrong-request')
  assert.equal(packets.at(-1).result.success,false)
  tool()
  assert.equal(packets.at(-1).result.success,false)
  assert.match(packets.at(-1).result.contentItems[0].text,/快照已保存/)
  assert.equal(saved.length,1)
  assert.doesNotMatch(JSON.stringify(packets.at(-1)),/私有目标/)
  notify('item/completed',{item:{type:'agentMessage',phase:'commentary',text:'private-request 私有目标'}})
  assert.deepEqual(notes,[])
  assert.equal(await final(),'正式报告')
})

test('4B 底层已压缩时不再请求重写，保留正常交付',async t=>{
  const {notify,update,tool,final,packets,memory,saved}=memoryWorker(t)
  notify('item/completed',{item:{type:'contextCompaction',id:'cc'}})
  notify('thread/compacted')
  update()
  tool()
  assert.ok(memory.compressed)
  assert.equal(packets.filter(p=>p.method==='turn/steer').length,0)
  assert.equal(saved.length,0)
  assert.equal(await final(),'正式报告')
})

test('4B 重写请求被拒绝时不重投、不伪造快照',async t=>{
  const {update,send,tool,final,memory,saved}=memoryWorker(t)
  update()
  send({id:4,error:{message:'rejected'}})
  await Promise.resolve()
  assert.equal(memory.failed,true)
  tool()
  assert.equal(saved.length,0)
  assert.equal(await final(),'正式报告')
})

test('Worker 线程初始化后授权撤销，禁止发送任务正文和上游报告', async t=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
  const packets=[]
  child.stdin.on('data',data=>packets.push(JSON.parse(data)))
  child.stdin.on('end',()=>child.emit('close',0))
  t.mock.method(childProcess,'spawn',()=>child)
  const result=runCodex({account:'alpha',prompt:'private',dependsOn:['upstream']},{upstream:'confidential'},
    {cwd:process.cwd(),memory:{verify(){}},onProfile:()=>false,onReady:()=>assert.fail('不应开启轮次')})
  child.stdout.write(JSON.stringify({id:1,result:{}})+'\n')
  child.stdout.write(JSON.stringify({id:2,result:{thread:{id:'t'},sandbox:{type:'readOnly'},approvalPolicy:'never'}})+'\n')
  await assert.rejects(result,{code:'POOL_REVOKED_BEFORE_TURN'})
  assert.deepEqual(packets.map(p=>p.method),['initialize','initialized','thread/start'])
  assert.doesNotMatch(JSON.stringify(packets),/private|confidential/)
})

test('Codex 临时线程固定账号和只读策略，提示及上游资料只经 stdin 传递',async t=>{
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
  const packets=[]
  child.stdin.on('data',data=>packets.push(JSON.parse(data)))
  child.stdin.on('end',()=>child.emit('close',0))
  t.mock.method(childProcess,'spawn',(file,args,options)=>{
    assert.equal(file,'codex')
    assert.deepEqual(args,['-c','cli_auth_credentials_store="keyring"','app-server','--listen','stdio://'])
    assert.deepEqual(options.stdio,['pipe','pipe','ignore'])
    assert.equal(options.env.CODEX_HOME,accountEnv('alpha').CODEX_HOME)
    assert.ok(!options.shell)
    return child
  })
  const task={account:'alpha',prompt:'合并两个报告',dependsOn:['one','two']}
  const inputs={one:'审查 A',two:'审查 B\n"$HOME"'}
  const result=runCodex(task,inputs,{cwd:process.cwd(),memory:{verify(){},open(){}}})
  const send=packet=>child.stdout.write(JSON.stringify(packet)+'\n')
  send({id:1,result:{}})
  const {sandbox,approvalPolicy,ephemeral}=packets.at(-1).params
  assert.deepEqual({sandbox,approvalPolicy,ephemeral},{sandbox:'read-only',approvalPolicy:'never',ephemeral:true})
  assert.doesNotMatch(JSON.stringify(packets),/合并两个报告|审查 A/)
  send({id:2,result:{thread:{id:'th'},sandbox:{type:'readOnly'},approvalPolicy:'never'}})
  const {text}=packets.at(-1).params.input[0]
  assert.ok(text.startsWith(task.prompt))
  assert.ok(text.endsWith(JSON.stringify(inputs)))
  send({id:3,result:{turn:{id:'t'}}})
  send({method:'item/completed',params:{threadId:'th',turnId:'t',item:{type:'agentMessage',text:'汇总'}}})
  send({method:'turn/completed',params:{threadId:'th',turn:{id:'t',status:'completed'}}})
  assert.equal(await result,'汇总')
})

test('App Server 失败时不把协议错误中的敏感内容写入结果',async t=>{
  const {send,done}=memoryWorker(t)
  send({id:4,error:{message:'private'}})
  await assert.rejects(done,{message:'Codex App Server 请求失败，请检查登录状态和版本'})
})

test('缺少上下文通道时在启动执行器之前拒绝任务',async t=>{
  t.mock.method(childProcess,'spawn',()=>assert.fail('没有执行上下文时禁止启动'))
  await assert.rejects(runCodex({account:'alpha',prompt:'private',dependsOn:[]},{}),/缺少执行上下文/)
})

test('格式异常的最终消息不作为报告交付',async t=>{
  const {notify,done}=memoryWorker(t)
  notify('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:{private:true}}})
  await assert.rejects(done,{code:'EXECUTION_UNCERTAIN'})
})

test('撤权后的迟到报告和本地工具请求均不再生效',async t=>{
  const {memory,update,tool,packets,final,saved}=memoryWorker(t)
  memory.usage=()=>{throw Object.assign(new Error('已撤权'),{code:'MEM_REVOKED'})}
  update()
  tool()
  assert.equal(packets.at(-1).error.code,-32601)
  assert.deepEqual(saved,[])
  await assert.rejects(final(),/授权已失效/)
})
