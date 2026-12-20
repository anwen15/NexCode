// Manual integration probe. Only a loopback model fixture is used, never a managed account.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import childProcess from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { RuntimeHost } from '../src/host.js'
import { runCodex } from '../src/codex.js'
import { registerProject } from '../src/projects.js'

const dir=mkdtempSync(join(tmpdir(),'nexcode-offline-'))
let generation=0,total=0
const mock=createServer(async(req,res)=>{
  const body=[]
  for await (const chunk of req) body.push(chunk)
  if (!req.url.endsWith('/responses')) {res.writeHead(404);res.end();return}
  const input=JSON.parse(Buffer.concat(body))
  const text=input.input.flatMap(x=>Array.isArray(x.content)?x.content.map(c=>c.text):[]).join('\n')
  const request=text.match(/requestId 为 ([0-9a-f-]{36})/)?.[1]
  const ack=text.match(/\{"ticket":"[^\n]+?\}$/m)?.[0]
  const confirmed=input.input.some(x=>x.type==='function_call_output' && JSON.stringify(x).includes('已确认，可以继续'))
  const id='resp_'+(++total)
  const call=(name,args)=>({type:'function_call',call_id:'call_'+total,id:'fc_'+total,name,arguments:JSON.stringify(args),status:'completed'})
  let item,tokens=5000
  if (ack && !confirmed) item=call('nexcode_confirm_context',JSON.parse(ack))
  else if (generation<=3) {
    tokens=71000
    item=call('nexcode_save_context',{requestId:request??'not-yet-authorized',goal:'fixture',
      completed:['step'],decisions:[],pending:['check'],inFlight:[],evidence:['fixture'],nextAction:'check'})
  } else item={type:'message',id:'msg_1',status:'completed',role:'assistant',phase:'final_answer',
    content:[{type:'output_text',text:'fixture complete',annotations:[]}]}
  if (total>22) {res.writeHead(400);res.end();return}
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'})
  const event=(type,fields)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n')
  event('response.created',{response:{id,status:'in_progress'}})
  await delay(120)
  event('response.output_item.added',{output_index:0,item:{...item,status:'in_progress',...(item.type==='message'?{content:[]}:{arguments:''})}})
  event('response.output_item.done',{output_index:0,item})
  event('response.completed',{response:{id,status:'completed',output:[item],usage:{
    input_tokens:tokens-10,output_tokens:10,total_tokens:tokens,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}})
  res.end()
})
await new Promise(resolve=>mock.listen(0,'127.0.0.1',resolve))
const spawn=childProcess.spawn
const children=new Set()
childProcess.spawn=(file,args,opts)=>{
  assert.equal(file,'codex')
  const home=join(dir,'home'+(++generation))
  mkdirSync(home)
  const env={PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,USERPROFILE:home,HOME:home,CODEX_HOME:home,
    NO_PROXY:'127.0.0.1,localhost',TMP:dir,TEMP:dir}
  writeFileSync(join(home,'config.toml'),`model = "gpt-5.4"
model_provider = "local_fixture"
model_context_window = 100000
model_auto_compact_token_limit = 90000
[model_providers.local_fixture]
name = "Fixture"
base_url = "http://127.0.0.1:${mock.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
requires_openai_auth = false
`)
  const child=spawn(file,args,{...opts,cwd:dir,env})
  children.add(child)
  child.on('close',()=>children.delete(child))
  return child
}
const host=new RuntimeHost({resolveAgent:()=>({manageAccount(){},execute:runCodex})})
try {
  const project=registerProject(host.db,dir)
  const {id}=host.submit(project,{kind:'run',requestId:'test',text:'test',plan:{tasks:[{id:'test',account:'fixture',prompt:'fixture'}]}})
  for(let i=0;i<1800;i++) {
    await delay(80)
    const s=host.state(project,id,{tasks:[]}).session
    if (s.status==='running' && s.tasks[0].status!=='uncertain') continue
    console.log('result',s.status,s.tasks[0].error,s.tasks[0].context)
    assert.equal(s.tasks[0].output,'fixture complete')
    assert.equal(s.tasks[0].context.generation,4)
    assert.equal(host.db.get("SELECT count(*) n FROM mem_rotations WHERE phase='confirmed'").n,3)
    assert.equal(host.db.get('SELECT count(*) n FROM reports').n,1)
    break
  }
  assert.equal(host.db.get('SELECT count(*) n FROM reports').n,1)
} finally {
  host.close()
  childProcess.spawn=spawn
  await Promise.all([...children].map(c=>new Promise(resolve=>{
    c.once('close',resolve)
    c.kill()
  })))
  mock.closeAllConnections()
  mock.close()
  // Windows helpers can hold a temporary profile open briefly after app-server exits.
  await rm(dir,{recursive:true,force:true,maxRetries:15,retryDelay:300})
}
