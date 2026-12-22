// Test-only peer. No login, SDK, network, workspace access or inherited user environment.
import { createInterface } from 'node:readline'
import { basename } from 'node:path'
import { writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const mode=process.argv[2],alias=basename(process.env.HOME)
const root='private-root-'+alias
const write=packet=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...packet})+'\n')
const notify=(update,sessionId=root,extra={})=>write({method:'session/update',params:{sessionId,update,...extra}})
const message=(text,sessionId)=>notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text}},sessionId)
const child=(state,cancel=true)=>notify({sessionUpdate:'subagent_update',sessionId:'private-child',
  capabilities:cancel?{cancel:{}}:{},state:{state,...(state==='idle'?{stopReason:'end_turn'}:{})}})
const end=(stopReason='end_turn')=>write({id:3,result:{stopReason}})
const report=()=>message('报告 '+alias)
let calls=0,denied=0
assert.equal(process.env.CODEX_HOME,undefined)
assert.equal(process.env.ANTHROPIC_API_KEY,undefined)
assert.equal(process.env.CLAUDE_AGENT_ACP_PROTOCOL,'v1')
assert.throws(()=>writeFileSync('unchanged.txt','bad'),{code:'ERR_ACCESS_DENIED'})
for await (const line of createInterface({input:process.stdin})) {
  const {jsonrpc,id,method,params,result,error}=JSON.parse(line)
  assert.equal(jsonrpc,'2.0')
  if (method==='initialize') {
    assert.equal(params.protocolVersion,1)
    assert.equal(params.clientCapabilities.terminal,false)
    assert.equal(params.clientCapabilities.fs.writeTextFile,false)
    if (mode==='hang-init') continue
    write({id,result:{protocolVersion:mode==='v2'?2:1,
      agentInfo:{name:'@agentclientprotocol/claude-agent-acp',version:mode==='wrong-version'?'1.0.0':'0.119.0'},
      agentCapabilities:{loadSession:true},authMethods:mode==='auth'?[{id:'other',name:'login'}]:[],
      _meta:{jetbrains:{air:{version:1,capabilities:['asyncTasks']}}}}})
  } else if (method==='session/new') {
    assert.deepEqual(params.mcpServers,[])
    assert.equal(params.cwd.toLowerCase(),process.cwd().toLowerCase())
    if (mode==='early') message('never')
    write({id,result:{sessionId:root,cwd:mode==='bad-cwd'?process.env.HOME:params.cwd}})
  } else if (method==='session/prompt') {
    assert.equal(++calls,1)
    assert.equal(params.sessionId,root)
    assert.equal(params.prompt[0].type,'text')
    assert.ok(params.prompt[0].text.startsWith('private-'+alias))
    notify({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'private-thought'}})
    if (mode==='hang' || mode==='restart') continue
    if (mode==='malformed') {process.stdout.write('not-json\n');continue}
    if (mode==='oversize') {process.stdout.write('X'.repeat(1024*1024+1));continue}
    if (mode==='replay') {
      notify({sessionUpdate:'tool_call',toolCallId:'old',status:'in_progress'},root,{_meta:{replay:true}})
      continue
    }
    if (mode==='foreign') {message('other content','private-root-not-mine');continue}
    if (mode==='extension') {notify({sessionUpdate:'unknown_event'});continue}
    if (mode==='progress' || mode==='reuse') {
      if (mode==='progress') notify({sessionUpdate:'async_task_progress',asyncTaskId:'unclosed'})
      else {
        notify({sessionUpdate:'tool_call',toolCallId:'reused',status:'completed'})
        notify({sessionUpdate:'tool_call',toolCallId:'reused',status:'in_progress'})
      }
      report()
      end()
      setTimeout(()=>process.exit(0),50)
      continue
    }
    if (mode==='v2-receipt') {write({id,result:{messageId:'ack'}});continue}
    if (mode==='cancel' || mode==='revoked' || mode==='uncancellable') {
      child('running',mode!=='uncancellable')
      continue
    }
    if (mode==='permissions') {
      for (const [i,method] of ['session/request_permission','fs/write_text_file','terminal/create','_unknown'].entries())
        write({id:10+i,method,params:{sessionId:root,path:'unchanged.txt',content:'private-tool',options:[]}})
      continue
    }
    if (mode==='drain' || mode==='tool' || mode==='child' || mode==='background') {
      if (mode==='tool'||mode==='drain') notify({sessionUpdate:'tool_call',toolCallId:'private-tool',status:'in_progress',title:'private-tool'})
      if (mode==='child'||mode==='drain') {
        child('running')
        message('private-child-output','private-child')
      }
      if (mode==='background'||mode==='drain') notify({sessionUpdate:'async_task_spawned',asyncTaskId:'private-task'})
      report()
      end()
      if (mode==='drain') setTimeout(()=>{
        child('idle')
        notify({sessionUpdate:'tool_call_update',toolCallId:'private-tool',status:'completed'})
        notify({sessionUpdate:'async_task_state_update',asyncTaskId:'private-task',state:'completed'})
      },200)
      else setTimeout(()=>process.exit(0),50)
      continue
    }
    if (mode==='disconnect') {report();setTimeout(()=>process.exit(0),10);continue}
    if (mode==='refusal') {report();end('refusal');continue}
    if (mode==='duplicate') {report();end();end();continue}
    const bytes=Buffer.from(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:root,
      update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'报告 '+alias}}}})+'\n')
    const split=bytes.indexOf('报')+1
    process.stdout.write(bytes.subarray(0,split))
    setTimeout(()=>{process.stdout.write(bytes.subarray(split));end()},alias==='alpha'?110:30)
  } else if (method==='session/cancel') {
    if (mode==='hang') continue
    if (params.sessionId===root) {
      message('late-output')
      end('cancelled')
      if (mode==='uncancellable') child('idle',false)
    } else {
      assert.equal(params.sessionId,'private-child')
      child('idle')
    }
  } else if (method===undefined && mode==='permissions') {
    if (id===10) assert.equal(result.outcome.outcome,'cancelled')
    else assert.equal(error.code,-32601)
    if (++denied===4) {report();end()}
  } else throw new Error('unexpected client request')
}
