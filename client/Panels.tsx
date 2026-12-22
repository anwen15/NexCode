import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowRight, Bot, CircleUserRound, RefreshCw, X } from 'lucide-react'
import { canRefresh, type useQuotaRefresh } from './useQuotaRefresh'
import { AccountImportForm } from './AccountImport'
import { budgetText, Pending } from './Thread'
import {
  accountKey,
  context,
  duration,
  handoffLabel,
  taskStatus,
  name,
  status,
  type Account,
  type Rule,
  type Send,
  type AccountOperation,
  type Packet,
  type Session,
  type State,
  type Task
} from './model'

export function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    ref.current?.showModal()
  }, [])
  return (
    <dialog ref={ref} onCancel={close} aria-label={title}>
      <header>
        <h2>{title}</h2>
        <button className="icon" aria-label="关闭" onClick={close}>
          <X />
        </button>
      </header>
      <div className="modal-body">{children}</div>
    </dialog>
  )
}

export function Accounts({
  state,
  send,
  quota,
  busy,
  authorizing,
  localLogin,
  imported,
  notice
}: {
  state: State
  send: Send
  quota: ReturnType<typeof useQuotaRefresh>
  busy: boolean
  authorizing: boolean
  localLogin?: Packet['localLogin']
  imported?: Packet['imported']
  notice: string
}) {
  const [alias, setAlias] = useState('')
  const [weights, setWeights] = useState<Record<string, number>>({})
  const [evidence, setEvidence] = useState<Record<string, string>>({})
  if (!state.live)
    return (
      <>
        <p>离线演示使用模拟账号，历史与真实项目隔离。</p>
        <button className="solid" onClick={() => window.nex.choose('accounts')}>
          选择项目并进入 Codex 模式
        </button>
      </>
    )
  function act(operation: AccountOperation, a?: Account, weight?: number) {
    const warning: Record<string, string> = {
      login: '重新登录会使原会话和排队任务失效。',
      disable: '停用后排队任务及原会话将失效。',
      logout: '退出登录后排队任务及原会话将失效。',
      remove: '将移除登记，保留账号目录与历史。',
      resolve: '确认原进程已停止，解除占用并停用该账号。',
      pool: weight
        ? '授权此账号参与项目自动分配，可读取项目文件、任务和上游报告。'
        : '移出项目池，不再自动派发或追加输入。'
    }
    if (a && warning[operation] && !confirm(a.account + ' · ' + warning[operation] + '\n确认继续？')) return
    send({
      action: 'account',
      operation,
      account: a?.account || alias.trim(),
      accountId: a?.accountId,
      bindingVersion: a?.bindingVersion ?? 0,
      poolVersion: state.poolVersion,
      weight,
      holder: a?.interruptedOperation ?? undefined,
      evidence: a?.interruptedOperation ? evidence[a.interruptedOperation]?.trim() : undefined
    })
  }
  const valid =
    /^[a-z][a-z0-9_-]{0,47}$/.test(alias.trim()) &&
    !state.managedAccounts?.some((a) => a.account === alias.trim())
  return (
    <>
      <small>账号池仅用于 {state.project}。停用和退出登录会影响所有项目。</small>
      {notice && <p role="status">{notice}</p>}
      {imported && <ul className="import-results">
        {imported.map(row => <li key={row.account} data-status={row.status}>
          <strong>{row.account}</strong> · {row.message}
        </li>)}
      </ul>}
      {authorizing && <button onClick={() => send({ action: 'cancelLogin' })}>取消登录</button>}
      <fieldset disabled={busy || state.archived}>
        <div className="row wrap">
          <input
            placeholder="本机别名，如 work"
            maxLength={48}
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
          />
          <button className="soft" disabled={!valid} onClick={() => act('status')}>
            检查已有登录
          </button>
          <button className="solid" disabled={!valid} onClick={() => act('login')}>
            登录 Codex
          </button>
        </div>
        <small>以小写字母开头，可含数字、下划线和短横线。新账号授权在浏览器中完成。</small>
        {state.managedAccounts?.map((a) => {
          const idle = a.occupancy === 'idle',
            enabled = a.state === 'enabled',
            signed = a.health === 'signed-in'
          const w = weights[a.account] ?? (a.poolWeight || 1)
          const attempt = quota.attempts[accountKey(a)]
          const refreshing = attempt && !attempt.finishedAt
          const recent = attempt?.finishedAt && attempt.finishedAt >= (a.quota?.checkedAt ?? 0)
          const unavailable = !canRefresh(a)
          return (
            <section className="card" key={a.accountId}>
              <div className="row between wrap">
                <b>
                  <CircleUserRound />
                  {a.account}
                </b>
                <div className="row">
                  <small>{a.occupancy === 'uncertain' ? '待核对' : !idle ? '占用中' : enabled ? '已启用' : '已停用'}</small>
                  {enabled && signed && (
                    <button className="soft" disabled={unavailable || refreshing} aria-busy={!!refreshing}
                      title={unavailable ? '账号操作中或待核对，暂不能刷新' : '向 Codex 查询最新额度'}
                      onClick={() => quota.refresh(a)}>
                      <RefreshCw className={refreshing ? 'spin' : ''} />
                      {refreshing ? '刷新中…' : '刷新额度'}
                    </button>
                  )}
                </div>
              </div>
              <small>
                {signed
                  ? a.identityVerified
                    ? '已核实身份'
                    : '身份未核实'
                  : a.health === 'signed-out'
                    ? '已退出'
                    : a.health === 'changed' ? '账号身份已变化，请重新登录' : '待核实'}
              </small>
              {(a.sharedWith?.length || a.bindingVersion) && (
                <details className="account-diagnostics">
                  <summary>账号详情</summary>
                  <small>
                    绑定版本 {a.bindingVersion}
                    {a.sharedWith?.length ? ' · 共享执行位置 ' + a.sharedWith.join('、') : ''}
                  </small>
                </details>
              )}
              <div role="status">
                {refreshing ? <small>正在向 Codex 查询额度…</small>
                  : recent && attempt.error ? <small className="warn">{attempt.error}</small>
                  : enabled && signed && !a.quota ? <small>尚无额度快照</small> : null}
              </div>
              {enabled && signed && a.quota && (
                <>
                  <p className={a.quota.status === 'observed' ? '' : 'warn'}>
                    {a.quota.blocked
                      ? '使用受限，等待服务确认恢复'
                      : a.quota.unavailable
                        ? '读取失败，额度未知'
                        : a.quota.expired
                          ? '已过重置时间，等待新额度'
                          : a.quota.partial
                            ? '部分窗口数据缺失'
                            : a.quota.status === 'unknown'
                              ? '未提供窗口数据'
                              : recent && !attempt.error ? '额度已更新' : '额度快照'}{' '}
                    · {new Date(a.quota.checkedAt).toLocaleString()}
                  </p>
                  {a.quota.unavailable && a.quota.observedAt && (
                    <small>上次有效观测 · {new Date(a.quota.observedAt).toLocaleString()}</small>
                  )}
                  {a.quota.buckets
                    .filter((b) => b.reason)
                    .map((b) => (
                      <p key={b.limitId} className="warn">
                        {b.limitId} ·{' '}
                        {b.reason?.startsWith('workspace_')
                          ? '工作区限制'
                          : b.reason === 'spend_control'
                            ? '支出限制'
                            : '使用量受限'}
                      </p>
                    ))}
                  {a.quota.buckets.map((b) =>
                    b.windows.map((v) => (
                      <div key={b.limitId + v.type} className="quota">
                        <div className="row between">
                          {b.limitId} · {duration(v.windowDurationMins)}
                          <b>
                            {a.quota?.unavailable || v.resetsAt * 1000 <= Date.now() ? '上次剩余' : '剩余'}{' '}
                            {+(100 - v.usedPercent).toFixed(1)}%
                          </b>
                        </div>
                        <progress value={100 - v.usedPercent} max="100" />
                        <small>
                          {v.balance && !a.quota?.unavailable && v.resetsAt * 1000 > Date.now() &&
                            '可分配 ' +
                              v.balance.available +
                              '% · 预留 ' +
                              v.balance.reserved +
                              ' · 待核对 ' +
                              v.balance.pending +
                              ' · '}
                          {new Date(v.resetsAt * 1000).toLocaleString()} 重置
                        </small>
                      </div>
                    ))
                  )}
                  {a.quota.inventory && (
                    <details>
                      <summary>模型与 MCP 工具</summary>
                      <p>{a.quota.inventory.models?.join('、') || '未获取模型清单'}</p>
                      {a.quota.inventory.servers?.map((s) => (
                        <div key={s.name}>
                          {s.name} · {s.connected ? '已连接' : '未连接'} · {s.tools} 项工具
                        </div>
                      ))}
                    </details>
                  )}
                </>
              )}
              {(a.poolWeight > 0 || (enabled && a.identityVerified)) && (
                <div className="row wrap budgets">
                  项目池权重
                  <input
                    type="number"
                    min="1"
                    max="100"
                    value={w}
                    onChange={(e) => setWeights({ ...weights, [a.account]: +e.target.value })}
                  />
                  <button
                    className="soft"
                    disabled={!Number.isInteger(w) || w < 1 || w > 100}
                    onClick={() => act('pool', a, w)}
                  >
                    {a.poolWeight ? '更新权重' : '加入项目池'}
                  </button>
                  {!!a.poolWeight && <button onClick={() => act('pool', a, 0)}>移出项目池</button>}
                </div>
              )}
              <div className="row wrap">
                {a.interruptedOperation ? (
                  <>
                    <input
                      maxLength={300}
                      placeholder="原进程已停止的依据"
                      value={evidence[a.interruptedOperation] || ''}
                      onChange={(e) => setEvidence({ ...evidence, [a.interruptedOperation!]: e.target.value })}
                    />
                    <button
                      disabled={!evidence[a.interruptedOperation]?.trim()}
                      onClick={() => act('resolve', a)}
                    >
                      确认已停止
                    </button>
                  </>
                ) : (
                  <>
                    <button disabled={!idle} onClick={() => act('status', a)}>
                      检查状态
                    </button>
                    <button
                      disabled={enabled ? a.occupancy === 'account' : !idle}
                      onClick={() => act(enabled ? 'disable' : 'enable', a)}
                    >
                      {enabled ? '停用' : '启用'}
                    </button>
                    <button disabled={!idle} onClick={() => act('login', a)}>
                      {signed ? '重新登录' : '登录'}
                    </button>
                    <button
                      disabled={!idle}
                      onClick={() => act(a.health === 'signed-out' ? 'remove' : 'logout', a)}
                    >
                      {a.health === 'signed-out' ? '移除登记' : '退出登录'}
                    </button>
                  </>
                )}
              </div>
            </section>
          )
        })}
        <AccountImportForm state={state} send={send} localLogin={localLogin} imported={imported} />
      </fieldset>
    </>
  )
}

export function Memory({
  state,
  candidate,
  send,
  disabled
}: {
  state: State
  candidate?: Pick<Rule, 'topic' | 'body'>
  send: Send
  disabled: boolean
}) {
  const [prior] = useState(state)
  const [selected, select] = useState(prior.projectRules.find((r) => r.topic === candidate?.topic))
  const [topic, setTopic] = useState(candidate?.topic || '')
  const [body, setBody] = useState(candidate?.body || '')
  const [review, setReview] = useState<'save' | 'revoke'>()
  const current = state.projectRules.find((r) => r.topic === topic.trim())
  const stale =
    state.instance !== prior.instance ||
    state.projectId !== prior.projectId ||
    state.policyVersion !== prior.policyVersion ||
    current?.version !== selected?.version
  const revoke = review === 'revoke'
  function save() {
    send({
      action: 'memory.set',
      topic: topic.trim(),
      body: revoke ? null : body.trim(),
      confirmed: true,
      projectId: prior.projectId,
      expectedVersion: selected?.version || 0,
      expectedPolicyVersion: prior.policyVersion,
      instance: prior.instance
    })
  }
  const warning = stale && (
    <p className="warn">
      {current && !selected ? '该主题已存在，请从列表选择对应规则。' : '项目或规则已变化，请重新打开项目记忆。'}
    </p>
  )
  if (review)
    return (
      <section>
        <h3>{revoke ? '撤销项目规则' : '向项目执行账号共享规则'}</h3>
        <p>{prior.project} · {topic.trim()}</p>
        <pre>{revoke ? selected?.body : body.trim()}</pre>
        {warning}
        <div className="row">
          <button autoFocus onClick={() => setReview(undefined)}>取消</button>
          <button className="solid" disabled={disabled || stale} onClick={save}>
            {revoke ? '确认撤销' : '共享此规则'}
          </button>
        </div>
      </section>
    )
  return (
    <div className="options">
      <small>仅保存可共享的项目规则，避免包含密钥和私人信息。候选内容需确认后才会生效。</small>
      <select
        value={selected?.topic || ''}
        onChange={(e) => {
          const r = prior.projectRules.find((r) => r.topic === e.target.value)
          select(r)
          setTopic(r?.topic || '')
          setBody(r?.body || '')
        }}
      >
        <option value="">新增规则</option>
        {prior.projectRules.map((r) => (
          <option key={r.topic} value={r.topic}>
            {r.topic} · v{r.version} ·{' '}
            {!r.body ? '已撤销' : r.policyVersion === state.policyVersion ? '已生效' : '待重新确认'}
          </option>
        ))}
      </select>
      <input
        maxLength={60}
        placeholder="规则主题"
        readOnly={!!selected}
        value={topic}
        onChange={(e) => setTopic(e.target.value)}
      />
      <textarea
        rows={6}
        maxLength={1600}
        placeholder="共享规则"
        value={body}
        onChange={(e) => setBody(e.target.value)}
      />
      {warning}
      <div className="row">
        <button
          className="solid"
          disabled={!topic.trim() || !body.trim() || disabled || stale}
          onClick={() => setReview('save')}
        >
          确认保存
        </button>
        {selected?.body && (
          <button disabled={disabled || stale} onClick={() => setReview('revoke')}>撤销规则</button>
        )}
      </div>
    </div>
  )
}

export function Changes({
  run,
  repo,
  instance,
  send,
  disabled
}: {
  run: Session
  repo: string
  instance: string
  send: Send
  disabled: boolean
}) {
  const changes = run.changes!
  const target = changes.targets.find((t) => t.repo === repo)
  const [snapshot] = useState({ version: changes.version, instance, state: target?.state, run: run.id })
  const [confirming, setConfirming] = useState(false)
  const { version } = snapshot
  if (
    !target ||
    version !== changes.version ||
    snapshot.instance !== instance ||
    snapshot.state !== target.state ||
    snapshot.run !== run.id
  )
    return <p>主机、目标或候选版本已变化，请重新打开差异与审批。</p>
  const items = changes.items.filter((t) => t.repo === repo)
  const cleanup = ['merged', 'cleaning'].includes(target.state)
  if (confirming && version && target.commit)
    return (
      <section>
        <h3>{cleanup ? '清理已合入的独立工作区' : '将目标仓库快进至已复核提交'}</h3>
        <p>{cleanup ? '以下工作区将被删除，差异与报告保留。' : '只合入当前仓库。其他仓库需要单独确认。'}</p>
        <pre>
          {[target.root, target.branch, target.commit, ...(cleanup ? items.map((i) => i.path) : [])].join('\n')}
        </pre>
        <div className="row">
          <button autoFocus onClick={() => setConfirming(false)}>
            取消
          </button>
          <button
            className="solid"
            disabled={disabled || !changes.ready}
            onClick={() => {
              send({
                action: cleanup ? 'changes.cleanup' : 'changes.merge',
                runId: run.id,
                repo,
                version,
                instance
              })
            }}
          >
            {cleanup ? '清理已合入的工作区' : '合入此版本'}
          </button>
        </div>
      </section>
    )
  return (
    <>
      <b>
        {repo} / {target.branch.replace(/^refs\/heads\//, '')}
      </b>
      <div className="row">
        <code>{target.base?.slice(0, 12)}</code>
        <ArrowRight />
        <code>{target.commit?.slice(0, 12)}</code>
      </div>
      <p>
        {changes.demo ? '离线样例 · ' : ''}
        {status(target.state)} · 复核通过 {changes.reviews.filter((r) => r.pass).length} / 2 ·{' '}
        {version ? 'git diff --check 通过' : '等待完整候选'}
      </p>
      {changes.problem && <p className="warn">{changes.problem}</p>}
      {changes.reviews.some((r) => r.pass === false) && (
        <p className="warn">复核未通过，已阻止合入。请查看复核证据。</p>
      )}
      <pre>{target.patch ?? items.map((i) => i.patch).join('\n')}</pre>
      <details>
        <summary>执行与复核证据、工作区及版本</summary>
        <pre>
          {[
            target.root,
            version,
            ...changes.targets.map((t) => t.repo + ' ' + t.commit),
            ...items.map((i) => i.path),
            ...run
              .tasks!.filter((t) => t.id.startsWith('review-') || items.some((i) => i.task === t.id))
              .map((t) => name(t) + ' · ' + (t.output || t.error || '等待报告'))
          ].join('\n')}
        </pre>
      </details>
      {target.state !== 'cleaned' && (
        <button className="solid" disabled={disabled || !changes.ready} onClick={() => setConfirming(true)}>
          {cleanup ? '确认清理工作区…' : '确认合入当前仓库…'}
        </button>
      )}
    </>
  )
}

export function TaskPanel({
  run,
  choose,
  id,
  close,
  send,
  locked
}: {
  run: Session
  id: string
  choose: (id: string) => void
  close: () => void
  send: Send
  locked: boolean
}) {
  const tasks = run.tasks!
  const task = tasks.find((t) => t.id === id) || tasks.find((t) => t.id === run.finalId) || tasks[0]
  const role = run.cluster?.roles.find((r) => r.taskId === task?.id)
  const files = run.changes?.items.filter((item) => item.task === task?.id)
  const question = run.inbox?.find((item) => item.id === task?.replyTo)
  const upstream = tasks.filter((t) => task?.dependsOn?.includes(t.id))
  const downstream = tasks.filter((t) => t.dependsOn?.includes(task?.id))
  function links(title: string, items: Task[]) {
    if (items.length)
      return (
        <div>
          <small>{title}</small>
          <div className="row wrap">
            {items.map((t) => (
              <button key={t.id} title={t.id + ' · ' + taskStatus(t)} onClick={() => choose(t.id)}>
                {name(t)}
              </button>
            ))}
          </div>
        </div>
      )
  }
  return (
    <aside className="details">
      <header>
        <Bot />
        <b>任务详情</b>
        <button className="icon" title="关闭详情" onClick={close}>
          <X />
        </button>
      </header>
      {task && (
        <article key={task.id}>
          <select aria-label="任务" value={task.id} onChange={(e) => choose(e.target.value)}>
            {tasks.map((t) => (
              <option value={t.id} key={t.id}>
                {name(t)}
              </option>
            ))}
          </select>
          <p>
            {taskStatus(task)} · {task.agent} · {task.account}
          </p>
          {(upstream.length > 0 || downstream.length > 0) && (
            <section className="dependency" aria-label="任务依赖">
              {links('上游依赖', upstream)}
              {upstream.length > 0 && <ArrowDown />}
              <strong>
                {name(task)} · {taskStatus(task)}
              </strong>
              {downstream.length > 0 && <ArrowDown />}
              {links('下游任务', downstream)}
            </section>
          )}
          {files?.map((item) => (
            <section key={item.path}>
              <h3>独立工作区</h3>
              <p>
                {item.repo} · {item.file} · {item.state === 'ready' ? '已保存' : status(item.state)}
              </p>
              <code>{item.path}</code>
            </section>
          ))}
          {(task.output || task.error || task.diagnostic || task.blockedBy?.length || task.evidence || task.review) && (
            <>
              <h3>交付报告{task.reportVersion != null && ' · v' + task.reportVersion}</h3>
              {task.output && <p>{task.output}</p>}
              {task.error && <p className="error">{task.error}</p>}
              {task.diagnostic && <p className="warn">{task.diagnostic}</p>}
              {task.blockedBy?.length ? <p className="warn">受阻于 {task.blockedBy.join('、')}</p> : null}
              {task.evidence && <p>交付依据　{task.evidence.join('、')}</p>}
              {task.review && (
                <p>复核方式　{task.review === 'resolve' ? '交叉核对两份报告' : '独立核查，不接收同批报告'}</p>
              )}
            </>
          )}
          {question && <Pending item={question} run={run} send={send} locked={locked} />}
          {(task.context || task.handoffHistory?.length) && (
            <>
              <h3>工作区上下文{task.context && ' · 第 ' + task.context.generation + ' 代'}</h3>
              {task.context && <p>{context(task.context)}</p>}
              {task.handoffHistory?.map((move) => (
                <p key={move.epoch}>
                  {handoffLabel(move)}
                  <br />
                  {move.progressVersion ? '共享进度 v' + move.progressVersion : '依据平台已确认记录恢复'}
                  {' · 第 ' + move.epoch + ' 任'}
                </p>
              ))}
            </>
          )}
          <h3>任务要求</h3>
          <p>{task.coordinator ? run.goal : task.title || task.prompt}</p>
          {task.acceptance && (
            <p>
              验收　{task.acceptance}
              <br />
              交付　{task.deliverable}
            </p>
          )}
          {task.allocation && (
            <p>
              {task.automatic ? '项目池分配依据' : '等待原因'}　{task.allocation}
            </p>
          )}
          {task.budget && <p>额度预算　{budgetText(task.budget)}</p>}
          {task.estimate && <p>总 Agent 估计　{budgetText(task.estimate)}</p>}
          {task.costs?.map((c) => (
            <section key={c.slot}>
              <h3>{duration(c.minutes)}额度（百分点）</h3>
              <p>
                预计 {c.predicted ?? '未知'} ·{' '}
                {c.source === 'p90'
                  ? '近期 P90'
                  : c.source === 'max'
                    ? '小样本最大值'
                    : c.source === 'bound'
                      ? '手动上界'
                      : '缺少样本'}{' '}
                · {c.count} 条样本
                {c.low != null && (
                  <>
                    <br />
                    {c.count >= 20 ? 'P50–P90' : '样本范围'}　{c.low}–{c.high}
                  </>
                )}
                {c.floor > 0 && (
                  <>
                    <br />
                    低估修正下限　{c.floor}
                  </>
                )}
                <br />
                预留 {c.future} · 余量 {c.buffer} · 待核对 {c.pending}
                <br />
                {c.actual != null
                  ? '已确认消耗 ' + c.actual + ' · ' + (c.learnable ? '已纳入估算' : '仅记账')
                  : c.delta != null
                    ? '同期增量 ' + c.delta + ' · 归属待确认'
                    : '暂无同周期观测'}
              </p>
              {!locked &&
                c.actual == null &&
                c.delta != null &&
                c.delta >= 0 &&
                c.ended &&
                c.ended < c.resets * 1000 && (
                  <button
                    className="soft"
                    onClick={() => {
                      if (
                        task.dispatchId && c.delta != null && confirm(
                          task.account +
                            ' 的同期增量为 ' +
                            c.delta +
                            ' 个百分点。确认全部归属本次派发并解除相应占用？'
                        )
                      )
                        send({
                          action: 'quota.confirm',
                          runId: run.id,
                          dispatchId: task.dispatchId,
                          slot: c.slot,
                          delta: c.delta
                        })
                    }}
                  >
                    核对此窗口消耗
                  </button>
                )}
            </section>
          ))}
          <h3>派发记录</h3>
          <small>
            {role?.roleId} · {role && status(role.state)}
          </small>
          {!role?.history.length && <p>未派发</p>}
          {role?.history
            .slice()
            .reverse()
            .map((h) => (
              <details key={h.dispatchId}>
                <summary>
                  {h.endedAt ? '历史实例' : '当前实例'} · {h.account} · {status(h.phase)}
                </summary>
                <code>
                  实例　{h.agentId}
                  <br />
                  派发　{h.dispatchId}
                  {h.sessionId && (
                    <>
                      <br />
                      会话　{h.sessionId} · 第 {h.generation} 代
                    </>
                  )}
                </code>
                {h.reportVersion != null && <p>交付报告 v{h.reportVersion}</p>}
                {h.endedAt && (
                  <p>
                    {h.endedAt} · {h.stopReason && status(h.stopReason)}
                  </p>
                )}
              </details>
            ))}
          {task.inputs?.map((entry) => {
            const source = tasks.find((t) => t.id === entry.id)
            return (
              <details key={entry.dispatchId}>
                <summary>
                  输入报告 · {source ? name(source) : entry.id} · v{entry.reportVersion}
                </summary>
                <code>{entry.dispatchId}</code>
                <p>
                  {source?.dispatchId === entry.dispatchId && source.reportVersion === entry.reportVersion
                    ? source.output || '暂无报告'
                    : '当前派发或报告版本已变化，请核对历史记录。'}
                </p>
              </details>
            )
          })}
        </article>
      )}
    </aside>
  )
}
