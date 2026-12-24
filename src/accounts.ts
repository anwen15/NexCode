import type { Store } from './store.js'
import type { AccountRow } from './domain.js'
import type { Expected } from './protocol.js'
import type { Observation } from './quota.js'
import { createHash, randomUUID } from 'node:crypto'
import { checkName, defaultAccountKey } from './workflow.js'
import { quotaView, saveObservation } from './quota.js'
import { attachBalances } from './ledger.js'

export type AccountTarget = {runId:string;sessionId?:string} | {runId?:string;sessionId:string}
type Pin = {account_id:string;version:number}

export const accountSchema = `
CREATE TABLE managed_accounts (
  account_id TEXT PRIMARY KEY NOT NULL, account_key TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version>0),
  state TEXT NOT NULL CHECK(state IN ('enabled','disabled','removed')),
  health TEXT NOT NULL CHECK(health IN ('unknown','signed-in','signed-out','changed')),
  identity_hash TEXT, operation TEXT
);
CREATE UNIQUE INDEX current_account ON managed_accounts(account_key) WHERE state!='removed';
CREATE INDEX same_identity ON managed_accounts(identity_hash) WHERE identity_hash IS NOT NULL;
CREATE TABLE run_accounts (
  run_id TEXT NOT NULL REFERENCES runs(run_id), account_key TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES managed_accounts(account_id), version INTEGER NOT NULL,
  PRIMARY KEY(run_id,account_key)
);
CREATE TABLE session_accounts (
  session_id TEXT PRIMARY KEY REFERENCES sessions(session_id),
  account_id TEXT NOT NULL REFERENCES managed_accounts(account_id), version INTEGER NOT NULL
);`

const current = (db: Store,key:string) => db.get<AccountRow>("SELECT * FROM managed_accounts WHERE account_key=? AND state!='removed'", key)

export function checkSelection(db: Store,account: unknown,expected: Expected) {
  checkName(account)
  const a = current(db,defaultAccountKey(account))
  if (expected.instance !== db.ownerId || (a?.account_id ?? null) !== (expected.accountId ?? null) ||
      (a?.version ?? 0) !== expected.bindingVersion) throw new Error('账号已变化，请重新选择后再操作')
}

function register(db: Store, key: string, enabled: boolean) {
  const existing = current(db,key)
  if (existing) return existing
  db.run("INSERT INTO managed_accounts(account_id,account_key,version,state,health) VALUES(?,?,1,?,'unknown')",
    randomUUID(),key,enabled ? 'enabled' : 'disabled')
  const created=current(db,key)
  if (!created) throw new Error('账号登记未完成')
  return created
}

// Two aliases of the same verified user compete for the same execution slot.
// Keep the alias claim itself for recovery, including after an interrupted login.
export function occupied(db: Store,key: string) {
  return db.get<{kind:string;holder:string;account_key:string;uncertain:number}>(`SELECT c.* FROM claims c WHERE c.account_key=? OR c.account_key IN (
    SELECT b.account_key FROM managed_accounts a JOIN managed_accounts b USING(identity_hash)
    WHERE a.account_key=? AND a.state!='removed' AND b.state!='removed') LIMIT 1`,key,key)
}

export function managedAccounts(db:Store) {
  return db.all<AccountRow>("SELECT * FROM managed_accounts WHERE state!='removed' ORDER BY account_key")
}

export function canRecheck(a:AccountRow) {
  return a.health==='unknown' && a.state==='enabled' && !a.operation && !!a.identity_hash
}

// One snapshot only. Dispatch and account changes still use occupied() inside their transaction.
export function accountClaims(db:Store,rows:AccountRow[]) {
  return new Map(db.all<NonNullable<ReturnType<typeof occupied>>>(`SELECT * FROM claims
    WHERE account_key IN (SELECT value FROM json_each(?))`,JSON.stringify(rows.map(a=>a.account_key))).map(c=>[c.account_key,c]))
}

export function listAccounts(db: Store,rows=managedAccounts(db),claims=accountClaims(db,rows)) {
  const aliases=Map.groupBy(rows,a=>a.identity_hash)
  const quotas=attachBalances(db,rows.map(a=>quotaView(a)))
  return rows.map((a,i) => {
    const [agent,account] = a.account_key.split(':')
    const sharedWith=a.identity_hash ? aliases.get(a.identity_hash)!.filter(b=>a.account_id!==b.account_id).map(b=>b.account_key) : []
    const claim=claims.get(a.account_key) ?? sharedWith.map(key=>claims.get(key)).find(Boolean)
    return { agent, account, accountId:a.account_id, bindingVersion:a.version, quota:quotas[i],
      interruptedOperation:claim?.uncertain && claim.kind==='account' && claim.account_key===a.account_key
        ? claim.holder : null,
      state:a.state, health:a.health, identityVerified:!!a.identity_hash && a.health==='signed-in',
      ...(!claim && canRecheck(a) && {canRecheck:true}),
      sharedWith,
      occupancy:claim?.uncertain ? 'uncertain' : claim?.kind ?? 'idle' }
  })
}

export function changeAccount(db: Store,account: string,remove: boolean) {
  checkName(account)
  const key = defaultAccountKey(account)
  const a = current(db,key)
  if (!a) throw new Error('账号尚未登记')
  const claim = occupied(db,key)
  if (claim?.kind === 'account') throw new Error('账号操作中或待核对')
  if (remove && (claim || a.health !== 'signed-out')) throw new Error('请先确认退出登录并释放占用')
  if (remove || a.state !== 'disabled') {
    db.run('UPDATE managed_accounts SET state=?,version=version+1 WHERE account_id=?',
      remove ? 'removed' : 'disabled',a.account_id)
  }
  return { account, accountId:a.account_id, state:remove ? 'removed' : 'disabled' }
}

export function acquireAccount(db: Store,account: string,operation: string) {
  checkName(account)
  const key = defaultAccountKey(account)
  if (occupied(db,key)) throw new Error('账号占用中或待核对')
  if (operation) {
    if (!['login','status','logout','enable'].includes(operation)) throw new Error('未知账号操作')
    const existing = current(db,key)
    if (operation === 'enable' && !existing) throw new Error('账号尚未登记')
    const a = register(db,key,operation === 'status')
    if (!existing && operation === 'status') operation = 'import'
    // Revoke queued work before leaving the transaction for interactive authentication.
    if (operation === 'login' || operation === 'logout') {
      db.run("UPDATE managed_accounts SET version=version+1,state='disabled',health='unknown' WHERE account_id=?",a.account_id)
    }
    db.run('UPDATE managed_accounts SET operation=? WHERE account_id=?',operation,a.account_id)
  }
  const holder = randomUUID()
  db.run("INSERT INTO claims VALUES(?,?,'account',?,0)",key,holder,Date.now())
  return { holder }
}

export function accountLease(db: Store,holder: string) {
  const lease = db.get<{account_key:string;operation:string|null}>(`SELECT c.account_key,a.operation FROM claims c LEFT JOIN managed_accounts a
    ON a.account_key=c.account_key AND a.state!='removed' WHERE c.holder=? AND c.kind='account' AND c.uncertain=0`,holder)
  if (!lease) throw new Error('原账号占用已失效')
  return lease
}

// Never persist the raw provider user ID, email, access tokens or CLI output.
function identityHash(key: string, observation: Observation | null | undefined) {
  const id = observation?.userId
  if (typeof id !== 'string' || !id.trim()) return null
  return createHash('sha256').update(JSON.stringify([key.split(':')[0],id])).digest('hex')
}

export function releaseAccount(db: Store,holder: string,observation: Observation | null | undefined) {
  const {account_key:key,operation} = accountLease(db,holder)
  let error
  if (operation === 'import' && !observation?.loggedIn) {
    // A failed first status check must not leave a phantom alias.
    db.run("DELETE FROM managed_accounts WHERE account_key=? AND operation='import'",key)
    error = '无法确认受管目录中的登录身份，未导入账号'
  } else if (operation) {
    const a = current(db,key)
    if (!a) throw new Error("原账号已不存在")
    let {state,version,identity_hash:identity} = a
    let health: AccountRow['health'] = a.health === 'signed-out' ? 'signed-out' : 'unknown'
    const observed = identityHash(key,observation)
    if (operation === 'logout' && observation?.loggedIn === false) {
      health = 'signed-out'
      identity = null
    } else if (operation === 'logout' || !observation?.loggedIn) {
      if (state === 'enabled') version++
      state = 'disabled'
      if (observation?.loggedIn === false) health = 'signed-out'
      error = '未确认账号操作结果，已停用，请重新核对'
    } else if (operation !== 'login' && identity && identity !== observed) {
      state = 'disabled'
      version++
      health = 'changed'
      error = '账号身份变化或无法核实，请重新登录'
    } else {
      if (operation === 'enable' || operation === 'login') state = 'enabled'
      health = 'signed-in'
      identity = observed
    }
    db.run(`UPDATE managed_accounts SET state=?,version=?,health=?,identity_hash=?,operation=NULL
      WHERE account_id=?`,state,version,health,identity,a.account_id)
    if (!error && observation?.loggedIn && 'limits' in observation) saveObservation(db,current(db,key),observation)
  }
  db.run('DELETE FROM claims WHERE holder=?',holder)
  return { released:true, error }
}

export function checkEnabled(db: Store,key: string) {
  const a = current(db,key)
  if (a && (a.state !== 'enabled' || a.operation)) {
    throw Object.assign(new Error('账号已停用、正在变更或绑定已过期，请确认后重新提交'),{code:'STALE_ACCOUNT'})
  }
  return a
}

// Only identities attested by the supervisor may become bindings. A label is not an identity.
export function bindAcpAccount(db:Store,provider:string,binding:{account:string;subject:string;revision:number}) {
  checkName(binding.account)
  const key=provider+':'+binding.account
  const identity=identityHash(key,{loggedIn:true,userId:binding.subject})
  if (!identity) throw new Error('ACP 身份未确认')
  const prior=current(db,key)
  if (prior && (binding.revision<prior.version || (binding.revision===prior.version && prior.identity_hash!==identity)))
    throw new Error('ACP 绑定版本已过期或身份不一致')
  if (prior && prior.version===binding.revision) return
  if (occupied(db,key)) throw new Error('ACP 账号仍有未核对的占用')
  const a=prior??register(db,key,true)
  db.run("UPDATE managed_accounts SET identity_hash=?,version=?,health='signed-in',state='enabled' WHERE account_id=?",
    identity,binding.revision,a.account_id)
}

export function pinAccount(db: Store,key: string,target: AccountTarget) {
  const {runId,sessionId}=target
  const a = checkEnabled(db,key) ?? register(db,key,true)
  if (runId) db.run('INSERT INTO run_accounts VALUES(?,?,?,?)',runId,key,a.account_id,a.version)
  else if (sessionId) db.run('INSERT INTO session_accounts VALUES(?,?,?)',sessionId,a.account_id,a.version)
  else throw new Error('缺少账号绑定目标')
  return a
}

export function bindingMatches(db: Store,key: string,target: AccountTarget,a: Pin) {
  const {runId,sessionId}=target
  // A report follow-up starts on the dispatch pin. A manual switch binds only
  // the direct conversation, leaving its source run and workers untouched.
  const pin = (sessionId && db.get<Pin>('SELECT * FROM session_accounts WHERE session_id=?',sessionId)) ||
    (runId && db.get<Pin>('SELECT * FROM run_accounts WHERE run_id=? AND account_key=?',runId,key))
  return !!pin && pin.account_id === a.account_id && pin.version === a.version
}

export function checkBinding(db: Store,key: string,target: AccountTarget) {
  const a = checkEnabled(db,key)
  if (!a || !bindingMatches(db,key,target,a)) {
    throw Object.assign(new Error('账号绑定已过期或缺少历史绑定，请确认后重新提交'),{code:'STALE_ACCOUNT'})
  }
  return a
}

export function verifyIdentity(db: Store,key: string,target: AccountTarget,observation: Observation | null | undefined,prior: AccountRow) {
  const a = checkBinding(db,key,target)
  const identity = identityHash(key,observation)
  if (!observation?.loggedIn || (a.identity_hash && identity !== a.identity_hash)) {
    db.run(`UPDATE managed_accounts SET state='disabled',health=?,version=version+1 WHERE account_id=?`,
      observation?.loggedIn ? 'changed' : 'signed-out', a.account_id)
    return '账号登录失效或身份已变化，请重新登录'
  }
  db.run("UPDATE managed_accounts SET identity_hash=?,health='signed-in' WHERE account_id=?",identity,a.account_id)
  if ('limits' in observation && a.observation_json===prior.observation_json) saveObservation(db,a,observation)
  // Previously unseen aliases can be discovered concurrently during their first preflight.
  if (identity && db.get(`SELECT 1 FROM claims c JOIN managed_accounts a USING(account_key)
    WHERE a.identity_hash=? AND a.account_key!=? AND a.state!='removed'`,identity,key)) {
    return '同一身份已有活动任务，请等待其结束后重新提交'
  }
}

export function updateObservation(db: Store,prior: AccountRow,observation: Observation | null | undefined,readError?:string) {
  const a = current(db,prior.account_key)
  if (!a || a.account_id!==prior.account_id || a.version!==prior.version || a.operation ||
      a.state!=='enabled' || a.identity_hash!==prior.identity_hash) return '账号绑定已变化，已忽略旧观测'
  if (a.health!==prior.health || a.observation_json!==prior.observation_json) return '已有更新的观测，已忽略旧结果'
  if (!observation) {
    saveObservation(db,a,null)
    return readError ?? '暂时无法读取额度，请稍后重试'
  }
  const identity = identityHash(a.account_key,observation)
  // A background retry must never replace the original binding or revoke old sessions.
  if (prior.health==='unknown' && (!canRecheck(a) || occupied(db,a.account_key) ||
      !observation.loggedIn || identity!==a.identity_hash)) return '无法恢复原账号，请重新检查登录。'
  if (!observation.loggedIn || (a.identity_hash && a.identity_hash!==identity)) {
    db.run("UPDATE managed_accounts SET state='disabled',health=?,version=version+1 WHERE account_id=?",
      observation.loggedIn ? 'changed' : 'signed-out',a.account_id)
    return '登录已失效或身份已变化，请重新登录'
  }
  db.run("UPDATE managed_accounts SET identity_hash=?,health='signed-in' WHERE account_id=?",identity,a.account_id)
  saveObservation(db,a,observation)
}
