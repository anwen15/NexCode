import { memo } from 'react'

// Each isolated work item contains one text file. Full repository review stays in Changes.
function readPatch(text: string, limit: number) {
  let before = 0,
    after = 0,
    added = 0,
    removed = 0,
    total = 0
  let inHunk = false
  const rows: { line: number; text: string; kind: string }[] = []
  for (const row of text.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) {
      before = Number(hunk[1])
      after = Number(hunk[2])
      inHunk = true
      continue
    }
    if (!inHunk || ![' ', '+', '-'].includes(row[0])) continue
    const line = row[0] === '-' ? before : after
    if (row[0] !== '+') before++
    else added++
    if (row[0] !== '-') after++
    else removed++
    if (total++ < limit) {
      rows.push({ line, text: row, kind: row[0] === '+' ? 'added' : row[0] === '-' ? 'removed' : '' })
    }
  }
  return { rows, total, added, removed }
}

export const PatchCount = memo(function PatchCount({ text }: { text: string }) {
  const { added, removed } = readPatch(text, 0)
  return (
    <>
      <small className="added">+{added}</small>
      <small className="removed">−{removed}</small>
    </>
  )
})

export const PatchPreview = memo(function PatchPreview({ text }: { text: string }) {
  const { rows, total } = readPatch(text, 80)
  return (
    <pre>
      {rows.map((row, index) => (
        <span className={row.kind} key={index}>
          <span aria-hidden="true">{row.line}</span>
          {row.text}
        </span>
      ))}
      {!total && '文件属性变更，请展开仓库差异核对。'}
      {total > rows.length && <small>还有 {total - rows.length} 行，请查看完整仓库差异。</small>}
    </pre>
  )
})
