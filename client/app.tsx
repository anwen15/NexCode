import { createRoot } from 'react-dom/client'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import {
  Archive,
  ArrowUp,
  Bot,
  BookOpen,
  ChevronRight,
  CircleUserRound,
  Folder,
  FolderOpen,
  GitFork,
  Hand,
  Layers3,
  ListChecks,
  MessageSquare,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  PanelsTopLeft,
  Plus,
  Search,
  Settings,
  UsersRound,
  X
} from 'lucide-react'
import { AppearanceSettings, useAppearance } from './Appearance'
import { Cluster } from './Cluster'
import { AccountPicker, ModelPicker } from './ComposerPicker'
import { PlanForm, initialPlan, planBindings } from './Plan'
import { Accounts, Changes, Dialog, Memory, TaskPanel } from './Panels'
import { Thread } from './Thread'
import { useQuotaRefresh } from './useQuotaRefresh'
import { accountKey, selectableAccounts, quotaNotice, name, tone, workersOf, type Command, type Packet, type State } from './model'
import './paper.css'

type Mode = 'session' | 'chat' | 'plan'
type Modal = 'appearance' | 'accounts' | 'memory' | 'candidate' | 'changes'
type Panel = 'cluster' | 'tasks' | ''
function App() {
  const appearance = useAppearance()
  const [data, update] = useState<State>()
  const [mode, show] = useState<Mode>('session')
  const [nav, setNav] = useState(true)
  const [expertNav, setExpertNav] = useState(false)
  const [panel, setPanel] = useState<Panel>('cluster')
  const [expert, setExpert] = useState(false)
  const [panes, setPanes] = useState<string[]>([''])
  const [selected, select] = useState<string | null>('')
  const [chosen, choose] = useState('')
  const [steering, steer] = useState('')
  const [paused, setPaused] = useState('')
  const [upgrading, setUpgrading] = useState(false)
  const [error, report] = useState('')
  const [pending, lock] = useState(false)
  const [modal, dialog] = useState<Modal>()
  const [repo, setRepo] = useState('')
  const [plan, setPlan] = useState(initialPlan)
  const [accountChoices, setAccounts] = useState<Record<string,string>>({})
  const [modelChoices, setModels] = useState<Record<string, string>>({})
  const [drafts, write] = useState<Record<string, string>>({})
  const [filter, search] = useState<string | null>(null)
  const [folded, fold] = useState(false)
  const [collapsed, collapse] = useState(false)
  const [review, play] = useState<string[]>([])
  const [reviewAt, setReviewAt] = useState(0)
  const [notice, notify] = useState('')
  const [auth, authorize] = useState(false)
  const [localLogin, setLocalLogin] = useState<Packet['localLogin']>()
  const [imported, setImported] = useState<Packet['imported']>()
  const [jump, setJump] = useState(0)
  const [narrow, resize] = useState(window.innerWidth < 1000)
  const input = useRef<HTMLTextAreaElement>(null)
  const strip = useRef<HTMLDivElement>(null)
  const offsets = useRef(new Map<string, number>())
  const drag = useRef<string | null>(null)
  const pendingCursor = useRef(0)
  const request = useRef<{ action: string; id?: string; key?: string; requestId: string } | null>(null)
  const initialized = useRef(false)
  const active = mode === 'session' ? data?.session : null
  const run = active?.kind === 'run' ? active : null
  const workers = run ? workersOf(run) : []
  const worker = workers.find((t) => t.id === selected)
  const visiblePanel = run ? panel : ''
  const side = visiblePanel === 'tasks' || (visiblePanel === 'cluster' && !expert)
  const showNav = (expert ? expertNav : nav) && !(narrow && side)
  function toggleNav() {
    if (narrow && side) setPanel('')
    if (expert) setExpertNav(!showNav)
    else setNav(!showNav)
  }
  function openSearch() {
    if (!showNav) toggleNav()
    fold(false)
    collapse(false)
    search(filter ?? '')
    requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.search')?.focus())
  }
  function showChanges(repo: string) {
    setRepo(repo)
    dialog('changes')
  }
  const viewKey = (id: string | null) => {
    const task = workers.find((t) => t.id === id)
    return JSON.stringify([
      data?.projectId,
      active?.id || mode,
      id,
      task?.dispatchId,
      task?.sessionId,
      task?.context?.generation
    ])
  }
  const key = viewKey(selected)
  const draft = drafts[key] || ''
  const locked = pending || !!paused || !!data?.archived
  const quota = useQuotaRefresh(data, modal === 'accounts' || mode === 'plan', locked || auth)
  const canSteer = worker?.canSteer && data?.workerInput && !!worker.dispatchId && !!worker.sessionId
  const writable = !!canSteer && steering === key
  const pendingItems = data?.archived ? 0 :
    (active?.recovery?.length ?? 0) +
    (run?.status === 'running' ? run.inbox?.filter((i) => i.state === 'user').length || 0 : 0) +
    (run?.delegations?.filter((d) => d.pending).length || 0)
  const mainReady = active ? !!active.account && !data?.busy : true
  const enabled = selected !== null && !locked && (worker ? writable : !selected && mainReady)
  const accounts = data ? selectableAccounts(data) : []
  const canPick = !worker && selected === '' && (mode === 'chat' ||
    (!!active?.account && !active.bindingExpired && !!active.allowAccountSwitch))
  const account = canPick ? accountChoices[key] : undefined
  const chatAccount = account ? accounts.find(a => accountKey(a) === account)
    : accounts.find(a => a.account === active?.account)
  const switching = !!active?.account && !!chatAccount && active.account !== chatAccount.account
  const unavailableAccount = !worker && data?.live && !chatAccount &&
    (account ? data.managedAccounts?.find(a => accountKey(a) === account)?.account || '已选账号' : active?.account)
  const sharingRevoked = !worker && active?.sharedHistory && !active.allowAccountSwitch
  const expiredBinding = !worker && active?.bindingExpired && !unavailableAccount
  const quotaWarning = !worker && !expiredBinding && !sharingRevoked && chatAccount ? quotaNotice(chatAccount) : ''
  const chatKey = chatAccount ? accountKey(chatAccount) : ''
  const modelKey = JSON.stringify([data?.projectId, active?.id, chatKey, active?.eventSequence])
  const model = modelChoices[modelKey] ?? (switching ? '' : active?.requestedModel ?? '')
  const modelMissing = !expiredBinding && !!model && !worker && !!chatAccount && !chatAccount.quota?.inventory?.models?.includes(model)
  const lookup = quota.attempts[chatKey]
  const bindings = data && mode === 'plan' ? planBindings(data, plan) : []
  const valid =
    mode === 'plan'
      ? bindings != null && (plan.files === undefined || !!plan.files.trim())
      : !unavailableAccount && !expiredBinding && !sharingRevoked && (worker || !chatAccount?.quota?.blocked) &&
        !modelMissing && (mode !== 'chat' || !!chatAccount)
  const reviewId = review[reviewAt]

  function chooseAccount(value: string) {
    setAccounts(old => ({ ...old, [key]: value }))
    report('')
    dialog(undefined)
    requestAnimationFrame(() => input.current?.focus())
  }
  function reset(next: Mode) {
    show(next)
    select('')
    choose('')
    setExpert(false)
    setPanes([''])
    setPanel('cluster')
    steer('')
    play([])
    collapse(false)
    dialog(undefined)
  }
  function receive(packet: Packet) {
    if (packet.invalidated) {
      update(undefined)
      setAccounts({})
      setModels({})
      write({})
      offsets.current.clear()
      dialog(undefined)
    }
    if (packet.waitingForHost || packet.fatal) {
      setUpgrading(!!packet.waitingForHost)
      setPaused(packet.fatal || packet.waitingForHost || '')
      lock(false)
      steer('')
      authorize(false)
      request.current = null
      return
    }
    if (packet.error) {
      report(packet.error)
      lock(false)
      request.current = null
      steer('')
      return
    }
    if (packet.localLogin) {
      setLocalLogin(packet.localLogin)
      return
    }
    if (packet.importProgress) {
      notify(packet.importProgress)
      return
    }
    if (packet.quotaResult) {
      quota.finish(packet.quotaResult)
      return
    }
    if (packet.accountResult) {
      authorize(false)
      setImported(packet.imported)
      notify(packet.accountResult)
      return
    }
    const req = request.current
    if (packet.accepted && req && req.requestId === packet.requestId) {
      req.id = packet.accepted
      if (req.key) write((old) => ({ ...old, [req.key!]: '' }))
      if (req.action === 'follow' && req.key) setAccounts(old => {
        const next = { ...old }
        delete next[req.key!]
        return next
      })
      steer('')
      if (req.action === 'plan') setPlan(initialPlan)
      return
    }
    const s = packet.state
    if (!s) return
    if (!initialized.current) {
      initialized.current = true
      if (packet.initialView === 'plan' && !s.archived) show('plan')
      else if (!s.session) show('chat')
      if (packet.initialView === 'accounts') dialog('accounts')
    }
    update(s)
    setUpgrading(false)
    setPaused('')
    if (!req) return
    if (
      ['select', 'chat', 'plan', 'follow', 'steer'].includes(req.action) &&
      (!req.id || req.id !== s.session?.id)
    )
      return
    if (['select', 'chat', 'plan'].includes(req.action)) reset('session')
    if (req.action === 'memory.set' || req.action.startsWith('changes.')) dialog(undefined)
    if (req.action === 'follow' || req.action === 'steer') {
      offsets.current.set(req.key!, Number.MAX_SAFE_INTEGER)
      requestAnimationFrame(() => {
        const el = strip.current?.querySelector('.selected .thread')
        if (el) el.scrollTop = el.scrollHeight
      })
    }
    request.current = null
    lock(false)
  }
  useEffect(() => window.nex.subscribe(receive), [])
  useEffect(() => {
    const listener = () => resize(window.innerWidth < 1000)
    window.addEventListener('resize', listener)
    return () => window.removeEventListener('resize', listener)
  }, [])
  useEffect(() => {
    if (!canSteer || steering !== key || paused || data?.archived) steer('')
  }, [canSteer, key, paused, data?.archived, steering])
  useEffect(() => {
    if (!reviewId) return
    const timer = setTimeout(() => {
      if (reviewAt + 1 >= review.length) play([])
      else setReviewAt(reviewAt + 1)
    }, 2000)
    return () => clearTimeout(timer)
  }, [reviewId, reviewAt, review])
  function revealPane() {
    const pane = strip.current?.querySelector('.selected')
    pane?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  useLayoutEffect(() => {
    if (expert) revealPane()
  }, [expert, selected, panes, narrow, side, showNav])
  useLayoutEffect(() => {
    if (!jump) return
    const waiting = [...(strip.current?.querySelectorAll('.selected .waiting') || [])]
    if (!waiting.length) return
    const target = waiting[pendingCursor.current % waiting.length]
    pendingCursor.current = (pendingCursor.current + 1) % waiting.length
    target.scrollIntoView({ block: 'center', inline: 'nearest' })
  }, [jump])
  useLayoutEffect(() => {
    const area = input.current
    if (area) {
      area.style.height = 'auto'
      area.style.height = area.scrollHeight + 'px'
    }
  }, [draft, selected, expert, showNav, side, panes.length])
  useEffect(() => {
    if (!data) return
    if (selected && !worker) {
      select('')
      setPanes([''])
      steer('')
      report('Worker 已变化，请重新选择。')
    }
  }, [data, selected, worker])
  function begin(next: Mode) {
    if (pending || paused || data?.archived) return
    reset(next)
    report('')
    requestAnimationFrame(() => input.current?.focus())
  }
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (modal) return
      if (e.ctrlKey && e.key === ',') {
        e.preventDefault()
        dialog('appearance')
      } else if (e.ctrlKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        openSearch()
      } else if (e.ctrlKey && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        begin('chat')
      } else if (e.key === 'Escape') {
        if (e.target instanceof HTMLInputElement && e.target.matches('.search')) search(null)
        else if (steering) steer('')
        else if (filter != null && showNav) search(null)
        else if (reviewId) play([])
        else setPanel('')
      }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  })
  function send(msg: Command) {
    if (!data || paused || (request.current && msg.action !== 'cancelLogin' && msg.action !== 'account.detect')) return
    const requestId = crypto.randomUUID()
    if (msg.action === 'account.detect') {
      setLocalLogin(undefined)
      window.nex.command({ ...msg, instance: data.instance, requestId })
      return
    }
    report('')
    if (msg.action === 'account' || msg.action === 'account.import') {
      setImported(undefined)
      authorize(true)
      notify(msg.action === 'account.import' ? '请确认添加账号…' :
        msg.operation === 'login' ? '请在浏览器中完成授权…' : '正在更新账号…')
    } else if (msg.action !== 'cancelLogin') {
      request.current = {
        requestId,
        action: msg.action === 'submit' ? (worker ? 'steer' : active ? 'follow' : mode) : msg.action,
        key: msg.action === 'submit' ? key : undefined,
        id: msg.action === 'select' ? String(msg.id) : undefined
      }
      lock(true)
    }
    window.nex.command({ instance: data.instance, requestId, ...msg })
  }
  function focus(id: string) {
    if (pending) return
    if (expert && id === selected) revealPane()
    if (id !== selected) steer('')
    select(id)
    choose(id)
    play([])
    collapse(false)
    if (expert) setPanes((p) => (p.includes(id) ? p : [...p, id]))
  }
  function close(id: string) {
    if (pending) return
    const next = panes.filter((p) => p !== id)
    if (id === selected) {
      const target = next[Math.min(panes.indexOf(id), next.length - 1)] ?? null
      select(target)
      choose(target || '')
      steer('')
      play([])
    }
    setPanes(next)
  }
  function move(from: string, to: string | number) {
    const index = panes.indexOf(from),
      dest = typeof to === 'number' ? index + to : panes.indexOf(to)
    if (index < 0 || dest < 0 || dest >= panes.length || dest === index) return
    const nodes = [...strip.current!.querySelectorAll<HTMLElement>('.pane')]
    const previous = nodes.map((n) => n.offsetLeft)
    const next = [...panes]
    next.splice(index, 1)
    next.splice(dest, 0, from)
    setPanes(next)
    requestAnimationFrame(() => {
      if (typeof to === 'number') {
        nodes[index].querySelector<HTMLButtonElement>('.grip')?.focus()
        return
      }
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
        nodes.forEach((el, i) => {
          if (previous[i] !== el.offsetLeft)
            el.animate(
              [{ transform: 'translateX(' + (previous[i] - el.offsetLeft) + 'px)' }, { transform: 'none' }],
              { duration: 180, easing: 'ease-out' }
            )
        })
    })
  }
  function submit() {
    if (!data || !enabled || !valid || !draft.trim() || request.current) return
    const base = {
      action: 'submit' as const,
      text: draft.trim(),
      policyVersion: data.policyVersion,
      revision: data.revision
    }
    if (worker) {
      if (writable && active && worker.sessionId && worker.dispatchId)
        send({
          id: active.id,
          ...base,
          kind: 'steer',
          taskId: worker.id,
          dispatchId: worker.dispatchId,
          sessionId: worker.sessionId,
          generation: worker.context?.generation ?? 1
        })
    } else {
      if (mode === 'plan') {
        if (!bindings) return
        send({
          ...base, kind: 'run', dynamic: plan.dynamic, review: plan.dynamic && plan.review,
          development: plan.dynamic ? plan.files : undefined,
          handoff: plan.dynamic && plan.handoff ? { poolVersion: data.poolVersion } : undefined,
          bindings
        })
      } else {
        const a = chatAccount
        if (!a) return
        const shareHistory = (switching || active?.sharedHistory) &&
          !active?.historyGrants?.some(g => g.accountId === a.accountId && g.bindingVersion === a.bindingVersion)
        if (shareHistory && !confirm(`允许 ${a.account} 使用这条会话的历史吗？\n将共享已完成的问答${run ? '和最终报告' : ''}。之后切回该账号时会继续共享。\n确认并发送？`)) return
        send({
          ...base, kind: 'chat', id: active?.id, account: a.account, shareHistory: shareHistory || undefined,
          model: model || undefined,
          eventSequence: active?.eventSequence || 0,
          bindings: !active || switching || shareHistory
            ? [{ account: a.account, accountId: a.accountId, bindingVersion: a.bindingVersion }]
            : undefined
        })
      }
    }
  }
  function suggest(text: string) {
    if (locked) return
    const k = viewKey('')
    if ((drafts[k] || '').split('\n').some((line) => line.trim() === text)) return
    if ((drafts[k]?.length || 0) + text.length > 7999) {
      report('内容过长，请先缩短草稿。')
      return
    }
    if (selected) focus('')
    write((old) => ({ ...old, [k]: [old[k], text].filter(Boolean).join('\n').slice(0, 8000) }))
    requestAnimationFrame(() => input.current?.focus())
  }
  function toggle(next: Panel) {
    play([])
    setPanel(visiblePanel === next ? '' : next)
  }
  function warning() {
    return (
      error && (
        <div className="error row between" role="alert">
          {error}
          <button className="icon" onClick={() => report('')}>
            <X />
          </button>
        </div>
      )
    )
  }
  if (!data)
    return (
      <div className="loading">
        <Layers3 />
        <h2>NexCode</h2>
        {upgrading ? (
          <div className="startup-wait" role="status">
            <b>正在等待旧版服务退出</b>
            <p>旧版后台任务完成后会自动切换。<br />如果旧版窗口已关闭，请保持此窗口打开，旧服务可能需要约一分钟退出。</p>
            <details><summary>连接详情</summary><small>{paused}</small></details>
          </div>
        ) : paused || error || '正在连接本地服务…'}
      </div>
    )
  const hint = data.archived
    ? '项目已归档，仅可查看'
    : worker
      ? writable
        ? '补充给当前 Worker 的要求…'
        : canSteer
          ? '点击「人工介入」向当前 Worker 插话'
          : '当前 Worker 只读'
      : pendingItems
        ? '点击顶部「待处理」查看答复或确认请求'
        : mode === 'plan'
          ? '描述协作目标、范围和验收要求…'
          : data.busy && active
            ? '任务执行中…'
            : !enabled
              ? '此会话暂不可追问'
              : run
                ? '针对最终报告追问…'
                : '向 Codex 发送消息…'
  const query = filter?.trim().toLowerCase() || ''
  const match = (s: string) => s.toLowerCase().includes(query)
  const entries = data.sessions.filter(
    (s) => match(s.title) || (s.id === active?.id && workers.some((t) => match(name(t))))
  )
  const currentIndex = entries.findIndex((entry) => entry.id === active?.id)
  if (currentIndex > 0) entries.unshift(...entries.splice(currentIndex, 1))
  const controls: [ReactNode, string, () => void][] = [
    [<FolderOpen />, '打开其他项目', () => window.nex.choose('project')],
    [<BookOpen />, '项目记忆', () => dialog('memory')],
    [<CircleUserRound />, '账号管理', () => dialog('accounts')],
    [
      <Archive />,
      data.archived ? '恢复当前项目' : '归档当前项目',
      () => {
        if (
          confirm(
            data.archived ? '恢复项目并允许提交新任务？' : '归档本项目？所有窗口将停止接受新任务，保留历史。'
          )
        )
          send({ action: data.archived ? 'restore' : 'archive', expectedPolicyVersion: data.policyVersion })
      }
    ],
    [<Settings />, '设置', () => dialog('appearance')]
  ]
  return (
    <div className={'app' + (showNav ? '' : ' compact-nav')}>
      <aside className="navigation" aria-label="侧边栏">
        <div className="activity-rail">
          <div className="brand" aria-label="NexCode">
            <Layers3 />
          </div>
          <div className="commands" role="group" aria-label="会话操作">
            <button
              aria-label="切换会话列表"
              aria-controls="session-drawer"
              aria-expanded={showNav}
              data-hint={showNav ? '收起会话列表' : '展开会话列表'}
              onClick={toggleNav}
            >
              {showNav ? <PanelLeftClose /> : <PanelLeftOpen />}
            </button>
            <button
              className="solid"
              aria-label="新建对话"
              data-hint="新建对话 · Ctrl+N"
              disabled={locked}
              onClick={() => begin('chat')}
            >
              <Plus />
            </button>
            <button
              aria-label="新建协作"
              aria-pressed={mode === 'plan'}
              data-hint="新建协作"
              disabled={locked}
              onClick={() => begin('plan')}
            >
              <UsersRound />
            </button>
            <button
              data-hint="搜索会话 · Ctrl+K"
              aria-label="搜索会话"
              aria-expanded={filter != null && showNav}
              aria-controls="session-drawer"
              onClick={() => (filter != null && showNav ? search(null) : openSearch())}
            >
              <Search />
            </button>
          </div>
          <div className="utilities" role="group" aria-label="项目与设置">
            {controls.map(([icon, label, action]) => (
              <button
                key={label}
                data-hint={label === '设置' ? '设置 · Ctrl+,' : label}
                aria-label={label}
                onClick={action}
              >
                {icon}
              </button>
            ))}
          </div>
        </div>
        <div className="session-drawer" id="session-drawer" hidden={!showNav}>
          <div className="drawer-title">NexCode</div>
          {filter != null && (
            <div className="search-box">
              <Search />
              <input
                autoFocus
                className="search"
                aria-label="搜索会话或当前 Worker"
                value={filter}
                onChange={(e) => search(e.target.value)}
                placeholder="搜索会话或当前 Worker"
              />
              <button className="icon" aria-label="关闭搜索" onClick={() => search(null)}>
                <X />
              </button>
            </div>
          )}
          <small className="section-label">当前项目</small>
          <button
            className="folder"
            title={data.project}
            aria-expanded={!folded}
            onClick={() => fold(!folded)}
          >
            <Folder />
            <b>{data.project}</b>
            <small>{entries.length}</small>
            <ChevronRight className={folded ? '' : 'down'} />
          </button>
          <nav aria-label="项目会话">
            {!folded && (
              <>
                {entries.length === 0 && (
                  <div className="nav-empty">
                    <small>{query ? '没有匹配的会话' : '暂无会话'}</small>
                    {query ? (
                      <button onClick={() => search(null)}>清除搜索</button>
                    ) : (
                      !data.archived && <button disabled={locked} onClick={() => begin('chat')}>开始对话</button>
                    )}
                  </div>
                )}
                {entries.map((entry, index) => {
                  const current = entry.id === active?.id
                  const go = () => (current ? focus('') : send({ action: 'select', id: entry.id }))
                  return (
                    <div key={entry.id}>
                      {index === 1 && currentIndex >= 0 && !query && (
                        <small className="section-label">最近会话</small>
                      )}
                      <div className={'session ' + (current && selected === '' ? 'current' : '')}>
                        {entry.kind === 'run' && (
                          <button
                            className="icon"
                            aria-label="展开或收起子会话"
                            aria-expanded={current && !collapsed}
                            onClick={() => (current ? collapse(!collapsed) : go())}
                          >
                            <ChevronRight className={current && !collapsed ? 'down' : ''} />
                          </button>
                        )}
                        <button
                          title={entry.title}
                          aria-current={current && selected === '' ? 'page' : undefined}
                          onClick={go}
                        >
                          {entry.kind === 'chat' && <MessageSquare />}
                          <span>{entry.title}</span>
                        </button>
                      </div>
                      {current && !!workers.length && !collapsed && (
                        <div className="tree">
                          {workers.map(
                            (t, i) =>
                              (match(entry.title) || match(name(t))) && (
                                <button
                                  key={t.id}
                                  className={tone(i) + (selected === t.id ? ' current' : '')}
                                  onClick={() => focus(t.id)}
                                  title={name(t)}
                                  aria-current={selected === t.id ? 'page' : undefined}
                                >
                                  <span className="bot">
                                    <Bot />
                                  </span>
                                  <span className="worker-id">W{i + 1}</span>
                                  <span>{name(t)}</span>
                                  <i className={!paused && t.status === 'running' ? 'live-dot' : 'idle-dot'} />
                                </button>
                              )
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </>
            )}
          </nav>
        </div>
      </aside>
      <main>
        <header className="toolbar">
          <span className="project-name" title={data.project}>{data.project}</span>
          <ChevronRight />
          {worker ? (
            <button className="back-main" title="返回主会话" onClick={() => focus('')}>
              {active?.title}
            </button>
          ) : (
            <b title={active?.title}>{active?.title || (mode === 'plan' ? '新建协作' : '新对话')}</b>
          )}
          {worker && (
            <span className="crumb" title={name(worker)}>
              <ChevronRight />
              {name(worker)}
            </span>
          )}
          <div className="spacer" />
          {!!pendingItems && (
            <button
              className="pending"
              disabled={locked}
              onClick={() => {
                focus('')
                setJump((v) => v + 1)
              }}
            >
              待处理 {pendingItems}
            </button>
          )}
          {run && (
            <>
              <button
                aria-label="agent集群"
                aria-pressed={visiblePanel === 'cluster'}
                className={visiblePanel === 'cluster' ? 'soft' : ''}
                onClick={() => toggle('cluster')}
              >
                <Network />
                集群
              </button>
              <button
                aria-label="查看任务"
                aria-pressed={visiblePanel === 'tasks'}
                className={visiblePanel === 'tasks' ? 'soft' : ''}
                onClick={() => toggle('tasks')}
              >
                <ListChecks />
                任务
              </button>
            </>
          )}
        </header>
        <div
          className={'desk ' + (expert ? 'expert ' : '') + (side ? 'side ' : '') + (visiblePanel === 'tasks' ? 'with-tasks' : '')}
        >
          {run && visiblePanel === 'cluster' && (
            <Cluster
              key={run.id}
              run={run}
              expert={expert}
              chosen={chosen}
              review={reviewId}
              disconnected={!!paused}
              select={focus}
              changes={showChanges}
              close={() => toggle('cluster')}
              toggle={() => {
                if (pending) return
                setExpert(!expert)
                setExpertNav(false)
                steer('')
                play([])
                if (!expert || selected === null) {
                  select('')
                  choose('')
                  setPanes([''])
                }
              }}
            />
          )}
          {run && visiblePanel === 'tasks' && (
            <TaskPanel
              run={run}
              id={chosen}
              choose={choose}
              close={() => toggle('tasks')}
              send={send}
              locked={locked}
            />
          )}
          <div className="conversations" ref={strip}>
            {!active ? (
              <div className="thread">
                <article className={mode === 'plan' ? 'plan' : 'welcome'}>
                  {mode === 'plan' ? (
                    <PlanForm
                      state={data}
                      plan={plan}
                      update={setPlan}
                      accounts={() => dialog('accounts')}
                      send={send}
                    />
                  ) : (
                    <>
                      <span className="bot">
                        <Bot />
                      </span>
                      <h1>从 {data.project} 开始</h1>
                      <p>
                        {!accounts.length ? data.managedAccounts?.length
                          ? '没有可用账号，请在账号管理中处理。' : '添加一个可用账号，就能开始只读对话。'
                          : chatAccount ? '输入你的问题，或选择下方示例。' : '在输入框下方选择账号，开始只读对话。'}
                      </p>
                      <div className="row wrap suggestions">
                        {['梳理项目结构', '解释核心流程', '查找测试盲区'].map((s) => (
                          <button key={s} onClick={() => suggest(s)}>
                            {s}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </article>
              </div>
            ) : (
              (expert ? panes : [selected || '']).map((id) => {
                const t = workers.find((t) => t.id === id)
                if (id && !t) return null
                return (
                  <Thread
                    key={viewKey(id)}
                    run={active}
                    worker={t}
                    expert={expert}
                    locked={locked}
                    selected={selected === id}
                    chosen={chosen}
                    review={reviewId}
                    focus={() => focus(id)}
                    close={() => close(id)}
                    move={move}
                    drag={drag}
                    send={send}
                    suggest={suggest}
                    changes={showChanges}
                    candidate={() => dialog('candidate')}
                    offsets={offsets.current}
                    scrollKey={viewKey(id)}
                    openTask={(t) => {
                      choose(t.id)
                      setPanel('tasks')
                      play([])
                    }}
                    toggleReview={() => {
                      if (reviewId) {
                        play([])
                        return
                      }
                      const f = run!.tasks!.find((t) => t.id === run!.finalId)!
                      setPanel('cluster')
                      setReviewAt(0)
                      play([...(f.inputs || []).map((i) => i.id), f.id])
                    }}
                  />
                )
              })
            )}
            {expert && !panes.length && (
              <div className="reopen">
                <PanelsTopLeft />
                <h2>所有窗口已关闭</h2>
                <p>会话和草稿已保留，可从集群或会话列表重新打开。</p>
                <button className="soft" onClick={() => focus('')}>
                  <Bot />
                  打开总 Agent 窗口
                </button>
              </div>
            )}
          </div>
          <footer>
            {paused && (
              <div role="alert" className="error">
                {paused}
              </div>
            )}
            {(!modal || modal === 'appearance') && warning()}
            {selected !== null && (
              <>
                <div className={'composer ' + (writable ? 'writing' : '')}>
                  <textarea
                    ref={input}
                    aria-label="消息"
                    rows={1}
                    placeholder={hint}
                    readOnly={!enabled}
                    value={draft}
                    maxLength={8000}
                    onChange={(e) => write({ ...drafts, [key]: e.target.value })}
                    onKeyDown={(e) => {
                      if (
                        e.key === 'Enter' &&
                        !e.nativeEvent.isComposing &&
                        !e.shiftKey &&
                        !e.altKey &&
                        !e.ctrlKey
                      ) {
                        e.preventDefault()
                        submit()
                      }
                    }}
                  />
                  {unavailableAccount && <div className="account-issue" role="alert">
                    账号 {unavailableAccount} 不可用
                    <button onClick={() => dialog('accounts')}>管理账号</button>
                  </div>}
                  {(expiredBinding || sharingRevoked) && <div className="account-issue" role="alert">
                    {sharingRevoked ? '项目已关闭跨账号共享，请新建对话。' : '此会话的授权已失效，请新建对话。'}
                    <button disabled={locked} onClick={() => begin('chat')}>新建对话</button>
                  </div>}
                  {quotaWarning && chatAccount && (
                    <div className="row between wrap composer-quota" role="status">
                      <small className="warn">{quotaWarning}</small>
                      <button disabled={locked || auth || !!(lookup && !lookup.finishedAt)}
                        onClick={() => quota.refresh(chatAccount)}>
                        {lookup && !lookup.finishedAt ? '刷新中…' : '刷新额度'}
                      </button>
                    </div>
                  )}
                  {modelMissing && !quotaWarning && <small className="warn" role="alert">当前账号已无法使用所选模型，请重新选择。</small>}
                  <div className="row composer-actions">
                    {canPick && (
                      <AccountPicker value={chatKey} accounts={accounts} registered={!!data.managedAccounts?.length}
                        switching={!!unavailableAccount} disabled={locked || auth}
                        manage={() => dialog('accounts')} onPick={chooseAccount} />
                    )}
                    {worker ? (
                      <>
                        <button
                          className={writable ? 'solid' : 'soft'}
                          disabled={locked || !canSteer}
                          onClick={() => {
                            steer(writable ? '' : key)
                            requestAnimationFrame(() => input.current?.focus())
                          }}
                        >
                          <Hand />
                          {writable ? '退出介入' : '人工介入'}
                        </button>
                        <span>
                          {writable ? '你 → ' : '总 Agent ↔ '}Worker {workers.indexOf(worker) + 1}
                        </span>
                      </>
                    ) : !canPick && (
                      <span>
                        <GitFork />
                        {mode === 'plan' ? '多 Agent 协作' : run ? '总 Agent' : 'Codex'}
                        {active?.account ? ' · ' + active.account : ''}
                      </span>
                    )}
                    <div className="spacer" />
                    <small className="warn">{data.archived ? '已归档' : unavailableAccount || expiredBinding || quotaWarning ? '' : '将消耗额度'}</small>
                    {!worker && !expiredBinding && mode !== 'plan' && (chatAccount ? (
                      <ModelPicker key={modelKey} account={chatAccount} value={model}
                        disabled={locked || auth || !mainReady} busy={lookup && !lookup.finishedAt}
                        error={lookup?.error} refresh={() => quota.refresh(chatAccount)}
                        onPick={v => {
                          setModels(old => ({ ...old, [modelKey]: v }))
                          input.current?.focus()
                        }} />
                    ) : mode === 'chat' && <small className="model-placeholder">默认模型</small>)}
                    <button
                      className="solid send"
                      aria-label="发送"
                      title={quotaWarning || 'Enter 发送，Shift+Enter 换行'}
                      disabled={!enabled || !valid || !draft.trim()}
                      onClick={submit}
                    >
                      <ArrowUp />
                    </button>
                  </div>
                </div>
              </>
            )}
          </footer>
        </div>
        <div className="service">
          <Folder />
          <span className="project-name">{data.project}</span>
          {selected !== null && (
            <span className="footnote">
              {writable
                ? '仅发送给当前 Worker · 报告可能交给下游账号 · Esc 退出介入'
                : expiredBinding ? '此会话无法继续发送'
                : unavailableAccount ? '账号不可用'
                : mode === 'chat' && !chatAccount
                  ? accounts.length ? '请选择发送账号' : data.managedAccounts?.length ? '没有可用账号' : '请添加账号'
                : quotaWarning ? '可继续编辑草稿'
                : modelMissing ? '请重新选择模型'
                : !valid
                  ? '请核对账号、授权和预算后发送'
                  : worker
                    ? 'W' + (workers.indexOf(worker) + 1) + ' · ' + name(worker)
                    : '本机保存 · 关闭窗口后任务继续运行'}
            </span>
          )}
          <div className="spacer" />
          <i className={paused ? 'offline' : ''} />
          {paused ? 'Runtime 已断开' : active?.recovery?.length ? '执行待核对' : data.busy ? 'Runtime 执行中' : '本地 Runtime 已连接'}
          <span>{data.acp?.bindings.length ? 'Codex · ACP' : 'Codex'}</span>
        </div>
      </main>
      {modal && (
        <Dialog
          title={
            modal === 'appearance'
              ? '设置 · 外观'
              : modal === 'accounts'
                ? '账号管理'
                : modal === 'changes'
                  ? '差异与审批'
                  : '项目记忆'
          }
          close={() => dialog(undefined)}
        >
          {modal !== 'appearance' && warning()}
          {modal === 'appearance' ? (
            <AppearanceSettings {...appearance} />
          ) : modal === 'accounts' ? (
            <Accounts state={data} busy={auth || !!paused || pending} authorizing={auth} notice={notice} send={send}
              current={chatKey} choose={canPick ? chooseAccount : undefined}
              quota={quota} localLogin={localLogin} imported={imported} />
          ) : modal === 'changes' ? (
            run?.changes && (
              <Changes run={run} repo={repo} instance={data.instance} send={send} disabled={locked} />
            )
          ) : (
            <Memory
              state={data}
              candidate={modal === 'candidate' ? run?.candidate : undefined}
              send={send}
              disabled={locked}
            />
          )}
        </Dialog>
      )}
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
