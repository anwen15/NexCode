import { recordUsage, scopeOf } from './ledger.js'

// Percentages belong to individual provider windows. Never sum buckets or infer
// that an explicit denial has expired just because a local clock crossed a reset.
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(value) ? value : null
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const reasons = new Set(['rate_limit_reached','workspace_owner_credits_depleted','workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached','workspace_member_usage_limit_reached'])

export function readLimits(result) {
  if (!record(result)) return null
  const allowed = typeof result.ordinaryUsageAllowed === 'boolean' ? result.ordinaryUsageAllowed : null
  const map = result.rateLimitsByLimitId
  const entries = record(map) && Object.keys(map).length ? Object.entries(map)
    : [[result.rateLimits?.limitId ?? 'codex',result.rateLimits]]
  const buckets = []
  let partial = false
  for (const [key,item] of entries) {
    if (!id(key) || !record(item) || (item.limitId != null && item.limitId !== key)) {
      partial = true
      continue
    }
    const reason = item.spendControlReached === true ? 'spend_control'
      : reasons.has(item.rateLimitReachedType) ? item.rateLimitReachedType : null
    const windows = []
    for (const type of ['primary','secondary']) {
      const w = item[type]
      if (w == null) continue
      const {usedPercent,windowDurationMins,resetsAt} = w
      if (!Number.isFinite(usedPercent) || usedPercent<0 || usedPercent>100 ||
          !Number.isSafeInteger(windowDurationMins) || windowDurationMins<=0 ||
          !Number.isSafeInteger(resetsAt) || resetsAt<=0 || resetsAt>253402300799) {
        partial = true
        continue
      }
      windows.push({type,usedPercent,windowDurationMins,resetsAt})
    }
    if (windows.length || reason) buckets.push({limitId:key,reason,windows})
    else partial = true
  }
  if (!buckets.length && allowed===null) return null
  return {allowed,buckets,partial}
}

// Inventory is descriptive. Provider tool schemas, arguments, endpoint URLs and
// authentication material are never persisted or promoted to executable permissions.
export function inventory(models,services) {
  const names = models?.filter(m=>m && !m.hidden).map(m=>id(m.id)).filter(Boolean)
  const servers = services?.filter(s=>id(s?.name)).map(s=>({
    name:s.name,
    connected:s.runtimeStatus==='connected' && !s.toolsError &&
      ['unsupported','bearerToken','oAuth'].includes(s.authStatus),
    tools:record(s.tools) && !s.toolsError ? Object.keys(s.tools).length : 0
  }))
  const model=models?.find(m=>m?.isDefault && !m.hidden)
  return {models:names ? [...new Set(names)] : null,servers:servers ?? null,
    ...(model ? {model:id(model.model ?? model.id),effort:id(model.defaultReasoningEffort)} : {})}
}

export function snapshotOf(account) {
  if (!account?.observation_json) return null
  const snapshot = JSON.parse(account.observation_json)
  return snapshot.bindingVersion===account.version ? snapshot : null
}

export function saveObservation(db,account,observation,now=Date.now()) {
  if (!account || account.state!=='enabled' || account.operation) return
  const prev = snapshotOf(account)
  const limits = readLimits(observation?.limits)
  const reason = limits?.buckets.find(b=>b.limitId==='codex')?.reason
  const blocked = limits?.allowed===false || !!reason || (limits?.allowed!==true && !!prev?.blocked)
  const snapshot = {
    scopeVerified:!!limits && typeof observation.limits.accountId==='string' && !!observation.limits.accountId.trim(),
    scope:limits && observation.limits.accountId ? scopeOf(account,observation.limits.accountId)
      : prev?.scope ?? scopeOf(account),
    planType:id(observation?.limits?.rateLimitsByLimitId?.codex?.planType ?? observation?.limits?.rateLimits?.planType) ?? prev?.planType,
    bindingVersion:account.version, revision:(prev?.revision ?? 0)+1,
    checkedAt:now, observedAt:limits ? now : prev?.observedAt ?? null,
    unavailable:!limits, blocked,
    buckets:limits?.buckets ?? prev?.buckets ?? [],
    partial:limits?.partial ?? false,
    inventory:observation?.inventory ?? prev?.inventory ?? null,
    inventoryAt:observation?.inventory ? now : prev?.inventoryAt ?? null
  }
  // A new provider workspace is a new authorization boundary even if the user ID is unchanged.
  if (snapshot.scopeVerified && prev?.scope && prev.scope!==snapshot.scope) {
    db.run('DELETE FROM pool_members WHERE account_id=?',account.account_id)
  }
  recordUsage(db,account,snapshot)
  db.run('UPDATE managed_accounts SET observation_json=? WHERE account_id=? AND version=?',
    JSON.stringify(snapshot),account.account_id,account.version)
}

export function quotaView(account,now=Date.now()) {
  const q = snapshotOf(account)
  if (!q) return null
  const windows = q.buckets.flatMap(b=>b.windows)
  const expired = windows.some(w=>w.resetsAt*1000<=now)
  const status = q.blocked ? 'limited' : q.unavailable ? 'unavailable' : expired ? 'expired'
    : !windows.length ? 'unknown' : q.partial ? 'partial' : 'observed'
  return {...q,status,expired}
}
