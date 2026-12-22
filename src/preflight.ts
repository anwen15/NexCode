import type { Store } from './store.js'
import type { AgentAdapter } from './agents.js'
import type { Baseline } from './domain.js'
import type { Repository } from './projects.js'
import type { ChangeSet } from './worktrees.js'
import { Worker } from 'node:worker_threads'

export type ProbeResult={baselines:Baseline[];changes?:ChangeSet}
export type Check={key:string;adapter:AgentAdapter;account:string}

export class Preflight {
  private readonly active=new Map<string,Promise<void>>()
  private readonly waiting:(()=>void)[]=[]
  private slots=0
  private readonly stop=new AbortController()
  readonly requests=new Map<string,Promise<{id:string}>>()

  get busy() {return this.slots>0 || this.requests.size>0}
  close() { this.stop.abort() }

  // Bound account processes and repository workers across all desktop clients.
  private async limited<T>(run:(signal:AbortSignal)=>Promise<T>):Promise<T> {
    const {signal}=this.stop
    if (this.slots===4) await new Promise<void>(resolve=>this.waiting.push(resolve))
    else this.slots++
    try {
      signal.throwIfAborted()
      return await run(signal)
    } finally {
      const next=this.waiting.shift()
      if (next) next()
      else this.slots--
    }
  }

  status({key,adapter,account}:Check) {
    const pending=this.active.get(key)
    if (pending) return pending
    const promise=this.limited(async signal=>{
      await adapter.manageAccount('status',account,{signal})
      signal.throwIfAborted()
    }).finally(()=>this.active.delete(key))
    this.active.set(key,promise)
    return promise
  }

  probe(db:Store,repos:Repository[],development:string|undefined,demo:boolean) {
    return this.limited(signal=>new Promise<ProbeResult>((resolve,reject)=>{
      // The existing Git inspection is synchronous inside its own short-lived
      // worker only. Wait for exit as well as the message before recycling a slot.
      const worker=new Worker(new URL('./repository-probe.js',import.meta.url),{
        workerData:{dir:db.dir,repos,development,demo},execArgv:[]
      })
      let result:ProbeResult|undefined, failure:Error|undefined
      const stop=()=>{
        failure=new Error(signal.aborted?'预检已取消':'仓库预检超时')
        void worker.terminate()
      }
      const timer=setTimeout(stop,30000)
      signal.addEventListener('abort',stop,{once:true})
      worker.once('message',value=>{result=value})
      worker.once('error',()=>{failure??=new Error('仓库预检失败，请核对 Git、基线与文件权限')})
      worker.once('exit',code=>{
        clearTimeout(timer)
        signal.removeEventListener('abort',stop)
        if (failure || code || !result) reject(failure??new Error('未取得仓库基线'))
        else resolve(result)
      })
    }))
  }
}
