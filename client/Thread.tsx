import {
  Bot,
  Check,
  ChevronRight,
  CircleDashed,
  CircleStop,
  GitPullRequest,
  MessagesSquare,
  Play,
  Square,
  X,
  GripVertical
} from 'lucide-react'
import { PatchCount, PatchPreview } from './Patch'
import { useLayoutEffect, useRef, useState, type DragEvent } from 'react'
import {
  context,
  handoffLabel,
  taskStatus,
  name,
  status,
  tone,
  workersOf,
  runCommand,
  type Session,
  type Item,
  type Send,
  type Choice,
  type Task,
  type Message
} from './model'

type Props = {
  run: Session
  worker?: Task
  expert: boolean
  locked: boolean
  selected: boolean
  chosen: string
  review?: string
  openTask: (t: Task) => void
  focus: () => void
  close: () => void
  send: Send
  changes: (repo: string) => void
  candidate: () => void
  toggleReview: () => void
  suggest: (text: string) => void
  move: (from: string, to: string | number) => void
  offsets: Map<string, number>
  scrollKey: string
  drag: { current: string | null }
}

export function budgetText(values: Record<string, number>) {
  return (
    [
      ['primary', '主窗口'],
      ['secondary', '次窗口'],
      ['buffer', '余量']
    ]
      .filter(([key]) => values[key] != null)
      .map(([key, label]) => label + ' ' + values[key] + ' 点')
      .join(' · ') || '未设单次窗口上界'
  )
}

export function Pending({
  item,
  run,
  send,
  locked
}: {
  item: Item
  run: Session
  send: Send
  locked: boolean
}) {
  const [editing, edit] = useState(false)
  const [answer, write] = useState('')
  const respond = (choice: Choice) =>
    send({
      action: 'inbox.respond',
      ...runCommand(run),
      itemId: item.id,
      revision: item.revision,
      choice,
      text: answer.trim() || null
    })
  const question = item.kind === 'question'
  const waiting = item.state === 'user'
  const t = run.tasks!.find((t) => t.id === item.taskId)!
  return (
    <section className={'card inbox' + (waiting ? ' waiting' : '')}>
      <div className="row between">
        <b>{question ? name(t) : '总 Agent · 追加任务'}</b>
        <small>{waiting ? (question ? '等待你答复' : '等待你确认') : status(item.state)}</small>
      </div>
      <p>{item.body}</p>
      <small>
        {item.progress} {item.reason}
      </small>
      {item.answer && (
        <p>
          {item.by === 'user' ? '你' : item.by === 'coordinator' ? '总 Agent' : item.by}　{item.answer}
        </p>
      )}
      {item.targets?.map((id) => {
        const target = run.tasks!.find((t) => t.id === id)!
        return (
          <div key={id}>
            <b>
              {name(target)} · {target.account}
            </b>
            <p>
              验收　{target.acceptance}
              <br />
              交付　{target.deliverable}
            </p>
            <small>
              读取报告　
              {target.dependsOn?.map((dep) => name(run.tasks!.find((t) => t.id === dep)!)).join('、') || '无'}
              <br />
              预算　{target.budget ? budgetText(target.budget) : '未设单次窗口上界'}
              {target.estimate && ' · 预计 ' + budgetText(target.estimate)}
            </small>
          </div>
        )
      })}
      {run.status === 'running' && !locked && (
        <>
          {item.state === 'coordinator' && (
            <button className="soft" onClick={() => respond('takeover')}>
              我来答复
            </button>
          )}
          {waiting &&
            (question ? (
              <>
                {editing && (
                  <textarea
                    autoFocus
                    aria-label="答复 Worker"
                    maxLength={2000}
                    value={answer}
                    onChange={(e) => write(e.target.value)}
                  />
                )}
                <button
                  className="soft"
                  disabled={editing && !answer.trim()}
                  onClick={() => (editing ? respond('answer') : edit(true))}
                >
                  {editing ? '答复并继续' : '填写答复'}
                </button>
                {item.canReturn && <button onClick={() => respond('return')}>交还总 Agent</button>}
              </>
            ) : (
              <>
                <p className="muted">沿用原账号授权和预算，批准后可能消耗额度。</p>
                <button className="soft" onClick={() => respond('approve')}>
                  批准只读任务
                </button>
                <button onClick={() => respond('reject')}>拒绝本批</button>
              </>
            ))}
        </>
      )}
    </section>
  )
}

function Messages({
  messages,
  author,
  worker = false
}: {
  messages?: Message[]
  author: string
  worker?: boolean
}) {
  return messages?.map((m, i) =>
    m.role === 'user' ? (
      <div key={i} className="bubble">
        {worker && <small>我 · 人工介入 · {status(m.delivery || 'steer_unknown')}</small>}
        {m.text}
      </div>
    ) : m.role === 'error' ? (
      <p className="error" key={i}>
        {m.text}
      </p>
    ) : (
      <section key={i}>
        <b className="author">
          <span className="bot">
            <Bot />
          </span>
          {m.account ? 'Codex · ' + m.account : author}
        </b>
        <p>{m.text}</p>
      </section>
    )
  )
}

function WorkerThread(p: Props) {
  const t = p.worker!,
    run = p.run,
    author = 'Worker ' + (workersOf(run).indexOf(t) + 1)
  return (
    <>
      {t.context && <small>{context(t.context)}</small>}
      {t.handoff && <p>{handoffLabel(t.handoff)}</p>}
      <div className="bubble">
        <small>
          <Bot />总 Agent · {t.dispatchId ? '任务派发' : '计划任务'}
        </small>
        {t.acceptance ? t.title + '\n验收标准　' + t.acceptance + '\n交付物　' + t.deliverable : t.prompt}
      </div>
      {run.inbox
        ?.filter((m) => m.taskId === t.id)
        .map((item) => (
          <Pending key={item.id} item={item} {...p} />
        ))}
      {!!t.inputs?.length && (
        <p className="muted">
          上游报告　{t.inputs.map((i) => name(run.tasks!.find((s) => s.id === i.id)!)).join('、')}
        </p>
      )}
      <Messages messages={t.messages} author={author} worker />
      {run.changes?.items
        .filter((item) => item.task === t.id && item.patch)
        .map((item) => (
          <details className="inline-patch" key={item.file} open={!p.expert}>
            <summary>
              {item.file} <PatchCount text={item.patch!} />
            </summary>
            <PatchPreview text={item.patch!} />
            <button onClick={() => p.changes(item.repo)}>查看仓库差异与审批</button>
          </details>
        ))}
      {t.output ? (
        <>
          <b className="author">
            <span className="bot">
              <Bot />
            </span>
            {author} → 总 Agent
          </b>
          <p>{t.output}</p>
        </>
      ) : (
        <p className={t.error ? 'error' : 'muted'}>
          {t.status === 'running' && <i className="live-dot" />}
          {t.error || author + ' · ' + name(t) + ' · ' + taskStatus(t)}
        </p>
      )}
    </>
  )
}

const reviewStatus: Record<string, string> = {
  sending: '正在提交', submitted: '已接单', working: '复核中', checking: '正在核对',
  'input-required': '等待确认', 'auth-required': '需要认证', unauthorized: '授权已失效',
  'cancel-pending': '取消待核实', canceled: '已取消', failed: '复核失败', rejected: '已拒绝',
  incomplete: '成果不完整', candidate: '等待本地验收', accepted: '已验收', late: '迟到结果，仅留证',
  evidence: '仅保留证据', reconciled: '已核销', discarded: '已弃用', reconcile: '待核对'
}

function ExternalReview({ item, run, send, locked }: Pick<Props, 'run' | 'send' | 'locked'> & {
  item: NonNullable<Session['delegations']>[number]
}) {
  const d = item
  const act = (operation: 'query' | 'cancel' | 'input' | 'accept' | 'review' | 'discard' | 'rebind' | 'reconcile') =>
    send({ action: 'delegation.control', runId: run.id, id: d.id, revision: d.revision, epoch: d.epoch, operation })
  return (
    <section className={'card inbox' + (d.pending ? ' waiting' : '')}>
      <div className="row between">
        <b>外部复核 · {d.service}</b>
        <small>{d.authorizationRequired ? '需重新授权' : reviewStatus[d.state] ?? '待核对'}</small>
      </div>
      <p>{d.taskId} · {d.charged == null ? '预留 ' + d.reserved : '已核销 ' + d.charged} 费用单位</p>
      {d.canQuery && <small>自动核对至 {new Date(d.deadline).toLocaleString()} · 任务保留至 {new Date(d.expiresAt).toLocaleString()}</small>}
      {d.state === 'reconcile' && Date.now() >= d.expiresAt && <p>远端任务已过保留期，请通过受信服务核对最终费用。</p>}
      {d.canRebind ? <p>已发现同一服务的新授权。重新绑定只更新授权，不会重发任务。</p> :
        (d.pending === 'auth' || d.authorizationRequired) && <p>请通过受信任的服务入口重新授权。请勿在对话中发送凭据。</p>}
      {d.canReview && <p>原委托已返回结果。请先在当前任期核对本地证据，再决定是否验收。</p>}
      {d.pending === 'input' && <p>仅允许继续复核已提交的测试统计，不追加项目资料。</p>}
      {d.report && <p className="external-report">{d.report}</p>}
      <div className="row wrap">
        {d.pending === 'input' && d.canQuery && <button disabled={locked} onClick={() => act('input')}>确认继续复核</button>}
        {d.canRebind && <button className="soft" disabled={locked} onClick={() => act('rebind')}>绑定新授权</button>}
        {d.canReview && <button className="soft" disabled={locked} onClick={() => act('review')}>查看留存报告</button>}
        {d.canAccept && <button disabled={locked} onClick={() => act('accept')}>验收复核报告</button>}
        {d.canDiscard && <button className="soft" disabled={locked} onClick={() => {
          if (confirm('弃用后不能再验收此报告。费用仍需单独核对，确认弃用？')) act('discard')
        }}>弃用报告</button>}
        {d.canReconcile && <button className="soft" disabled={locked} onClick={() => act('reconcile')}>核对最终费用</button>}
        {d.canQuery && <button className="soft" disabled={locked} onClick={() => act('query')}>查询原任务</button>}
        {d.canCancel && <button className="soft" disabled={locked} onClick={() => act('cancel')}>申请取消复核</button>}
      </div>
    </section>
  )
}

const effectLabel: Record<string, string> = {
  tool: '工具调用', background: '后台进程或子任务',
  start: '执行', cancel: '取消', interrupt: '中断', input: '人工介入', write: '文件写入', rewrite: '上下文重写'
}

function StopReview({ item, run, send, locked }: Pick<Props, 'run' | 'send' | 'locked'> & {
  item: NonNullable<Session['recovery']>[number]
}) {
  const [evidence, write] = useState('')
  const [confirmed, confirmStop] = useState(false)
  const task = run.tasks?.find((t) => t.dispatchId === item.holder)
  const last = item.lastEventAt ?? item.startedAt
  const operation = item.kind === 'turn' ? (run.kind === 'run' ? '报告追问' : '普通对话') : task ? name(task) : item.taskId
  return (
    <section className="card inbox waiting stop-review" aria-label="核对执行状态">
      <div className="row wrap between">
        <b>{operation} · {item.account}</b>
        <small>停止待核对</small>
      </div>
      <p>请先核实原执行器、子进程和工具都已停止。确认后将解除账号占用，不会重发任务或清除待核对费用。</p>
      <small>{item.agent} · {item.kind === 'turn' ? '轮次' : '派发'} {item.holder}</small>
      {last != null && <small>{item.lastEventAt == null ? '开始时间' : '最近进度'}　{new Date(last).toLocaleString()}</small>}
      {!!item.unresolved.length && <small>待核对操作　{item.unresolved.map((v) => effectLabel[v] ?? v).join('、')}</small>}
      {task?.costs?.map((c) => (
        <small key={c.slot}>{c.minutes} 分钟窗口 · 预留 {c.future} · 待核对 {c.pending}</small>
      ))}
      <label>停止依据
        <textarea value={evidence} rows={2} maxLength={500} disabled={locked}
          placeholder="记录核对方式与结果，请勿填写凭据" onChange={(e) => write(e.target.value)} />
      </label>
      <div className="row wrap between">
        <label><input type="checkbox" checked={confirmed} disabled={locked}
          onChange={(e) => confirmStop(e.target.checked)} /> 已核实原执行和工具全部停止</label>
        <button className="solid" disabled={locked || !confirmed || !evidence.trim()}
          onClick={() => send({ action: 'execution.resolve', entryId: run.id, holder: item.holder,
            version: item.version, evidence: evidence.trim() })}>确认停止并解除占用</button>
      </div>
    </section>
  )
}

function MainThread(p: Props) {
  const { run: r } = p,
    workers = workersOf(r),
    tasks = r.tasks || [],
    done = tasks.filter((t) => t.status === 'completed').length
  const final = tasks.find((t) => t.id === r.finalId)
  const [collapsed, collapse] = useState(false)
  const control = (action: 'resume' | 'cancel') => {
    if (confirm(action === 'cancel' ? '确认取消整次协作，包括所有仍在执行的分支？' : '继续所有可恢复的任务？'))
      p.send({ action, ...runCommand(r) })
  }
  return (
    <>
      {r.kind === 'run' && (
        <>
          <div className="bubble">{r.goal}</div>
          <div className="row heading">
            <span className="bot">
              <Bot />
            </span>
            <b>总 Agent</b>
            <small>
              {r.autonomous ? '自主协作' : '固定计划'} · {r.changes ? '隔离开发' : '多 Agent 协作'}
            </small>
          </div>
          {r.status === 'completed' && final && (final.output || final.error) && (
            <section className="card result-summary">
              <b>{name(final)} · 结果</b>
              <p>{final.output || final.error}</p>
              {final.evidence && (
                <small>
                  报告依据　{final.evidence.map((id) => name(tasks.find((x) => x.id === id)!)).join('、')}
                </small>
              )}
            </section>
          )}
          <section className="card progress">
            <div className="row between">
              <button aria-expanded={!collapsed} onClick={() => collapse(!collapsed)}>
                <ChevronRight className={collapsed ? '' : 'down'} />
                协作进度　{done} / {tasks.length}
              </button>
              {r.status === 'completed' &&
                !!final?.inputs?.length &&
                final.inputs.every((i) =>
                  tasks.some((t) => t.id === i.id && t.dispatchId === i.dispatchId)
                ) && (
                  <button className="soft" onClick={p.toggleReview}>
                    {p.review ? (
                      <>
                        <Square />
                        停止回顾
                      </>
                    ) : (
                      <>
                        <Play />
                        回顾交接
                      </>
                    )}
                  </button>
                )}
            </div>
            {!collapsed &&
              tasks.map((t) => {
                const n = workers.indexOf(t)
                return (
                  <button
                    className={
                      'task ' +
                      (p.chosen === t.id || p.review === t.id ? 'current ' : '') +
                      (n < 0 ? 'coordinator' : tone(n))
                    }
                    key={t.id}
                    onClick={() => p.openTask(t)}
                    title={name(t) + ' · ' + t.account}
                  >
                    <span className="bot">
                      <Bot />
                    </span>
                    {n >= 0 && <span className="worker-id">W{n + 1}</span>}
                    <b>{name(t)}</b>
                    <small>{t.account}</small>
                    <span className={'state ' + t.status}>
                      {t.status === 'completed' ? (
                        <Check />
                      ) : t.status === 'running' ? (
                        <CircleDashed className="spin" />
                      ) : null}
                      {taskStatus(t)}
                    </span>
                    <ChevronRight />
                  </button>
                )
              })}
            {p.review && <p>{tasks.find((t) => t.id === p.review)?.output}</p>}
          </section>
          {tasks
            .filter((t) => t.handoff)
            .map((t) => (
              <p key={t.id}>
                {name(t)} · {handoffLabel(t.handoff!)}
              </p>
            ))}
          {r.changes && (
            <section className="card">
              <b>
                <GitPullRequest />
                隔离开发 · 复核通过{' '}
                {r.changes.reviews.filter((v) => v.pass).length} / 2
              </b>
              {r.changes.problem && <p className="error">{r.changes.problem}</p>}
              {r.changes.targets.map((t) => (
                <div key={t.repo} className="row wrap">
                  <button className="soft" onClick={() => p.changes(t.repo)}>
                    差异与审批 · {t.repo}
                  </button>
                  {status(t.state)}
                </div>
              ))}
            </section>
          )}
          {r.delegations?.map((item) => (
            <ExternalReview key={item.id} item={item} {...p} />
          ))}
          {r.inbox?.map((item) => (
            <Pending key={item.id} item={item} {...p} />
          ))}
          {tasks
            .filter((t) => t !== final && t.coordinator && (t.output || t.error))
            .map((t) => (
              <section key={t.id}>
                <b>
                  {name(t)} · {t.account}
                </b>
                <p>{t.output || t.error || status(t.status)}</p>
                {t.evidence && (
                  <small>
                    报告依据　{t.evidence.map((id) => name(tasks.find((x) => x.id === id)!)).join('、')}
                  </small>
                )}
              </section>
            ))}
          {r.candidate && (
            <button className="soft" disabled={p.locked} onClick={p.candidate}>
              核对项目记忆候选
            </button>
          )}
          {r.waitingForQuota && (
            <p>
              等待可分配额度。
              {tasks
                .map((t) => t.allocation)
                .filter(Boolean)
                .join(' ')}
            </p>
          )}
          {r.status === 'paused' && (
            <button className="soft" disabled={p.locked} onClick={() => control('resume')}>
              继续协作
            </button>
          )}
          {['running', 'paused'].includes(r.status) && (
            <button className="cancel-run" disabled={p.locked} onClick={() => control('cancel')}>
              <CircleStop />
              取消协作
            </button>
          )}
          {!r.messages.length && r.account && r.status === 'completed' && (
            <div className="row wrap suggestions">
              {['解释汇总依据', '列出优先级', '给出验收步骤'].map((s) => (
                <button key={s} disabled={p.locked} onClick={() => p.suggest(s)}>
                  <MessagesSquare />
                  {s}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      <Messages messages={r.messages} author={'Codex · ' + r.account} />
      {r.context && <small>{context(r.context)}</small>}
      {r.recovery?.map((item) => <StopReview key={item.version} item={item} {...p} />)}
      {r.turnStatus === 'uncertain' && !r.recovery?.length && <p className="warn">上次投递结果未知，请先核对历史。</p>}
      {r.turnStatus === 'running' && (
        <p>
          <i className="live-dot" />
          正在执行…
        </p>
      )}
    </>
  )
}

export function Thread(p: Props) {
  const { run, worker: t, expert, offsets, scrollKey } = p
  const id = t?.id || '',
    index = t ? workersOf(run).indexOf(t) : -1
  const body = useRef<HTMLDivElement>(null)
  const [over, mark] = useState(false)
  const title = t ? 'Worker ' + (index + 1) + ' · ' + name(t) : '总 Agent'
  useLayoutEffect(() => {
    const el = body.current!
    const restore = () => {
      el.scrollTop = offsets.get(scrollKey) ?? 0
    }
    restore()
    const resize = new ResizeObserver(restore)
    resize.observe(el.firstElementChild!)
    return () => resize.disconnect()
  }, [scrollKey, offsets])
  function dragOver(e: DragEvent) {
    if (p.drag.current === null) return
    e.preventDefault()
    mark(p.drag.current !== id)
    const strip = e.currentTarget.parentElement!,
      box = strip.getBoundingClientRect()
    if (e.clientX < box.left + 38) strip.scrollLeft -= 22
    if (e.clientX > box.right - 38) strip.scrollLeft += 22
  }
  return (
    <section
      data-pane={id || 'root'}
      className={'pane ' + (p.selected ? 'selected ' : '') + (over ? 'drop ' : '') + (t ? tone(index) : '')}
      onDragOver={dragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) mark(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        mark(false)
        if (p.drag.current !== null) p.move(p.drag.current, id)
        p.drag.current = null
      }}
    >
      {expert && (
        <header>
          <button className="icon" aria-label={'关闭' + title + '窗口'} onClick={p.close}>
            <X />
          </button>
          <button
            draggable
            className="grip"
            title={title + ' · 拖动或按 Alt + 左右方向键换位'}
            onClick={p.focus}
            onDragStart={(e) => {
              p.drag.current = id
              e.dataTransfer.effectAllowed = 'move'
              e.dataTransfer.setData('text/plain', '')
              e.dataTransfer.setDragImage(e.currentTarget, 30, 15)
            }}
            onDragEnd={() => {
              p.drag.current = null
              mark(false)
            }}
            onKeyDown={(e) => {
              if (e.altKey && ['ArrowRight', 'ArrowLeft'].includes(e.key)) {
                e.preventDefault()
                p.move(id, e.key === 'ArrowRight' ? 1 : -1)
              }
            }}
          >
            <span className="bot">
              <Bot />
            </span>
            <b>{t ? 'W' + (index + 1) + ' · ' + name(t) : title}</b>
            {t?.status === 'running' && <i className="live-dot" />}
            <GripVertical />
          </button>
        </header>
      )}
      <div
        className="thread"
        ref={body}
        onScroll={(e) => {
          const el = e.currentTarget
          offsets.set(
            scrollKey,
            el.scrollTop > 0 && el.scrollHeight - el.clientHeight - el.scrollTop < 8
              ? Number.MAX_SAFE_INTEGER
              : el.scrollTop
          )
        }}
      >
        <article>{t ? <WorkerThread {...p} /> : <MainThread {...p} />}</article>
      </div>
    </section>
  )
}
