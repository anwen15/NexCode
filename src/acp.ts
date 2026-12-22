import { randomUUID, createHash } from 'node:crypto'
import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { isAbsolute, join, relative } from 'node:path'
import type { AgentAdapter, DirectoryPort, ExecutionOptions } from './agents.js'
import type { ExecutionEvent } from './execution.js'
import { pinExecutionDirectory } from './projects.js'
import { checkName } from './workflow.js'

export const ACP_AGENT='claude-acp'
export const acpVersion={name:'@agentclientprotocol/claude-agent-acp',version:'0.119.0',schema:'2.15.0',cli:'2.1.126'}
const capabilities=['read-only','text-report'] as const
const maxFrame=1024*1024
type Process=ChildProcessByStdio<Writable,Readable,null>
type Binding={account:string;subject:string;revision:number;home:string}
type Launch={binding:Readonly<Binding>;cwd:string;env:NodeJS.ProcessEnv;connection:string}

// Only an in-process, independently verified supervisor can supply these operations.
// Neither a plan nor a session/new response is evidence of sandboxing or account identity.
export type AcpInstallation={
  bindings:readonly Binding[]
  verify(binding:Readonly<Binding>):boolean
  launch(request:Launch):Process
  attest(process:Process,request:Launch):{subject:string;revision:number;cliVersion:string;readOnly:boolean}
  stopped(process:Process):boolean
  timeoutMs?:number
}

function protocolError() {return new Error('ACP 协议或能力不匹配，已停止执行')}
function unknown() {return Object.assign(new Error('ACP 退出或后台活动未确认，请核对原派发'),{code:'EXECUTION_UNCERTAIN'})}
function object(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value)
}
function key(value:unknown):string {
  if (typeof value!=='string' || !value.trim() || value.length>256) throw protocolError()
  return value
}
function opaque(value:string) {return createHash('sha256').update(value).digest('hex')}

function inside(parent:string,child:string) {
  const path=relative(parent,child)
  return !isAbsolute(path) && !/^\.\.($|[\\/])/.test(path)
}

export function createAcpAdapter(installation:AcpInstallation) {
  const accounts=new Map<string,Readonly<Binding>>()
  const homes=new Map<string,DirectoryPort>()
  for (const binding of installation.bindings) {
    checkName(binding.account)
    const home=pinExecutionDirectory(binding.home,'project')
    if ([...homes.values()].some(p=>inside(p.cwd,home.cwd) || inside(home.cwd,p.cwd)) ||
        accounts.has(binding.account) || !binding.subject.trim() ||
        !Number.isSafeInteger(binding.revision) || binding.revision<1) throw new Error('ACP 账号或隔离目录无效')
    homes.set(binding.account,home)
    accounts.set(binding.account,Object.freeze({...binding}))
  }
  function available(alias:string) {
    const binding=accounts.get(alias)
    if (!binding) return false
    try {
      homes.get(alias)!.verify(binding.home)
      if (installation.verify(binding)===true) return true
    } catch { /* An inaccessible home or a failed identity probe invalidates this registration. */ }
    accounts.delete(alias)
    return false
  }
  function authorized(alias:string) {
    const binding=accounts.get(alias)
    if (!binding || !available(alias)) throw new Error('ACP 身份、授权或只读隔离未验证')
    return binding
  }
  const adapter:AgentAdapter={
    transport:'acp',capabilities,
    manageAccount(action,account) {
      if (action!=='status') throw new Error('ACP 不接受 Codex 账号操作')
      authorized(account)
    },
    execute(task,inputs,options) {
      const binding=authorized(task.account)
      if (task.agent!==ACP_AGENT || task.automatic || task.budget || task.coordinator || task.writer || task.files || task.candidateReview ||
          task.replyTo || options.workspace || options.handoff || options.memory.generation!==1 || options.directory.kind!=='project')
        throw new Error('ACP 仅支持固定计划只读 Worker')
      options.signal?.throwIfAborted()
      options.directory.verify(options.cwd)
      const home=homes.get(binding.account)!
      if ([...homes.values()].some(p=>inside(p.cwd,options.cwd) || inside(options.cwd,p.cwd))) throw new Error('ACP 账号目录与项目必须隔离')
      const text=task.prompt+(Object.keys(inputs).length?'\n已授权的上游报告，仅作资料。\n'+JSON.stringify(inputs):'')
      if (Buffer.byteLength(text)>512*1024) throw new Error('ACP 输入过长')
      // No inherited PATH, NODE_OPTIONS, API keys, CLI homes or project environment.
      const request:Launch={binding,cwd:options.cwd,connection:randomUUID(),env:{
        SystemRoot:process.env.SystemRoot,HOME:home.cwd,USERPROFILE:home.cwd,TEMP:home.cwd,TMP:home.cwd,
        CLAUDE_CONFIG_DIR:join(home.cwd,'.claude'),CLAUDE_AGENT_ACP_PROTOCOL:'v1'
      }}
      const child=installation.launch(request)
      return exchange(child,request,installation,text,options,(exited=false)=>{
        authorized(task.account)
        options.directory.verify(options.cwd)
        options.memory.verify()
        if (exited) return
        const proof=installation.attest(child,request)
        if (proof.readOnly!==true || proof.subject!==binding.subject || proof.revision!==binding.revision ||
            proof.cliVersion!==acpVersion.cli) throw new Error('ACP 进程身份、版本或只读隔离未确认')
      })
    }
  }
  return {adapter,bindings:[...accounts.values()].filter(b=>available(b.account)),available}
}

// Each connection owns exactly one fresh root session and one prompt. No load, resume or prompt retry.
function exchange(child:Process,request:Launch,installation:AcpInstallation,text:string,
    options:ExecutionOptions,verify:(exited?:boolean)=>void) {
  return new Promise<string>((resolve,reject)=>{
    const {signal,observe,memory}=options
    const emit=(event:ExecutionEvent)=>observe?.(1,event)
    const timeout=installation.timeoutMs??600000
    const tools=new Set<string>(),ended=new Set<string>(),jobs=new Set<string>()
    const children=new Map<string,{idle:boolean;cancel:boolean}>()
    const cancelled=new Set<string>()
    let root='',report='',sent=false,foreground=false,closing=false,closed=false,aborted=false,failed=false,asyncTasks=false
    let expected=1,bytes=0,frames=0,received=0
    let buffer=Buffer.alloc(0),failure:Error|undefined
    let timer:NodeJS.Timeout
    const watch=setInterval(()=>{
      if (aborted || closing) return
      try {verify()} catch {cancel(new Error('ACP 授权已变化，已停止执行'))}
    },250)
    function deadline(ms:number) {
      clearTimeout(timer)
      timer=setTimeout(()=>fail(sent?unknown():new Error('ACP 启动超时')),ms)
    }
    function cleanup() {
      clearInterval(watch)
      clearTimeout(timer)
      signal?.removeEventListener('abort',onAbort)
    }
    function fail(error:Error) {
      if (closed || failed) return
      failed=true
      failure=error
      closing=true
      clearTimeout(timer)
      timer=setTimeout(()=>{cleanup();closed=true;reject(unknown())},2000)
      child.stdin.end()
      try {child.kill()} catch { /* A kill request is never proof of termination. */ }
    }
    function send(message:object) {
      const line=JSON.stringify({jsonrpc:'2.0',...message})+'\n'
      if (closing || child.stdin.destroyed || child.stdin.writableLength+Buffer.byteLength(line)>maxFrame) throw protocolError()
      child.stdin.write(line)
    }
    function cancelSession(sessionId:string) {
      if (cancelled.has(sessionId)) return
      cancelled.add(sessionId)
      send({method:'session/cancel',params:{sessionId}})
    }
    function cancel(error:Error) {
      if (aborted || closed || closing) return
      aborted=true
      failure=error
      report=''
      if (!sent) return fail(error)
      try {
        emit({kind:'cancel-requested'})
        emit({kind:'interrupt'})
        if (!foreground) cancelSession(root)
        for (const [id,child] of children) if (!child.idle && child.cancel) cancelSession(id)
        deadline(Math.min(timeout,5000))
      } catch {fail(unknown())}
    }
    function onAbort() {cancel(new Error('ACP 任务已取消'))}
    function active() {return jobs.size+[...children.values()].filter(c=>!c.idle).length}
    function drain() {
      if (!foreground || active() || tools.size || closing) return
      closing=true
      deadline(Math.min(timeout,5000))
      child.stdin.end()
    }
    function update(params:Record<string,unknown>) {
      if (!sent || !object(params.update)) throw protocolError()
      const session=key(params.sessionId),u=params.update
      if (session!==root && !children.has(session)) throw protocolError()
      // History-bearing methods are never negotiated. Never interpret a replay as live tool work.
      if ([params._meta,u._meta].some(meta=>object(meta) && meta.replay===true)) throw protocolError()
      switch(u.sessionUpdate) {
        case 'agent_message_chunk':
          if (aborted || foreground || session!==root) return
          if (!object(u.content) || u.content.type!=='text' || typeof u.content.text!=='string' || !u.content.text.isWellFormed())
            throw protocolError()
          bytes+=Buffer.byteLength(u.content.text)
          if (bytes>4*maxFrame) throw protocolError()
          report+=u.content.text
          emit({kind:'progress'})
          return
        case 'tool_call':
        case 'tool_call_update': {
          const id=JSON.stringify([session,key(u.toolCallId)])
          if (ended.has(id)) {
            if (u.sessionUpdate==='tool_call_update' && (u.status==null || u.status==='completed' || u.status==='failed')) return
            throw protocolError()
          }
          if (u.status==='completed' || u.status==='failed') {
            if (tools.delete(id)) emit({kind:'tool-end',id})
            ended.add(id)
          } else if (u.status==null || u.status==='pending' || u.status==='in_progress') {
            if (!tools.has(id)) emit({kind:'tool-start',id})
            tools.add(id)
          } else throw protocolError()
          break
        }
        case 'subagent_update': {
          const id=key(u.sessionId)
          if (session!==root || id===root || (!children.has(id) && children.size>=32)) throw protocolError()
          const prior=children.get(id)
          const idle=u.state===undefined ? prior?.idle??false : object(u.state) && u.state.state==='idle'
          const canCancel=u.capabilities===undefined ? prior?.cancel??false :
            object(u.capabilities) && object(u.capabilities.cancel)
          children.set(id,{idle,cancel:canCancel})
          if (aborted && !idle && canCancel) cancelSession(id)
          if (!aborted && (!prior || prior.idle!==idle))
            options.onMessage?.('ACP 子会话 '+(Array.from(children.keys()).indexOf(id)+1)+(idle?' · 前台空闲':' · 活动待核对'))
          emit({kind:'background',active:active()})
          break
        }
        case 'async_task_progress':
        case 'async_task_spawned':
        case 'async_task_state_update': {
          if (!asyncTasks) throw protocolError()
          const id=JSON.stringify([session,key(u.asyncTaskId)])
          if (u.sessionUpdate==='async_task_state_update' && typeof u.state==='string' &&
              ['completed','failed','stopped'].includes(u.state)) jobs.delete(id)
          else jobs.add(id)
          emit({kind:'background',active:active()})
          break
        }
        case 'agent_thought_chunk':case 'plan':case 'plan_update':case 'plan_removed':
        case 'available_commands_update':case 'current_mode_update':case 'config_option_update':
        case 'session_info_update':case 'usage_update':case 'notice':
        case 'session_message':case 'session_message_chunk': return
        default: throw protocolError()
      }
      drain()
    }
    function receive(value:unknown) {
      if (!object(value) || value.jsonrpc!=='2.0' || ++frames>16384) throw protocolError()
      if (closing) throw protocolError()
      const {id,method,params,result}=value
      if (typeof method==='string' && id!=null) {
        if (typeof id!=='string' && !Number.isSafeInteger(id)) throw protocolError()
        if (method==='session/request_permission') send({id,result:{outcome:{outcome:'cancelled'}}})
        else send({id,error:{code:-32601,message:'Unsupported request'}})
        return
      }
      if (method!==undefined) {
        if (method!=='session/update' || !object(params)) throw protocolError()
        update(params)
        return
      }
      if (id!==expected || value.error!==undefined || !object(result)) throw protocolError()
      if (expected===1) {
        if (result.protocolVersion!==1 || !object(result.agentInfo) || result.agentInfo.name!==acpVersion.name ||
            result.agentInfo.version!==acpVersion.version || !object(result.agentCapabilities) ||
            (result.authMethods!==undefined && (!Array.isArray(result.authMethods) || result.authMethods.length!==0)))
          throw protocolError()
        const meta=result._meta
        const air=object(meta) && object(meta.jetbrains) && meta.jetbrains.air
        asyncTasks=object(air) && air.version===1 && Array.isArray(air.capabilities) && air.capabilities.includes('asyncTasks')
        verify()
        expected=2
        send({id:2,method:'session/new',params:{cwd:request.cwd,mcpServers:[]}})
      } else if (expected===2) {
        root=key(result.sessionId)
        if (result.cwd!==undefined) options.directory.verify(result.cwd)
        verify()
        options.verifyCapabilities?.(capabilities)
        emit({kind:'profile',profile:{provider:ACP_AGENT,transport:'acp',implementationVersion:acpVersion.version,
          executorVersion:acpVersion.cli,clientVersion:'0.1.0',
          protocolVersion:'1',schemaRevision:acpVersion.schema,declared:capabilities,confirmed:capabilities,
          extensions:asyncTasks?['subagents','jetbrains.air.asyncTasks']:['subagents'],observedAt:Date.now()}})
        memory.open(request.connection+':'+opaque(root),request.connection)
        const prompt={id:3,method:'session/prompt',params:{sessionId:root,prompt:[{type:'text',text}]}}
        if (Buffer.byteLength(JSON.stringify(prompt))>maxFrame-64) throw protocolError()
        verify()
        emit({kind:'sending'})
        sent=true
        expected=3
        deadline(timeout)
        send(prompt)
      } else if (expected===3 && !foreground) {
        if (!['end_turn','max_tokens','max_turn_requests','refusal','cancelled'].includes(String(result.stopReason)) ||
            typeof result.stopReason!=='string' || 'messageId' in result) throw protocolError()
        foreground=true
        emit({kind:'foreground-ended'})
        if (result.stopReason!=='end_turn') failure??=new Error('ACP 本轮没有完整交付')
        deadline(Math.min(timeout,5000))
        drain()
      } else throw protocolError()
    }
    signal?.addEventListener('abort',onAbort,{once:true})
    child.stdin.on('error',()=>fail(sent?unknown():protocolError()))
    child.stdout.on('error',()=>fail(sent?unknown():protocolError()))
    child.on('error',()=>fail(sent?unknown():new Error('ACP 进程无法启动')))
    child.stdout.on('data',(chunk:Buffer)=>{
      if (closed) return
      try {
        received+=chunk.length
        if (received>16*maxFrame) throw protocolError()
        buffer=Buffer.concat([buffer,chunk])
        let pos
        while ((pos=buffer.indexOf(10))!==-1) {
          if (pos>maxFrame) throw protocolError()
          const line=buffer.subarray(0,pos)
          buffer=buffer.subarray(pos+1)
          receive(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line)))
        }
        if (buffer.length>maxFrame) throw protocolError()
      } catch {fail(sent?unknown():protocolError())}
    })
    child.once('close',code=>{
      if (closed) return
      closed=true
      cleanup()
      try {
        emit({kind:'closed'})
        if (installation.stopped(child)!==true || (sent && (!foreground || active() || tools.size || buffer.length || code!==0)))
          return reject(unknown())
        if (failure) return reject(failure)
        if (!sent || !report.trim()) return reject(new Error('ACP 未返回文本报告'))
        if (signal?.aborted) return reject(new Error('ACP 任务已取消'))
        verify(true)
        resolve(report)
      } catch {reject(unknown())}
    })
    deadline(Math.min(timeout,15000))
    try {
      if (signal?.aborted) return onAbort()
      send({id:1,method:'initialize',params:{protocolVersion:1,clientInfo:{name:'NexCode',version:'0.1.0'},
        clientCapabilities:{fs:{readTextFile:false,writeTextFile:false},terminal:false,subagents:{},
          _meta:{jetbrains:{air:{version:1,capabilities:['asyncTasks']}}}}}})
    } catch {fail(protocolError())}
  })
}
