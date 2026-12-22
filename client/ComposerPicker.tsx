import { useId, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, CircleUserRound, Cpu, RefreshCw, Settings2 } from 'lucide-react'
import { accountKey, duration, type Account } from './model'

type Option = { value: string; label: string; detail?: string }
type Props = {
  title: string
  label: string
  value: string
  choices: Option[]
  onPick: (value: string) => void
  action: string
  onAction: () => void
  disabled: boolean
  icon: ReactNode
  models?: boolean
  busy?: boolean
  error?: string
}

function Picker({ title, label, value, choices, onPick, action, onAction, disabled, icon, models, busy, error }: Props) {
  const id = useId()
  const menu = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  function show() {
    const el = menu.current!
    el.showPopover()
    const current = el.querySelector<HTMLButtonElement>('[aria-checked=true]') ||
      el.querySelector<HTMLButtonElement>('[role=menuitemradio]')
    current?.focus()
  }
  function close() {
    menu.current?.hidePopover()
    trigger.current?.focus()
  }
  return (
    <>
      <button ref={trigger} className={'picker-trigger' + (models ? ' model-trigger' : '')}
        popoverTarget={id} disabled={disabled} aria-label={title} aria-haspopup="menu"
        aria-expanded={open} title={models && value ? value : label}
        onClick={e => {
          e.preventDefault()
          if (menu.current?.matches(':popover-open')) close()
          else show()
        }}
        onKeyDown={e => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            show()
          }
        }}>
        {icon}<span>{label}</span><ChevronDown />
      </button>
      <div id={id} ref={menu} popover="auto" className={'picker-menu' + (models ? ' model-menu' : '')}
        role="menu" aria-label={title} onToggle={e => setOpen(e.currentTarget.matches(':popover-open'))}
        onKeyDown={e => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            close()
          } else if (e.key === 'Tab') close()
          else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
            e.preventDefault()
            const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
            const i = items.indexOf(e.target as HTMLButtonElement)
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 :
              (i + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
            items[next]?.focus()
          }
        }}>
        <div className="picker-heading">
          {models ? '选择模型' : '选择账号'}
          <button role="menuitem" disabled={busy} title={action} aria-label={action}
            onClick={() => { if (!models) close(); onAction() }}>
            {models ? <RefreshCw className={busy ? 'spin' : ''} /> : <Settings2 />}
            {models ? (busy ? '刷新中' : '刷新') : '管理'}
          </button>
        </div>
        <div className="picker-options">
          {choices.map(item => (
            <button key={item.value} role="menuitemradio" aria-checked={item.value === value}
              title={models && item.value ? item.value : undefined}
              onClick={() => { close(); onPick(item.value) }}>
              {!models && <CircleUserRound />}
              <div>{item.label}{item.detail && <small>{item.detail}</small>}</div>
              {item.value === value && <Check />}
            </button>
          ))}
        </div>
        {error && <small role="status">{error}</small>}
      </div>
    </>
  )
}

function accountOption(a: Account): Option {
  const q = a.quota
  const window = q?.buckets.find(b => b.limitId === 'codex')?.windows.find(w => w.type === 'primary')
  const detail = q?.blocked ? '额度受限' : window && !q?.unavailable && window.resetsAt * 1000 > Date.now()
    ? duration(window.windowDurationMins) + ' · 剩余 ' + +(100 - window.usedPercent).toFixed(1) + '%'
    : undefined
  return { value: accountKey(a), label: a.account, detail }
}

export function AccountPicker({ accounts, demo, value, onPick, manage, disabled }: {
  accounts: Account[]; demo?: string[]; value: string; onPick: (key: string) => void
  manage: () => void; disabled: boolean
}) {
  const choices = demo?.map(label => ({ value: label, label })) ?? accounts.map(accountOption)
  if (!choices.length) return (
    <button className="picker-trigger" aria-label="对话账号" disabled={disabled} onClick={manage}>
      <CircleUserRound />添加账号
    </button>
  )
  return <Picker title="对话账号" icon={<CircleUserRound />} disabled={disabled}
    label={choices.find(c => c.value === value)?.label ?? '选择账号'} value={value} choices={choices}
    onPick={onPick} action="管理账号" onAction={manage} />
}

function modelName(slug: string) {
  return slug.replace(/^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+))?$/, (_, version, family) =>
    'GPT-' + version + (family ? ' ' + family[0].toUpperCase() + family.slice(1) : ''))
}

export function ModelPicker({ account, value, onPick, refresh, disabled, busy, error }: {
  account: Account; value: string; onPick: (model: string) => void; refresh: () => void
  disabled: boolean; busy?: boolean; error?: string
}) {
  const models = account.quota?.inventory?.models ?? []
  return <Picker models title="对话模型" icon={<Cpu />} disabled={disabled}
    label={modelName(value) || '默认模型'} value={value} busy={busy}
    choices={[{value:'', label:'默认模型', detail:'跟随 Codex 设置'}, ...models.map(model => ({value:model, label:modelName(model)}))]}
    onPick={onPick} action="刷新模型列表" onAction={refresh}
    error={error || (!models.length && !busy ? '未获取到其他模型，可刷新列表。' : undefined)} />
}
