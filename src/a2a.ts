import { request } from 'node:http'
import type { ArtifactRef } from './artifacts.js'

export type ReviewRequest={dispatchId:string;epoch:number;input:ArtifactRef;grantVersion:number}
export type Operation='send'|'input'|'cancel'|'get'|'subscribe'
export type ReviewService={
  project:string;service:string;tenant:string;endpoint:string;principal:string
  grantVersion:number;policyVersion:number;expiresAt:number
  skill:'review-test-counts';material:'passed-failed';immediate:boolean
  costLimit:number;budget:number;parallel:number;retentionMs:number;reconcileMs:number
  card:{supportedInterfaces:{url:string;protocolBinding:string;protocolVersion:string}[]
    skills:{id:string}[];capabilities:{streaming?:boolean}}
  // Host-owned, synchronous checks. Never reuse a coordinator's credentials.
  authorize(request:ReviewRequest,operation:Operation|'accept'|'review'|'rebind'|'settlement',currentEpoch:number):boolean
  // Only verified final receipts from the trusted service, never user-entered amounts.
  settlement?(delegationId:string,messageId:string,remoteId:string|null):{
    delegationId:string;messageId:string;remoteId:string|null;cost:number;receipt:string
  }|undefined
  credential():string
  enabled:boolean
}
export function invalid():never {throw new Error('A2A 服务契约或响应无效')}
export class AccessError extends Error {
  constructor(readonly status:number) {super('A2A 任务不可访问')}
}
export function validateService(s:ReviewService) {
  const url=new URL(s.endpoint)
  if (url.protocol!=='http:' || url.hostname!=='127.0.0.1' || !url.port || url.username || url.password ||
      url.search || url.hash || url.href!==s.endpoint || s.skill!=='review-test-counts' || s.material!=='passed-failed' ||
      ![s.service,s.tenant,s.principal].every(v=>typeof v==='string' && /^[A-Za-z0-9_.-]{1,80}$/.test(v)) ||
      ![s.costLimit,s.budget,s.parallel,s.retentionMs,s.reconcileMs,s.grantVersion,s.policyVersion,s.expiresAt]
        .every(n=>Number.isSafeInteger(n) && n>0) || s.reconcileMs>=s.retentionMs ||
      !s.card.skills.some(v=>v.id===s.skill) ||
      !s.card.supportedInterfaces.some(i=>i.protocolBinding==='JSONRPC' && i.protocolVersion==='1.0' && i.url===s.endpoint)) invalid()
}

type Obj=Record<string,unknown>
function obj(value:unknown):Obj {
  if (!value || typeof value!=='object' || Array.isArray(value)) invalid()
  return value as Obj
}
function key(value:unknown) {
  if (typeof value!=='string' || !value.trim() || value.length>256 || !value.isWellFormed()) invalid()
  return value
}
const maxText=64*1024
function text(value:unknown) {
  if (!Array.isArray(value) || !value.length || value.length>256) invalid()
  const body=value.map(item=>{
    const part=obj(item)
    if (typeof part.text!=='string' || !part.text.isWellFormed() || Object.keys(part).some(k=>k!=='text' && k!=='mediaType') ||
        (part.mediaType!==undefined && part.mediaType!=='text/plain')) invalid()
    return part.text
  }).join('')
  if (!body.length || Buffer.byteLength(body)>maxText) invalid()
  return body
}
const states=['submitted','working','input-required','auth-required','completed','failed','canceled','rejected'] as const
type RemoteState=typeof states[number]
export type Task={id:string;contextId:string;state:RemoteState;artifacts?:unknown}
function task(value:unknown):Task {
  const t=obj(value)
  const state=states.find(v=>'TASK_STATE_'+v.toUpperCase().replace('-','_')===obj(t.status).state)
  if (!state) invalid()
  return {id:key(t.id),contextId:key(t.contextId),state,artifacts:t.artifacts}
}
export function completeReport(t:Task) {
  if (!Array.isArray(t.artifacts) || t.artifacts.length!==1) invalid()
  const a=obj(t.artifacts[0])
  if ('append' in a || 'lastChunk' in a || 'uri' in a) invalid()
  return {id:key(a.artifactId),body:text(a.parts)}
}

export type Reply={task:Task}|{message:{id:string;body:string}}|{stream:true}
function resultOf(data:string,id:string) {
  const rpc=obj(JSON.parse(data))
  if (rpc.jsonrpc!=='2.0' || rpc.id!==id || 'error' in rpc) invalid()
  return obj(rpc.result)
}
function decode(data:string,id:string,operation:Operation):Reply {
  const result=resultOf(data,id)
  if (operation==='get' || operation==='cancel') return {task:task(result)}
  if (('task' in result)===('message' in result)) invalid()
  if ('task' in result) return {task:task(result.task)}
  const message=obj(result.message)
  if (operation!=='send' || message.role!=='ROLE_AGENT' || message.taskId!=null) invalid()
  const body=text(message.parts)
  if (!body.trim()) invalid()
  return {message:{id:key(message.messageId),body}}
}

type Binding={remote_id:string|null;context_id:string|null}
export type PartialReport={id:string;body:string;last:boolean}
// No portable fragment sequence exists in 1.0. Streamed bytes are provisional.
// Even a lastChunk is never published without the complete GetTask snapshot.
function streamReader(binding:Binding,id:string,stage:(p:PartialReport)=>void) {
  let first=true,buffer='',count=0,prior:PartialReport|undefined
  return (chunk:string)=>{
    buffer+=chunk
    let match
    while ((match=/\r?\n\r?\n/.exec(buffer))) {
      const block=buffer.slice(0,match.index)
      buffer=buffer.slice(match.index+match[0].length)
      const lines=block.split(/\r?\n/).filter(l=>l.startsWith('data:'))
      if (!lines.length) continue
      if (++count>256) invalid()
      const event=resultOf(lines.map(l=>l.slice(5)).join('\n'),id)
      if (['task','message','artifactUpdate','statusUpdate'].filter(k=>k in event).length!==1) invalid()
      if (first) {
        const snap=task(event.task)
        if (snap.id!==binding.remote_id || snap.contextId!==binding.context_id) invalid()
        first=false
        if (!['submitted','working'].includes(snap.state)) return true
        continue
      }
      const update=obj(event.artifactUpdate??event.statusUpdate)
      if (update.taskId!==binding.remote_id || update.contextId!==binding.context_id) invalid()
      if ('statusUpdate' in event) {
        if (!['TASK_STATE_SUBMITTED','TASK_STATE_WORKING'].includes(String(obj(update.status).state))) return true
        continue
      }
      const a=obj(update.artifact),artifact=key(a.artifactId)
      if ((update.append!=null && typeof update.append!=='boolean') ||
          (update.lastChunk!=null && typeof update.lastChunk!=='boolean') ||
          (update.append && (!prior || prior.id!==artifact || prior.last))) invalid()
      const body=(update.append?prior!.body:'')+text(a.parts)
      if (Buffer.byteLength(body)>maxText) invalid()
      prior={id:artifact,body,last:update.lastChunk===true}
      stage(prior)
    }
    return false
  }
}

const methods={send:'SendMessage',get:'GetTask',subscribe:'SubscribeToTask',cancel:'CancelTask',input:'SendMessage'}
export function packet(tenant:string,operation:Operation,id:string,binding:Binding,summary?:string) {
  const initial=operation==='send'
  const params=initial || operation==='input' ? {
    tenant,message:{messageId:id,role:'ROLE_USER',...(initial?{}:{taskId:binding.remote_id,contextId:binding.context_id}),
      parts:[{text:initial?summary:'Continue reviewing only the previously supplied test counts.'}]},
    configuration:{returnImmediately:true,acceptedOutputModes:['text/plain']}
  } : {tenant,id:binding.remote_id}
  return JSON.stringify({jsonrpc:'2.0',id,method:methods[operation],params})
}

// Exactly one HTTP request per committed attempt. No fetch redirects, auth refresh or pooled socket retries.
export function exchange(s:ReviewService,operation:Operation,id:string,binding:Binding,payload:string,
    signal:AbortSignal,timeout:number,stage:(p:PartialReport)=>void):Promise<Reply> {
  return new Promise((resolve,reject)=>{
    const endpoint=s.endpoint
    const token=s.credential()
    if (typeof token!=='string' || !token.trim() || /[\r\n]/.test(token)) invalid()
    const streaming=operation==='subscribe'
    const accept=streaming?'text/event-stream':'application/json'
    const req=request(endpoint,{method:'POST',agent:false,signal,headers:{
      'A2A-Version':'1.0','Content-Type':'application/json',Accept:accept,Authorization:'Bearer '+token
    }})
    const timer=setTimeout(()=>req.destroy(new Error('A2A 请求超时')),Math.min(timeout,5000))
    req.once('error',reject)
    req.once('close',()=>clearTimeout(timer))
    req.once('response',async res=>{
      try {
        if (res.statusCode && [401,403,404,410].includes(res.statusCode)) throw new AccessError(res.statusCode)
        if (res.statusCode!==200 || res.headers['content-type']?.split(';')[0].trim()!==accept) invalid()
        const decoder=new TextDecoder('utf-8',{fatal:true})
        const consume=streamReader(binding,id,stage)
        let size=0,body=''
        for await (const chunk of res) {
          size+=chunk.length
          if (size>512*1024) invalid()
          const delta=decoder.decode(chunk,{stream:true})
          if (streaming) {
            if (consume(delta)) return resolve({stream:true})
          } else body+=delta
        }
        if (!res.complete || !size) invalid()
        body+=decoder.decode()
        resolve(streaming?{stream:true}:decode(body,id,operation))
      } catch (error) {reject(error)}
      finally {res.destroy();clearTimeout(timer)}
    })
    req.end(payload)
  })
}
