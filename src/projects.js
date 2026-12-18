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

export function registerProject(db, root) {
  const path = directory(root)
  let row = db.get('SELECT * FROM projects WHERE root=?', path)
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
      db.run("INSERT INTO projects(project_id,name,state,root) VALUES(?,?,'active',?)", id, name, path)
      db.run("INSERT INTO repositories(project_id,repo_id,checkout_path) VALUES(?,'main',?)", id, path)
    })
    row = db.get('SELECT * FROM projects WHERE project_id=?', id)
  }
  if (row.state !== 'active') throw new Error('项目已归档')
  return row.project_id
}

export function policy(db, project) {
  const row = db.get("SELECT * FROM projects WHERE project_id=? AND state='active'", project)
  if (!row) throw new Error('无权访问项目')
  return { root: row.root, name: row.name, version: row.policy_version, maxParallel: 4, access: 'read-only',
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
