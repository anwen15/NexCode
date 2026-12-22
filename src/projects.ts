import type { Store } from './store.js'
import type { Baseline } from './domain.js'
import type { Request } from './protocol.js'
import { failure } from './domain.js'
import { realpathSync, statSync, readFileSync, lstatSync } from 'node:fs'
import { basename, isAbsolute, join, normalize, relative, toNamespacedPath } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { checkName } from './workflow.js'

type ProjectRow = {
  project_id:string; name:string; root:string|null; directory_id:string|null
  state:'active'|'archived'; policy_version:number; policy_json:string
}
export type Repository = Pick<Baseline,'repo_id'|'checkout_path'|'binding_version'> & {project_id:string}
type ProjectInfo = Pick<ProjectRow,'name'|'root'|'state'> & {projectId:string;policyVersion:number}
type ProjectCommand = Extract<Request,{action:'projects'|'preview'|'import'|'archive'|'restore'|'relocate'}>
export type Settings = {maxParallel?:number;allowCrossAccount?:boolean;repositories?:{id:string;path:string}[]}
type Configure = {requestId:string;expectedPolicyVersion:number;settings:Settings}

function settingsOf(input:unknown) {
  if (!input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(input).some(key=>!['maxParallel','allowCrossAccount','repositories'].includes(key)))
    throw new Error('未知配置项')
  const {maxParallel,allowCrossAccount,repositories}=input as Settings
  if ((maxParallel!==undefined && (!Number.isInteger(maxParallel) || maxParallel<1 || maxParallel>4)) ||
      (allowCrossAccount!==undefined && typeof allowCrossAccount!=='boolean')) throw new Error('无效的项目配置')
  if (repositories!==undefined && !Array.isArray(repositories)) throw new Error('仓库列表无效')
  return {maxParallel,allowCrossAccount,repositories}
}

export function directory(root: string) {
  const path = realpathSync.native(root)
  if (!statSync(path).isDirectory()) throw new Error('项目路径必须是目录')
  return process.platform === 'win32' ? path.toLowerCase() : path
}

// Pin one directory for the entire dispatch, including replacement threads.
// A different path to the same object (e.g. a junction) is not a granted root.
export function pinExecutionDirectory(cwd:string, kind:'project'|'worktree') {
  const mismatch=()=>Object.assign(new Error('Codex 执行目录缺失、已变化或与授权目录不符'),{code:'CODEX_CWD'})
  const samePath=(a:string,b:string)=>relative(toNamespacedPath(normalize(a)),toNamespacedPath(normalize(b)))===''
  function inspect(path:unknown) {
    if (typeof path!=='string' || !isAbsolute(path) ||
        (process.platform==='win32' && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(path)) ||
        /(^|[\\/])\.\.([\\/]|$)/.test(path) || !samePath(cwd,path)) throw mismatch()
    // Reject unrelated paths (including network shares) before touching the filesystem.
    try {
      const real=realpathSync.native(path)
      const info=lstatSync(path,{bigint:true})
      if (!info.isDirectory() || info.isSymbolicLink() || !info.ino || !samePath(cwd,real)) throw mismatch()
      return info
    } catch { throw mismatch() }
  }
  const pinned=inspect(cwd)
  return {kind,cwd,verify(path:unknown) {
    const actual=inspect(path)
    if (actual.dev!==pinned.dev || actual.ino!==pinned.ino || actual.birthtimeNs!==pinned.birthtimeNs) throw mismatch()
  }}
}

export function registerProject(db:Store, root:string, expectedId?:string) {
  const path = directory(root)
  let row = db.get<ProjectRow>('SELECT * FROM projects WHERE root=?', path)
  if (expectedId && row?.project_id !== expectedId) throw new Error('PROJECT_CHANGED')
  const identity = directoryId(path)
  if (row?.directory_id && row.directory_id !== identity) throw new Error('PROJECT_CHANGED')
  if (row && !row.directory_id) {
    const id=row.project_id
    db.write(() => db.run('UPDATE projects SET directory_id=? WHERE project_id=?',identity,id))
  }
  if (!row) {
    let name = basename(realpathSync.native(root)) || root
    try {
      const manifest = join(path, 'package.json')
      if (statSync(manifest).size < 1000000) {
        const display = JSON.parse(readFileSync(manifest, 'utf8'))?.displayName
        if (typeof display === 'string' && display.trim()) name = display.trim()
      }
    } catch (e) {
      if (!(e instanceof SyntaxError) && !['ENOENT', 'EISDIR', 'EACCES'].includes(failure(e).code??'')) throw e
    }
    const id = randomUUID()
    db.write(() => {
      db.run("INSERT INTO projects(project_id,name,state,root,directory_id) VALUES(?,?,'active',?,?)", id, name, path, identity)
      db.run("INSERT INTO repositories(project_id,repo_id,checkout_path) VALUES(?,'main',?)", id, path)
    })
    row = db.get<ProjectRow>('SELECT * FROM projects WHERE project_id=?', id)
  }
  if (!row) throw new Error('项目登记未完成')
  return row.project_id
}

export function policy(db: Store, project: string, readOnly = false) {
  const row = db.get<ProjectRow>("SELECT * FROM projects WHERE project_id=?", project)
  if (row?.state === 'archived' && !readOnly) throw new Error('项目已归档，仅可读取历史')
  if (!row) throw new Error('无权访问项目')
  if (!row.root || (row.directory_id && directoryId(row.root)!==row.directory_id)) throw new Error('PROJECT_CHANGED')
  const {maxParallel=4,allowCrossAccount=true}=settingsOf(JSON.parse(row.policy_json))
  return {state:row.state,root:row.root,name:row.name,version:row.policy_version,maxParallel,access:'read-only',allowCrossAccount}
}

// Only explicit management requests may update policy. Never load authorization from a checkout.
export function configure(db: Store, project: string, command: Configure) {
  const { requestId, expectedPolicyVersion, settings } = command
  return db.receipt(project, 'configure', requestId, [expectedPolicyVersion, settings], () => {
    const current = policy(db, project)
    if (expectedPolicyVersion !== current.version) throw new Error('STALE_POLICY')
    const {maxParallel=current.maxParallel,allowCrossAccount=current.allowCrossAccount,repositories}=settingsOf(settings)
    if (repositories !== undefined) {
      const seen = new Set(['main'])
      for (const repo of repositories) {
        if (!repo || typeof repo!=='object') throw new Error('仓库列表无效')
        const {id,path}=repo
        checkName(id)
        if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('仓库必须提供本机绝对路径')
        if (seen.has(id)) throw new Error('重复仓库')
        seen.add(id)
        db.run(`INSERT INTO repositories(project_id,repo_id,checkout_path) VALUES(?,?,?)
          ON CONFLICT(project_id,repo_id) DO UPDATE SET checkout_path=excluded.checkout_path,binding_version=binding_version+1`,
        project, id, directory(path))
      }
      for (const { repo_id } of db.all<{repo_id:string}>('SELECT repo_id FROM repositories WHERE project_id=?', project)) {
        if (!seen.has(repo_id)) db.run('DELETE FROM repositories WHERE project_id=? AND repo_id=?', project, repo_id)
      }
    }
    db.run('UPDATE projects SET policy_json=?,policy_version=policy_version+1 WHERE project_id=?',
      JSON.stringify({ maxParallel, allowCrossAccount }), project)
    return { policyVersion: current.version + 1 }
  })
}

export function repositories(db:Store,project:string) {
  return db.all<Repository>('SELECT * FROM repositories WHERE project_id=? ORDER BY repo_id', project)
}

export function baselines(db: Store, project: string) {
  return probeRepositories(repositories(db,project))
}

export function probeRepositories(repos:Repository[]) {
  return repos.map(repo => {
    const git = (args:string[]) => spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      { cwd: repo.checkout_path, env:{...process.env,LC_ALL:'C'}, encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const head = git(['rev-parse', '--verify', 'HEAD'])
    const status = git(['status', '--porcelain'])
    if (head.error || status.error || head.status===null || status.status===null ||
        (status.status!==0 && !status.stderr.includes('not a git repository'))) throw new Error('Git 基线预检未完成')
    return { ...repo, ref: head.status === 0 ? head.stdout.trim() : null, dirty: status.status === 0 && !status.stdout ? 0 : 1 }
  })
}

function directoryId(path: string) {
  const key = (item:string) => {
    const info = statSync(item, { bigint:true, throwIfNoEntry:false })
    return info ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : '-'
  }
  return `${key(path)}/${key(join(path,'.git'))}`
}

function previewProject(root: string) {
  const path = directory(root)
  const git = (args:string[]) => {
    const result = spawnSync('git', ['--no-optional-locks','rev-parse',...args],
      { cwd:path,encoding:'utf8',windowsHide:true,timeout:5000 })
    return result.status === 0 ? result.stdout.trim() : null
  }
  return { root:path, gitRoot:git(['--show-toplevel']), head:git(['--verify','HEAD']), directoryId:directoryId(path) }
}

function projectInfo(db: Store, projectId: string) {
  const row = db.get<ProjectInfo>(`SELECT project_id projectId,name,root,state,policy_version policyVersion
    FROM projects WHERE project_id=?`,projectId)
  if (!row) throw new Error('项目不存在')
  return row
}

export function projectCommand(db: Store, cmd: ProjectCommand) {
  const {action}=cmd
  const path='path' in cmd?cmd.path:undefined
  if (action === 'projects') {
    return db.all<ProjectInfo>('SELECT project_id projectId,name,root,state,policy_version policyVersion FROM projects ORDER BY rowid')
  }
  if (action === 'preview') return previewProject(cmd.path)
  if (action === 'import') {
    const preview = previewProject(cmd.path)
    if (cmd.directoryId && cmd.directoryId !== preview.directoryId) throw new Error('目录身份已变化')
    return projectInfo(db, registerProject(db,cmd.path))
  }
  if (!['relocate','archive','restore'].includes(action)) throw new Error('未知项目操作')
  if (!('requestId' in cmd) || !cmd.projectId) throw new Error('缺少项目标识')
  const {projectId,expectedPolicyVersion,requestId}=cmd
  const directoryKey='directoryId' in cmd?cmd.directoryId:undefined
  return db.receipt(projectId,'project',requestId,[action,expectedPolicyVersion,path,directoryKey], () => {
    const row = projectInfo(db,projectId)
    if (row.policyVersion !== expectedPolicyVersion) throw new Error('STALE_POLICY')
    if (db.get(`SELECT 1 FROM runs WHERE project_id=? AND state NOT IN ('completed','partial','failed','cancelled')`,projectId) ||
        db.get("SELECT 1 FROM sessions WHERE project_id=? AND state NOT IN ('idle','closed')",projectId) ||
        db.get(`SELECT 1 FROM dispatches JOIN runs USING(run_id) WHERE project_id=? AND released_at IS NULL`,projectId)) {
      throw new Error('项目仍有未结束的任务、会话或资源占用')
    }
    if (action === 'relocate') {
      const target = directory(cmd.path)
      const key = directoryId(target)
      if (directoryKey && key !== directoryKey) throw new Error('目录身份已变化')
      if (db.get('SELECT 1 FROM projects WHERE root=? AND project_id!=?',target,projectId)) throw new Error('目录已绑定其他项目')
      db.run('UPDATE projects SET root=?,directory_id=?,policy_version=policy_version+1 WHERE project_id=?',target,key,projectId)
      db.run(`UPDATE repositories SET checkout_path=?,binding_version=binding_version+1
        WHERE project_id=? AND repo_id='main'`,target,projectId)
    } else {
      const state = action === 'archive' ? 'archived' : 'active'
      if (row.state === state) throw new Error('项目状态已变化')
      if (state === 'active') {
        if (!row.root || directory(row.root) !== row.root || db.get<{directory_id:string|null}>('SELECT directory_id FROM projects WHERE project_id=?',projectId)?.directory_id !== directoryId(row.root)) {
          throw new Error('目录已变化，请重新定位')
        }
      }
      db.run('UPDATE projects SET state=?,policy_version=policy_version+1 WHERE project_id=?',state,projectId)
    }
    return projectInfo(db,projectId)
  })
}
