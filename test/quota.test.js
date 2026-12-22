import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { readLimits, quotaView, inventory, readObservation } from '../dist/backend/src/quota.js'
import { readIdentity } from '../dist/backend/src/codex.js'
import { getAgent, checkCapabilities } from '../dist/backend/src/agents.js'

const fiveHours={usedPercent:26,windowDurationMins:300,resetsAt:2000000000}
const week={usedPercent:64,windowDurationMins:10080,resetsAt:2000060000}

test('按计量项读取多个窗口，兼容旧版且不重复计算镜像，拒绝畸形字段',()=>{
  const limits=readLimits({rateLimits:{primary:week},rateLimitsByLimitId:{
    codex:{primary:fiveHours,secondary:week},
    review:{primary:week,rateLimitReachedType:'workspace_owner_usage_limit_reached'},
    bad:{primary:{...week,usedPercent:110}},invalid:{secondary:{usedPercent:13}},
    wrong:{limitId:'codex',primary:week}
  }})
  assert.deepEqual(limits.buckets.map(b=>b.limitId),['codex','review'])
  assert.deepEqual(limits.buckets[0].windows.map(w=>w.usedPercent),[26,64])
  assert.equal(limits.buckets[1].reason,'workspace_owner_usage_limit_reached')
  assert.ok(limits.partial)
  assert.equal(readLimits({rateLimits:{primary:week}}).buckets[0].limitId,'codex')
  assert.equal(readLimits({rateLimits:{primary:{...week,usedPercent:'100'}}}),null)
  assert.equal(readLimits({rateLimits:{primary:{...week,resetsAt:Date.now()}}}),null)
})

test('忽略观测中的非清单字段，拒绝损坏的已存额度窗口',()=>{
  assert.equal(readObservation({loggedIn:'true'}),null)
  const sample=readObservation({loggedIn:true,inventory:{
    model:'test',effort:'medium',models:['test',null],privateField:'private',
    servers:[{name:'docs',connected:true,tools:3,token:'secret'}]
  }})
  assert.deepEqual(sample.inventory,{model:'test',effort:'medium',models:['test'],servers:[{name:'docs',connected:true,tools:3}]})
  const account={version:1,observation_json:JSON.stringify({bindingVersion:1,buckets:[{limitId:'codex',windows:[{}]}]})}
  assert.throws(()=>quotaView(account),/额度观测记录无效/)
})

test('重置时间按秒处理，到期后标记过期，换绑后读不到旧快照',()=>{
  const a={version:4,observation_json:JSON.stringify({bindingVersion:4,
    buckets:readLimits({rateLimits:{primary:fiveHours}}).buckets})}
  assert.equal(quotaView(a,1999999999999).status,'observed')
  assert.equal(quotaView(a,2000000000000).status,'expired')
  assert.equal(quotaView({...a,version:5}),null)
})

test('模型和 MCP 只保存清单摘要，未知连接不授予权限',()=>{
  const info=inventory([{id:'m1'},{id:'m1'},{id:'hidden',hidden:true}],
    [{name:'docs',runtimeStatus:'connected',authStatus:'oAuth',tools:{lookup:{description:'private'}}},
     {name:'disabled',runtimeStatus:'connected',authStatus:'notLoggedIn',tools:{},httpUrl:'private'}])
  assert.deepEqual(info.models,['m1'])
  assert.deepEqual(inventory([{id:'row',model:'slug'},{id:'secret',model:'other',hidden:true}],[]).models,['slug'])
  assert.deepEqual(info.servers.map(s=>s.connected),[true,false])
  assert.doesNotMatch(JSON.stringify(info),/private|lookup|oAuth/)
  assert.throws(()=>checkCapabilities({id:'t',agent:'codex',requires:['mcp:docs']},getAgent()),/未支持/)
})

test('同一账号连接上先读取身份，再核验额度、模型分页和 MCP，单项失败保留其他结果',async t=>{
  const requests=[]
  t.mock.method(childProcess,'spawn',()=>{
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
    child.stdin.on('data',data=>{
      const {id,method,params}=JSON.parse(data)
      requests.push(method)
      if (id==null) return
      let result={}
      if (method==='account/read') result={account:{type:'chatgpt'},userId:'a'}
      if (method==='model/list') result=params.cursor ? {data:[{id:'second'}]} : {data:[{id:'first'}],nextCursor:'next'}
      if (method==='account/rateLimits/read') result={rateLimits:{primary:week}}
      const packet=method==='mcpServerStatus/list'?{id,error:{message:'private'}}:{id,result}
      setImmediate(()=>child.stdout.write(JSON.stringify(packet)+'\n'))
    })
    child.stdin.on('end',()=>child.emit('close',0))
    return child
  })
  const view=await readIdentity('work','full')
  assert.deepEqual(requests,['initialize','initialized','account/read','account/rateLimits/read','model/list','mcpServerStatus/list','model/list'])
  assert.deepEqual(view.inventory,{models:['first','second'],servers:null})
  assert.deepEqual(view.limits.rateLimits.primary,week)
  assert.equal(view.loggedIn,true)
  assert.doesNotMatch(JSON.stringify(view),/private/)
})
