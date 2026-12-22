import { useEffect, useState } from 'react'
import { FileUp, RefreshCw, UsersRound, X, PanelsTopLeft } from 'lucide-react'
import type { ImportFile, Packet, Send, State } from './model'

type Entry = ImportFile & { account: string; selected: boolean }

export function AccountImportForm({ state, send, localLogin, imported }: {
  state: State
  send: Send
  localLogin?: Packet['localLogin']
  imported?: Packet['imported']
}) {
  const [mode, setMode] = useState<'local' | 'files' | 'browser' | 'cockpit'>()
  const [origin, setOrigin] = useState('')
  const [rows, setRows] = useState<Entry[]>([])
  const [aliases, setAliases] = useState('')
  const [error, setError] = useState('')
  const known = new Set(state.managedAccounts?.map(a => a.account))
  const selected = rows.filter(row => row.selected)
  const accounts = mode === 'browser' ? aliases.split(/\r?\n/).map(s => s.trim()).filter(Boolean) :
    selected.map(r => r.account.trim())
  const issue = accounts.some(a => !/^[a-z][a-z0-9_-]{0,47}$/.test(a)) ? '别名须以小写字母开头，最多 48 位。' :
    accounts.length > 20 ? '每次最多添加 20 个账号。' :
    new Set(accounts).size !== accounts.length ? '本次添加的别名不能重复。' :
    accounts.some(a => known.has(a)) ? '别名已登记，请更换别名。' : ''

  useEffect(() => {
    if (!state.archived) send({ action: 'account.detect' })
  }, [state.instance, state.archived])
  useEffect(() => {
    if (imported) {
      setMode(undefined)
      setRows([])
      setAliases('')
    }
  }, [imported])

  function preview(files: ImportFile[], source: 'local' | 'files' | 'cockpit') {
    const used = new Set(known)
    const next = files.map((file, index) => {
      const stem = file.name.replace(/\.json$/i, '').toLowerCase()
      const base = source === 'local' ? 'local' : source === 'cockpit' ? 'cockpit-' + (index + 1) :
        stem !== 'auth' && /^[a-z][a-z0-9_-]{0,39}$/.test(stem) ? stem : 'codex'
      let account = base
      for (let i = 2; used.has(account); i++) account = base + '-' + i
      used.add(account)
      return { ...file, account, selected: source !== 'cockpit' }
    })
    setError('')
    setRows(next)
    setMode(source)
  }

  async function chooseCockpit(local: boolean) {
    try {
      const files = await window.nex.choose(local ? 'cockpitLocal' : 'cockpitExport')
      if (!files) return
      if (!files.length) return setError(local ? '未找到可用的本机索引，请改用 Cockpit Tools 导出文件。' :
        '未识别到 Codex 账号，请选择 Cockpit Tools 原生格式的 JSON 文件（最多 8 MiB）。')
      setOrigin(local ? '本机列表' : '导出文件')
      preview(files, 'cockpit')
    } catch { setError('读取失败，请重新选择来源。') }
  }

  async function choose() {
    try {
      const files = await window.nex.choose('authFiles')
      if (!files) return
      if (!files.length) return setError('每次最多选择 20 个文件。')
      preview(files, 'files')
    } catch { setError('无法打开文件选择框，请重试。') }
  }
  function submit() {
    if (!accounts.length || issue) return
    if (mode === 'local') send({ action: 'account.import', source: mode, accounts: [accounts[0]] })
    if (mode === 'files' || mode === 'cockpit')
      send({ action: 'account.import', source: mode, accounts, ids: selected.map(r => r.id) })
    if (mode === 'browser') send({ action: 'account.import', source: mode, accounts })
  }

  return (
    <section className="account-import" aria-label="导入账号">
      <div className="row between">
        <strong>导入账号</strong>
        <button onClick={() => send({ action: 'account.detect' })} disabled={!localLogin} aria-label="重新检测本机登录">
          <RefreshCw />重新检测登录
        </button>
      </div>
      <small>{!localLogin ? '正在检测本机登录…' : {
        file: '发现本机 Codex 的 auth.json，确认导入后将核验登录状态。',
        system: '检测到本机登录，未找到可复制的文件。请使用「登录 Codex」重新授权。',
        none: '未发现本机登录。可选择登录文件或通过浏览器授权。',
        unavailable: '无法检测本机登录。请检查 Codex 安装和目录权限。'
      }[localLogin]}</small>
      <div className="row wrap">
        {localLogin === 'file' && <button className="soft" onClick={() =>
          preview([{ id: 'local', name: '本机 auth.json' }], 'local')}>导入本机登录</button>}
        <button onClick={choose}><FileUp />选择登录文件</button>
        <button aria-pressed={mode === 'cockpit'} onClick={() => {
          if (mode !== 'cockpit') { setRows([]); setMode('cockpit'); setError('') }
        }}><PanelsTopLeft />Cockpit Tools</button>
        <button onClick={() => { setMode('browser'); setError('') }}><UsersRound />批量授权</button>
      </div>
      {!mode && <small>支持多选 JSON 文件。添加后可在账号卡片中单独授权项目池。</small>}
      {error && <p role="alert">{error}</p>}
      {mode && <div className="import-preview">
        {mode === 'cockpit' && <>
          <div className="row wrap">
            <button className="soft" onClick={() => chooseCockpit(true)}>读取本机账号</button>
            <button onClick={() => chooseCockpit(false)}>选择导出文件</button>
          </div>
          <small>可在 Cockpit Tools 的 Codex 账号页选择「导出 → Cockpit Tools」并保存 JSON。受保护的本机记录请使用导出文件。</small>
          {!!rows.length && <div className="row between">
            <strong>{origin} · 已选 {selected.length} / {rows.length}</strong>
            <button onClick={() => setRows(rows.map((r, i) => ({ ...r, selected: !selected.length && i < 20 })))}>
              {selected.length ? '清空选择' : rows.length > 20 ? '选择前 20 个' : '全选'}
            </button>
          </div>}
        </>}
        {mode === 'browser' ? <>
          <label htmlFor="batch-aliases">每行一个新别名，依次在浏览器中核对账号并授权。</label>
          <textarea id="batch-aliases" rows={4} placeholder={'work\npersonal'} value={aliases}
            onChange={e => setAliases(e.target.value)} />
        </> : !!rows.length && <>
          <small>请核对来源与别名。确认后会在本机保存独立的凭据文件，原文件保留。</small>
          <div className="import-list">{rows.map((row, i) => <div className="import-row" key={row.id}>
            {mode === 'cockpit' ? <label className="row">
              <input type="checkbox" checked={row.selected} disabled={!row.selected && selected.length >= 20}
                onChange={e => setRows(rows.map(r => r.id === row.id ? { ...r, selected: e.target.checked } : r))} />
              {row.name}
            </label> : <span>{i + 1} · {row.name}</span>}
            <input aria-label={'账号别名 ' + (i + 1)} maxLength={48} value={row.account} disabled={!row.selected}
              onChange={e => setRows(rows.map(r => r.id === row.id ? { ...r, account: e.target.value } : r))} />
            {mode !== 'cockpit' && rows.length > 1 && <button className="icon" aria-label={'移除文件 ' + (i + 1)}
              onClick={() => setRows(rows.filter(r => r.id !== row.id))}><X /></button>}
          </div>)}</div>
        </>}
        {issue && <p role="alert">{issue}</p>}
        <div className="row">
          <button className="solid" disabled={!!issue || !accounts.length || (mode === 'local' && localLogin !== 'file')}
            onClick={submit}>{mode === 'browser' ? '依次授权' : '确认导入'} · {accounts.length}</button>
          <button onClick={() => { setMode(undefined); setError('') }}>收起</button>
        </div>
      </div>}
    </section>
  )
}
