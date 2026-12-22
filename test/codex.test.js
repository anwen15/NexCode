import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdirSync, renameSync, symlinkSync } from 'node:fs'
import { join, toNamespacedPath } from 'node:path'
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

test('串行身份与额度读取超过 12 秒仍能完成，超时保留已核实身份并在 IPC 截止前停止',async t=>{
  isolate(t)
  t.mock.timers.enable({apis:['setTimeout']})
  let child, killed=false
  t.mock.method(childProcess,'spawn',()=>{
    child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),
      kill(){killed=true;child.emit('close',null)}})
    child.stdin.resume()
    child.stdin.on('end',()=>child.emit('close',0))
    return child
  })
  function start() {
    const result=readIdentity('work','quota')
    child.stdout.write(JSON.stringify({id:1,result:{}})+'\n')
    t.mock.timers.tick(8000)
    child.stdout.write(JSON.stringify({id:2,result:{account:{type:'chatgpt'},userId:'test'}})+'\n')
    return result
  }
  const slow=start()
  t.mock.timers.tick(7000)
  assert.equal(killed,false)
  child.stdout.write(JSON.stringify({id:3,result:{rateLimits:{}}})+'\n')
  assert.deepEqual((await slow).limits,{rateLimits:{}})
  const stuck=start()
  t.mock.timers.tick(21000)
  assert.equal(killed,true)
  assert.deepEqual(await stuck,{loggedIn:true,userId:'test',limits:null})
})

const initialized={id:1,result:{userAgent:'nexcode/0.179.0 (fixture)'}}
function threadReply(id) {
  return {id:2,result:{thread:{id},cwd:process.cwd(),model:'test-model',sandbox:{type:'readOnly'},approvalPolicy:'never'}}
}

function protocolProbe(t,options={},task={}) {
  const home=isolate(t)
  const cwd=join(home,'project'), other=join(home,'project-other')
  mkdirSync(cwd)
  mkdirSync(other)
  const packets=[], calls=[]
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
  child.stdin.on('data',chunk=>packets.push(JSON.parse(chunk)))
  child.stdin.on('end',()=>child.emit('close',0))
  t.mock.method(childProcess,'spawn',()=>child)
  const send=packet=>child.stdout.write(JSON.stringify(packet)+'\n')
  const thread=(fields={})=>send({id:2,result:{cwd,thread:{id:'th'},model:'test-model',
    sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'never',...fields}})
  const memory={verify(){calls.push('verify')},open(){calls.push('open')}}
  const extra=typeof options==='function'?options(cwd):options
  const done=runCodex({account:'alpha',prompt:'private-goal',dependsOn:['up'],...task},{up:'private-input'},
    {cwd,memory,onReady:()=>calls.push('ready'),...extra})
  return {cwd,other,child,packets,send,thread,done,calls,memory}
}

test('对话按指定模型建立线程，服务返回其他模型时不发送正文',async t=>{
  const p=protocolProbe(t,{model:'selected-model'})
  p.send(initialized)
  assert.equal(p.packets.at(-1).params.model,'selected-model')
  p.thread()
  await assert.rejects(p.done,{code:'CODEX_MODEL',neverStarted:true})
  assert.equal(p.packets.some(x=>x.method==='turn/start'),false)
})

for(const [name,fields,code] of [
  ['网络开启',{sandbox:{type:'readOnly',networkAccess:true}},'CODEX_POLICY'],
  ['网络字段类型错误',{sandbox:{type:'readOnly',networkAccess:0}},'CODEX_POLICY'],
  ['沙箱可写',{sandbox:{type:'workspaceWrite'}},'CODEX_POLICY'],
  ['需审批',{approvalPolicy:'on-request'},'CODEX_POLICY'],
  ['线程标识为空',{thread:{id:'  '}},'CODEX_POLICY'],
  ['线程目录冲突',{thread:{id:'th',cwd:'elsewhere'}},'CODEX_CWD'],
  ['无模型',{model:null},'CODEX_MODEL'],
  ['推理参数异常',{reasoningEffort:42},'CODEX_MODEL']
]) test('V2-00 '+name+' 时不读取交接材料',async t=>{
  let claims=0
  const p=protocolProbe(t,{handoff:{claim(){claims++}}})
  p.send(initialized)
  assert.deepEqual(p.packets.at(-1).params.dynamicTools.map(x=>x.name),['nexcode_save_context','nexcode_accept_handoff'])
  p.thread(fields)
  await assert.rejects(p.done,{code,neverStarted:true})
  assert.equal(claims,0)
  assert.deepEqual(p.calls,[])
  assert.equal(p.packets.length,3)
})

test('V2-00 工具注册失败不移除工具重试，关闭前不能释放',async t=>{
  const p=protocolProbe(t,{handoff:{save(){}}})
  p.child.stdin.removeAllListeners('end')
  p.send(initialized)
  assert.deepEqual(p.packets.at(-1).params.dynamicTools.map(x=>x.name),['nexcode_save_context','nexcode_handoff_progress'])
  p.send({id:2,error:{code:-32600,message:'dynamicTools private-error'}})
  assert.equal(p.child.stdin.writableEnded,true)
  assert.deepEqual(p.packets.map(x=>x.method),['initialize','initialized','thread/start'])
  p.child.emit('close',1)
  p.child.emit('close',1)
  await assert.rejects(p.done,e=>e.neverStarted && e.code==='CODEX_TOOLS' && !e.message.includes('private-error'))
})

test('V2-00 未验证版本和乱序回执不能绕过工具注册',async t=>{
  for(const [label,packet] of [['缺少版本',{id:1,result:{}}],['旧版本',{id:1,result:{userAgent:'nexcode/0.1.0'}}],['提前回执',threadReply('premature')]]){
    await t.test(label,async t=>{
      const p=protocolProbe(t)
      p.send(packet)
      await assert.rejects(p.done,{neverStarted:true})
      assert.deepEqual(p.packets.map(x=>x.method),['initialize'])
    })
  }
})

test('V2-00 Windows 长路径与大小写指向同一目录时开轮一次，重复回执不重发',async t=>{
  const p=protocolProbe(t)
  p.send(initialized)
  p.thread({cwd:toNamespacedPath(p.cwd),thread:{id:'th',cwd:process.platform==='win32'?p.cwd.toUpperCase():p.cwd}})
  assert.equal(p.packets.at(-1).method,'turn/start')
  p.thread()
  await assert.rejects(p.done,{code:'EXECUTION_UNCERTAIN'})
  assert.equal(p.packets.filter(x=>x.method==='turn/start').length,1)
})

test('V2-00 介入前再次校验授权，撤销后不转发正文',async t=>{
  let steer
  const p=protocolProbe(t,{onReady:send=>{steer=send}})
  p.send(initialized)
  p.thread()
  p.send({id:3,result:{turn:{id:'t'}}})
  p.memory.verify=()=>{throw Object.assign(new Error('已撤销'),{code:'MEM_REVOKED'})}
  assert.throws(()=>steer('private-steer'),{rejected:true})
  assert.equal(p.packets.at(-1).method,'turn/start')
  p.send({method:'turn/completed',params:{threadId:'th',turn:{id:'t',status:'completed'}}})
  await assert.rejects(p.done,/授权已失效/)
})

test('V2-00 认领后目录变化，交接材料不能发送',async t=>{
  const p=protocolProbe(t,{handoff:{claim(){
    renameSync(p.cwd,p.cwd+'-old')
    mkdirSync(p.cwd)
    return {body:'private-transfer',ack:{id:'private-ack'}}
  }}})
  p.send(initialized)
  p.thread()
  await assert.rejects(p.done,{code:'CODEX_CWD',neverStarted:true})
  assert.doesNotMatch(JSON.stringify(p.packets),/turn\/start|private-/)
})

test('V2-00 写任务缺失独立工作树时不启动执行器',async t=>{
  const p=protocolProbe(t,{}, {writer:{repo:'main',file:'sample.txt'}})
  await assert.rejects(p.done,/独立工作区/)
  assert.deepEqual(p.packets,[])
})

test('V2-00 交接确认前无法编辑，目录被替换后同时关闭编辑与介入',async t=>{
  let writes=0,steer,closed=false
  const p=protocolProbe(t,cwd=>({
    workspace:{cwd,write(){writes++}},
    handoff:{claim:()=>({body:'private-transfer',ack:{id:'secret-id',digest:'secret-digest'}}),confirm(){}},
    onReady:fn=>{steer=fn},onRotating:()=>{closed=true}
  }),{writer:{repo:'main',file:'sample.txt'}})
  const tool=name=>p.send({id:60,method:'item/tool/call',params:{threadId:'th',turnId:'t',tool:name,arguments:{}}})
  p.send(initialized)
  assert.deepEqual(p.packets.at(-1).params.dynamicTools.map(x=>x.name),['nexcode_save_context','nexcode_edit_file','nexcode_accept_handoff'])
  tool('nexcode_edit_file')
  assert.equal(p.packets.at(-1).error.code,-32601)
  p.thread()
  p.send({id:3,result:{turn:{id:'t'}}})
  tool('nexcode_edit_file')
  assert.equal(p.packets.at(-1).result.success,false)
  assert.equal(steer,undefined)
  assert.equal(writes,0)
  tool('nexcode_accept_handoff')
  tool('nexcode_edit_file')
  assert.equal(writes,1)
  renameSync(p.cwd,p.cwd+'-old')
  mkdirSync(p.cwd)
  tool('nexcode_edit_file')
  assert.equal(writes,1)
  assert.ok(closed)
  assert.throws(()=>steer('private-steer'),{rejected:true})
  p.send({method:'turn/completed',params:{threadId:'th',turn:{id:'t',status:'completed'}}})
  await assert.rejects(p.done,/授权已失效/)
})

test('V2-00 无退出证据时超时进入待核对，迟到回执不会重开轮次',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const p=protocolProbe(t)
  p.child.stdin.removeAllListeners('end')
  let kills=0
  p.child.kill=()=>{kills++}
  p.send(initialized)
  t.mock.timers.tick(600000)
  p.thread()
  t.mock.timers.tick(5000)
  await assert.rejects(p.done,{code:'EXECUTION_UNCERTAIN'})
  assert.equal(kills,1)
  assert.equal(p.packets.length,3)
  p.child.emit('close',1)
})

for (const kind of ['different','missing','relative','sibling-link','replaced']) {
  test('V2-00 禁止向未核实的执行目录发送任务 '+kind,async t=>{
    const p=protocolProbe(t)
    p.send(initialized)
    let cwd=p.other
    if(kind==='missing')cwd=undefined
    if(kind==='relative')cwd='project'
    if(kind==='sibling-link'){
      cwd=p.cwd+'-alias'
      symlinkSync(p.cwd,cwd,'junction')
    }
    if(kind==='replaced'){
      cwd=p.cwd
      renameSync(cwd,cwd+'-old')
      mkdirSync(cwd)
    }
    p.thread({cwd})
    if(!p.child.stdin.writableEnded)p.send({id:3,error:{code:-1}})
    await assert.rejects(p.done,{code:'CODEX_CWD',neverStarted:true})
    assert.deepEqual(p.packets.map(x=>x.method),['initialize','initialized','thread/start'])
    assert.doesNotMatch(JSON.stringify(p.packets),/private-goal|private-input/)
    assert.deepEqual(p.calls,[])
  })
}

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
  send(initialized)
  assert.equal(requests.at(-1).params.sandbox,'read-only')
  assert.equal(requests.at(-1).params.ephemeral,true)
  send(threadReply('thread'))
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

function memoryWorker(t,handoff,beforeResume) {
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
  const done=runCodex({account:'alpha',prompt:'review',dependsOn:[]},{},{cwd:process.cwd(),memory,handoff,beforeResume,onMessage:note=>notes.push(note)})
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
  send(initialized)
  assert.equal(packets.at(-1).params.dynamicTools[0].name,'nexcode_save_context')
  send(threadReply('th'))
  send({id:3,result:{turn:{id:'t'}}})
  const update=()=>notify('thread/tokenUsage/updated',{tokenUsage:{last:{totalTokens:71000}}})
  return {notify,update,tool,final,send,packets,notes,saved,memory,child,done}
}

test('V2-00 换代线程目录不符时不认领快照，保留首代的已用预算',async t=>{
  isolate(t)
  const second=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
  const sent=[]
  second.stdin.on('data',data=>{
    const packet=JSON.parse(data)
    sent.push(packet)
    if(packet.id===1)setImmediate(()=>second.stdout.write(JSON.stringify(initialized)+'\n'))
    if(packet.id===2)setImmediate(()=>{
      const reply=threadReply('new')
      reply.result.cwd=join(process.cwd(),'test')
      second.stdout.write(JSON.stringify(reply)+'\n')
    })
  })
  second.stdin.on('end',()=>second.emit('close',0))
  const p=memoryWorker(t,undefined,async()=>{t.mock.method(childProcess,'spawn',()=>second)})
  let claims=0
  p.memory.rotate=()=>({verify(){},claim(){claims++;return {prompt:'private-snapshot'}}})
  p.update()
  p.send({id:4,result:{turnId:'t'}})
  p.tool()
  p.notify('turn/completed',{turn:{id:'t',status:'interrupted'}})
  await assert.rejects(p.done,e=>e.code==='CODEX_CWD' && !e.neverStarted)
  assert.equal(claims,0)
  assert.deepEqual(sent.map(x=>x.method),['initialize','initialized','thread/start'])
  assert.deepEqual(sent.at(-1).params.dynamicTools.map(x=>x.name),['nexcode_save_context','nexcode_confirm_context'])
})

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
  memory.rotate=()=>assert.fail('结果未知或撤权后禁止换代')
  update()
  send({id:4,result:{turnId:'t'}})
  const item={type:'dynamicToolCall',id:'save'}
  notify('item/started',{item})
  tool()
  const interrupt=packets.at(-1)
  assert.equal(interrupt.method,'turn/interrupt')
  memory.verify=()=>{verified=true;throw new Error('策略已变更')}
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
  child.stdout.write(JSON.stringify(initialized)+'\n')
  child.stdout.write(JSON.stringify(threadReply('t'))+'\n')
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
  send(initialized)
  const {sandbox,approvalPolicy,ephemeral}=packets.at(-1).params
  assert.deepEqual({sandbox,approvalPolicy,ephemeral},{sandbox:'read-only',approvalPolicy:'never',ephemeral:true})
  assert.doesNotMatch(JSON.stringify(packets),/合并两个报告|审查 A/)
  send(threadReply('th'))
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
  await assert.rejects(done,{code:'EXECUTION_UNCERTAIN',message:'Codex 执行中断，需核对进程状态'})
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

test('V2-03 原生轮次回执前的通知按目标补齐，重复消息不重复展示，提前结束不开介入',async t=>{
  const notes=[]
  const p=protocolProbe(t,{onMessage:text=>notes.push(text)})
  p.send(initialized)
  p.thread()
  const notify=(method,params)=>p.send({method,params:{threadId:'th',turnId:'t',...params}})
  const item={type:'agentMessage',id:'m',phase:'commentary',text:'进度'}
  notify('item/completed',{turnId:'other',item:{...item,text:'other'}})
  notify('item/completed',{item})
  notify('item/completed',{item})
  notify('item/completed',{item:{id:'end',type:'agentMessage',phase:'final_answer',text:'结果'}})
  notify('turn/completed',{turn:{id:'t',status:'completed'}})
  p.send({id:3,result:{turn:{id:'t'}}})
  assert.equal(await p.done,'结果')
  assert.deepEqual(notes,['进度'])
  assert.ok(!p.calls.includes('ready'))
})

for (const terminal of [false,true]) test('V2-03 原生子 Agent 工具完成与后台退出分别核对 '+terminal,async t=>{
  const {notify,final}=memoryWorker(t)
  const child=(id,status)=>notify('item/completed',{item:{id,type:'collabAgentToolCall',tool:'spawnAgent',
    receiverThreadIds:['worker'],agentsStates:{worker:{status}}}})
  child('one','running')
  if (terminal) child('two','completed')
  if (terminal) assert.equal(await final(),'正式报告')
  else await assert.rejects(final(),{code:'EXECUTION_UNCERTAIN'})
})

test('V2-03 取消等待原生中断、前台结束和子进程退出，不接受迟到的正文',async t=>{
  const controller=new AbortController(),events=[]
  const p=protocolProbe(t,{signal:controller.signal,observe:(_,event)=>events.push(event.kind)})
  p.send(initialized)
  p.thread()
  p.send({id:3,result:{turn:{id:'t'}}})
  controller.abort()
  const interrupt=p.packets.at(-1)
  assert.equal(interrupt.method,'turn/interrupt')
  p.send({id:interrupt.id,result:{}})
  p.send({method:'turn/completed',params:{threadId:'th',turn:{id:'t',status:'interrupted'}}})
  await assert.rejects(p.done,/取消/)
  assert.deepEqual(events.slice(-4),['cancel-requested','interrupt','foreground-ended','closed'])
})

function supervisedTurn(t,options) {
  t.mock.timers.enable({apis:['setTimeout']})
  const p=protocolProbe(t,options)
  let kills=0
  p.child.kill=()=>{kills++}
  p.send(initialized)
  p.thread()
  p.send({id:3,result:{turn:{id:'t'}}})
  const message=(id,phase='commentary')=>p.send({method:'item/completed',
    params:{threadId:'th',turnId:'t',item:{type:'agentMessage',id,text:'ok',phase}}})
  const complete=()=>{
    message('final','final_answer')
    p.send({method:'turn/completed',params:{threadId:'th',turn:{id:'t',status:'completed'}}})
    return p.done
  }
  return {...p,message,complete,kills:()=>kills,tick:ms=>t.mock.timers.tick(ms)}
}

test('长任务持续进展超过十分钟，静默后只读核对，不重开轮次',async t=>{
  const p=supervisedTurn(t)
  for (let i=0;i<30;i++) {p.tick(60000);p.message('m'+i)}
  assert.deepEqual(p.packets.map(m=>m.method),['initialize','initialized','thread/start','turn/start'])
  p.tick(599999)
  p.send({method:'item/agentMessage/delta',params:{threadId:'th',turnId:'t',delta:'text'}})
  p.tick(599999)
  assert.equal(p.packets.length,4)
  p.send({method:'item/started',params:{threadId:'th',turnId:'other',item:{id:'foreign',type:'commandExecution'}}})
  p.tick(1)
  const first=p.packets.at(-1)
  assert.equal(first.method,'thread/read')
  assert.deepEqual(first.params,{threadId:'th',includeTurns:false})
  p.send({id:first.id,result:{thread:{id:'th',status:{type:'active'}}}})
  p.tick(600000)
  const second=p.packets.at(-1)
  assert.notEqual(second.id,first.id)
  p.message('fresh')
  p.send({id:second.id,error:{code:-1}})
  p.tick(15001)
  assert.equal(await p.complete(),'ok')
  p.tick(700000)
  assert.equal(p.kills(),0)
  assert.equal(p.packets.filter(a=>a.method==='turn/start').length,1)
})

for (const mode of ['no-reply','idle','other-thread','error']) test('静默查询不能证明原轮次完成 '+mode,async t=>{
  const p=supervisedTurn(t)
  p.tick(600000)
  assert.equal(p.kills(),0)
  const {id}=p.packets.at(-1)
  if (mode==='no-reply') p.tick(15000)
  else if (mode==='error') p.send({id,error:{code:-1}})
  else p.send({id,result:{thread:{id:mode==='idle'?'th':'other',status:{type:mode==='idle'?'idle':'active'}}}})
  await assert.rejects(p.done,{code:'EXECUTION_UNCERTAIN'})
  assert.equal(p.packets.filter(a=>a.method==='turn/start').length,1)
})

test('取消独立计时，迟到活动和查询回执不延长排空期限',async t=>{
  const controller=new AbortController()
  const p=supervisedTurn(t,{signal:controller.signal})
  p.child.stdin.removeAllListeners('end')
  p.tick(600000)
  const {id}=p.packets.at(-1)
  controller.abort()
  assert.equal(p.packets.at(-1).method,'turn/interrupt')
  p.tick(29000)
  p.send({id,result:{thread:{id:'th',status:{type:'active'}}}})
  p.message('late')
  p.tick(1000)
  p.tick(5000)
  assert.equal(p.kills(),1)
  p.tick(5000)
  await assert.rejects(p.done,{code:'EXECUTION_UNCERTAIN'})
  p.child.emit('close',1)
})
