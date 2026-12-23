import { useEffect, useState } from 'react'
import { accountKey, type Account, type Packet, type State } from './model'

type Attempt = { requestId: string; finishedAt?: number; error?: string }
const minute = 60_000

export function canRefresh(a: Account) {
  return a.state === 'enabled' && (a.health === 'signed-in' || !!a.canRecheck) &&
    !['account', 'uncertain'].includes(a.occupancy)
}

function nextCheck(a: Account, watching: boolean, last?: Attempt) {
  if (a.canRecheck) return watching ? (last?.error && last.finishedAt ? last.finishedAt + minute : 0) : Infinity
  const q = a.quota
  // A reset is a reason to ask the provider, never evidence of a replenished balance.
  const resets = q?.buckets.flatMap(b => b.windows.map(w => w.resetsAt * 1000)) ?? []
  const reset = Math.min(...resets.filter(t => t > (q?.checkedAt ?? 0)))
  const retry = !q || q.unavailable || q.expired || !resets.length || q.partial
  const periodic = (q?.checkedAt ?? 0) + (retry ? minute : 5 * minute)
  if (last?.error && last.finishedAt && last.finishedAt >= (q?.checkedAt ?? 0)) {
    return watching ? last.finishedAt + minute : Math.max(reset, last.finishedAt + minute)
  }
  return watching ? Math.min(reset, periodic) : reset
}

export function useQuotaRefresh(state: State | undefined, watching: boolean, paused: boolean) {
  const [attempts, setAttempts] = useState<Record<string, Attempt>>({})
  useEffect(() => setAttempts({}), [state?.instance, state?.projectId])

  function refresh(a: Account) {
    if (!state?.live || state.archived || paused || !canRefresh(a)) return
    const key = accountKey(a)
    if (attempts[key] && !attempts[key].finishedAt) return
    const requestId = crypto.randomUUID()
    setAttempts(old => ({ ...old, [key]: { requestId } }))
    window.nex.command({
      action: 'account', operation: 'refresh', requestId, instance: state.instance,
      account: a.account, accountId: a.accountId, bindingVersion: a.bindingVersion
    })
  }

  function finish(result: NonNullable<Packet['quotaResult']>) {
    const finishedAt = Date.now()
    setAttempts(old => {
      const key = Object.keys(old).find(k => old[k].requestId === result.requestId)
      return key ? { ...old, [key]: { ...result, finishedAt } } : old
    })
  }

  useEffect(() => {
    if (!state?.live || state.archived || paused || Object.values(attempts).some(a => !a.finishedAt)) return
    // Serialize background probes. Manual refreshes on other cards remain available.
    const [next] = (state.managedAccounts ?? [])
      .filter(canRefresh)
      .map(a => ({ a, at: nextCheck(a, watching, attempts[accountKey(a)]) }))
      .sort((a, b) => a.at - b.at)
    if (!next || !Number.isFinite(next.at)) return
    const delay = next.at - Date.now()
    if (delay <= 0) refresh(next.a)
    else if (delay <= 2_147_483_647) {
      const timer = window.setTimeout(() => refresh(next.a), delay)
      return () => clearTimeout(timer)
    }
  }, [state, watching, paused, attempts])

  return { attempts, refresh, finish }
}
