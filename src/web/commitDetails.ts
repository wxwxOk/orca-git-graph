import {
  UNCOMMITTED_HASH,
  type CodeReview,
  type CommitDetailsLocation,
  type FileViewType,
  type GitCommitDetails,
  type GitCommitNode,
  type GitFileChange,
  type GitSignature,
  type GraphPluginConfig,
  type IssueLinkingConfig
} from '../shared/protocol.ts'
import type { ContextMenu } from './contextMenu.ts'
import type { DialogManager } from './dialogs.ts'
import {
  abbrevCommit,
  buildFileTree,
  escapeHtml,
  formatDate,
  formatRichText,
  type FileTreeFolder
} from './format.ts'
import { ICONS } from './icons.ts'

export interface CommitDetailsState {
  mode: 'single' | 'compare'
  commitIndex: number
  commitHash: string
  compareWithIndex: number | null
  compareWithHash: string | null
  fromHash: string
  toHash: string
  loading: boolean
  details: GitCommitDetails | null
  fileChanges: GitFileChange[]
  codeReview: CodeReview | null
  error: string | null
}

export interface CommitDetailsCallbacks {
  getCommits: () => GitCommitNode[]
  getRepoRoot: () => string
  getPluginConfig: () => GraphPluginConfig
  getIssueLinking: () => IssueLinkingConfig | null
  getFileViewType: () => FileViewType
  setFileViewType: (type: FileViewType) => void
  getLocation: () => CommitDetailsLocation
  getHeight: () => number
  setHeight: (h: number, persist: boolean) => void
  getSplitRatio: () => number
  setSplitRatio: (r: number, persist: boolean) => void
  hasExternalDiffTool: () => { gui: boolean; cli: boolean }
  onClose: () => void
  onHeightResizeLive: () => void
  onRerenderCdv: () => void
  onJumpToCommit: (hash: string) => void
  onOpenExternalUrl: (url: string) => void
  onViewDiff: (file: GitFileChange, fromHash: string, toHash: string) => void
  onViewRevision: (filePath: string, hash: string) => void
  onViewDiffWithWorking: (filePath: string, hash: string) => void
  onOpenFile: (filePath: string, hash?: string) => void
  onOpenExternalDirDiff: (fromHash: string, toHash: string, isGui: boolean) => void
  onCopyText: (text: string, label: string) => void
  onStartCodeReview: (id: string, files: string[], lastViewedFile: string | null) => Promise<CodeReview | null>
  onUpdateCodeReview: (id: string, remainingFiles: string[], lastViewedFile: string | null) => Promise<void>
  onEndCodeReview: (id: string) => Promise<void>
}

function signatureTooltip(sig: GitSignature): string {
  const statusMap: Record<GitSignature['status'], string> = {
    G: 'Good (valid) signature',
    B: 'Bad signature',
    U: 'Good signature with unknown validity',
    X: 'Good signature that has expired',
    Y: 'Good signature made by an expired key',
    R: 'Good signature made by a revoked key',
    E: 'Signature could not be checked'
  }
  return `${statusMap[sig.status]}\nSigner: ${sig.signer || 'Unknown'}\nKey: ${sig.key || 'Unknown'}`
}

const FILE_STATUS_NAMES: Record<GitFileChange['type'], string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  U: 'Untracked'
}

export class CommitDetailsView {
  private readonly cb: CommitDetailsCallbacks
  private readonly contextMenu: ContextMenu
  private readonly dialogs: DialogManager
  private cdvElem: HTMLElement | null = null
  private state: CommitDetailsState | null = null
  private collapsedFolders = new Set<string>()
  private lastViewedFile: string | null = null

  constructor(contextMenu: ContextMenu, dialogs: DialogManager, cb: CommitDetailsCallbacks) {
    this.contextMenu = contextMenu
    this.dialogs = dialogs
    this.cb = cb
  }

  getState(): CommitDetailsState | null {
    return this.state
  }

  isOpen(): boolean {
    return this.state !== null
  }

  getInlineRowIndex(): number {
    if (!this.state || this.cb.getLocation() !== 'Inline') return -1
    return this.state.commitIndex
  }

  getRenderedHeight(): number {
    if (!this.state || !this.cdvElem) return 0
    const measured = this.cdvElem.getBoundingClientRect().height
    return measured > 0 ? Math.round(measured) : this.cb.getHeight()
  }

  setState(next: CommitDetailsState | null): void {
    const prevKey = this.state ? `${this.state.commitHash}:${this.state.compareWithHash ?? ''}` : null
    const nextKey = next ? `${next.commitHash}:${next.compareWithHash ?? ''}` : null
    if (prevKey !== nextKey) {
      this.collapsedFolders.clear()
      this.lastViewedFile = next?.codeReview?.lastViewedFile ?? null
    }
    this.state = next
  }

  clearDom(): void {
    if (this.cdvElem) {
      this.cdvElem.remove()
      this.cdvElem = null
    }
  }

  render(tbody: HTMLElement, viewElem: HTMLElement, colSpan: number, autoScroll: boolean): void {
    this.clearDom()
    if (!this.state) return

    const location = this.cb.getLocation()
    const isDocked = location === 'Docked to Bottom'
    const height = this.cb.getHeight()
    const extDiff = this.cb.hasExternalDiffTool()
    const canCodeReview =
      this.state.mode === 'single'
        ? this.state.commitHash !== UNCOMMITTED_HASH
        : this.state.toHash !== UNCOMMITTED_HASH
    const hasFiles = this.state.fileChanges.length > 0
    const fileViewType = this.cb.getFileViewType()

    const controlsHtml =
      `<div id="cdvControls">` +
      `<div id="cdvClose" class="cdvControlBtn" title="Close">${ICONS.close}</div>` +
      (canCodeReview && !this.state.loading
        ? `<div id="cdvCodeReview" class="cdvControlBtn${this.state.codeReview ? ' active' : ''}" title="${this.state.codeReview ? 'End Code Review' : 'Start Code Review'}">${ICONS.codeReview}</div>`
        : '') +
      (hasFiles && !this.state.loading
        ? `<div id="cdvFileViewTypeTree" class="cdvControlBtn cdvFileViewTypeBtn${fileViewType === 'File Tree' ? ' active' : ''}" title="File Tree View">${ICONS.fileTree}</div>` +
          `<div id="cdvFileViewTypeList" class="cdvControlBtn cdvFileViewTypeBtn${fileViewType === 'File List' ? ' active' : ''}" title="File List View">${ICONS.fileList}</div>`
        : '') +
      ((extDiff.gui || extDiff.cli) && !this.state.loading
        ? `<div id="cdvExternalDiff" class="cdvControlBtn enabled" title="Open External Directory Diff">${ICONS.openFile}</div>`
        : '') +
      `</div>`

    let innerContentHtml: string
    if (this.state.loading) {
      innerContentHtml = `<div id="cdvContent"><div id="cdvLoading">${ICONS.loading}<span>Loading Commit Details...</span></div></div>`
    } else if (this.state.error) {
      innerContentHtml = `<div id="cdvContent"><div id="cdvLoading" class="cdvError">${escapeHtml(this.state.error)}</div></div>`
    } else {
      innerContentHtml =
        `<div id="cdvContent">` +
        `<div id="cdvSummary">${this.buildSummaryHtml(this.state)}</div>` +
        `<div id="cdvFiles">${this.buildFilesHtml(this.state, fileViewType)}</div>` +
        `</div>` +
        `<div id="cdvDivider"></div>`
    }

    const panelBody = `${innerContentHtml}${controlsHtml}<div class="cdvHeightResize"></div>`

    if (isDocked) {
      const div = document.createElement('div')
      div.id = 'cdv'
      div.className = 'docked'
      div.style.height = `${height}px`
      div.innerHTML = panelBody
      document.body.appendChild(div)
      this.cdvElem = div
      viewElem.style.bottom = `${height}px`
    } else {
      viewElem.style.bottom = '0px'
      const commitRow = tbody.querySelector(`tr.commit[data-id="${this.state.commitIndex}"]`)
      const tr = document.createElement('tr')
      tr.id = 'cdv'
      tr.className = 'inline'
      tr.style.height = `${height}px`
      tr.innerHTML =
        `<td class="cdvGraphSpacer" style="height:${height}px"><div class="cdvHeightResize"></div></td>` +
        `<td colspan="${Math.max(1, colSpan - 1)}" style="height:${height}px">${panelBody}</td>`
      if (commitRow && commitRow.nextSibling) {
        tbody.insertBefore(tr, commitRow.nextSibling)
      } else {
        tbody.appendChild(tr)
      }
      this.cdvElem = tr
    }

    this.applySplitRatio()
    this.wireEvents(viewElem)

    if (autoScroll && this.cb.getPluginConfig().commitDetailsAutoCenter && !isDocked && this.cdvElem) {
      const targetRow = tbody.querySelector(`tr.commit[data-id="${this.state.commitIndex}"]`) as HTMLElement | null
      if (targetRow) {
        const top = targetRow.offsetTop
        const desired = top - Math.max(40, (viewElem.clientHeight - height) / 3)
        viewElem.scrollTop = Math.max(0, desired)
      }
    }
  }

  private buildSummaryHtml(st: CommitDetailsState): string {
    const cfg = this.cb.getPluginConfig()
    const issueLinking = this.cb.getIssueLinking()
    const commits = this.cb.getCommits()

    if (st.mode === 'compare') {
      const fromCommit = commits.find((c) => c.hash === st.fromHash)
      const toCommit = commits.find((c) => c.hash === st.toHash)
      const renderSide = (label: string, hash: string, commit?: GitCommitNode) => {
        if (hash === UNCOMMITTED_HASH) {
          return `<div class="cdvCompareBlock"><b>${label}:</b> Uncommitted Changes</div>`
        }
        const dateStr = commit ? formatDate(commit.date, 'Date & Time').value : ''
        return (
          `<div class="cdvCompareBlock">` +
          `<div><b>${label}:</b> <span class="internalUrl jumpCommit" data-hash="${escapeHtml(hash)}">${escapeHtml(abbrevCommit(hash))}</span></div>` +
          (commit
            ? `<div><b>Author:</b> ${escapeHtml(commit.author)}${commit.email ? ` &lt;${escapeHtml(commit.email)}&gt;` : ''} (${escapeHtml(dateStr)})</div>` +
              `<div class="cdvBody">${formatRichText(commit.message, { markdown: cfg.markdown, linkUrls: true, issueLinking })}</div>`
            : '') +
          `</div>`
        )
      }
      return (
        `<div class="cdvSummaryTitle">Comparing Commits</div>` +
        renderSide('From', st.fromHash, fromCommit) +
        renderSide('To', st.toHash, toCommit)
      )
    }

    if (st.commitHash === UNCOMMITTED_HASH) {
      return (
        `<div class="cdvSummaryTitle">Uncommitted Changes</div>` +
        `<div class="cdvBody muted">${st.fileChanges.length} changed file${st.fileChanges.length === 1 ? '' : 's'} in working tree &amp; index.</div>`
      )
    }

    const d = st.details
    if (!d) return ''
    const authorDate = formatDate(d.authorDate, 'Date & Time').value
    const committerDate = formatDate(d.committerDate, 'Date & Time').value
    const parentsHtml =
      d.parents.length > 0
        ? d.parents
            .map(
              (p) =>
                `<span class="internalUrl jumpCommit" data-hash="${escapeHtml(p)}" title="${escapeHtml(p)}">${escapeHtml(abbrevCommit(p))}</span>`
            )
            .join(', ')
        : '<span class="muted">None (Root Commit)</span>'

    const sigHtml = d.signature
      ? `<span class="signatureInfo ${d.signature.status}" title="${escapeHtml(signatureTooltip(d.signature))}">${ICONS.verified}</span>`
      : ''

    const bodyHtml = formatRichText(d.body, {
      markdown: cfg.markdown,
      linkUrls: true,
      issueLinking
    }).replace(/\n/g, '<br>')

    return (
      `<div class="cdvSummaryTop">` +
      `<div class="cdvSummaryKeyValues">` +
      `<div><b>Commit:</b> <span class="monospace">${escapeHtml(d.hash)}</span></div>` +
      `<div><b>Parents:</b> ${parentsHtml}</div>` +
      `<div><b>Author:</b> ${escapeHtml(d.author)}${d.authorEmail ? ` &lt;${escapeHtml(d.authorEmail)}&gt;` : ''}</div>` +
      `<div><b>Date:</b> ${escapeHtml(authorDate)}</div>` +
      `<div><b>Committer:</b> ${escapeHtml(d.committer)}${d.committerEmail ? ` &lt;${escapeHtml(d.committerEmail)}&gt;` : ''}${sigHtml}</div>` +
      (d.committerDate !== d.authorDate ? `<div><b>Commit Date:</b> ${escapeHtml(committerDate)}</div>` : '') +
      `</div>` +
      `</div>` +
      `<div class="cdvBody">${bodyHtml}</div>`
    )
  }

  private buildFilesHtml(st: CommitDetailsState, viewType: FileViewType): string {
    if (st.fileChanges.length === 0) {
      return '<div class="cdvNoFiles muted">No file changes.</div>'
    }
    const pendingSet = new Set(st.codeReview?.remainingFiles ?? [])
    const enhanced = this.cb.getPluginConfig().enhancedAccessibility

    const renderFileRow = (file: GitFileChange, displayName: string): string => {
      const isPending = pendingSet.has(file.newFilePath)
      const isLast = this.lastViewedFile === file.newFilePath
      const canOpen = file.type !== 'D'
      const canViewRev = st.toHash !== UNCOMMITTED_HASH && file.type !== 'D' && file.type !== 'U'
      const statsHtml =
        file.additions !== null && file.deletions !== null
          ? `<span class="fileTreeFileAddDel"><span class="fileTreeFileAdd" title="${file.additions} additions">+${file.additions}</span><span class="fileTreeFileDel" title="${file.deletions} deletions">-${file.deletions}</span></span>`
          : ''
      const a11yHtml = enhanced
        ? `<span class="fileTreeFileType" title="${FILE_STATUS_NAMES[file.type]}">${file.type}</span>`
        : ''
      const renamedTitle =
        file.type === 'R' ? `Renamed from ${file.oldFilePath} to ${file.newFilePath}` : `${FILE_STATUS_NAMES[file.type]}: ${file.newFilePath}`
      const nameHtml =
        file.type === 'R' && viewType === 'File List'
          ? `${escapeHtml(file.oldFilePath)} &rarr; ${escapeHtml(file.newFilePath)}`
          : escapeHtml(displayName)

      return (
        `<li class="fileTreeFileRecord">` +
        `<span class="fileTreeFile gitDiffPossible${isPending ? ' pendingReview' : ''}" data-path="${escapeHtml(file.newFilePath)}" title="${escapeHtml(renamedTitle)}">` +
        `<span class="fileTreeFileIcon">${ICONS.file}</span>` +
        `<span class="gitFileName ${file.type}">${nameHtml}</span>` +
        `</span>` +
        a11yHtml +
        statsHtml +
        (isLast ? `<span id="cdvLastFileViewed" title="Last viewed file">${ICONS.bookmark}</span>` : '') +
        `<span class="fileTreeFileAction copyGitFile" data-path="${escapeHtml(file.newFilePath)}" title="Copy File Path to Clipboard">${ICONS.copy}</span>` +
        (canViewRev
          ? `<span class="fileTreeFileAction viewGitFileAtRevision" data-path="${escapeHtml(file.newFilePath)}" title="View File at this Revision">${ICONS.viewRevision}</span>`
          : '') +
        (canOpen
          ? `<span class="fileTreeFileAction openGitFile" data-path="${escapeHtml(file.newFilePath)}" title="Open File">${ICONS.openFile}</span>`
          : '') +
        `</li>`
      )
    }

    if (viewType === 'File List') {
      const items = [...st.fileChanges]
        .sort((a, b) => a.newFilePath.localeCompare(b.newFilePath))
        .map((f) => renderFileRow(f, f.newFilePath))
        .join('')
      return `<ul>${items}</ul>`
    }

    const tree = buildFileTree(st.fileChanges, this.cb.getPluginConfig().compactFolders)
    const folderHasPending = (folder: FileTreeFolder): boolean =>
      folder.files.some((f) => pendingSet.has(f.newFilePath)) || folder.folders.some(folderHasPending)

    const renderFolder = (folder: FileTreeFolder): string => {
      const subFolders = folder.folders
        .map((sub) => {
          const collapsed = this.collapsedFolders.has(sub.folderPath)
          const pending = folderHasPending(sub)
          return (
            `<li>` +
            `<span class="fileTreeFolder${pending ? ' pendingReview' : ''}" data-folder="${escapeHtml(sub.folderPath)}">` +
            `<span class="fileTreeFolderIcon">${collapsed ? ICONS.closedFolder : ICONS.openFolder}</span>` +
            `<span class="gitFolderName">${escapeHtml(sub.name)}</span>` +
            `</span>` +
            `<div class="fileTreeFolderContents${collapsed ? ' hidden' : ''}">${renderFolder(sub)}</div>` +
            `</li>`
          )
        })
        .join('')
      const files = folder.files
        .map((f) => {
          const parts = f.newFilePath.split('/')
          return renderFileRow(f, parts[parts.length - 1] ?? f.newFilePath)
        })
        .join('')
      return `<ul>${subFolders}${files}</ul>`
    }

    return renderFolder(tree)
  }

  private applySplitRatio(): void {
    if (!this.cdvElem) return
    const ratio = this.cb.getSplitRatio()
    const pct = `${(ratio * 100).toFixed(2)}%`
    const summary = this.cdvElem.querySelector('#cdvSummary') as HTMLElement | null
    const files = this.cdvElem.querySelector('#cdvFiles') as HTMLElement | null
    const divider = this.cdvElem.querySelector('#cdvDivider') as HTMLElement | null
    if (summary) summary.style.width = pct
    if (files) files.style.left = pct
    if (divider) divider.style.left = `calc(${pct} - 3px)`
  }

  private async markReviewed(filePath: string, reviewed: boolean): Promise<void> {
    if (!this.state) return
    this.lastViewedFile = filePath
    const review = this.state.codeReview
    if (!review) return
    const nextRemaining = reviewed
      ? review.remainingFiles.filter((f) => f !== filePath)
      : review.remainingFiles.includes(filePath)
        ? review.remainingFiles
        : [...review.remainingFiles, filePath]
    review.remainingFiles = nextRemaining
    review.lastViewedFile = filePath
    await this.cb.onUpdateCodeReview(review.id, nextRemaining, filePath)
    // Re-render files pane in place
    if (this.cdvElem) {
      const filesPane = this.cdvElem.querySelector('#cdvFiles') as HTMLElement | null
      if (filesPane) {
        filesPane.innerHTML = this.buildFilesHtml(this.state, this.cb.getFileViewType())
        this.wireFileEvents()
      }
    }
  }

  private wireEvents(viewElem: HTMLElement): void {
    if (!this.cdvElem || !this.state) return
    const st = this.state

    this.cdvElem.querySelector('#cdvClose')?.addEventListener('click', () => this.cb.onClose())

    this.cdvElem.querySelector('#cdvFileViewTypeTree')?.addEventListener('click', () => {
      this.cb.setFileViewType('File Tree')
    })
    this.cdvElem.querySelector('#cdvFileViewTypeList')?.addEventListener('click', () => {
      this.cb.setFileViewType('File List')
    })

    this.cdvElem.querySelector('#cdvCodeReview')?.addEventListener('click', async () => {
      const reviewId = st.mode === 'single' ? st.commitHash : `${st.fromHash}-${st.toHash}`
      if (st.codeReview) {
        this.dialogs.showConfirmation(
          'Are you sure you want to end this Code Review?',
          'End Code Review',
          async () => {
            await this.cb.onEndCodeReview(reviewId)
            if (this.state) {
              this.state.codeReview = null
              this.cb.onRerenderCdv()
            }
          }
        )
      } else {
        const files = st.fileChanges.map((f) => f.newFilePath)
        const created = await this.cb.onStartCodeReview(reviewId, files, this.lastViewedFile)
        if (this.state && created) {
          this.state.codeReview = created
          this.cb.onRerenderCdv()
        }
      }
    })

    this.cdvElem.querySelector('#cdvExternalDiff')?.addEventListener('click', () => {
      const ext = this.cb.hasExternalDiffTool()
      this.cb.onOpenExternalDirDiff(st.fromHash, st.toHash, ext.gui)
    })

    // Parent / Compare commit jump links
    this.cdvElem.querySelectorAll('.jumpCommit').forEach((el) => {
      el.addEventListener('click', () => {
        const hash = (el as HTMLElement).dataset.hash
        if (hash) this.cb.onJumpToCommit(hash)
      })
    })

    // External URLs in commit body
    this.cdvElem.querySelectorAll('a.externalLink').forEach((a) => {
      a.addEventListener('click', (e) => {
        e.preventDefault()
        const url = (a as HTMLElement).dataset.url
        if (url) this.cb.onOpenExternalUrl(url)
      })
    })

    this.wireFileEvents()

    // Divider horizontal resize
    const divider = this.cdvElem.querySelector('#cdvDivider') as HTMLElement | null
    const content = this.cdvElem.querySelector('#cdvContent') as HTMLElement | null
    if (divider && content) {
      divider.addEventListener('mousedown', (downEvt) => {
        downEvt.preventDefault()
        const rect = content.getBoundingClientRect()
        const capture = document.createElement('div')
        capture.id = 'eventCaptureElem'
        capture.className = 'colResize'
        document.body.appendChild(capture)
        let latestRatio = this.cb.getSplitRatio()
        const onMove = (moveEvt: MouseEvent) => {
          latestRatio = Math.max(0.18, Math.min(0.82, (moveEvt.clientX - rect.left) / Math.max(1, rect.width)))
          this.cb.setSplitRatio(latestRatio, false)
          this.applySplitRatio()
        }
        const onUp = () => {
          capture.remove()
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', onUp)
          this.cb.setSplitRatio(latestRatio, true)
        }
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
      })
    }

    // Height vertical resize
    this.cdvElem.querySelectorAll('.cdvHeightResize').forEach((handle) => {
      handle.addEventListener('mousedown', (downEvt) => {
        downEvt.preventDefault()
        const startY = (downEvt as MouseEvent).clientY
        const startH = this.cb.getHeight()
        let latestH = startH
        const isDocked = this.cb.getLocation() === 'Docked to Bottom'
        const capture = document.createElement('div')
        capture.id = 'eventCaptureElem'
        capture.className = 'rowResize'
        document.body.appendChild(capture)
        const onMove = (moveEvt: MouseEvent) => {
          const delta = isDocked ? startY - moveEvt.clientY : moveEvt.clientY - startY
          const maxH = Math.max(200, window.innerHeight - 120)
          latestH = Math.max(130, Math.min(maxH, Math.round(startH + delta)))
          this.cb.setHeight(latestH, false)
          if (this.cdvElem) {
            this.cdvElem.style.height = `${latestH}px`
            if (!isDocked) {
              this.cdvElem.querySelectorAll(':scope > td').forEach((td) => {
                ;(td as HTMLElement).style.height = `${latestH}px`
              })
            }
          }
          if (isDocked) viewElem.style.bottom = `${latestH}px`
          this.cb.onHeightResizeLive()
        }
        const onUp = () => {
          capture.remove()
          window.removeEventListener('mousemove', onMove)
          window.removeEventListener('mouseup', onUp)
          this.cb.setHeight(latestH, true)
        }
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
      })
    })
  }

  private wireFileEvents(): void {
    if (!this.cdvElem || !this.state) return
    const st = this.state
    const filesMap = new Map(st.fileChanges.map((f) => [f.newFilePath, f]))

    this.cdvElem.querySelectorAll('.fileTreeFolder').forEach((el) => {
      el.addEventListener('click', () => {
        const folderPath = (el as HTMLElement).dataset.folder!
        if (this.collapsedFolders.has(folderPath)) this.collapsedFolders.delete(folderPath)
        else this.collapsedFolders.add(folderPath)
        const iconSpan = el.querySelector('.fileTreeFolderIcon')
        const contents = el.nextElementSibling
        const collapsed = this.collapsedFolders.has(folderPath)
        if (iconSpan) iconSpan.innerHTML = collapsed ? ICONS.closedFolder : ICONS.openFolder
        if (contents) contents.classList.toggle('hidden', collapsed)
      })
    })

    this.cdvElem.querySelectorAll('.fileTreeFile').forEach((el) => {
      const path = (el as HTMLElement).dataset.path!
      const file = filesMap.get(path)
      if (!file) return

      el.addEventListener('click', () => {
        void this.markReviewed(file.newFilePath, true)
        this.cb.onViewDiff(file, st.fromHash, st.toHash)
      })

      el.addEventListener('contextmenu', (evt) => {
        const isPending = Boolean(st.codeReview?.remainingFiles.includes(file.newFilePath))
        const canOpen = file.type !== 'D'
        const canViewRev = st.toHash !== UNCOMMITTED_HASH && file.type !== 'D' && file.type !== 'U'
        const absPath = `${this.cb.getRepoRoot()}/${file.newFilePath}`
        this.contextMenu.show(
          [
            {
              title: 'View Diff',
              onClick: () => {
                void this.markReviewed(file.newFilePath, true)
                this.cb.onViewDiff(file, st.fromHash, st.toHash)
              }
            },
            {
              title: 'View File at this Revision',
              visible: canViewRev,
              onClick: () => this.cb.onViewRevision(file.newFilePath, st.toHash)
            },
            {
              title: 'View Diff with Working File',
              visible: canViewRev,
              onClick: () => this.cb.onViewDiffWithWorking(file.newFilePath, st.toHash)
            },
            {
              title: 'Open File',
              visible: canOpen,
              onClick: () => {
                void this.markReviewed(file.newFilePath, true)
                this.cb.onOpenFile(file.newFilePath, st.toHash === UNCOMMITTED_HASH ? undefined : st.toHash)
              }
            },
            { type: 'divider' },
            {
              title: isPending ? 'Mark as Reviewed' : 'Mark as Not Reviewed',
              visible: st.codeReview !== null,
              onClick: () => void this.markReviewed(file.newFilePath, isPending)
            },
            { type: 'divider' },
            {
              title: 'Copy Relative File Path to Clipboard',
              onClick: () => this.cb.onCopyText(file.newFilePath, 'File Path')
            },
            {
              title: 'Copy Absolute File Path to Clipboard',
              onClick: () => this.cb.onCopyText(absPath, 'Absolute File Path')
            }
          ],
          evt as MouseEvent,
          el.closest('.fileTreeFileRecord') as HTMLElement | null
        )
      })
    })

    this.cdvElem.querySelectorAll('.copyGitFile').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation()
        const path = (el as HTMLElement).dataset.path!
        this.cb.onCopyText(path, 'File Path')
      })
    })

    this.cdvElem.querySelectorAll('.viewGitFileAtRevision').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation()
        const path = (el as HTMLElement).dataset.path!
        this.cb.onViewRevision(path, st.toHash)
      })
    })

    this.cdvElem.querySelectorAll('.openGitFile').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation()
        const path = (el as HTMLElement).dataset.path!
        void this.markReviewed(path, true)
        this.cb.onOpenFile(path, st.toHash === UNCOMMITTED_HASH ? undefined : st.toHash)
      })
    })
  }
}
