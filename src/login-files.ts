import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function readFile(path:string, max=1024*1024) {
  if (!isAbsolute(path) || !/\.json$/i.test(path)) throw new Error()
  const file=lstatSync(path)
  if (!file.isFile() || file.nlink!==1 || file.size<2 || file.size>max) throw new Error()
  const fd=openSync(path,'r')
  try {
    const opened=fstatSync(fd)
    if (file.dev!==opened.dev || file.ino!==opened.ino || file.size!==opened.size) throw new Error()
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

export function readAuth(path:string) {
  const bytes=readFile(path)
  const auth=JSON.parse(bytes.toString('utf8'))
  if (!(typeof auth?.tokens?.access_token==='string' && auth.tokens.access_token.trim()) &&
      !(typeof auth?.OPENAI_API_KEY==='string' && auth.OPENAI_API_KEY.trim())) throw new Error()
  return bytes
}

type Row = Record<string,unknown>
const object=(value:unknown):value is Row=>typeof value==='object' && value!==null && !Array.isArray(value)
const text=(value:unknown)=>typeof value==='string'?value.trim():''
const digest=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex')
const validId=(id:string)=>/^[a-zA-Z0-9_-]{1,160}$/.test(id) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)

// Main process keeps these references private. The renderer receives only the random ID and masked label.
export type CockpitSelection = {
  id:string
  name:string
  index:number
  fingerprint:string
  path?:string
}

function directory(...parts:string[]) {
  let dir=homedir()
  for (const part of ['.cockpit_tools',...parts]) {
    dir=join(dir,part)
    const info=lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error()
  }
  return dir
}

// Cockpit Tools may retain its old JSON index after migrating to SQLite.
// Never fall back to that stale snapshot if the active index cannot be read.
function localIndex() {
  const root=directory()
  const path=join(root,'codex_accounts.sqlite')
  const info=lstatSync(path,{throwIfNoEntry:false})
  if (!info) return
  if (!info.isFile() || info.nlink!==1) throw new Error()
  const db=new DatabaseSync(path,{readOnly:true})
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF')
    const rows=db.prepare(`SELECT s.account_id AS id,s.email,
      s.account_id=json_extract(i.state,'$.current_id') AS isCurrent
      FROM account_index_state i JOIN summaries s ON s.source=json_extract(i.state,'$.source')
      WHERE i.singleton=1 AND json_extract(i.state,'$.complete')=1
      ORDER BY s.position,s.account_id LIMIT 1001`).all()
    if (!rows.length || rows.length>1000) throw new Error()
    return {rows,fingerprint:digest(JSON.stringify(rows))}
  } finally { db.close() }
}

export class ProtectedCockpitAccount extends Error {}

function flatCodex(row:Row) {
  return row.type==='codex' && !!text(row.access_token) && row.tokens==null && !row.openai_api_key
}

function exportRow(row:Row) {
  return !!(row.tokens || row.openai_api_key || flatCodex(row))
}

function loadList(path?:string) {
  if (!path) {
    const index=localIndex()
    if (index) return index
  }
  const bytes=readFile(path ?? join(directory(),'codex_accounts.json'),8*1024*1024)
  try {
    const value:unknown=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''))
    const rows:unknown[]=Array.isArray(value)?value:
      object(value) && Array.isArray(value.accounts)?value.accounts:
      path && object(value) && exportRow(value)?[value]:[]
    if (!rows.length || rows.length>1000) throw new Error()
    return {rows, fingerprint:digest(bytes)}
  } finally { bytes.fill(0) }
}

function label(row:Row,index:number) {
  const email=text(row.email)
  const match=/^([a-z0-9])[^@\s]*@([a-z0-9.-]{1,64})$/i.exec(email)
  const hint=match?match[1]+'***@'+match[2]:'Codex'
  return 'Cockpit Tools · '+(index+1)+' · '+hint+(row.isCurrent===1?'（当前）':'')
}

export function previewCockpit(path?:string):CockpitSelection[] {
  const {rows,fingerprint}=loadList(path)
  const results:CockpitSelection[]=[]
  const seen=new Set<string>()
  for (const [index,row] of rows.entries()) {
    if (!object(row)) continue
    const key=text(row.id)
    if (path ? !exportRow(row) : !validId(key)) continue
    if (key && seen.has(key)) continue
    if (key) seen.add(key)
    results.push({id:randomUUID(),name:label(row,index),index,fingerprint,path})
  }
  if (!results.length) throw new Error()
  return results
}

function codexAuth(row:Row) {
  const mode=text(row.auth_mode).toLowerCase()
  const provider=text(row.api_provider_mode)
  const base=text(row.api_base_url) || text(row.base_url)
  // A custom provider's key must never be sent to the built-in endpoint.
  if ((provider && provider!=='openai_builtin') || (base && !/^https:\/\/api\.openai\.com(?:\/v1)?\/?$/i.test(base)) ||
      row.agent_identity || row.api_provider_id && row.api_provider_id!=='openai') throw new Error()
  const key=text(row.openai_api_key)
  if (mode==='apikey' || (!mode && key)) {
    if (!key) throw new Error()
    return {auth_mode:'apikey',OPENAI_API_KEY:key}
  }
  if (mode && mode!=='oauth' && mode!=='chatgpt') throw new Error()
  const tokens=flatCodex(row)?row:row.tokens
  if (!object(tokens)) throw new Error()
  const access=text(tokens.access_token)
  const identity=text(tokens.id_token)
  const refresh=text(tokens.refresh_token)
  const account=text(row.account_id) || text(tokens.account_id)
  if (!access || (text(row.account_id) && text(tokens.account_id) && row.account_id!==tokens.account_id)) throw new Error()
  if (!identity && !refresh) return {OPENAI_API_KEY:null,personal_access_token:access}
  const updated=row.token_updated_at
  const refreshTime=Date.parse(text(row.last_refresh))
  const last=typeof updated==='number' && updated>0 && updated<1e11 ? new Date(updated*1000).toISOString():
    Number.isFinite(refreshTime)?new Date(refreshTime).toISOString():undefined
  return {auth_mode:'chatgpt',OPENAI_API_KEY:null,last_refresh:last,
    tokens:{id_token:identity,access_token:access,refresh_token:refresh,account_id:account || undefined}}
}

// Recheck the preview before every selection. Local detail files are opened only for confirmed rows.
export function readCockpit(selection:CockpitSelection) {
  const {rows,fingerprint}=loadList(selection.path)
  const row=rows[selection.index]
  if (!object(row) || fingerprint!==selection.fingerprint || label(row,selection.index)!==selection.name) throw new Error()
  let detail=row
  if (!selection.path) {
    const key=text(row.id)
    if (!validId(key)) throw new Error()
    const bytes=readFile(join(directory('codex_accounts'),key+'.json'))
    try {
      const value:unknown=JSON.parse(bytes.toString('utf8'))
      if (object(value) && value.ciphertext && value.algorithm) throw new ProtectedCockpitAccount()
      if (!object(value) || value.id!==key || !text(row.email) || value.email!==row.email) throw new Error()
      detail=value
    } finally { bytes.fill(0) }
  }
  const auth=Buffer.from(JSON.stringify(codexAuth(detail)))
  if (auth.length>1024*1024) throw new Error()
  return auth
}
