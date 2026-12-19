import { realpathSync, statSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { checkName } from './workflow.js'

export function directory(root) {
  const path = realpathSync.native(root)
  if (!statSync(path).isDirectory()) throw new Error('项目路径必须是目录')
  return process.platform === 'win32' ? path.toLowerCase() : path
}

export function registerProject(db, root, expectedId) {
  const path = directory(root)
  let row = db.get('SELECT * FROM projects WHERE root=?', path)
  if (expectedId && row?.project_id !== expectedId) throw new Error('PROJECT_CHANGED')
  const identity = directoryId(path)
  if (row?.directory_id && row.directory_id !== identity) throw new Error('PROJECT_CHANGED')
  if (row && !row.directory_id) db.write(() => db.run('UPDATE projects SET directory_id=? WHERE project_id=?',identity,row.project_id))
  if (!row) {
    let name = basename(realpathSync.native(root)) || root
    try {
      const manifest = join(path, 'package.json')
      if (statSync(manifest).size < 1000000) {
        const display = JSON.parse(readFileSync(manifest, 'utf8'))?.displayName
        if (typeof display === 'string' && display.trim()) name = display.trim()
      }
    } catch (e) {
      if (!(e instanceof SyntaxError) && !['ENOENT', 'EISDIR', 'EACCES'].includes(e.code)) throw e
    }
    const id = randomUUID()
    db.write(() => {
      db.run("INSERT INTO projects(project_id,name,state,root,directory_id) VALUES(?,?,'active',?,?)", id, name, path, identity)
      db.run("INSERT INTO repositories(project_id,repo_id,checkout_path) VALUES(?,'main',?)", id, path)
    })
    row = db.get('SELECT * FROM projects WHERE project_id=?', id)
  }
  return row.project_id
}

export function policy(db, project, readOnly = false) {
  const row = db.get("SELECT * FROM projects WHERE project_id=?", project)
  if (row?.state === 'archived' && !readOnly) throw new Error('项目已归档，仅可读取历史')
  if (row?.directory_id && directoryId(row.root) !== row.directory_id) throw new Error('PROJECT_CHANGED')
  if (!row) throw new Error('无权访问项目')
  return { state: row.state, root: row.root, name: row.name, version: row.policy_version, maxParallel: 4, access: 'read-only',
    allowCrossAccount: true, ...JSON.parse(row.policy_json) }
}

// Only explicit management requests may update policy. Never load authorization from a checkout.
export function configure(db, project, command) {
  const { requestId, expectedPolicyVersion, settings } = command
  return db.receipt(project, 'configure', requestId, [expectedPolicyVersion, settings], () => {
    const current = policy(db, project)
    if (expectedPolicyVersion !== current.version) throw new Error('STALE_POLICY')
    if (!settings || Object.keys(settings).some(k => !['maxParallel', 'allowCrossAccount', 'repositories'].includes(k))) {
      throw new Error('未知配置项')
    }
    const { maxParallel = current.maxParallel, allowCrossAccount = current.allowCrossAccount, repositories } = settings
    if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 4 || typeof allowCrossAccount !== 'boolean') {
      throw new Error('无效的项目配置')
    }
    if (repositories !== undefined) {
      if (!Array.isArray(repositories)) throw new Error('仓库列表无效')
      const seen = new Set(['main'])
      for (const { id, path } of repositories) {
        checkName(id)
        if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('仓库必须提供本机绝对路径')
        if (seen.has(id)) throw new Error('重复仓库')
        seen.add(id)
        db.run(`INSERT INTO repositories(project_id,repo_id,checkout_path) VALUES(?,?,?)
          ON CONFLICT(project_id,repo_id) DO UPDATE SET checkout_path=excluded.checkout_path,binding_version=binding_version+1`,
        project, id, directory(path))
      }
      for (const { repo_id } of db.all('SELECT repo_id FROM repositories WHERE project_id=?', project)) {
        if (!seen.has(repo_id)) db.run('DELETE FROM repositories WHERE project_id=? AND repo_id=?', project, repo_id)
      }
    }
    db.run('UPDATE projects SET policy_json=?,policy_version=policy_version+1 WHERE project_id=?',
      JSON.stringify({ maxParallel, allowCrossAccount }), project)
    return { policyVersion: current.version + 1 }
  })
}

export function baselines(db, project) {
  return db.all('SELECT * FROM repositories WHERE project_id=? ORDER BY repo_id', project).map(repo => {
    const git = args => spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
      { cwd: repo.checkout_path, encoding: 'utf8', windowsHide: true, timeout: 5000 })
    const head = git(['rev-parse', '--verify', 'HEAD'])
    const status = git(['status', '--porcelain'])
    return { ...repo, ref: head.status === 0 ? head.stdout.trim() : null, dirty: status.status === 0 && !status.stdout ? 0 : 1 }
  })
}

function directoryId(path) {
  const key = item => {
    const info = statSync(item, { bigint:true, throwIfNoEntry:false })
    return info ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : '-'
  }
  return `${key(path)}/${key(join(path,'.git'))}`
}

function previewProject(root) {
  const path = directory(root)
  const git = args => {
    const result = spawnSync('git', ['--no-optional-locks','rev-parse',...args],
      { cwd:path,encoding:'utf8',windowsHide:true,timeout:5000 })
    return result.status === 0 ? result.stdout.trim() : null
  }
  return { root:path, gitRoot:git(['--show-toplevel']), head:git(['--verify','HEAD']), directoryId:directoryId(path) }
}

function projectInfo(db, projectId) {
  const row = db.get(`SELECT project_id projectId,name,root,state,policy_version policyVersion
    FROM projects WHERE project_id=?`,projectId)
  if (!row) throw new Error('项目不存在')
  return row
}

export function projectCommand(db, cmd) {
  const { action, projectId, expectedPolicyVersion, path, requestId } = cmd
  if (action === 'projects') {
    return db.all('SELECT project_id projectId,name,root,state,policy_version policyVersion FROM projects ORDER BY rowid')
  }
  if (action === 'preview') return previewProject(path)
  if (action === 'import') {
    const preview = previewProject(path)
    if (cmd.directoryId && cmd.directoryId !== preview.directoryId) throw new Error('目录身份已变化')
    return projectInfo(db, registerProject(db,path))
  }
  if (!['relocate','archive','restore'].includes(action)) throw new Error('未知项目操作')
  return db.receipt(projectId,'project',requestId,[action,expectedPolicyVersion,path,cmd.directoryId], () => {
    const row = projectInfo(db,projectId)
    if (row.policyVersion !== expectedPolicyVersion) throw new Error('STALE_POLICY')
    if (db.get(`SELECT 1 FROM runs WHERE project_id=? AND state NOT IN ('completed','partial','failed','cancelled')`,projectId) ||
        db.get("SELECT 1 FROM sessions WHERE project_id=? AND state NOT IN ('idle','closed')",projectId) ||
        db.get(`SELECT 1 FROM dispatches JOIN runs USING(run_id) WHERE project_id=? AND released_at IS NULL`,projectId)) {
      throw new Error('项目仍有未结束的任务、会话或资源占用')
    }
    if (action === 'relocate') {
      const target = directory(path)
      const key = directoryId(target)
      if (cmd.directoryId && key !== cmd.directoryId) throw new Error('目录身份已变化')
      if (db.get('SELECT 1 FROM projects WHERE root=? AND project_id!=?',target,projectId)) throw new Error('目录已绑定其他项目')
      db.run('UPDATE projects SET root=?,directory_id=?,policy_version=policy_version+1 WHERE project_id=?',target,key,projectId)
      db.run(`UPDATE repositories SET checkout_path=?,binding_version=binding_version+1
        WHERE project_id=? AND repo_id='main'`,target,projectId)
    } else {
      const state = action === 'archive' ? 'archived' : 'active'
      if (row.state === state) throw new Error('项目状态已变化')
      if (state === 'active') {
        if (directory(row.root) !== row.root || db.get('SELECT directory_id FROM projects WHERE project_id=?',projectId).directory_id !== directoryId(row.root)) {
          throw new Error('目录已变化，请重新定位')
        }
      }
      db.run('UPDATE projects SET state=?,policy_version=policy_version+1 WHERE project_id=?',state,projectId)
    }
    return projectInfo(db,projectId)
  })
}
