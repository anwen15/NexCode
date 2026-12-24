import childProcess, { type ChildProcessByStdio, type SpawnSyncReturns } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'

export type CliProcess = ChildProcessByStdio<Writable,Readable,null>
type Context = { cwd:string; env:NodeJS.ProcessEnv }
type Command = Context & { timeoutMs:number; maxBytes?:number }
type RunOptions = Command & { signal?:AbortSignal; capture?:boolean }

// Bind executables in trusted adapters. This is not an IPC or task-plan command.
export interface ExternalCli {
  run(args:readonly string[],options:RunOptions):Promise<{code:number|null;stdout:string}>
  open(args:readonly string[],options:Context):CliProcess
  runSync(args:readonly string[],options:Command):SpawnSyncReturns<string>
}

const maxOutput = 1024*1024

export function externalCli(executable:string):ExternalCli {
  return {
    open(args,{cwd,env}) {
      return childProcess.spawn(executable,args,{
        cwd,env,windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']
      })
    },
    runSync(args,{cwd,env,timeoutMs,maxBytes=maxOutput}) {
      return childProcess.spawnSync(executable,args,{
        cwd,env,windowsHide:true,shell:false,encoding:'utf8',timeout:timeoutMs,maxBuffer:maxBytes
      })
    },
    async run(args,{cwd,env,timeoutMs,signal,capture=false,maxBytes=maxOutput}) {
      signal?.throwIfAborted()
      const child=childProcess.spawn(executable,args,{
        cwd,env,windowsHide:true,shell:false,stdio:capture ? ['ignore','pipe','ignore'] : 'ignore'
      })
      return new Promise((resolve,reject)=>{
        let failure:string|undefined
        let escalation:NodeJS.Timeout|undefined
        const chunks:Buffer[]=[]
        let size=0
        function stop(code:string) {
          if (failure) return
          failure=code
          escalation=setTimeout(()=>child.kill('SIGKILL'),1500)
          child.kill()
        }
        const abort=()=>stop('ABORT_ERR')
        const timer=setTimeout(()=>stop('ETIMEDOUT'),timeoutMs)
        signal?.addEventListener('abort',abort,{once:true})
        child.once('error',(error:NodeJS.ErrnoException)=>{ failure ??= error.code ?? 'CLI_START' })
        if (capture) {
          child.stdout!.on('error',()=>stop('CLI_OUTPUT'))
          child.stdout!.on('data',(chunk:Buffer)=>{
            if (failure) return
            size+=chunk.length
            if (size>maxBytes) return stop('ENOBUFS')
            chunks.push(chunk)
          })
        }
        // Keep claims until close, even when cancellation or timeout came first.
        child.once('close',code=>{
          clearTimeout(timer)
          clearTimeout(escalation)
          signal?.removeEventListener('abort',abort)
          if (failure) reject(Object.assign(new Error('外部命令未完成'),{code:failure}))
          else resolve({code,stdout:Buffer.concat(chunks).toString('utf8')})
        })
      })
    }
  }
}
