import type { Store } from './store.js'
import type { AccountRow } from './domain.js'
import type { Account } from '../shared/contracts.js'
import { recordUsage, scopeOf } from './ledger.js'

export type Observation = {loggedIn:boolean; userId?:string|null; limits?:unknown; inventory?:ReturnType<typeof inventory>}
export type QuotaWindow = {type:'primary'|'secondary';usedPercent:number;windowDurationMins:number;resetsAt:number;
  balance?:{used:number;available:number;pending:number;reserved:number}}
type Bucket = {limitId:string;reason:string|null;windows:QuotaWindow[]}
export type QuotaSnapshot = {
  scope:string; scopeVerified:boolean; planType?:string|null; bindingVersion:number; revision:number
  checkedAt:number; observedAt:number|null; unavailable:boolean; blocked:boolean; partial:boolean
  buckets:Bucket[]; inventory:ReturnType<typeof inventory>|null; inventoryAt:number|null
}
export type QuotaView = NonNullable<Account['quota']> & QuotaSnapshot

export function readObservation(value:unknown):Observation|null {
  if (!record(value) || typeof value.loggedIn!=='boolean') return null
  const info=value.inventory
  const inventory=record(info)?{
    models:Array.isArray(info.models)?info.models.map(id).filter((name):name is string=>name!==null):null,
    servers:Array.isArray(info.servers)?info.servers.flatMap(server=>{
      if (!record(server) || typeof server.name!=='string' || !id(server.name) ||
          typeof server.tools!=='number' || !Number.isSafeInteger(server.tools) || server.tools<0) return []
      return [{name:server.name,tools:server.tools,connected:server.connected===true}]
    }):null,
    ...(info.model!=null && {model:id(info.model),effort:id(info.effort)})
  }:undefined
  return {loggedIn:value.loggedIn,userId:typeof value.userId==='string'?value.userId:null,
    ...('limits' in value && {limits:value.limits}),
    ...(inventory && {inventory})}
}

// Percentages belong to individual provider windows. Never sum buckets or infer
// that an explicit denial has expired just because a local clock crossed a reset.
const id = (value:unknown) => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(value) ? value : null
const record = (value:unknown):value is Record<string,unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const reasons = new Set(['rate_limit_reached','workspace_owner_credits_depleted','workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached','workspace_member_usage_limit_reached'])

export function readLimits(result: unknown) {
  if (!record(result)) return null
  const allowed = typeof result.ordinaryUsageAllowed === 'boolean' ? result.ordinaryUsageAllowed : null
  const map = result.rateLimitsByLimitId
  const fallback=record(result.rateLimits)?result.rateLimits:null
  const entries:[unknown,unknown][] = record(map) && Object.keys(map).length ? Object.entries(map)
    : [[fallback?.limitId ?? 'codex',result.rateLimits]]
  const buckets:Bucket[] = []
  let partial = false
  for (const [key,item] of entries) {
    if (typeof key!=='string' || !id(key) || !record(item) || (item.limitId != null && item.limitId !== key)) {
      partial = true
      continue
    }
    const reason = item.spendControlReached === true ? 'spend_control'
      : typeof item.rateLimitReachedType==='string' && reasons.has(item.rateLimitReachedType) ? item.rateLimitReachedType : null
    const windows:QuotaWindow[] = []
    for (const type of ['primary','secondary'] as const) {
      const w = item[type]
      if (w == null) continue
      if (!record(w)) {partial=true;continue}
      const {usedPercent,windowDurationMins,resetsAt} = w
      if (typeof usedPercent!=='number' || typeof windowDurationMins!=='number' || typeof resetsAt!=='number' ||
          !Number.isFinite(usedPercent) || usedPercent<0 || usedPercent>100 ||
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
export function inventory(modelPage: unknown[]|null,servicePage: unknown[]|null) {
  const models=modelPage?.filter(record)
  const services=servicePage?.filter(record)
  // thread/start uses the model slug, which can differ from the catalog row ID.
  const names = models?.filter(m=>!m.hidden).map(m=>id(m.model ?? m.id)).filter((name):name is string=>name!==null)
  const servers = services?.flatMap(s=>{
    const name=id(s.name)
    if (!name) return []
    return [{name,
      connected:s.runtimeStatus==='connected' && !s.toolsError &&
        typeof s.authStatus==='string' && ['unsupported','bearerToken','oAuth'].includes(s.authStatus),
      tools:record(s.tools) && !s.toolsError ? Object.keys(s.tools).length : 0
    }]
  })
  const model=models?.find(m=>m.isDefault && !m.hidden)
  return {models:names ? [...new Set(names)] : null,servers:servers ?? null,
    ...(model ? {model:id(model.model ?? model.id),effort:id(model.defaultReasoningEffort)} : {})}
}

export function snapshotOf(account: AccountRow | undefined) {
  if (!account?.observation_json) return null
  const snapshot:QuotaSnapshot = JSON.parse(account.observation_json)
  if (snapshot?.bindingVersion!==account.version) return null
  if (!Array.isArray(snapshot.buckets) || snapshot.buckets.some(bucket=>
      !bucket || !id(bucket.limitId) || !Array.isArray(bucket.windows) || bucket.windows.some(w=>
        !w || !['primary','secondary'].includes(w.type) || !Number.isFinite(w.usedPercent) ||
        w.usedPercent<0 || w.usedPercent>100 || !Number.isSafeInteger(w.windowDurationMins) ||
        w.windowDurationMins<=0 || !Number.isSafeInteger(w.resetsAt) || w.resetsAt<=0)))
    throw new Error('额度观测记录无效')
  return snapshot
}

export function saveObservation(db: Store,account: AccountRow | undefined,observation: Observation | null | undefined,now: number=Date.now()) {
  if (!account || account.state!=='enabled' || account.operation) return
  const prev = snapshotOf(account)
  const raw=record(observation?.limits)?observation.limits:{}
  const limits = readLimits(raw)
  const map=record(raw.rateLimitsByLimitId)?raw.rateLimitsByLimitId:{}
  const plan=(record(map.codex)?map.codex.planType:null) ?? (record(raw.rateLimits)?raw.rateLimits.planType:null)
  const reason = limits?.buckets.find(b=>b.limitId==='codex')?.reason
  const blocked = limits?.allowed===false || !!reason || (limits?.allowed!==true && !!prev?.blocked)
  const snapshot:QuotaSnapshot = {
    scopeVerified:!!limits && typeof raw.accountId==='string' && !!raw.accountId.trim(),
    scope:limits && raw.accountId ? scopeOf(account,raw.accountId)
      : prev?.scope ?? scopeOf(account),
    planType:id(plan) ?? prev?.planType,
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

export function quotaView(account: AccountRow,now: number=Date.now()): QuotaView|null {
  const q = snapshotOf(account)
  if (!q) return null
  const windows = q.buckets.flatMap(b=>b.windows)
  const expired = windows.some(w=>w.resetsAt*1000<=now)
  const status = q.blocked ? 'limited' : q.unavailable ? 'unavailable' : expired ? 'expired'
    : !windows.length ? 'unknown' : q.partial ? 'partial' : 'observed'
  return {...q,status,expired}
}
