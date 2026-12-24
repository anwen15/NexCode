import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { AccountAction } from './agents.js'
import { checkName } from './workflow.js'
import { externalCli } from './external-cli.js'

let codex = externalCli('codex')
export const fileAuthMarker = '.nexcode-file-auth'

// Explorer does not inherit the CLI directory added by the Codex terminal.
// Resolve the current user's registered package, never a project-local executable.
export async function prepareCodexPath() {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return
  const path = process.env.PATH ?? ''
  if (path.split(delimiter).some(dir => isAbsolute(dir) && existsSync(join(dir,'codex.exe')))) return
  const system = join(process.env.SystemRoot,'System32')
  const shell = join(system,'WindowsPowerShell','v1.0','powershell.exe')
  const query = '(Get-AppxPackage -Name OpenAI.Codex | Where-Object PackageFamilyName -eq OpenAI.Codex_2p2nqsd0c76g0).InstallLocation'
  const result = await externalCli(shell).run(['-NoProfile','-NonInteractive','-Command',query],{
    cwd:system,env:process.env,timeoutMs:3000,capture:true,maxBytes:8192
  }).catch(()=>null)
  // Discovery is optional. The adapter reports a missing CLI on first use.
  if (!result || result.code!==0) return
  const root=result.stdout.trim()
  if (!isAbsolute(root)) return
  const exe = join(root,'app','resources','codex.exe')
  if (existsSync(exe)) codex = externalCli(exe)
}

function authArgs(home:string) {
  const marker=lstatSync(join(home,fileAuthMarker),{throwIfNoEntry:false})
  if (marker) {
    const auth=lstatSync(join(home,'auth.json'),{throwIfNoEntry:false})
    if (!marker.isFile() || (auth && (!auth.isFile() || auth.nlink!==1)))
      throw new Error('受管登录文件不能是链接或目录')
  }
  return ['-c', marker ? 'cli_auth_credentials_store="file"' : 'cli_auth_credentials_store="keyring"']
}
const authCommands = new Map([
  ['login', ['login']],
  ['status', ['login', 'status']],
  ['logout', ['logout']]
])

// Do not forward ambient API credentials, remote endpoints or parent session IDs.
const allowedEnv = new Set([
  'PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TMP', 'TEMP',
  'USERPROFILE', 'USERNAME', 'SYSTEMROOT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMFILES', 'PROGRAMDATA', 'COMSPEC', 'PATHEXT', 'SYSTEMDRIVE',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'CODEX_CA_CERTIFICATE'
])

export function codexEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => allowedEnv.has(key.toUpperCase()))
  )
}

export function accountEnv(account:string) {
  checkName(account)
  const env = codexEnvironment()
  const accountPath = (root:string) => {
    let dir = homedir()
    for (const part of [root, 'accounts', 'codex-' + account]) {
      dir = join(dir,part)
      const entry = lstatSync(dir, { throwIfNoEntry:false })
      if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error('受管账号目录不能是链接或普通文件')
    }
    return dir
  }
  const current = accountPath('.nexcode')
  // Preserve the original credential-store identity for existing aliases.
  let home = current
  if (!lstatSync(current, { throwIfNoEntry:false })) {
    const legacy = accountPath('.coopagent')
    if (lstatSync(legacy, { throwIfNoEntry:false })) home = legacy
  }
  return {...env,CODEX_HOME:home}
}

export function manageAccount(action:'status',account:string):Promise<void>
export function manageAccount(action:AccountAction,account:string,options:{signal:AbortSignal}):Promise<void>
export function manageAccount(action:AccountAction, account:string, { signal }:{signal?:AbortSignal} = {}) {
  const args = authCommands.get(action)
  if (!args) throw new Error('未知账号操作')
  if (!signal && action!=='status') throw new Error('授权操作缺少取消信号')
  const env = accountEnv(account)
  const cwd = env.CODEX_HOME
  if (action === 'login') mkdirSync(cwd, { recursive: true, mode: 0o700 })
  if (!lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`账号 ${account} 无有效目录，请先 login ${account}`)
  }
  const command=[...authArgs(cwd),...args]
  return codex.run(command,{cwd,env,signal,timeoutMs:action==='login' ? 180000 : 15000})
    .then(({code})=>{
      if (code!==0) throw new Error('账号操作未完成，请检查 Codex 安装与授权状态。')
    },(error:NodeJS.ErrnoException)=>{
      if (signal?.aborted) throw new Error(action==='status'?'已取消账号预检':'已取消登录，请重新核对账号状态。')
      if (error.code==='ENOENT') throw new Error('找不到 Codex CLI，请安装 Codex 后重启 NexCode。')
      throw new Error('账号操作未完成，请检查 Codex 安装与授权状态。')
    })
}

export async function localLoginStatus(home:string) {
  const {code}=await codex.run(['login','status'],{
    env:{...codexEnvironment(),CODEX_HOME:home},cwd:home,timeoutMs:10000
  })
  return code===0 ? 'system' : code===1 ? 'none' : 'unavailable'
}

export function openCodexServer(account:string,cwd?:string) {
  const env=accountEnv(account)
  return codex.open([...authArgs(env.CODEX_HOME),'app-server','--listen','stdio://'],{
    cwd:cwd ?? env.CODEX_HOME,env
  })
}
