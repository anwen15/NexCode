import { FolderOpen, GitBranch, Plus } from 'lucide-react'
import { accountKey, duration, name, type State, type Send, type Binding } from './model'

type Choice = {
  key: string
  budget: Record<string, number>
  budgets?: Record<string, Record<string, number>>
}
export type Plan = {
  dynamic: boolean
  review: boolean
  files?: string
  handoff?: string
  choices: Record<string, Choice>
  preservedChoices?: {
    fixed: Record<string, Choice>
    dynamic: Record<string, Choice>
  }
}
function acpKey(binding:{accountId:string;bindingVersion:number}) {
  return 'claude-acp:'+binding.accountId+':'+binding.bindingVersion
}

export const initialPlan: Plan = { dynamic: false, review: false, choices: {} }
function roles(state: State, plan: Plan) {
  return plan.dynamic
    ? [
        {
          id: 'coord-0',
          label: '总 Agent',
          prompt: '拆解目标，验收各批报告并交付最终结论。每轮使用同一账号。'
        },
        { id: 'worker-template', label: 'Worker', prompt: '按授权执行子任务，读取明确指定的上游报告。' }
      ]
    : state.plan.map((t) => ({ id: t.id, label: name(t), prompt: t.prompt }))
}
export function planBindings(state: State, plan: Plan) {
  if (!state.live) return []
  if (plan.handoff && plan.handoff !== state.poolVersion) return null
  const bindings: Binding[] = []
  for (const task of roles(state, plan)) {
    const choice = plan.choices[task.id]
    if (!choice) return null
    const { budget, key } = choice
    const acp=!plan.dynamic && state.acp?.bindings.find(b=>acpKey(b)===key)
    if (acp) {
      bindings.push({taskId:task.id,agent:'claude-acp',...acp})
      continue
    }
    const { buffer = 0, ...bounds } = budget
    const values = Object.values(bounds)
    if (
      (plan.handoff && !values.length) ||
      !Number.isInteger(buffer) ||
      buffer < 0 ||
      (buffer && !values.length) ||
      values.some((n) => !Number.isInteger(n) || n < 1 || n + buffer > 100)
    )
      return null
    if (
      task.id !== 'coord-0' &&
      state.poolVersion &&
      key === 'pool:' + state.poolVersion &&
      state.managedAccounts?.some((a) => a.poolWeight > 0)
    ) {
      bindings.push({ taskId: task.id, automatic: true, poolVersion: state.poolVersion, budget })
    } else {
      const a = state.managedAccounts?.find((a) => accountKey(a) === key && state.accounts.includes(a.account))
      if (!a) return null
      bindings.push({
        taskId: task.id,
        account: a.account,
        accountId: a.accountId,
        bindingVersion: a.bindingVersion,
        budget
      })
    }
  }
  return bindings
}

export function PlanForm({
  state,
  plan,
  update,
  accounts,
  send
}: {
  state: State
  plan: Plan
  update: (p: Plan) => void
  accounts: () => void
  send: Send
}) {
  const pool = state.managedAccounts?.filter((a) => a.poolWeight > 0) || []
  const hasCodexAccount = state.managedAccounts?.some(
    (a) => state.accounts.includes(a.account) && a.health === 'signed-in' && a.state === 'enabled'
  )
  const set = (part: Partial<Plan>) => update({ ...plan, ...part })
  const assign = (id: string, choice: Choice) => {
    const previous = plan.choices[id]
    const budgets = { ...(previous?.budgets || {}) }
    if (previous?.key) budgets[previous.key] = previous.budget
    const budget = previous?.key === choice.key
      ? choice.budget
      : choice.key
        ? budgets[choice.key] || choice.budget
        : choice.budget
    set({ choices: { ...plan.choices, [id]: { ...choice, budget, budgets } } })
  }
  function switchMode(dynamic: boolean) {
    if (plan.dynamic === dynamic) return
    const current = plan.dynamic ? 'dynamic' : 'fixed'
    const target = dynamic ? 'dynamic' : 'fixed'
    const preservedChoices = {
      ...(plan.preservedChoices || { fixed: {}, dynamic: {} }),
      [current]: plan.choices
    }
    update({
      ...plan,
      dynamic,
      choices: preservedChoices[target] || {},
      preservedChoices
    })
  }
  async function addRepo() {
    const path = await window.nex.choose('repository')
    if (!path) return
    let n = 2
    while (state.repositories.some((r) => r.id === 'repo' + n)) n++
    if (confirm('将 ' + path + ' 登记为 repo' + n + '？项目策略将更新，旧任务可能无法继续或合入。'))
      send({
        action: 'repository.add',
        repo: 'repo' + n,
        path,
        projectId: state.projectId,
        expectedPolicyVersion: state.policyVersion
      })
  }
  return (
    <>
      <div className="row between">
        <div className="switch">
          {['固定计划', '总 Agent 自主协作'].map((v, i) => (
            <button
              key={v}
              aria-pressed={plan.dynamic === !!i}
              onClick={() => switchMode(!!i)}
            >
              {v}
            </button>
          ))}
        </div>
        {!plan.dynamic && (
          <button onClick={() => window.nex.choose('plan')}>
            <FolderOpen />
            打开其他计划
          </button>
        )}
      </div>
      <h1>{plan.dynamic ? '由总 Agent 拆解目标' : '核对协作计划'}</h1>
      <p>
        {plan.dynamic
          ? '默认只读，最多 3 批、8 个核查任务。提问、答复与继续执行可能消耗额度。'
          : '输入的目标会追加到每项任务。跨账号依赖会把报告交给下游账号。'}
      </p>
      {plan.dynamic && (
        <div className="options">
          {plan.files === undefined && (
            <label>
              <input
                type="checkbox"
                checked={plan.review}
                onChange={(e) => set({ review: e.target.checked })}
              />
              每批追加任务先由我确认
            </label>
          )}
          {(state.live || plan.files === undefined) && (
            <label>
              <input
                type="checkbox"
                disabled={state.live && !pool.length}
                checked={!!plan.handoff}
                onChange={(e) => set({ handoff: e.target.checked ? state.poolVersion || 'demo' : undefined })}
              />
              {state.live
                ? '允许项目池连续接替，替补可读取任务、获准报告、共享进度和已确认的人工介入'
                : '演示 Worker 交接和总 Agent 接替'}
            </label>
          )}
          {plan.handoff && state.live && plan.handoff !== state.poolVersion && (
            <p className="warn">项目池已变化，请重新勾选接替授权。</p>
          )}
          {state.live && plan.handoff && <small>自动接替需要为总 Agent 和 Worker 分别填写窗口预算。</small>}
          <label>
            <input
              type="checkbox"
              checked={plan.files !== undefined}
              onChange={(e) =>
                set({
                  review: false,
                  handoff: undefined,
                  files: e.target.checked
                    ? state.live
                      ? ''
                      : 'main:src/example.txt\nmain:test/example.txt'
                    : undefined
                })
              }
            />
            {state.live ? '隔离开发 · 仅允许写入指定文件' : '演示隔离开发 · 使用独立样例仓库'}
          </label>
          {plan.files !== undefined && (
            <>
              {state.live && (
                <>
                  {state.repositories.map((r) => (
                    <small key={r.id}>
                      {r.id} · {r.path}
                    </small>
                  ))}
                  <button onClick={addRepo}>
                    <Plus />
                    登记协作仓库
                  </button>
                </>
              )}
              <textarea
                value={plan.files}
                maxLength={1200}
                onChange={(e) => set({ files: e.target.value })}
                placeholder="main:src/index.js"
              />
              <small>
                每行一个仓库标识和文件路径，最多六项。独立复核会收到组合差异和报告，合入前需再次确认。
              </small>
            </>
          )}
        </div>
      )}
      {state.live && (
        <>
          <button className="soft" onClick={accounts}>
            {pool.length ? '项目账号池 · ' + pool.length + ' 个账号' : '添加或管理账号'}
          </button>
          {!plan.dynamic && state.acp?.reason && !hasCodexAccount && (
            <p className="muted">{state.acp.name} 暂不可用 · {state.acp.reason}</p>
          )}
          <p className="muted">请选择执行账号。预算是可选的，只有需要限制额度时才填写。</p>
        </>
      )}
      {roles(state, plan).map((task, i) => {
        const choice = plan.choices[task.id]
        const account = state.managedAccounts?.find(
          (a) => accountKey(a) === choice?.key && state.accounts.includes(a.account)
        )
        const automatic = !!pool.length && choice?.key === 'pool:' + state.poolVersion
        const acp = !plan.dynamic && state.acp?.bindings.find(b=>acpKey(b)===choice?.key)
        const stale = !!choice?.key && !account && !automatic && !acp
        const windows = (automatic ? pool : account ? [account] : []).flatMap(
          (a) => a.quota?.buckets.find((b) => b.limitId === 'codex')?.windows || []
        )
        return (
          <section key={task.id} className="card role">
            <div className="row between">
              <b>
                <GitBranch />
                {task.label}
              </b>
              {state.live ? (
                <select
                  aria-label={task.label + ' 执行账号'}
                  value={stale ? '' : choice?.key || ''}
                  onChange={(e) => assign(task.id, { key: e.target.value, budget: {} })}
                >
                  <option value="">选择执行账号</option>
                  {state.managedAccounts
                    ?.filter((a) => state.accounts.includes(a.account))
                    .map((a) => (
                      <option value={accountKey(a)} key={a.account}>
                        {a.account}
                      </option>
                    ))}
                  {!plan.dynamic && state.acp?.bindings.map(b=>(
                    <option key={acpKey(b)} value={acpKey(b)}>{state.acp?.name} · {b.account} · 只读</option>
                  ))}
                  {pool.length > 0 && task.id !== 'coord-0' && (
                    <option value={'pool:' + state.poolVersion}>自动分配 · 项目账号池</option>
                  )}
                </select>
              ) : (
                <small>{plan.dynamic ? (i ? 'beta' : 'alpha') : state.plan[i].account}</small>
              )}
            </div>
            <p>{task.prompt}</p>
            {!plan.dynamic && state.plan[i].dependsOn?.length ? (
              <small>上游报告　{state.plan[i].dependsOn.join('、')}</small>
            ) : null}
            {stale && <p className="warn">账号绑定或项目池已变化，请重新选择执行账号。</p>}
            {automatic && <p className="muted">候选账号　{pool.map((a) => a.account).join('、')}</p>}
            {account && (account.quota?.expired || account.quota?.unavailable || !windows.length) && (
              <p className="warn">窗口数据待刷新，已填写的预算保留。请在账号管理中核对额度。</p>
            )}
            {acp && <p className="muted">仅返回文本报告，不支持人工介入、自动换代、账号池或接替。</p>}
            {state.live && choice?.key && !stale && !acp && (
              <details className="budget-editor" open={Object.keys(choice.budget).length > 0 || undefined}>
                <summary>
                  {Object.keys(choice.budget).length ? '已设置额度上限' : '设置额度上限（可选）'}
                </summary>
                <div className="row wrap budgets">
                  {['primary', 'secondary', 'buffer'].map((key, j) => {
                    const slots = windows.filter((w) => w.type === key)
                    const minutes = slots[0]?.windowDurationMins
                    const available =
                      !automatic && !account?.quota?.expired && !account?.quota?.unavailable
                        ? slots[0]?.balance?.available
                        : undefined
                    return (
                      <label key={key}>
                        {minutes && slots.every((w) => w.windowDurationMins === minutes)
                          ? duration(minutes) + '上界'
                          : ['主窗口上界', '次窗口上界', '每窗余量'][j]}
                        {available != null ? '（可用 ' + available + '%）' : ''}
                        <input
                          type="number"
                          min={j === 2 ? 0 : 1}
                          max={100}
                          value={choice.budget[key] ?? ''}
                          onChange={(e) => {
                            const budget = { ...choice.budget }
                            if (e.target.value === '') delete budget[key]
                            else budget[key] = Number(e.target.value)
                            assign(task.id, { ...choice, budget })
                          }}
                        />
                      </label>
                    )
                  })}
                </div>
              </details>
            )}
          </section>
        )
      })}
    </>
  )
}
