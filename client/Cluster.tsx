import { Bot, Columns2, FileCode2, Network, Pause, Play, X } from 'lucide-react'
import { PatchCount } from './Patch'
import { useLayoutEffect, useRef, useState } from 'react'
import { context, name, tone, workersOf, type Session } from './model'

type Props = {
  run: Session
  expert: boolean
  chosen: string
  review?: string
  disconnected: boolean
  select: (id: string) => void
  toggle: () => void
  close: () => void
  changes: (repo: string) => void
}

export function Cluster({ run, expert, chosen, review, disconnected, select, toggle, close, changes }: Props) {
  const [paused, setPaused] = useState(false)
  const lanes = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    lanes.current?.querySelector('.chosen')?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
  }, [chosen, review, expert])
  const workers = workersOf(run)
  const lit = (id: string) =>
    !disconnected &&
    (review
      ? id === review
      : run.cluster?.roles.some((r) => r.kind === 'worker' && r.taskId === id && r.state === 'active'))
  const active = workers.some((t) => lit(t.id))
  const files = expert ? [] : run.changes?.items.filter((item) => item.patch) || []
  const motion = paused ? '恢复集群动画' : '暂停集群动画，任务继续执行'
  return (
    <div className={expert ? 'top-cluster' : 'cluster-rail'}>
      <section
        className={'cluster ' + (expert ? 'wide ' : '') + (paused ? 'paused' : '')}
        aria-label="agent集群"
      >
        <header>
          <Network size={17} />
          <b>集群</b>
          <button className={expert ? 'soft' : ''} aria-pressed={expert} onClick={toggle}>
            <Columns2 size={15} />
            {expert ? '退出专家模式' : '专家模式'}
          </button>
          <button className="icon" title={motion} aria-label={motion} onClick={() => setPaused(!paused)}>
            {paused ? <Play /> : <Pause />}
          </button>
          <button className="icon" aria-label="收起集群" onClick={close}>
            <X />
          </button>
        </header>
        <div className="graph">
          <button className="chief" onClick={() => select('')}>
            <span className="bot">
              <Bot />
            </span>
            <span>总 Agent</span>
          </button>
          {workers.length > 0 && (
            <>
              <div className={'wire trunk ' + (active ? 'on' : '')} />
              <div className="branches">
                <div className="context-box">
                  <strong>工作区上下文</strong>
                </div>
                <div className="branches-scroll" ref={lanes}>
                  {workers.map((t, i) => {
                    const marked = (review || chosen) === t.id
                    const info =
                      name(t) +
                      ' · ' +
                      context(t.context) +
                      (t.handoff
                        ? ' · ' + t.handoff.original + ' → ' + (t.handoff.successor || '等待接替')
                        : '')
                    return (
                      <div
                        className={'branch ' + tone(i) + (lit(t.id) ? ' on' : '') + (marked ? ' chosen' : '')}
                        key={t.id}
                      >
                        <button
                          title={info}
                          aria-label={'上下文 ' + (i + 1)}
                          className="slot"
                          onClick={() => select(t.id)}
                          aria-pressed={marked}
                        >
                          <span className="wave" aria-hidden="true">
                            <i />
                            <i />
                            <i />
                            <i />
                            <i />
                          </span>
                          {String(i + 1).padStart(2, '0')}
                        </button>
                        <div className="wire" />
                        <button
                          className="node"
                          title={info}
                          aria-label={'Worker ' + (i + 1)}
                          aria-pressed={marked}
                          onClick={() => select(t.id)}
                        >
                          <span className="bot">
                            <Bot />
                          </span>
                          <span>
                            {!expert && workers.length > 3 ? 'W' : 'Worker '}
                            {i + 1}
                          </span>
                        </button>
                      </div>
                    )
                  })}
                </div>
              </div>
            </>
          )}
        </div>
      </section>
      {files.length > 0 && (
        <details className="file-list" open>
          <summary>
            本次变更 <small>{files.length}</small>
          </summary>
          {files.map((item) => (
            <button
              key={item.task}
              title={item.repo + ' / ' + item.file + ' · 打开仓库差异与审批'}
              onClick={() => changes(item.repo)}
            >
              <FileCode2 />
              <span>
                {item.repo} / {item.file}
              </span>
              <PatchCount text={item.patch!} />
            </button>
          ))}
        </details>
      )}
    </div>
  )
}
