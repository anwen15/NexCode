import childProcess, { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { AccountImport, ImportResult, Packet } from '../shared/contracts.js'
import { accountEnv, codexEnvironment, fileAuthMarker, manageAccount } from './codex.js'
import type { Connection } from './protocol.js'
import { readAuth, readCockpit, ProtectedCockpitAccount, type CockpitSelection } from './login-files.js'
import { checkName } from './workflow.js'

function localHome() {
  const home=process.env.CODEX_HOME || join(homedir(),'.codex')
  if (!isAbsolute(home)) throw new Error('本机 Codex 目录无效')
  return resolve(home)
}

// Discovery never exports a credential or runs a model. A file is only a candidate until confirmed.
export async function detectLogin():Promise<NonNullable<Packet['localLogin']>> {
  try {
    const home=localHome()
    const folder=lstatSync(home,{throwIfNoEntry:false})
    if (!folder) return 'none'
    if (!folder.isDirectory() || folder.isSymbolicLink()) return 'unavailable'
    const file=lstatSync(join(home,'auth.json'),{throwIfNoEntry:false})
    if (file) return file.isFile() && file.nlink===1 ? 'file' : 'unavailable'
    return await new Promise<NonNullable<Packet['localLogin']>>(resolve=>{
      const child=childProcess.spawn('codex',['login','status'],{
        env:{...codexEnvironment(),CODEX_HOME:home},cwd:home,stdio:'ignore',windowsHide:true,timeout:10000
      })
      child.once('error',()=>resolve('unavailable'))
      child.once('close',code=>resolve(code===0?'system':code===1?'none':'unavailable'))
    })
  } catch { return 'unavailable' }
}

function restrictDirectory(home:string) {
  if (process.platform!=='win32') return
  // Unix mode bits alone do not restrict access on Windows. Only touch the new directory.
  const system=join(process.env.SystemRoot || 'C:\\Windows','System32')
  const sid=execFileSync(join(system,'whoami.exe'),['/user','/fo','csv','/nh'],
    {encoding:'utf8',windowsHide:true}).match(/S-1-\d+(?:-\d+)+/)?.[0]
  if (!sid) throw new Error('无法核对本机用户')
  execFileSync(join(system,'icacls.exe'),[home,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F'],
    {stdio:'ignore',windowsHide:true})
}

// The source stays untouched. Only remove files created for this attempt, never an existing account.
function discard(account:string,home:string) {
  if (accountEnv(account).CODEX_HOME!==home) throw new Error('账号目录已变化')
  for (const file of ['auth.json',fileAuthMarker]) {
    const path=join(home,file)
    if (lstatSync(path,{throwIfNoEntry:false})) unlinkSync(path)
  }
  // Codex may have created its own state. Retain it rather than recursively deleting the directory.
  try { rmdirSync(home) }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code==='ENOTEMPTY')) throw error }
}

async function importOne(request:Connection,instance:string,account:string,source:string|CockpitSelection|undefined,signal:AbortSignal) {
  const home=accountEnv(account).CODEX_HOME
  if (lstatSync(home,{throwIfNoEntry:false})) return '别名目录已存在，请检查已有登录或更换别名'
  const operation=source!==undefined?'status':'login'
  const {holder}=await request({action:'account.acquire',operation,account,pid:process.pid,
    expected:{instance,bindingVersion:0}})
  let created=false,success=false,error=''
  try {
    signal.throwIfAborted()
    if (accountEnv(account).CODEX_HOME!==home) throw new Error('账号目录已变化')
    if (source!==undefined) {
      let bytes:Buffer | undefined
      try { bytes=typeof source==='string'?readAuth(source):readCockpit(source) }
      catch (cause) {
        error=cause instanceof ProtectedCockpitAccount ?
          '本机账号已加密。请在 Cockpit Tools 中导出该账号，再点「Cockpit Tools → 选择导出文件」。':
          typeof source==='string'?'无法读取有效的 Codex 登录文件，请选择 1 MiB 以内的普通 JSON 文件':
          '账号已变化、受保护或格式不支持。请在 Cockpit Tools 重新导出 Codex 账号后导入。'
      }
      if (bytes) {
        try {
          mkdirSync(dirname(home),{recursive:true,mode:0o700})
          mkdirSync(home,{mode:0o700})
          created=true
          restrictDirectory(home)
          writeFileSync(join(home,fileAuthMarker),'file\n',{flag:'wx',mode:0o600})
          writeFileSync(join(home,'auth.json'),bytes,{flag:'wx',mode:0o600})
        } finally { bytes.fill(0) }
      }
    }
    if (!error) {
      await manageAccount(operation,account,{signal})
      signal.throwIfAborted()
      success=true
    }
  } finally {
    // If the release reply is lost, the Host may already have committed. Never undo an unknown result.
    try {
      if (created && !success) discard(account,home)
    } finally {
      const result=await request({action:'account.release',holder,success})
      if (created && success && result.error) discard(account,home)
      if (result.error && !error) error='登录未通过核验，请检查授权或重新登录'
    }
  }
  return error
}

export async function importAccounts(request:Connection,instance:string,batch:AccountImport,paths:string[]|undefined,
  signal:AbortSignal,progress:(message:string)=>void,cockpit?:CockpitSelection[]):Promise<ImportResult[]> {
  const {accounts,source}=batch
  if (!Array.isArray(accounts) || !accounts.length || accounts.length>20 ||
      !['local','files','browser','cockpit'].includes(source) || (source==='local' && accounts.length!==1) ||
      (source==='cockpit' && (!Array.isArray(cockpit) || cockpit.length!==accounts.length ||
        cockpit.some((item,i)=>!item?.id || item.id!==batch.ids?.[i]) || new Set(batch.ids).size!==accounts.length)) ||
      (source==='files' && (!Array.isArray(paths) || paths.length!==accounts.length ||
        paths.some(path=>typeof path!=='string' || !isAbsolute(path)) || new Set(paths).size!==paths.length)))
    throw new Error('请重新选择 1 至 20 个账号')
  accounts.forEach(checkName)
  if (new Set(accounts).size!==accounts.length) throw new Error('本批次有重复别名')
  const results:ImportResult[]=[]
  for (const [index,account] of accounts.entries()) {
    if (signal.aborted) {
      results.push({account,status:'skipped',message:'已取消，未处理'})
      continue
    }
    progress((index+1)+' / '+accounts.length+' · '+account+(source==='browser'?' · 请在浏览器完成授权':' · 正在核验'))
    try {
      let input:string|CockpitSelection|undefined
      if (source==='local') {
        if (await detectLogin()!=='file') throw new Error()
        input=join(localHome(),'auth.json')
      } else if (source==='files') input=paths?.[index]
      else if (source==='cockpit') input=cockpit?.[index]
      const error=await importOne(request,instance,account,input,signal)
      results.push({account,status:error?'failed':'ok',message:error || '已添加'})
    } catch {
      results.push({account,status:'failed',message:signal.aborted?'已取消，请核对登录状态':'无法完成导入，请检查本机权限、账号占用和登录状态'})
    }
  }
  return results
}
