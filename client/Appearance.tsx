import { Check, Monitor, Moon, RotateCcw, Sun } from 'lucide-react'
import { useLayoutEffect, useState } from 'react'
import type { Appearance } from './model'

const defaults: Appearance = { mode: 'light', palette: 'paper', accent: 'auto' }
const modes = [
  ['light', '浅色', Sun],
  ['dark', '深色', Moon],
  ['system', '跟随系统', Monitor]
] as const
const palettes = [
  ['paper', '纸白青绿', '低饱和青绿'],
  ['graphite', '中性石墨', '黑白灰与蓝色'],
  ['slate', '雾蓝', '冷灰蓝与靛紫']
] as const
const accents = [
  ['auto', '随配色'],
  ['teal', '青绿'],
  ['blue', '蓝色'],
  ['violet', '紫罗兰'],
  ['amber', '琥珀'],
  ['rose', '玫瑰']
] as const

export function useAppearance() {
  const [value, setValue] = useState(defaults)
  const [error, setError] = useState('')
  useLayoutEffect(
    () =>
      window.nex.onAppearance((next, message) => {
        const root = document.documentElement
        root.dataset.mode = next.mode
        root.dataset.palette = next.palette
        root.dataset.accent = next.accent
        setValue(next)
        setError(message)
      }),
    []
  )
  return { value, error }
}

function Preview({ palette, accent }: Pick<Appearance, 'palette' | 'accent'>) {
  return (
    <svg
      className="theme-preview"
      viewBox="0 0 180 96"
      aria-hidden="true"
      data-palette={palette}
      data-accent={accent}
    >
      <rect width="180" height="96" fill="var(--surface)" />
      <rect width="46" height="96" fill="var(--rail)" />
      <path d="M46 0v96m0-80h134" stroke="var(--line)" />
      <rect x="6" y="7" width="34" height="9" rx="3" fill="var(--accent)" />
      <rect x="4" y="35" width="38" height="10" rx="3" fill="var(--tint)" />
      <path
        d="M9 28h24m-24 24h20M9 64h25M9 76h16"
        stroke="var(--muted)"
        opacity=".46"
        strokeWidth="3"
        strokeLinecap="round"
      />
      <path d="M9 40h21" stroke="var(--accent)" strokeWidth="3" strokeLinecap="round" />
      <path d="M56 8h32" stroke="var(--ink)" strokeWidth="3" strokeLinecap="round" />
      <rect x="104" y="24" width="64" height="14" rx="5" fill="var(--bubble)" />
      <path d="M112 31h45" stroke="var(--ink)" opacity=".64" strokeWidth="3" strokeLinecap="round" />
      <circle cx="61" cy="49" r="4" fill="var(--accent)" />
      <path
        d="M71 49h60m-60 8h83m-83 8h48"
        stroke="var(--ink)"
        opacity=".72"
        strokeWidth="3"
        strokeLinecap="round"
      />
      <rect x="56" y="74" width="112" height="15" rx="5" fill="var(--field)" stroke="var(--edge)" />
      <circle cx="160" cy="81.5" r="4.5" fill="var(--accent)" />
    </svg>
  )
}

export function AppearanceSettings({ value, error }: ReturnType<typeof useAppearance>) {
  const [failure, setFailure] = useState('')
  async function apply(update: Partial<Appearance>) {
    try {
      setFailure(await window.nex.setAppearance({ ...value, ...update }))
    } catch {
      setFailure('无法连接桌面窗口，请重新打开设置。')
    }
  }
  const initial =
    value.mode === defaults.mode && value.palette === defaults.palette && value.accent === defaults.accent
  return (
    <div className="appearance">
      <div className="row between">
        <h3>明暗模式</h3>
        <div className="switch" role="group" aria-label="明暗模式">
          {modes.map(([mode, label, Icon]) => (
            <button key={mode} aria-pressed={mode === value.mode} onClick={() => apply({ mode })}>
              <Icon />
              {label}
            </button>
          ))}
        </div>
      </div>
      <h3>工作台配色</h3>
      <div className="palettes" role="group" aria-label="工作台配色">
        {palettes.map(([palette, label, note]) => (
          <button
            key={palette}
            aria-label={label}
            aria-pressed={palette === value.palette}
            onClick={() => apply({ palette })}
          >
            <Preview palette={palette} accent={value.accent} />
            <span className="row between">
              <b>{label}</b>
              {value.palette === palette && <Check />}
            </span>
            <small>
              {value.accent === 'auto' ? note : accents.find(([key]) => key === value.accent)?.[1] + '强调色'}
            </small>
          </button>
        ))}
      </div>
      <div className="row between accent-picker">
        <h3>强调色</h3>
        <div className="row" role="group" aria-label="强调色">
          {accents.map(([accent, label]) => (
            <button
              key={accent}
              aria-label={label}
              title={label}
              aria-pressed={value.accent === accent}
              data-accent={accent}
              onClick={() => apply({ accent })}
            >
              {accent === 'auto' ? label : <span>{value.accent === accent && <Check />}</span>}
            </button>
          ))}
        </div>
      </div>
      {(error || failure) && (
        <div className="error" role="alert">
          {failure || error}
        </div>
      )}
      <div className="row between appearance-foot">
        <small>更改立即生效，自动保存到本机。</small>
        <button disabled={initial && !error} onClick={() => apply(defaults)}>
          <RotateCcw />
          恢复默认
        </button>
      </div>
    </div>
  )
}
