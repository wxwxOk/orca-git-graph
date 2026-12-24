import type {} from 'orca/frame'
import { UNCOMMITTED_HASH, type DiffAnchor, type DiffHunk, type DiffLine, type FileDiffResult } from '../shared/protocol.ts'
import { abbrevCommit, escapeHtml } from './format.ts'
import { ICONS } from './icons.ts'
import { requestPlugin } from './rpc.ts'

let currentAnchor: DiffAnchor | null = null
let currentResult: FileDiffResult | null = null
let layoutMode: 'split' | 'unified' = 'split'

const headerElem = document.getElementById('diffHeader') as HTMLElement
const bodyElem = document.getElementById('diffBody') as HTMLElement

function applyTypography(typo: { cssFontFamily: string; fontSize: number; lineHeight: number }): void {
  const root = document.documentElement
  if (typo.cssFontFamily) root.style.setProperty('--gd-font-mono', typo.cssFontFamily)
  if (typo.fontSize > 0) root.style.setProperty('--gd-code-size', `${typo.fontSize}px`)
  if (typo.lineHeight > 0) root.style.setProperty('--gd-code-lh', String(typo.lineHeight))
}

/** Highlights differing prefix/suffix spans between two paired lines. */
function highlightWordPair(oldText: string, newText: string): { oldHtml: string; newHtml: string } {
  let start = 0
  const minLen = Math.min(oldText.length, newText.length)
  while (start < minLen && oldText[start] === newText[start]) start++

  let oldEnd = oldText.length
  let newEnd = newText.length
  while (oldEnd > start && newEnd > start && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--
    newEnd--
  }

  const oldMid = oldText.slice(start, oldEnd)
  const newMid = newText.slice(start, newEnd)

  const oldHtml =
    escapeHtml(oldText.slice(0, start)) +
    (oldMid ? `<span class="wordDel">${escapeHtml(oldMid)}</span>` : '') +
    escapeHtml(oldText.slice(oldEnd))
  const newHtml =
    escapeHtml(newText.slice(0, start)) +
    (newMid ? `<span class="wordAdd">${escapeHtml(newMid)}</span>` : '') +
    escapeHtml(newText.slice(newEnd))

  return { oldHtml, newHtml }
}

interface SplitRow {
  left: DiffLine | null
  right: DiffLine | null
  leftHtml?: string
  rightHtml?: string
}

function buildSplitRows(hunk: DiffHunk): SplitRow[] {
  const rows: SplitRow[] = []
  let i = 0
  while (i < hunk.lines.length) {
    const line = hunk.lines[i]
    if (line.type === 'context') {
      rows.push({ left: line, right: line })
      i++
      continue
    }
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < hunk.lines.length && hunk.lines[i].type === 'del') {
      dels.push(hunk.lines[i++])
    }
    while (i < hunk.lines.length && hunk.lines[i].type === 'add') {
      adds.push(hunk.lines[i++])
    }
    const count = Math.max(dels.length, adds.length)
    for (let k = 0; k < count; k++) {
      const l = dels[k] ?? null
      const r = adds[k] ?? null
      if (l && r) {
        const pair = highlightWordPair(l.text, r.text)
        rows.push({ left: l, right: r, leftHtml: pair.oldHtml, rightHtml: pair.newHtml })
      } else {
        rows.push({ left: l, right: r })
      }
    }
  }
  return rows
}

function render(): void {
  if (!currentAnchor || !currentResult) return
  const res = currentResult
  const isRev = res.mode === 'revision'
  const pathTitle =
    res.status === 'R' && res.oldFilePath !== res.newFilePath
      ? `${res.oldFilePath} -> ${res.newFilePath}`
      : res.newFilePath || res.oldFilePath
  const rangeLabel = isRev
    ? res.toHash === UNCOMMITTED_HASH
      ? 'Working Tree'
      : `@ ${abbrevCommit(res.toHash)}`
    : `${res.fromHash === UNCOMMITTED_HASH ? 'Working' : abbrevCommit(res.fromHash)} .. ${res.toHash === UNCOMMITTED_HASH ? 'Working' : abbrevCommit(res.toHash)}`

  headerElem.innerHTML =
    `<div class="diffTitleGroup">` +
    (!isRev ? `<span class="statusBadge ${res.status}">${res.status}</span>` : '') +
    `<span class="diffFilePath" title="${escapeHtml(pathTitle)}">${escapeHtml(pathTitle)}</span>` +
    `<span class="diffRangeBadge">${escapeHtml(rangeLabel)}</span>` +
    (!isRev && !res.isBinary
      ? `<span class="diffStats"><span class="add">+${res.additions}</span><span class="del">-${res.deletions}</span></span>`
      : '') +
    `</div>` +
    `<div class="diffActions">` +
    (!isRev && !res.isBinary
      ? `<div class="segmented">` +
        `<button id="btnSplit" class="diffBtn${layoutMode === 'split' ? ' active' : ''}">Side-by-Side</button>` +
        `<button id="btnUnified" class="diffBtn${layoutMode === 'unified' ? ' active' : ''}">Unified</button>` +
        `</div>`
      : '') +
    `<button id="btnCopyPath" class="diffBtn" title="Copy Relative File Path">${ICONS.copy}<span>Copy Path</span></button>` +
    (res.status !== 'D'
      ? `<button id="btnOpenFile" class="diffBtn" title="Open Working File">${ICONS.openFile}<span>Open File</span></button>`
      : '') +
    `</div>`

  headerElem.querySelector('#btnSplit')?.addEventListener('click', () => {
    layoutMode = 'split'
    render()
  })
  headerElem.querySelector('#btnUnified')?.addEventListener('click', () => {
    layoutMode = 'unified'
    render()
  })
  headerElem.querySelector('#btnCopyPath')?.addEventListener('click', (e) => {
    const btn = e.currentTarget as HTMLButtonElement
    const label = btn.querySelector('span')
    void navigator.clipboard?.writeText(res.newFilePath || res.oldFilePath)
    if (label) {
      label.textContent = 'Copied'
      setTimeout(() => {
        label.textContent = 'Copy Path'
      }, 1400)
    }
  })
  headerElem.querySelector('#btnOpenFile')?.addEventListener('click', () => {
    if (!currentAnchor) return
    const payload: { repo: string; filePath: string; hash?: string } = {
      repo: currentAnchor.root,
      filePath: res.newFilePath || res.oldFilePath
    }
    if (res.toHash !== UNCOMMITTED_HASH) payload.hash = res.toHash
    void requestPlugin('graph.openFile', payload)
  })

  if (res.error) {
    bodyElem.innerHTML = `<div class="diffNotice">${escapeHtml(res.error)}</div>`
    return
  }
  if (res.isBinary) {
    bodyElem.innerHTML = `<div class="diffNotice">Binary file cannot be displayed as text diff.</div>`
    return
  }

  const truncBanner = res.truncated
    ? `<div class="diffTruncatedBanner">Output truncated to 750 KiB for responsive rendering.</div>`
    : ''

  if (isRev) {
    const rawLines = (res.fullText ?? '').split(/\r?\n/)
    const rows = rawLines
      .map((line, i) => `<tr><td class="ln">${i + 1}</td><td class="code">${escapeHtml(line) || ' '}</td></tr>`)
      .join('')
    bodyElem.innerHTML =
      `${truncBanner}<table class="diffTable"><colgroup><col style="width:56px"><col></colgroup><tbody>${rows}</tbody></table>`
    return
  }

  if (res.hunks.length === 0) {
    bodyElem.innerHTML = `${truncBanner}<div class="diffNotice">No textual differences in this file.</div>`
    return
  }

  if (layoutMode === 'unified') {
    const rows: string[] = []
    for (const hunk of res.hunks) {
      rows.push(`<tr class="hunkRow"><td colspan="4">${escapeHtml(hunk.header)}</td></tr>`)
      for (const line of hunk.lines) {
        const cls = line.type === 'add' ? 'lineAdd' : line.type === 'del' ? 'lineDel' : ''
        const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '
        rows.push(
          `<tr class="${cls}">` +
            `<td class="ln">${line.oldLine ?? ''}</td>` +
            `<td class="ln">${line.newLine ?? ''}</td>` +
            `<td class="sign">${sign}</td>` +
            `<td class="code">${escapeHtml(line.text) || ' '}</td>` +
            `</tr>`
        )
      }
    }
    bodyElem.innerHTML =
      `${truncBanner}<table class="diffTable"><colgroup><col style="width:54px"><col style="width:54px"><col style="width:22px"><col></colgroup><tbody>${rows.join('')}</tbody></table>`
    return
  }

  // Side-by-Side Split Diff
  const splitRows: string[] = []
  for (const hunk of res.hunks) {
    splitRows.push(`<tr class="hunkRow"><td colspan="4">${escapeHtml(hunk.header)}</td></tr>`)
    for (const pair of buildSplitRows(hunk)) {
      const l = pair.left
      const r = pair.right
      const lLnCls = l ? (l.type === 'del' ? 'ln lnDel' : 'ln') : 'ln cellEmpty'
      const lCodeCls = l ? (l.type === 'del' ? 'code cellDel' : 'code') : 'code cellEmpty'
      const rLnCls = r ? (r.type === 'add' ? 'ln lnAdd splitDivider' : 'ln splitDivider') : 'ln cellEmpty splitDivider'
      const rCodeCls = r ? (r.type === 'add' ? 'code cellAdd' : 'code') : 'code cellEmpty'

      const lHtml = l ? (pair.leftHtml ?? escapeHtml(l.text)) || ' ' : ' '
      const rHtml = r ? (pair.rightHtml ?? escapeHtml(r.text)) || ' ' : ' '

      splitRows.push(
        `<tr>` +
          `<td class="${lLnCls}">${l?.oldLine ?? ''}</td>` +
          `<td class="${lCodeCls}">${lHtml}</td>` +
          `<td class="${rLnCls}">${r?.newLine ?? ''}</td>` +
          `<td class="${rCodeCls}">${rHtml}</td>` +
          `</tr>`
      )
    }
  }
  bodyElem.innerHTML =
    `${truncBanner}<table class="diffTable splitTable"><colgroup><col style="width:54px"><col style="width:calc(50% - 54px)"><col style="width:54px"><col style="width:calc(50% - 54px)"></colgroup><tbody>${splitRows.join('')}</tbody></table>`
}

async function loadFromText(text: string): Promise<void> {
  if (!text.trim()) {
    bodyElem.innerHTML = `<div class="diffNotice">Empty diff document.</div>`
    return
  }
  try {
    currentAnchor = JSON.parse(text) as DiffAnchor
  } catch {
    bodyElem.innerHTML = `<div class="diffNotice">Invalid Git Graph diff descriptor.</div>`
    return
  }
  bodyElem.innerHTML = `<div class="diffNotice">Loading diff...</div>`
  try {
    currentResult = await requestPlugin('graph.readDiff', currentAnchor)
    render()
  } catch (err) {
    bodyElem.innerHTML = `<div class="diffNotice">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`
  }
}

async function start(): Promise<void> {
  try {
    const typo = await orca.host.call('editor.readTypography')
    applyTypography(typo)
    orca.on('editor.typography.changed', (next) => applyTypography(next))
  } catch {
    // ignore when host does not expose editor typography
  }

  if (orca.document) {
    const doc = await orca.document.get()
    if (doc.content.kind === 'text') {
      await loadFromText(doc.content.text)
    }
    orca.document.onDidChange((next) => {
      if (next.content.kind === 'text') {
        void loadFromText(next.content.text)
      }
    })
  }
}

void start()
