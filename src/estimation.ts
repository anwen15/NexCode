export type Sample = {actual:number; predicted:number|null; base:number|null}
// Costs are percentage points of ONE metered window. No token conversion.
export function budgetOf(input: unknown) {
  if (input == null) return null
  if (typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k=>!['primary','secondary','buffer'].includes(k))) throw new Error('无效额度预算')
  const result: Record<string,number> = {}
  for (const key of ['primary','secondary','buffer']) {
    const value:unknown = (input as Record<string,unknown>)[key]
    if (value == null) continue
    if (typeof value!=='number' || !Number.isInteger(value) || value < (key==='buffer' ? 0 : 1) || value>100)
      throw new Error('额度上界应为 1 到 100 的整数百分点，安全余量可为 0')
    result[key] = value
  }
  if (!result.primary && !result.secondary) {
    if (result.buffer) throw new Error('请同时填写窗口上界')
    return null
  }
  if (Math.max(result.primary ?? 0,result.secondary ?? 0)+(result.buffer ?? 0)>100)
    throw new Error('上界与安全余量合计超过窗口容量')
  return result
}

function quantile(values: number[],p: number) {
  return values[Math.ceil(values.length*p)-1]
}

// Replay the actual decisions, including their original unadjusted forecasts.
// The floor survives changes to the rolling 20-sample window.
export function estimate(history: Sample[],upper: number|null=null) {
  let floor=0,miss=0,streak=0
  for (const {actual,predicted,base} of history) {
    if (base==null || predicted==null) continue
    if (actual>base) {
      if (miss || floor) floor=Math.max(floor,miss,actual)
      miss=actual
      streak=0
    } else {
      miss=0
      if (floor && ++streak>=5) floor=streak=0
    }
  }
  const values=history.slice(-20).map(s=>s.actual).sort((a,b)=>a-b)
  const count=values.length
  const low=count<20 ? values[0] : quantile(values,0.5)
  const high=count<20 ? values.at(-1) : quantile(values,0.9)
  const base=Math.max(upper ?? 0, high ?? 0) || null
  const predicted=Math.max(floor,base ?? 0) || null
  return {count,low:low??null,high:high??null,base,floor,predicted,upper,
    source:upper && upper>=(high ?? 0) ? 'bound' : !count ? 'unknown' : count<20 ? 'max':'p90'}
}

export function replay(actuals: number[],upper: number|null=null) {
  const history: (Sample & ReturnType<typeof estimate>)[]=[]
  for (const actual of actuals) {
    if (!Number.isFinite(actual) || actual<=0 || actual>100) continue
    const forecast=estimate(history,upper)
    history.push({...forecast,actual})
  }
  return history
}
