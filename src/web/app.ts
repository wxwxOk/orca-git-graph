import type {} from 'orca/frame'
import {
  UNCOMMITTED_HASH,
  type ArchiveFormat,
  type CommitOrdering,
  type FileViewType,
  type GitCommitNode,
  type GitFileChange,
  type GitRepoConfig,
  type GitStash,
  type GlobalViewState,
  type GraphPluginConfig,
  type GraphTabAnchor,
  type PushMode,
  type RepoEntry,
  type RepoState,
  type ResetMode,
  type TagType
} from '../shared/protocol.ts'
import { CommitDetailsView, type CommitDetailsState } from './commitDetails.ts'
import { ContextMenu, type ContextMenuItem } from './contextMenu.ts'
import { DialogManager } from './dialogs.ts'
import { Dropdown, type DropdownOption } from './dropdown.ts'
import { FindWidget } from './findWidget.ts'
import {
  abbrevCommit,
  buildPullRequestUrl,
  combineRefs,
  detectRemoteProvider,
  escapeHtml,
  formatDate,
  formatRichText,
  highlightMatchesInHtml
} from './format.ts'
import {
  computeCommitReachableRefs,
  computeGraphLayout,
  GraphRenderer,
  type GraphLayout,
  type GraphRenderConfig
} from './graph.ts'
import { ICONS } from './icons.ts'
import { requestPlugin } from './rpc.ts'
import { SettingsWidget } from './settingsWidget.ts'

const ROW_HEIGHT = 24
const GRAPH_COL_WIDTH = 16
const GRAPH_OFFSET_X = 12
const GRAPH_OFFSET_Y = 12

class GitGraphApp {
  private readonly mode: 'panel' | 'editor'
  private readonly viewElem: HTMLElement
  private readonly controlsElem: HTMLElement
  private readonly commitGraphElem: HTMLElement
  private readonly commitTableElem: HTMLElement
  private readonly footerElem: HTMLElement
  private readonly scrollShadowElem: HTMLElement
  private readonly showRemoteCheckbox: HTMLInputElement
  private readonly fetchBtn: HTMLElement
  private readonly refreshBtn: HTMLElement

  private readonly repoDropdown: Dropdown
  private readonly branchDropdown: Dropdown
  private readonly contextMenu = new ContextMenu()
  private readonly dialogs = new DialogManager()
  private readonly findWidget: FindWidget
  private readonly settingsWidget: SettingsWidget
  private readonly cdv: CommitDetailsView
  private readonly graphRenderer: GraphRenderer

  private repos: RepoEntry[] = []
  private currentRepoRoot: string | null = null
  private config!: GraphPluginConfig
  private globalState!: GlobalViewState
  private repoConfig: GitRepoConfig | null = null

  private branches: string[] = []
  private currentBranchHead: string | null = null
  private remotes: string[] = []
  private stashes: GitStash[] = []
  private commits: GitCommitNode[] = []
  private commitHead: string | null = null
  private selectedBranches: string[] = []
  private moreCommitsAvailable = false
  private maxCommits = 300
  private loadingCommits = false
  private refreshing = false
  private loadSeq = 0

  private graphLayout: GraphLayout | null = null
  private tooltipElem: HTMLElement | null = null
  private tooltipTimer: ReturnType<typeof setTimeout> | null = null
  private lastStashIndex = -1
  private lastFocusedWorkspaceKey: string | null = null
  private workspaceEventInitialized = false
  private pendingSwitch: { preferRoot?: string; preferWorkspaceId?: string } | null = null
  private toastTimer: ReturnType<typeof setTimeout> | null = null
  private toastElem: HTMLElement | null = null

  constructor() {
    this.mode = document.body.dataset.mode === 'editor' ? 'editor' : 'panel'
    this.viewElem = document.getElementById('view') as HTMLElement
    this.controlsElem = document.getElementById('controls') as HTMLElement
    this.commitGraphElem = document.getElementById('commitGraph') as HTMLElement
    this.commitTableElem = document.getElementById('commitTable') as HTMLElement
    this.footerElem = document.getElementById('footer') as HTMLElement
    this.scrollShadowElem = document.getElementById('scrollShadow') as HTMLElement
    this.showRemoteCheckbox = document.getElementById('showRemoteBranchesCheckbox') as HTMLInputElement
    this.fetchBtn = document.getElementById('fetchBtn') as HTMLElement
    this.refreshBtn = document.getElementById('refreshBtn') as HTMLElement

    // Wire static toolbar icons
    const findBtn = document.getElementById('findBtn') as HTMLElement
    const terminalBtn = document.getElementById('terminalBtn') as HTMLElement
    const settingsBtn = document.getElementById('settingsBtn') as HTMLElement
    const openTabBtn = document.getElementById('openTabBtn') as HTMLElement | null

    findBtn.innerHTML = ICONS.search
    terminalBtn.innerHTML = ICONS.terminal
    settingsBtn.innerHTML = ICONS.settings
    this.fetchBtn.innerHTML = ICONS.fetch
    this.refreshBtn.innerHTML = ICONS.refresh
    if (openTabBtn) {
      openTabBtn.innerHTML = ICONS.expandTab
      if (this.mode === 'editor') {
        openTabBtn.style.display = 'none'
      } else {
        this.controlsElem.classList.add('hasOpenTab')
        openTabBtn.addEventListener('click', () => void this.openInEditorTab())
      }
    }

    findBtn.addEventListener('click', () => {
      if (this.findWidget.isOpen()) this.findWidget.close()
      else this.findWidget.open()
    })
    terminalBtn.addEventListener('click', () => void this.openRepoTerminal())
    settingsBtn.addEventListener('click', () => {
      if (this.settingsWidget.isOpen()) this.settingsWidget.close()
      else void this.settingsWidget.open()
    })
    this.fetchBtn.addEventListener('click', () => void this.fetchAllRemotes())
    this.refreshBtn.addEventListener('click', () => void this.refreshAll(true))

    this.showRemoteCheckbox.addEventListener('change', () => {
      const repo = this.getCurrentRepo()
      if (!repo) return
      repo.state.showRemoteBranches = this.showRemoteCheckbox.checked
      void requestPlugin('graph.setRepoState', { repo: repo.root, state: repo.state })
      void this.loadRepoAndCommits(false)
    })

    this.repoDropdown = new Dropdown(document.getElementById('repoDropdown') as HTMLElement, {
      multiple: false,
      showFilter: true,
      onChange: (vals) => {
        if (vals[0] && vals[0] !== this.currentRepoRoot) {
          this.currentRepoRoot = vals[0]
          this.closeCdv(false)
          this.selectedBranches = []
          this.maxCommits = this.config.initialLoadCommits
          void this.loadRepoAndCommits(true)
        }
      }
    })

    this.branchDropdown = new Dropdown(document.getElementById('branchDropdown') as HTMLElement, {
      multiple: true,
      showFilter: true,
      allLabel: 'Show All',
      onChange: (vals) => {
        this.selectedBranches = vals
        this.maxCommits = this.config.initialLoadCommits
        void this.loadCommitsOnly(false)
      }
    })

    this.graphRenderer = new GraphRenderer(
      this.commitGraphElem,
      {
        colours: [],
        style: 'rounded',
        uncommittedChanges: 'open-circle-at-uncommitted',
        grid: { x: GRAPH_COL_WIDTH, y: ROW_HEIGHT, offsetX: GRAPH_OFFSET_X, offsetY: GRAPH_OFFSET_Y, expandY: 260 }
      },
      {
        onVertexHover: (idx, cx, cy, color) => this.scheduleTooltip(idx, cx, cy, color),
        onVertexOut: () => this.hideTooltip()
      }
    )

    this.findWidget = new FindWidget({
      getCommits: () => this.commits,
      getDateFormat: () => this.config.dateFormat,
      onFindUpdated: (_regex, matchIndex, openCdv) => {
        this.renderTableAndGraph(false)
        if (matchIndex !== null) {
          this.scrollToCommitIndex(matchIndex, false)
          if (openCdv) void this.openCommitDetails(matchIndex, false)
        }
      }
    })

    this.settingsWidget = new SettingsWidget(this.dialogs, {
      getRepo: () => this.getCurrentRepo(),
      getPluginConfig: () => this.config,
      getGlobalState: () => this.globalState,
      getBranches: () => this.branches,
      getRemotes: () => this.remotes,
      loadRepoConfig: (repo, remotes) => requestPlugin('graph.loadConfig', { repo, remotes }),
      updateRepoState: async (repo, state, reloadCommits) => {
        const entry = this.repos.find((r) => r.root === repo)
        if (entry) entry.state = state
        await requestPlugin('graph.setRepoState', { repo, state })
        this.updateRepoDropdown()
        if (reloadCommits) {
          await this.loadRepoAndCommits(false)
        } else {
          this.renderTableAndGraph(false)
        }
      },
      updateGlobalState: async (state) => {
        this.globalState = state
        await requestPlugin('graph.setGlobalState', { state })
        this.updateBranchDropdown()
      },
      runRemoteAction: async (action, payload) => {
        const repo = this.currentRepoRoot
        if (!repo) return
        let res: { error: string | null }
        if (action === 'add') {
          this.dialogs.showActionRunning(`Adding remote "${String(payload.name)}"...`)
          res = await requestPlugin('git.addRemote', {
            repo,
            name: String(payload.name),
            url: String(payload.url),
            pushUrl: (payload.pushUrl as string | null) ?? null,
            fetch: Boolean(payload.fetch)
          })
        } else if (action === 'edit') {
          this.dialogs.showActionRunning(`Updating remote "${String(payload.nameNew)}"...`)
          res = await requestPlugin('git.editRemote', {
            repo,
            nameOld: String(payload.nameOld),
            nameNew: String(payload.nameNew),
            urlOld: (payload.urlOld as string | null) ?? null,
            urlNew: (payload.urlNew as string | null) ?? null,
            pushUrlOld: (payload.pushUrlOld as string | null) ?? null,
            pushUrlNew: (payload.pushUrlNew as string | null) ?? null
          })
        } else if (action === 'delete') {
          this.dialogs.showActionRunning(`Deleting remote "${String(payload.name)}"...`)
          res = await requestPlugin('git.deleteRemote', { repo, name: String(payload.name) })
        } else if (action === 'fetch') {
          this.dialogs.showActionRunning(`Fetching remote "${String(payload.name)}"...`)
          res = await requestPlugin('git.fetch', {
            repo,
            name: String(payload.name),
            prune: Boolean(payload.prune),
            pruneTags: Boolean(payload.pruneTags)
          })
        } else {
          this.dialogs.showActionRunning(`Pruning remote "${String(payload.name)}"...`)
          res = await requestPlugin('git.pruneRemote', { repo, name: String(payload.name) })
        }
        this.dialogs.close()
        if (res.error) this.dialogs.showError(`Unable to ${action} remote`, res.error)
        await this.loadRepoAndCommits(false)
        if (this.settingsWidget.isOpen()) await this.settingsWidget.refresh()
      },
      runUserAction: async (action, payload) => {
        const repo = this.currentRepoRoot
        if (!repo) return
        this.dialogs.showActionRunning('Updating Git user details...')
        const res =
          action === 'edit'
            ? await requestPlugin('git.editUserDetails', {
                repo,
                name: String(payload.name),
                email: String(payload.email),
                location: payload.location as 'local' | 'global',
                deleteLocalName: Boolean(payload.deleteLocalName),
                deleteLocalEmail: Boolean(payload.deleteLocalEmail)
              })
            : await requestPlugin('git.deleteUserDetails', {
                repo,
                name: Boolean(payload.name),
                email: Boolean(payload.email),
                location: payload.location as 'local' | 'global'
              })
        this.dialogs.close()
        const firstErr = res.errors.find((e) => e !== null)
        if (firstErr) this.dialogs.showError('Unable to update User Details', firstErr)
        if (this.settingsWidget.isOpen()) await this.settingsWidget.refresh()
      },
      exportRepoConfig: async (repo) => {
        const res = await requestPlugin('graph.exportRepoConfig', { repo })
        if (res.error) {
          this.dialogs.showError('Export Failed', res.error)
          return
        }
        if (orca.files?.saveAs) {
          await orca.files.saveAs({
            suggestedName: res.suggestedName,
            mimeType: 'application/json',
            data: res.content
          })
        } else {
          await this.copyToClipboard(res.content, 'Repository Configuration JSON')
        }
      }
    })

    this.cdv = new CommitDetailsView(this.contextMenu, this.dialogs, {
      getCommits: () => this.commits,
      getRepoRoot: () => this.currentRepoRoot ?? '',
      getPluginConfig: () => this.config,
      getIssueLinking: () => this.getCurrentRepo()?.state.issueLinkingConfig ?? null,
      getFileViewType: () => this.getCurrentRepo()?.state.fileViewType ?? this.config.defaultFileViewType,
      setFileViewType: (type: FileViewType) => {
        const repo = this.getCurrentRepo()
        if (!repo) return
        repo.state.fileViewType = type
        void requestPlugin('graph.setRepoState', { repo: repo.root, state: repo.state })
        this.renderCdvOnly(false)
      },
      getLocation: () => this.config.commitDetailsLocation,
      getHeight: () => this.globalState.commitDetailsViewHeight,
      setHeight: (h: number, persist: boolean) => {
        this.globalState.commitDetailsViewHeight = h
        if (persist) void requestPlugin('graph.setGlobalState', { state: this.globalState })
      },
      getSplitRatio: () => this.globalState.commitDetailsViewSplitRatio,
      setSplitRatio: (r: number, persist: boolean) => {
        this.globalState.commitDetailsViewSplitRatio = r
        if (persist) void requestPlugin('graph.setGlobalState', { state: this.globalState })
      },
      hasExternalDiffTool: () => ({
        gui: Boolean(this.repoConfig?.guiDiffTool),
        cli: Boolean(this.repoConfig?.diffTool)
      }),
      onClose: () => this.closeCdv(true),
      onHeightResizeLive: () => this.renderGraphOnly(),
      onRerenderCdv: () => this.renderCdvAndGraph(),
      onJumpToCommit: (hash) => {
        const idx = this.commits.findIndex((c) => c.hash === hash)
        if (idx !== -1) {
          this.scrollToCommitIndex(idx, true)
        } else {
          this.showToast(`Commit ${abbrevCommit(hash)} is outside the currently loaded commits.`)
        }
      },
      onOpenExternalUrl: (url) => {
        void orca.shell?.openExternal(url)
      },
      onViewDiff: (file, fromHash, toHash) => {
        if (!this.currentRepoRoot) return
        let effFrom = fromHash
        let effTo = toHash
        // For untracked files saved inside a stash, diff empty-tree against untrackedFilesHash
        const st = this.cdv.getState()
        if (st && st.mode === 'single' && file.type === 'U') {
          const commit = this.commits[st.commitIndex]
          if (commit?.stash?.untrackedFilesHash) {
            effFrom = commit.stash.untrackedFilesHash
            effTo = commit.stash.untrackedFilesHash
          }
        }
        void requestPlugin('graph.openDiff', {
            repo: this.currentRepoRoot,
            fromHash: effFrom,
            toHash: effTo,
            oldFilePath: file.oldFilePath,
            newFilePath: file.newFilePath,
            status: file.type
          })
          .then((res) => {
            if (!res.ok && res.error) this.dialogs.showError('Unable to View Diff', res.error)
          })
      },
      onViewRevision: (filePath, hash) => {
        if (!this.currentRepoRoot) return
        void requestPlugin('graph.openRevision', { repo: this.currentRepoRoot, hash, filePath })
          .then((res) => {
            if (!res.ok && res.error) this.dialogs.showError('Unable to View Revision', res.error)
          })
      },
      onViewDiffWithWorking: (filePath, hash) => {
        if (!this.currentRepoRoot) return
        void requestPlugin('graph.openDiffWithWorking', { repo: this.currentRepoRoot, hash, filePath })
          .then((res) => {
            if (!res.ok && res.error) this.dialogs.showError('Unable to View Diff', res.error)
          })
      },
      onOpenFile: (filePath, hash) => {
        if (!this.currentRepoRoot) return
        void requestPlugin('graph.openFile', {
            repo: this.currentRepoRoot,
            filePath,
            ...(hash ? { hash } : {})
          })
          .then((res) => {
            if (!res.ok && res.error) this.dialogs.showError('Unable to Open File', res.error)
          })
      },
      onOpenExternalDirDiff: (fromHash, toHash, isGui) => {
        if (!this.currentRepoRoot) return
        void requestPlugin('graph.openExternalDirDiff', { repo: this.currentRepoRoot, fromHash, toHash, isGui })
          .then((res) => {
            if (res.error) this.dialogs.showError('External Diff Failed', res.error)
          })
      },
      onCopyText: (text, label) => void this.copyToClipboard(text, label),
      onStartCodeReview: async (id, files, lastViewedFile) => {
        if (!this.currentRepoRoot) return null
        const res = await requestPlugin('graph.startCodeReview', {
          repo: this.currentRepoRoot,
          id,
          files,
          lastViewedFile
        })
        return res.codeReview
      },
      onUpdateCodeReview: async (id, remainingFiles, lastViewedFile) => {
        if (!this.currentRepoRoot) return
        await requestPlugin('graph.updateCodeReview', {
          repo: this.currentRepoRoot,
          id,
          remainingFiles,
          lastViewedFile
        })
      },
      onEndCodeReview: async (id) => {
        if (!this.currentRepoRoot) return
        await requestPlugin('graph.endCodeReview', { repo: this.currentRepoRoot, id })
      }
    })

    this.bindGlobalEvents()
    void this.init()
  }

  private bindGlobalEvents(): void {
    // Scroll shadow + infinite scroll auto load more
    this.viewElem.addEventListener('scroll', () => {
      this.scrollShadowElem.classList.toggle('active', this.viewElem.scrollTop > 0)
      if (
        this.moreCommitsAvailable &&
        !this.loadingCommits &&
        this.config?.loadMoreCommitsAutomatically &&
        this.viewElem.scrollTop + this.viewElem.clientHeight >= this.viewElem.scrollHeight - 120
      ) {
        this.loadMoreCommits()
      }
    })

    // Keyboard shortcuts (1:1 with VS Code Git Graph)
    document.addEventListener('keydown', (e) => {
      if (this.dialogs.handleKeyDown(e)) return

      const mod = e.metaKey || e.ctrlKey
      const key = e.key.toLowerCase()

      if (e.key === 'Escape') {
        if (this.contextMenu.isOpen()) {
          this.contextMenu.close()
          return
        }
        if (this.findWidget.isOpen()) {
          this.findWidget.close()
          return
        }
        if (this.settingsWidget.isOpen()) {
          this.settingsWidget.close()
          return
        }
        if (this.cdv.isOpen()) {
          this.closeCdv(true)
          return
        }
      }

      // Skip shortcuts while typing in an input (except Cmd+F / Esc)
      const activeTag = (document.activeElement as HTMLElement | null)?.tagName
      const inInput = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT'

      if (mod && key === 'f') {
        e.preventDefault()
        this.findWidget.open()
        return
      }
      if (inInput) return

      if (mod && key === 'r') {
        e.preventDefault()
        void this.refreshAll(true)
        return
      }
      if (mod && key === 'h') {
        e.preventDefault()
        this.scrollToHead()
        return
      }
      if (mod && key === 's') {
        e.preventDefault()
        this.scrollToStash(e.shiftKey ? -1 : 1)
        return
      }

      if (this.cdv.isOpen() && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault()
        this.navigateCommitDetails(e.key === 'ArrowDown' ? 1 : -1, mod, e.shiftKey)
      }
    })

    // Worker events
    orca.plugin.on('repo.changed', ({ root }) => {
      if (root === this.currentRepoRoot) {
        void this.loadRepoAndCommits(false)
      }
    })

    orca.plugin.on('repos.updated', ({ activeRepo, workspaceSwitched }) => {
      void this.reloadReposList({
        preferRoot: activeRepo ?? undefined,
        forceSwitch: workspaceSwitched
      })
    })

    orca.on('workspace.changed', ({ context }) => {
      const nextKey = context ? (context.workspaceId ?? `${context.displayName}:${context.branch}`) : null
      if (!this.workspaceEventInitialized) {
        this.workspaceEventInitialized = true
        this.lastFocusedWorkspaceKey = nextKey
        return
      }
      if (!nextKey || nextKey === this.lastFocusedWorkspaceKey) return
      this.lastFocusedWorkspaceKey = nextKey
      void this.reloadReposList({
        preferWorkspaceId: context?.workspaceId,
        forceSwitch: true
      })
    })

    orca.plugin.on('config.changed', ({ config }) => {
      this.config = config
      this.applyConfigStyles()
      void this.loadRepoAndCommits(false)
    })

    orca.plugin.on('action.fetch', ({ repo }) => {
      if (!repo || repo === this.currentRepoRoot) {
        void this.loadRepoAndCommits(false)
      }
    })

    orca.plugin.on('codeReviews.cleared', () => {
      const st = this.cdv.getState()
      if (st && st.codeReview) {
        st.codeReview = null
        this.renderCdvOnly(false)
      }
    })

    orca.on('theme', () => {
      this.renderGraphOnly()
    })
  }

  private async init(): Promise<void> {
    let preferRoot: string | undefined
    let preferWorkspaceId: string | undefined

    if (this.mode === 'editor' && orca.document) {
      try {
        const doc = await orca.document.get()
        if (doc.content.kind === 'text' && doc.content.text.trim()) {
          const parsed = JSON.parse(doc.content.text) as Partial<GraphTabAnchor>
          if (typeof parsed.root === 'string' && parsed.root) preferRoot = parsed.root
          if (typeof parsed.workspaceId === 'string' && parsed.workspaceId) preferWorkspaceId = parsed.workspaceId
        }
        orca.document.onDidChange((nextDoc) => {
          if (nextDoc.content.kind === 'text' && nextDoc.content.text.trim()) {
            try {
              const parsed = JSON.parse(nextDoc.content.text) as Partial<GraphTabAnchor>
              if (parsed.root && parsed.root !== this.currentRepoRoot) {
                this.currentRepoRoot = parsed.root
                this.closeCdv(false)
                void this.loadRepoAndCommits(true)
              }
            } catch {
              // ignore non-JSON changes
            }
          }
        })
      } catch {
        // Fallback to active workspace
      }
    }

    this.setLoadingState('Loading Git Graph...')
    try {
      const initPayload: { preferRoot?: string; preferWorkspaceId?: string } = {}
      if (preferRoot) initPayload.preferRoot = preferRoot
      if (preferWorkspaceId) initPayload.preferWorkspaceId = preferWorkspaceId
      const res = await requestPlugin('graph.init', initPayload)
      this.config = res.config
      this.globalState = res.globalState
      this.repos = res.repos
      this.currentRepoRoot = res.activeRepo
      this.maxCommits = this.config.initialLoadCommits
      this.applyConfigStyles()

      if (res.error) {
        this.renderEmptyState('Unable to load Git Graph', res.error, true)
        return
      }
      if (this.repos.length === 0 || !this.currentRepoRoot) {
        this.renderEmptyState(
          'No Git Repositories Found',
          'Open a Git workspace in Orca, or click below to rescan workspaces.',
          true
        )
        return
      }

      this.updateRepoDropdown()
      await this.loadRepoAndCommits(true)

      if (this.pendingSwitch) {
        const next = this.pendingSwitch
        this.pendingSwitch = null
        await this.reloadReposList({ ...next, forceSwitch: true })
      }
    } catch (err) {
      this.setRefreshing(false)
      this.renderEmptyState(
        'Unable to load Git Graph',
        err instanceof Error ? err.message : String(err),
        true
      )
    }
  }

  private async reloadReposList(options?: {
    preferRoot?: string
    preferWorkspaceId?: string
    forceSwitch?: boolean
    forceReload?: boolean
  }): Promise<void> {
    if (!this.config) {
      if (options?.forceSwitch) {
        this.pendingSwitch = {
          preferRoot: options.preferRoot,
          preferWorkspaceId: options.preferWorkspaceId
        }
      }
      return
    }
    try {
      const payload: { preferRoot?: string; preferWorkspaceId?: string } = {}
      if (options?.preferRoot) payload.preferRoot = options.preferRoot
      if (options?.preferWorkspaceId) payload.preferWorkspaceId = options.preferWorkspaceId
      const res = await requestPlugin('graph.loadRepos', payload)
      this.repos = res.repos

      const currentStillExists =
        this.currentRepoRoot !== null && this.repos.some((r) => r.root === this.currentRepoRoot)
      const shouldAutoSwitch =
        Boolean(options?.forceSwitch) &&
        this.mode === 'panel' &&
        res.activeRepo !== null &&
        res.activeRepo !== this.currentRepoRoot

      let switched = false
      if (!currentStillExists || shouldAutoSwitch) {
        if (res.activeRepo !== this.currentRepoRoot) {
          this.currentRepoRoot = res.activeRepo
          this.closeCdv(false)
          this.selectedBranches = []
          if (this.config) this.maxCommits = this.config.initialLoadCommits
          switched = true
        }
      }

      this.updateRepoDropdown()
      if (!this.currentRepoRoot) {
        this.renderEmptyState('No Git Repositories Found', 'Open a Git workspace in Orca to view its graph.', true)
        return
      }
      if (switched || options?.forceReload) {
        await this.loadRepoAndCommits(switched)
      }
    } catch (err) {
      this.renderEmptyState('Unable to Load Repositories', err instanceof Error ? err.message : String(err), true)
    }
  }

  private getCurrentRepo(): RepoEntry | null {
    if (!this.currentRepoRoot) return null
    return this.repos.find((r) => r.root === this.currentRepoRoot) ?? null
  }

  private applyConfigStyles(): void {
    this.dialogs.setSpaceSubstitution(this.config.referenceInputSpaceSubstitution)
    let styleTag = document.getElementById('gitGraphDynamicColors')
    if (!styleTag) {
      styleTag = document.createElement('style')
      styleTag.id = 'gitGraphDynamicColors'
      document.head.appendChild(styleTag)
    }
    const vars = this.config.graphColours.map((c, i) => `--git-graph-color${i}:${c};`).join(' ')
    const rules = this.config.graphColours
      .map((_c, i) => `[data-color="${i}"]{--git-graph-color:var(--git-graph-color${i});}`)
      .join(' ')
    styleTag.textContent = `:root{${vars}} ${rules}`

    const align = this.config.referenceLabelAlignment
    document.body.classList.toggle(
      'tagLabelsRightAligned',
      align !== 'Normal'
    )
    document.body.classList.toggle(
      'branchLabelsAlignedToGraph',
      align === 'Branches (aligned to the graph) & Tags (on the right)'
    )

    this.graphRenderer.updateConfig(this.getGraphRenderConfig())
  }

  private getGraphRenderConfig(): GraphRenderConfig {
    return {
      colours: this.config.graphColours,
      style: this.config.graphStyle,
      uncommittedChanges: this.config.graphUncommittedChanges,
      grid: {
        x: GRAPH_COL_WIDTH,
        y: ROW_HEIGHT,
        offsetX: GRAPH_OFFSET_X,
        offsetY: GRAPH_OFFSET_Y,
        expandY: this.globalState?.commitDetailsViewHeight ?? 260
      }
    }
  }

  private updateRepoDropdown(): void {
    this.controlsElem.classList.toggle('singleRepo', this.repos.length <= 1)
    const options: DropdownOption[] = this.repos.map((r) => ({
      name: r.state.name ?? r.workspaceName,
      value: r.root,
      hint: r.root
    }))
    this.repoDropdown.setOptions(options, this.currentRepoRoot ? [this.currentRepoRoot] : [])
  }

  private updateBranchDropdown(): void {
    const options: DropdownOption[] = []
    for (const g of this.globalState.customBranchGlobPatterns) {
      options.push({ name: g.name, value: `--glob=${g.glob}`, hint: g.glob })
    }
    for (const b of this.branches) {
      const display = b.startsWith('remotes/') ? b.slice(8) : b
      options.push({ name: display, value: b })
    }
    // Keep only still-valid selected branches
    const validVals = new Set(options.map((o) => o.value))
    this.selectedBranches = this.selectedBranches.filter((v) => validVals.has(v))
    this.branchDropdown.setOptions(options, this.selectedBranches)
  }

  private async loadRepoAndCommits(isInitialLoad: boolean): Promise<void> {
    const repo = this.getCurrentRepo()
    if (!repo) return
    const seq = ++this.loadSeq
    this.setRefreshing(true)

    const showRemote = repo.state.showRemoteBranches ?? this.config.showRemoteBranches
    const showStashes = repo.state.showStashes ?? this.config.showStashes
    this.showRemoteCheckbox.checked = showRemote

    let info
    try {
      info = await requestPlugin('graph.loadRepoInfo', {
        repo: repo.root,
        showRemoteBranches: showRemote,
        showStashes,
        hideRemotes: repo.state.hideRemotes
      })
    } catch (err) {
      if (seq === this.loadSeq) {
        this.setRefreshing(false)
        this.renderEmptyState('Unable to Load Repository', err instanceof Error ? err.message : String(err), true)
      }
      return
    }
    if (seq !== this.loadSeq) return

    if (!info.isRepo) {
      this.setRefreshing(false)
      this.renderEmptyState('Repository Unavailable', `${repo.root} is no longer a valid Git repository.`, true)
      return
    }
    if (info.error) {
      this.setRefreshing(false)
      this.renderEmptyState('Unable to Load Repository', info.error, true)
      return
    }

    this.branches = info.branches
    this.currentBranchHead = info.head
    this.remotes = info.remotes
    this.stashes = info.stashes
    this.controlsElem.classList.toggle('fetchSupported', this.remotes.length > 0)
    this.fetchBtn.title = this.config.fetchAndPrune
      ? 'Fetch from Remote(s) & Prune'
      : 'Fetch from Remote(s)'

    if (isInitialLoad && repo.state.initialBranches && repo.state.initialBranches.length > 0) {
      this.selectedBranches = [...repo.state.initialBranches]
    }
    this.updateBranchDropdown()

    // Also refresh repo git config in background (for external difftool & push remote defaults)
    void requestPlugin('graph.loadConfig', { repo: repo.root, remotes: this.remotes })
      .then((r) => {
        if (r.config) this.repoConfig = r.config
      })
      .catch(() => {})

    await this.loadCommitsOnly(isInitialLoad, seq)
  }

  private async loadCommitsOnly(isInitialLoad: boolean, inheritedSeq?: number): Promise<void> {
    const repo = this.getCurrentRepo()
    if (!repo) return
    const seq = inheritedSeq ?? ++this.loadSeq
    this.loadingCommits = true
    this.setRefreshing(true)

    const showRemote = repo.state.showRemoteBranches ?? this.config.showRemoteBranches
    const showTags = repo.state.showTags ?? this.config.showTags
    const commitOrdering: CommitOrdering = repo.state.commitOrdering ?? this.config.commitOrdering
    const firstParent = repo.state.onlyFollowFirstParent ?? false
    const reflogs = repo.state.includeCommitsMentionedByReflogs ?? false

    let res
    try {
      res = await requestPlugin('graph.loadCommits', {
        repo: repo.root,
        branches: this.selectedBranches.length > 0 ? this.selectedBranches : null,
        maxCommits: this.maxCommits,
        showTags,
        showRemoteBranches: showRemote,
        includeCommitsMentionedByReflogs: reflogs,
        onlyFollowFirstParent: firstParent,
        commitOrdering,
        remotes: this.remotes,
        hideRemotes: repo.state.hideRemotes,
        stashes: this.stashes
      })
    } catch (err) {
      if (seq === this.loadSeq) {
        this.loadingCommits = false
        this.setRefreshing(false)
        this.renderEmptyState('Unable to Load Commits', err instanceof Error ? err.message : String(err), true)
      }
      return
    }
    if (seq !== this.loadSeq) return

    this.loadingCommits = false
    this.setRefreshing(false)

    if (res.error) {
      this.renderEmptyState('Unable to Load Commits', res.error, true)
      return
    }

    this.commits = res.commits
    this.commitHead = res.head
    this.moreCommitsAvailable = res.moreCommitsAvailable

    this.graphLayout = computeGraphLayout(
      this.commits,
      this.commitHead,
      firstParent,
      this.config.graphUncommittedChanges
    )
    this.graphRenderer.updateConfig(this.getGraphRenderConfig())
    this.graphRenderer.setData(this.commits, this.graphLayout)

    // Reconcile open Commit Details View after refresh
    const st = this.cdv.getState()
    if (st) {
      const nextIdx = this.commits.findIndex((c) => c.hash === st.commitHash)
      if (nextIdx === -1) {
        this.cdv.setState(null)
        this.cdv.clearDom()
        this.viewElem.style.bottom = '0px'
      } else {
        st.commitIndex = nextIdx
        if (st.mode === 'compare' && st.compareWithHash) {
          const cmpIdx = this.commits.findIndex((c) => c.hash === st.compareWithHash)
          if (cmpIdx === -1) {
            this.cdv.setState(null)
            this.cdv.clearDom()
          } else {
            st.compareWithIndex = cmpIdx
            void this.refreshOpenCdv()
          }
        } else {
          void this.refreshOpenCdv()
        }
      }
    }

    this.renderTableAndGraph(isInitialLoad)
    if (this.findWidget.isOpen()) {
      this.findWidget.refresh(false)
    }
  }

  private loadMoreCommits(): void {
    if (this.loadingCommits || !this.moreCommitsAvailable) return
    this.maxCommits += this.config.loadMoreCommits
    void this.loadCommitsOnly(false)
  }

  private async refreshAll(showSpinner = false): Promise<void> {
    if (this.refreshing) return
    if (showSpinner) this.setRefreshing(true)
    await this.loadRepoAndCommits(false)
  }

  private setRefreshing(active: boolean): void {
    this.refreshing = active
    this.refreshBtn.classList.toggle('refreshing', active)
    this.refreshBtn.innerHTML = active ? ICONS.loading : ICONS.refresh
    this.refreshBtn.title = active ? 'Refreshing...' : 'Refresh'
  }

  private setLoadingState(msg: string): void {
    this.graphRenderer.clear()
    this.commitTableElem.innerHTML = `<div id="loadingHeader">${ICONS.loading}<span>${escapeHtml(msg)}</span></div>`
    this.footerElem.innerHTML = ''
  }

  private renderEmptyState(title: string, message: string, showRescan: boolean): void {
    this.graphRenderer.clear()
    this.commitTableElem.innerHTML =
      `<div class="emptyState">` +
      `<h2>${escapeHtml(title)}</h2>` +
      `<p>${escapeHtml(message)}</p>` +
      (showRescan ? `<div id="rescanForReposBtn" class="roundedBtn">Re-scan workspaces for repositories</div>` : '') +
      `</div>`
    this.footerElem.innerHTML = ''
    document.getElementById('rescanForReposBtn')?.addEventListener('click', () =>
      void this.reloadReposList({ forceReload: true })
    )
  }

  private getVisibleColumns(): Array<'Graph' | 'Description' | 'Date' | 'Author' | 'Commit'> {
    const cols: Array<'Graph' | 'Description' | 'Date' | 'Author' | 'Commit'> = ['Graph', 'Description']
    if (this.globalState.columnVisibility.Date) cols.push('Date')
    if (this.globalState.columnVisibility.Author) cols.push('Author')
    if (this.globalState.columnVisibility.Commit) cols.push('Commit')
    return cols
  }

  private renderTableAndGraph(autoScrollCdv: boolean): void {
    if (this.commits.length === 0) {
      this.commitGraphElem.style.display = 'none'
      this.commitTableElem.innerHTML =
        `<div class="emptyState"><h3>No commits found</h3><p>This repository has no commits matching the current branch filter.</p></div>`
      this.footerElem.innerHTML = ''
      return
    }

    this.commitGraphElem.style.display = 'block'
    const cols = this.getVisibleColumns()
    const repo = this.getCurrentRepo()
    const colWidths = repo?.state.columnWidths ?? null
    const fixedLayout = colWidths !== null && colWidths.length === cols.length
    this.commitTableElem.className = fixedLayout ? 'fixedLayout' : 'autoLayout'

    const graphWidth = Math.max(48, this.graphRenderer.getContentWidth() + 8)
    const highlightRegex = this.findWidget.getHighlightRegex()
    const currentFindIdx = this.findWidget.getCurrentMatchIndex()
    const cdvState = this.cdv.getState()
    const align = this.config.referenceLabelAlignment
    const alignBranchesToGraph = align === 'Branches (aligned to the graph) & Tags (on the right)'
    const tagsOnRight = align !== 'Normal'
    const issueLinking = repo?.state.issueLinkingConfig ?? null

    const headerCells = cols
      .map((col, idx) => {
        const cls =
          col === 'Date' ? 'dateCol' : col === 'Author' ? 'authorCol' : col === 'Commit' ? 'commitCol' : ''
        const widthStyle = fixedLayout
          ? ` style="width:${colWidths[idx]}px"`
          : col === 'Graph'
            ? ` style="width:${graphWidth}px;min-width:${graphWidth}px"`
            : ''
        const leftHandle = idx > 0 ? `<span class="resizeCol left" data-col="${idx - 1}"></span>` : ''
        const rightHandle = idx < cols.length - 1 ? `<span class="resizeCol right" data-col="${idx}"></span>` : ''
        return `<th class="tableColHeader ${cls}"${widthStyle}>${leftHandle}${col}${rightHandle}</th>`
      })
      .join('')

    const rowsHtml = this.commits
      .map((commit, idx) => {
        const vertex = this.graphLayout?.vertices[idx]
        const colorIdx = (vertex?.colorIndex ?? 0) % this.config.graphColours.length
        const isHead = commit.hash === this.commitHead
        const isUncommitted = commit.hash === UNCOMMITTED_HASH
        const isMerge = commit.parents.length > 1 && commit.stash === null
        const isNotHeadAncestor =
          this.config.muteCommitsNotAncestorsOfHead &&
          this.commitHead !== null &&
          this.graphLayout !== null &&
          this.graphLayout.headAncestors.size > 0 &&
          !isUncommitted &&
          !this.graphLayout.headAncestors.has(idx)
        const isMuted = (this.config.muteMergeCommits && isMerge) || isNotHeadAncestor
        const isCdvOpen =
          cdvState !== null &&
          (cdvState.commitHash === commit.hash || cdvState.compareWithHash === commit.hash)
        const isFindCur = currentFindIdx === idx

        const rowClasses = [
          'commit',
          isHead ? 'current' : '',
          isUncommitted ? 'uncommitted' : '',
          isMuted ? 'mute' : '',
          isCdvOpen ? 'commitDetailsOpen' : '',
          isFindCur ? 'findCurrentCommit' : ''
        ]
          .filter(Boolean)
          .join(' ')

        const combined = combineRefs(
          commit.heads,
          commit.remotes,
          this.config.combineLocalAndRemoteBranchLabels
        )

        const branchPillsHtml =
          combined.heads
            .map((h) => {
              const isActive = h.name === this.currentBranchHead && isHead
              const remotesPart = h.remotes
                .map(
                  (rem) =>
                    `<span class="gitRefHeadRemote" data-remote="${escapeHtml(rem)}" data-branch="${escapeHtml(h.name)}" title="Remote branch ${escapeHtml(rem)}/${escapeHtml(h.name)}">${highlightMatchesInHtml(escapeHtml(rem), highlightRegex)}</span>`
                )
                .join('')
              return (
                `<span class="gitRef head${isActive ? ' active' : ''}" data-branch="${escapeHtml(h.name)}" title="Local branch ${escapeHtml(h.name)}">` +
                ICONS.branch +
                `<span class="gitRefName">${highlightMatchesInHtml(escapeHtml(h.name), highlightRegex)}</span>` +
                remotesPart +
                `</span>`
              )
            })
            .join('') +
          combined.remotes
            .map(
              (r) =>
                `<span class="gitRef remote" data-remote-branch="${escapeHtml(r.name)}" data-remote="${escapeHtml(r.remote ?? '')}" title="Remote branch ${escapeHtml(r.name)}">` +
                ICONS.branch +
                `<span class="gitRefName">${highlightMatchesInHtml(escapeHtml(r.name), highlightRegex)}</span>` +
                `</span>`
            )
            .join('') +
          (commit.stash
            ? `<span class="gitRef stash" data-stash="${escapeHtml(commit.stash.selector)}" title="Stash ${escapeHtml(commit.stash.selector)}">${ICONS.stash}<span class="gitRefName">${highlightMatchesInHtml(escapeHtml(commit.stash.selector), highlightRegex)}</span></span>`
            : '')

        const tagPillsHtml = commit.tags
          .map(
            (t) =>
              `<span class="gitRef tag" data-tag="${escapeHtml(t.name)}" data-annotated="${t.annotated ? '1' : '0'}" title="${t.annotated ? 'Annotated' : 'Lightweight'} tag ${escapeHtml(t.name)}">` +
              ICONS.tag +
              `<span class="gitRefName">${highlightMatchesInHtml(escapeHtml(t.name), highlightRegex)}</span>` +
              `</span>`
          )
          .join('')

        const headDotHtml = isHead
          ? `<span class="commitHeadDot" title="Checked out commit (HEAD)"></span>`
          : ''

        const msgHtml = isUncommitted
          ? `<span class="text uncommittedText">${highlightMatchesInHtml(escapeHtml(commit.message), highlightRegex)}</span>`
          : `<span class="text">${formatRichText(commit.message, {
              markdown: this.config.markdown,
              linkUrls: false,
              issueLinking,
              highlightRegex
            })}</span>`

        const graphCellContent = alignBranchesToGraph
          ? `<div class="graphAlignedRefs" style="padding-left:${graphWidth}px">${branchPillsHtml}</div>`
          : ''

        const descContent =
          `<span class="description">` +
          headDotHtml +
          (alignBranchesToGraph ? '' : branchPillsHtml) +
          (tagsOnRight ? '' : tagPillsHtml) +
          msgHtml +
          (tagsOnRight ? tagPillsHtml : '') +
          `</span>`

        const dateFmt = isUncommitted ? { title: '', value: '' } : formatDate(commit.date, this.config.dateFormat)
        const shortHash = isUncommitted ? '*' : abbrevCommit(commit.hash)

        const cells = cols
          .map((col) => {
            if (col === 'Graph') return `<td class="graphCol">${graphCellContent}</td>`
            if (col === 'Description') return `<td class="descCol">${descContent}</td>`
            if (col === 'Date') {
              return `<td class="text dateCol" title="${escapeHtml(dateFmt.title)}">${highlightMatchesInHtml(escapeHtml(dateFmt.value), highlightRegex)}</td>`
            }
            if (col === 'Author') {
              const authorTitle = commit.email ? `${commit.author} <${commit.email}>` : commit.author
              return `<td class="text authorCol" title="${escapeHtml(authorTitle)}">${highlightMatchesInHtml(escapeHtml(commit.author), highlightRegex)}</td>`
            }
            return `<td class="text commitCol monospace" title="${escapeHtml(commit.hash)}">${highlightMatchesInHtml(escapeHtml(shortHash), highlightRegex)}</td>`
          })
          .join('')

        return `<tr class="${rowClasses}" data-id="${idx}" data-hash="${escapeHtml(commit.hash)}" data-color="${colorIdx}">${cells}</tr>`
      })
      .join('')

    this.commitTableElem.innerHTML =
      `<table>` +
      `<thead><tr id="tableHeader">${headerCells}</tr></thead>` +
      `<tbody id="commitTbody">${rowsHtml}</tbody>` +
      `</table>`

    // Footer: Load More Commits button
    if (this.moreCommitsAvailable) {
      this.footerElem.innerHTML = `<div id="loadMoreCommitsBtn" class="roundedBtn">Load More Commits</div>`
      document.getElementById('loadMoreCommitsBtn')?.addEventListener('click', () => this.loadMoreCommits())
    } else {
      this.footerElem.innerHTML = ''
    }

    this.wireTableEvents()
    this.renderCdvOnly(autoScrollCdv)
  }

  private renderCdvOnly(autoScroll: boolean): void {
    const tbody = document.getElementById('commitTbody')
    if (!tbody) return
    const cols = this.getVisibleColumns()
    this.cdv.render(tbody, this.viewElem, cols.length, autoScroll)
    this.renderGraphOnly()
  }

  private renderCdvAndGraph(): void {
    const tbody = document.getElementById('commitTbody')
    if (tbody) {
      this.cdv.render(tbody, this.viewElem, this.getVisibleColumns().length, false)
    }
    this.renderGraphOnly()
  }

  private renderGraphOnly(): void {
    const headerElem = document.getElementById('tableHeader')
    const headerHeight = headerElem ? headerElem.getBoundingClientRect().height : 31
    const inlineIdx = this.cdv.getInlineRowIndex()
    const expandH = inlineIdx !== -1 ? this.cdv.getRenderedHeight() : 0
    this.graphRenderer.render(inlineIdx, expandH, headerHeight)
  }

  private wireTableEvents(): void {
    const headerRow = document.getElementById('tableHeader')
    if (headerRow) {
      headerRow.addEventListener('contextmenu', (e) => this.showColumnHeaderMenu(e as MouseEvent))
      headerRow.querySelectorAll('.resizeCol').forEach((handle) => {
        handle.addEventListener('mousedown', (evt) => this.startColumnResize(evt as MouseEvent))
      })
    }

    const tbody = document.getElementById('commitTbody')
    if (!tbody) return

    tbody.addEventListener('click', (e) => {
      const target = e.target as HTMLElement
      // External issue link inside commit subject
      const link = target.closest('a.externalLink') as HTMLElement | null
      if (link) {
        e.preventDefault()
        e.stopPropagation()
        const url = link.dataset.url
        if (url) void orca.shell?.openExternal(url)
        return
      }
      const row = target.closest('tr.commit') as HTMLElement | null
      if (!row) return
      const idx = parseInt(row.dataset.id ?? '-1', 10)
      if (idx < 0 || idx >= this.commits.length) return
      const mod = (e as MouseEvent).metaKey || (e as MouseEvent).ctrlKey
      if (mod && this.cdv.isOpen()) {
        void this.openCommitComparison(idx)
      } else {
        const cur = this.cdv.getState()
        if (cur && cur.mode === 'single' && cur.commitIndex === idx) {
          this.closeCdv(true)
        } else {
          void this.openCommitDetails(idx, true)
        }
      }
    })

    tbody.addEventListener('contextmenu', (e) => {
      const target = e.target as HTMLElement
      const row = target.closest('tr.commit') as HTMLElement | null
      if (!row) return
      const idx = parseInt(row.dataset.id ?? '-1', 10)
      const commit = this.commits[idx]
      if (!commit) return

      // Check specific ref pills first
      const headRemote = target.closest('.gitRefHeadRemote') as HTMLElement | null
      if (headRemote) {
        const rem = headRemote.dataset.remote!
        const branch = headRemote.dataset.branch!
        this.showRemoteBranchMenu(`${rem}/${branch}`, rem, commit, e as MouseEvent, headRemote)
        return
      }
      const refElem = target.closest('.gitRef') as HTMLElement | null
      if (refElem) {
        if (refElem.classList.contains('head')) {
          this.showLocalBranchMenu(refElem.dataset.branch!, commit, e as MouseEvent, refElem)
          return
        }
        if (refElem.classList.contains('remote')) {
          this.showRemoteBranchMenu(
            refElem.dataset.remoteBranch!,
            refElem.dataset.remote || null,
            commit,
            e as MouseEvent,
            refElem
          )
          return
        }
        if (refElem.classList.contains('tag')) {
          this.showTagMenu(
            refElem.dataset.tag!,
            refElem.dataset.annotated === '1',
            commit,
            e as MouseEvent,
            refElem
          )
          return
        }
        if (refElem.classList.contains('stash') && commit.stash) {
          this.showStashMenu(commit, e as MouseEvent, refElem)
          return
        }
      }

      if (commit.hash === UNCOMMITTED_HASH) {
        this.showUncommittedMenu(e as MouseEvent, row)
      } else if (commit.stash) {
        this.showStashMenu(commit, e as MouseEvent, row)
      } else {
        this.showCommitMenu(commit, e as MouseEvent, row)
      }
    })
  }

  private startColumnResize(downEvt: MouseEvent): void {
    downEvt.preventDefault()
    downEvt.stopPropagation()
    const handle = downEvt.currentTarget as HTMLElement
    const colIdx = parseInt(handle.dataset.col ?? '-1', 10)
    const headers = Array.from(document.querySelectorAll('#tableHeader th')) as HTMLElement[]
    if (colIdx < 0 || colIdx >= headers.length - 1) return

    const widths = headers.map((h) => Math.max(40, Math.round(h.getBoundingClientRect().width)))
    const startX = downEvt.clientX
    const startLeft = widths[colIdx]
    const startRight = widths[colIdx + 1]

    const capture = document.createElement('div')
    capture.id = 'eventCaptureElem'
    capture.className = 'colResize'
    document.body.appendChild(capture)

    this.commitTableElem.className = 'fixedLayout'
    headers.forEach((h, i) => {
      h.style.width = `${widths[i]}px`
    })

    const onMove = (moveEvt: MouseEvent) => {
      const dx = moveEvt.clientX - startX
      const nextLeft = Math.max(44, startLeft + dx)
      const appliedDx = nextLeft - startLeft
      const nextRight = Math.max(44, startRight - appliedDx)
      widths[colIdx] = nextLeft
      widths[colIdx + 1] = nextRight
      headers[colIdx].style.width = `${nextLeft}px`
      headers[colIdx + 1].style.width = `${nextRight}px`
    }

    const onUp = () => {
      capture.remove()
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      const repo = this.getCurrentRepo()
      if (repo) {
        repo.state.columnWidths = [...widths]
        void requestPlugin('graph.setRepoState', { repo: repo.root, state: repo.state })
      }
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  private showColumnHeaderMenu(e: MouseEvent): void {
    const repo = this.getCurrentRepo()
    const currentOrder: CommitOrdering = repo?.state.commitOrdering ?? this.config.commitOrdering
    const toggleCol = (col: 'Date' | 'Author' | 'Commit') => {
      this.globalState.columnVisibility[col] = !this.globalState.columnVisibility[col]
      if (repo) repo.state.columnWidths = null
      void requestPlugin('graph.setGlobalState', { state: this.globalState })
      if (repo) void requestPlugin('graph.setRepoState', { repo: repo.root, state: repo.state })
      this.renderTableAndGraph(false)
    }
    const setOrder = (order: CommitOrdering) => {
      if (!repo) return
      repo.state.commitOrdering = order
      void requestPlugin('graph.setRepoState', { repo: repo.root, state: repo.state })
      void this.loadCommitsOnly(false)
    }

    this.contextMenu.show(
      [
        { title: 'Date', checked: this.globalState.columnVisibility.Date, onClick: () => toggleCol('Date') },
        { title: 'Author', checked: this.globalState.columnVisibility.Author, onClick: () => toggleCol('Author') },
        { title: 'Commit', checked: this.globalState.columnVisibility.Commit, onClick: () => toggleCol('Commit') },
        { type: 'divider' },
        {
          title: 'Commit Timestamp Order',
          checked: currentOrder === 'date',
          onClick: () => setOrder('date')
        },
        {
          title: 'Author Timestamp Order',
          checked: currentOrder === 'author-date',
          onClick: () => setOrder('author-date')
        },
        {
          title: 'Topological Order',
          checked: currentOrder === 'topo',
          onClick: () => setOrder('topo')
        },
        { type: 'divider' },
        {
          title: 'Reset Column Widths',
          visible: Boolean(repo?.state.columnWidths),
          onClick: () => {
            if (!repo) return
            repo.state.columnWidths = null
            void requestPlugin('graph.setRepoState', { repo: repo.root, state: repo.state })
            this.renderTableAndGraph(false)
          }
        }
      ],
      e
    )
  }

  // ---- Commit Details & Comparison View ----

  private async openCommitDetails(commitIndex: number, autoScroll: boolean): Promise<void> {
    const commit = this.commits[commitIndex]
    if (!commit || !this.currentRepoRoot) return

    const fromHash =
      commit.hash === UNCOMMITTED_HASH
        ? 'HEAD'
        : commit.stash
          ? commit.stash.baseHash
          : commit.parents.length > 0
            ? `${commit.hash}^`
            : commit.hash

    const state: CommitDetailsState = {
      mode: 'single',
      commitIndex,
      commitHash: commit.hash,
      compareWithIndex: null,
      compareWithHash: null,
      fromHash,
      toHash: commit.hash,
      loading: true,
      details: null,
      fileChanges: [],
      codeReview: null,
      error: null
    }

    this.cdv.setState(state)
    this.updateOpenCommitRowClasses()
    this.renderCdvOnly(autoScroll)

    const res = await requestPlugin('graph.commitDetails', {
      repo: this.currentRepoRoot,
      commitHash: commit.hash,
      hasParents: commit.parents.length > 0,
      stash: commit.stash
    })

    if (this.cdv.getState() !== state) return
    state.loading = false
    state.details = res.commitDetails
    state.fileChanges = res.commitDetails?.fileChanges ?? []
    state.codeReview = res.codeReview
    state.error = res.error
    this.renderCdvOnly(autoScroll)
  }

  private async openCommitComparison(secondIndex: number): Promise<void> {
    const existing = this.cdv.getState()
    const secondCommit = this.commits[secondIndex]
    if (!existing || !secondCommit || !this.currentRepoRoot) return
    if (existing.commitHash === secondCommit.hash) return

    // Chronologically older index is numerically larger in commit table
    const idxA = existing.commitIndex
    const idxB = secondIndex
    const olderIdx = Math.max(idxA, idxB)
    const newerIdx = Math.min(idxA, idxB)
    const fromHash = this.commits[olderIdx].hash
    const toHash = this.commits[newerIdx].hash

    const state: CommitDetailsState = {
      mode: 'compare',
      commitIndex: existing.commitIndex,
      commitHash: existing.commitHash,
      compareWithIndex: secondIndex,
      compareWithHash: secondCommit.hash,
      fromHash,
      toHash,
      loading: true,
      details: null,
      fileChanges: [],
      codeReview: null,
      error: null
    }

    this.cdv.setState(state)
    this.updateOpenCommitRowClasses()
    this.renderCdvOnly(true)

    const res = await requestPlugin('graph.compareCommits', {
      repo: this.currentRepoRoot,
      fromHash,
      toHash
    })

    if (this.cdv.getState() !== state) return
    state.loading = false
    state.fileChanges = res.fileChanges
    state.codeReview = res.codeReview
    state.error = res.error
    this.renderCdvOnly(false)
  }

  private async refreshOpenCdv(): Promise<void> {
    const st = this.cdv.getState()
    if (!st || !this.currentRepoRoot) return
    if (st.mode === 'compare' && st.compareWithHash) {
      const res = await requestPlugin('graph.compareCommits', {
        repo: this.currentRepoRoot,
        fromHash: st.fromHash,
        toHash: st.toHash
      })
      if (this.cdv.getState() !== st) return
      st.fileChanges = res.fileChanges
      st.codeReview = res.codeReview
      st.error = res.error
      this.renderCdvOnly(false)
    } else {
      const commit = this.commits[st.commitIndex]
      if (!commit) return
      const res = await requestPlugin('graph.commitDetails', {
        repo: this.currentRepoRoot,
        commitHash: commit.hash,
        hasParents: commit.parents.length > 0,
        stash: commit.stash
      })
      if (this.cdv.getState() !== st) return
      st.details = res.commitDetails
      st.fileChanges = res.commitDetails?.fileChanges ?? []
      st.codeReview = res.codeReview
      st.error = res.error
      this.renderCdvOnly(false)
    }
  }

  private closeCdv(rerenderGraph: boolean): void {
    if (!this.cdv.isOpen()) return
    this.cdv.setState(null)
    this.cdv.clearDom()
    this.viewElem.style.bottom = '0px'
    this.updateOpenCommitRowClasses()
    if (rerenderGraph) this.renderGraphOnly()
  }

  private updateOpenCommitRowClasses(): void {
    const st = this.cdv.getState()
    document.querySelectorAll('#commitTbody tr.commit.commitDetailsOpen').forEach((el) => {
      el.classList.remove('commitDetailsOpen')
    })
    if (!st) return
    document
      .querySelector(`#commitTbody tr.commit[data-id="${st.commitIndex}"]`)
      ?.classList.add('commitDetailsOpen')
    if (st.compareWithIndex !== null) {
      document
        .querySelector(`#commitTbody tr.commit[data-id="${st.compareWithIndex}"]`)
        ?.classList.add('commitDetailsOpen')
    }
  }

  // ---- Navigation & Graph Vertex Tooltip ----

  private navigateCommitDetails(direction: 1 | -1, followBranch: boolean, altBranch: boolean): void {
    const st = this.cdv.getState()
    if (!st || !this.graphLayout) return
    let nextIdx: number | null = null
    if (!followBranch) {
      const candidate = st.commitIndex + direction
      if (candidate >= 0 && candidate < this.commits.length) nextIdx = candidate
    } else {
      const v = this.graphLayout.vertices[st.commitIndex]
      if (v) {
        const list = direction > 0 ? v.parents : v.children
        if (list.length > 0) {
          nextIdx = altBranch && list.length > 1 ? list[1] : list[0]
        }
      }
    }
    if (nextIdx !== null) {
      void this.openCommitDetails(nextIdx, true)
    }
  }

  private scrollToCommitIndex(idx: number, flash: boolean): void {
    const row = document.querySelector(`#commitTbody tr.commit[data-id="${idx}"]`) as HTMLElement | null
    if (!row) return
    const targetTop = Math.max(0, row.offsetTop - this.viewElem.clientHeight / 3)
    this.viewElem.scrollTop = targetTop
    if (flash) {
      row.classList.remove('flash')
      void row.offsetWidth
      row.classList.add('flash')
      setTimeout(() => row.classList.remove('flash'), 800)
    }
  }

  private scrollToHead(): void {
    if (!this.commitHead) return
    const idx = this.commits.findIndex((c) => c.hash === this.commitHead)
    if (idx !== -1) this.scrollToCommitIndex(idx, true)
    else this.showToast('HEAD commit is not in the currently loaded commits.')
  }

  private scrollToStash(direction: 1 | -1): void {
    const stashIndices = this.commits
      .map((c, i) => (c.stash !== null ? i : -1))
      .filter((i) => i !== -1)
    if (stashIndices.length === 0) {
      this.showToast('No stashes in the currently loaded commits.')
      return
    }
    let nextPos = stashIndices.indexOf(this.lastStashIndex)
    if (nextPos === -1) {
      nextPos = direction > 0 ? 0 : stashIndices.length - 1
    } else {
      nextPos = (nextPos + direction + stashIndices.length) % stashIndices.length
    }
    this.lastStashIndex = stashIndices[nextPos]
    this.scrollToCommitIndex(this.lastStashIndex, true)
  }

  private scheduleTooltip(commitIndex: number, cx: number, cy: number, color: string): void {
    this.hideTooltip()
    this.tooltipTimer = setTimeout(() => {
      this.showVertexTooltip(commitIndex, cx, cy, color)
    }, 350)
  }

  private showVertexTooltip(commitIndex: number, cx: number, cy: number, color: string): void {
    const commit = this.commits[commitIndex]
    if (!commit || !this.graphLayout) return
    const reach = computeCommitReachableRefs(commitIndex, this.commits, this.graphLayout)
    const combined = combineRefs(reach.heads, reach.remotes, this.config.combineLocalAndRemoteBranchLabels)

    const limitList = (items: string[]): string => {
      if (items.length > 10) {
        return [...items.slice(0, 5), '<span class="muted"> ... </span>', ...items.slice(-5)].join('')
      }
      return items.join('')
    }

    let sections = `<div class="graphTooltipTitle">Commit ${escapeHtml(abbrevCommit(commit.hash))}</div>`
    if (this.commitHead !== null && this.commits.some((c) => c.hash === this.commitHead)) {
      sections += `<div class="graphTooltipSection">This commit is ${reach.inHead ? '' : '<b><i>not</i></b> '}included in <span class="graphTooltipRef">HEAD</span></div>`
    }

    const branchBadges = [
      ...combined.heads.map((h) => {
        const remHtml = h.remotes
          .map((r) => `<span class="graphTooltipCombinedRef">${escapeHtml(r)}</span>`)
          .join('')
        return `<span class="graphTooltipRef">${escapeHtml(h.name)}${remHtml}</span>`
      }),
      ...combined.remotes.map((r) => `<span class="graphTooltipRef">${escapeHtml(r.name)}</span>`)
    ]
    if (branchBadges.length > 0) {
      sections += `<div class="graphTooltipSection"><b>Branches:</b> ${limitList(branchBadges)}</div>`
    }
    if (reach.tags.length > 0) {
      const tagBadges = reach.tags.map((t) => `<span class="graphTooltipRef">${escapeHtml(t.name)}</span>`)
      sections += `<div class="graphTooltipSection"><b>Tags:</b> ${limitList(tagBadges)}</div>`
    }
    if (reach.stashes.length > 0) {
      const stashBadges = reach.stashes.map((s) => `<span class="graphTooltipRef">${escapeHtml(s)}</span>`)
      sections += `<div class="graphTooltipSection"><b>Stashes:</b> ${limitList(stashBadges)}</div>`
    }

    const tip = document.createElement('div')
    tip.id = 'graphTooltip'
    tip.innerHTML =
      `<div id="graphTooltipPointer" style="background-color:${color}"></div>` +
      `<div id="graphTooltipShadow"></div>` +
      `<div id="graphTooltipContent" style="border-color:${color}">${sections}</div>`

    document.getElementById('content')?.appendChild(tip)
    tip.style.left = `${cx}px`
    tip.style.top = `${cy}px`

    const contentEl = tip.querySelector('#graphTooltipContent') as HTMLElement
    const shadowEl = tip.querySelector('#graphTooltipShadow') as HTMLElement
    const contentH = contentEl.offsetHeight
    contentEl.style.top = `${-Math.round(contentH / 2)}px`
    shadowEl.style.top = contentEl.style.top
    shadowEl.style.width = `${contentEl.offsetWidth}px`
    shadowEl.style.height = `${contentH}px`

    document
      .querySelector(`#commitTbody tr.commit[data-id="${commitIndex}"]`)
      ?.classList.add('graphVertexActive')

    this.tooltipElem = tip
  }

  private hideTooltip(): void {
    if (this.tooltipTimer) {
      clearTimeout(this.tooltipTimer)
      this.tooltipTimer = null
    }
    if (this.tooltipElem) {
      this.tooltipElem.remove()
      this.tooltipElem = null
    }
    document.querySelectorAll('#commitTbody tr.commit.graphVertexActive').forEach((el) => {
      el.classList.remove('graphVertexActive')
    })
  }

  // ---- Context Menus & Git Actions (1:1 with VS Code Git Graph) ----

  private async runGitAction(
    runningText: string,
    errorTitle: string,
    exec: () => Promise<{ error?: string | null; errors?: (string | null)[] }>
  ): Promise<boolean> {
    this.dialogs.showActionRunning(runningText)
    try {
      const res = await exec()
      this.dialogs.close()
      const err = res.error ?? res.errors?.find((e) => e !== null) ?? null
      if (err) {
        this.dialogs.showError(errorTitle, err)
        return false
      }
      await this.loadRepoAndCommits(false)
      return true
    } catch (e) {
      this.dialogs.close()
      this.dialogs.showError(errorTitle, e instanceof Error ? e.message : String(e))
      return false
    }
  }

  private showCommitMenu(commit: GitCommitNode, e: MouseEvent, row: HTMLElement): void {
    const repo = this.currentRepoRoot
    if (!repo) return
    const short = abbrevCommit(commit.hash)
    const isCurrent = commit.hash === this.commitHead

    this.contextMenu.show(
      [
        {
          title: 'Add Tag...',
          onClick: () => this.openAddTagDialog(commit, row)
        },
        {
          title: 'Create Branch...',
          onClick: () => this.openCreateBranchDialog(commit, row)
        },
        { type: 'divider' },
        {
          title: 'Checkout...',
          visible: !isCurrent,
          onClick: () => this.openCheckoutCommitDialog(commit, row)
        },
        {
          title: 'Cherry Pick...',
          onClick: () => this.openCherryPickDialog(commit, row)
        },
        {
          title: 'Revert...',
          onClick: () => this.openRevertDialog(commit, row)
        },
        {
          title: 'Drop...',
          onClick: () => {
            this.dialogs.showConfirmation(
              `Are you sure you want to drop commit <b>${short}</b>? This rewrites branch history.`,
              'Yes, drop commit',
              () =>
                void this.runGitAction(`Dropping commit ${short}...`, 'Unable to Drop Commit', () =>
                  requestPlugin('git.dropCommit', { repo, commitHash: commit.hash })
                ),
              row
            )
          }
        },
        { type: 'divider' },
        {
          title: 'Merge into current branch...',
          visible: !isCurrent,
          onClick: () => this.openMergeDialog(commit.hash, 'Commit', short, row)
        },
        {
          title: 'Rebase current branch on this Commit...',
          visible: !isCurrent,
          onClick: () => this.openRebaseDialog(commit.hash, 'Commit', short, row)
        },
        {
          title: 'Reset current branch to this Commit...',
          onClick: () => this.openResetDialog(commit.hash, short, row)
        },
        { type: 'divider' },
        {
          title: 'Copy Commit Hash to Clipboard',
          onClick: () => void this.copyToClipboard(commit.hash, 'Commit Hash')
        },
        {
          title: 'Copy Commit Subject to Clipboard',
          onClick: () => void this.copyToClipboard(commit.message, 'Commit Subject')
        }
      ],
      e,
      row
    )
  }

  private showLocalBranchMenu(branchName: string, commit: GitCommitNode, e: MouseEvent, elem: HTMLElement): void {
    const repo = this.currentRepoRoot
    if (!repo) return
    const isCheckedOut = branchName === this.currentBranchHead
    const isSelectedInDropdown = this.selectedBranches.includes(branchName)

    const items: ContextMenuItem[] = [
      {
        title: 'Checkout Branch',
        visible: !isCheckedOut,
        onClick: () =>
          void this.runGitAction(`Checking out branch "${branchName}"...`, 'Unable to Checkout Branch', () =>
            requestPlugin('git.checkoutBranch', {
              repo,
              branchName,
              remoteBranch: null,
              pullAfterwards: null
            })
          )
      },
      {
        title: 'Rename Branch...',
        onClick: () => {
          this.dialogs.showForm(
            `Enter a new name for branch <b>${escapeHtml(branchName)}</b>:`,
            [{ type: 'text', name: 'newName', label: 'New Name', default: branchName, required: true, isRef: true }],
            'Rename Branch',
            (vals) => {
              const nextName = String(vals.newName)
              if (nextName === branchName) return
              void this.runGitAction(`Renaming branch "${branchName}"...`, 'Unable to Rename Branch', () =>
                requestPlugin('git.renameBranch', { repo, oldName: branchName, newName: nextName })
              )
            },
            elem
          )
        }
      },
      {
        title: 'Delete Branch...',
        visible: !isCheckedOut,
        onClick: () => {
          const matchingRemotes = commit.remotes
            .filter((r) => r.remote && r.name === `${r.remote}/${branchName}`)
            .map((r) => r.remote!)
          const fields = [
            { type: 'checkbox' as const, name: 'forceDelete', label: 'Force Delete (-D)', default: false },
            ...(matchingRemotes.length > 0
              ? [
                  {
                    type: 'multi-checkbox' as const,
                    name: 'deleteOnRemotes',
                    label: 'Also delete on remote(s):',
                    options: matchingRemotes.map((r) => ({ name: r, value: r, checked: false }))
                  }
                ]
              : [])
          ]
          this.dialogs.showForm(
            `Are you sure you want to delete branch <b>${escapeHtml(branchName)}</b>?`,
            fields,
            'Delete Branch',
            (vals) =>
              void this.runGitAction(`Deleting branch "${branchName}"...`, 'Unable to Delete Branch', () =>
                requestPlugin('git.deleteBranch', {
                  repo,
                  branchName,
                  forceDelete: Boolean(vals.forceDelete),
                  deleteOnRemotes: (vals.deleteOnRemotes as string[] | undefined) ?? []
                })
              ),
            elem
          )
        }
      },
      { type: 'divider' },
      {
        title: 'Merge into current branch...',
        visible: !isCheckedOut,
        onClick: () => this.openMergeDialog(branchName, 'Branch', branchName, elem)
      },
      {
        title: 'Rebase current branch on Branch...',
        visible: !isCheckedOut,
        onClick: () => this.openRebaseDialog(branchName, 'Branch', branchName, elem)
      },
      { type: 'divider' },
      {
        title: 'Push Branch...',
        visible: this.remotes.length > 0,
        onClick: () => this.openPushBranchDialog(branchName, elem)
      },
      {
        title: 'Create Pull Request...',
        visible: this.remotes.length > 0,
        onClick: () => this.openCreatePullRequestFlow(branchName, null)
      },
      {
        title: 'Create Archive...',
        onClick: () => this.openCreateArchiveDialog(branchName, elem)
      },
      { type: 'divider' },
      {
        title: isSelectedInDropdown ? 'Unselect in Branches Dropdown' : 'Select in Branches Dropdown',
        onClick: () => this.toggleBranchFilter(branchName)
      },
      {
        title: 'Copy Branch Name to Clipboard',
        onClick: () => void this.copyToClipboard(branchName, 'Branch Name')
      }
    ]
    this.contextMenu.show(items, e, elem)
  }

  private showRemoteBranchMenu(
    remoteBranchFull: string,
    remoteName: string | null,
    _commit: GitCommitNode,
    e: MouseEvent,
    elem: HTMLElement
  ): void {
    const repo = this.currentRepoRoot
    if (!repo) return
    const bareBranch =
      remoteName && remoteBranchFull.startsWith(`${remoteName}/`)
        ? remoteBranchFull.slice(remoteName.length + 1)
        : remoteBranchFull
    const dropdownValue = `remotes/${remoteBranchFull}`
    const isSelectedInDropdown = this.selectedBranches.includes(dropdownValue)

    this.contextMenu.show(
      [
        {
          title: 'Checkout Branch...',
          onClick: () => {
            this.dialogs.showForm(
              `Checkout remote branch <b>${escapeHtml(remoteBranchFull)}</b> into a new local branch:`,
              [{ type: 'text', name: 'localName', label: 'Local Branch Name', default: bareBranch, required: true, isRef: true }],
              'Checkout Branch',
              (vals) =>
                void this.runGitAction(`Checking out "${remoteBranchFull}"...`, 'Unable to Checkout Branch', () =>
                  requestPlugin('git.checkoutBranch', {
                    repo,
                    branchName: String(vals.localName),
                    remoteBranch: remoteBranchFull,
                    pullAfterwards: null
                  })
                ),
              elem
            )
          }
        },
        {
          title: 'Delete Remote Branch...',
          visible: remoteName !== null,
          onClick: () => {
            this.dialogs.showConfirmation(
              `Are you sure you want to delete remote branch <b>${escapeHtml(remoteBranchFull)}</b> on remote <b>${escapeHtml(remoteName!)}</b>?`,
              'Delete Remote Branch',
              () =>
                void this.runGitAction(
                  `Deleting remote branch "${remoteBranchFull}"...`,
                  'Unable to Delete Remote Branch',
                  () =>
                    requestPlugin('git.deleteRemoteBranch', {
                      repo,
                      branchName: bareBranch,
                      remote: remoteName!
                    })
                ),
              elem
            )
          }
        },
        {
          title: 'Fetch into local branch...',
          visible: remoteName !== null,
          onClick: () => {
            this.dialogs.showForm(
              `Fetch <b>${escapeHtml(remoteBranchFull)}</b> into a local branch:`,
              [
                { type: 'text', name: 'localBranch', label: 'Local Branch', default: bareBranch, required: true, isRef: true },
                { type: 'checkbox', name: 'force', label: 'Force Fetch (-f)', default: false }
              ],
              'Fetch Branch',
              (vals) =>
                void this.runGitAction(`Fetching "${remoteBranchFull}"...`, 'Unable to Fetch Branch', () =>
                  requestPlugin('git.fetchIntoLocalBranch', {
                    repo,
                    remote: remoteName!,
                    remoteBranch: bareBranch,
                    localBranch: String(vals.localBranch),
                    force: Boolean(vals.force)
                  })
                ),
              elem
            )
          }
        },
        { type: 'divider' },
        {
          title: 'Merge into current branch...',
          onClick: () => this.openMergeDialog(remoteBranchFull, 'Remote-tracking Branch', remoteBranchFull, elem)
        },
        {
          title: 'Pull into current branch...',
          visible: remoteName !== null,
          onClick: () => {
            this.dialogs.showForm(
              `Pull <b>${escapeHtml(remoteBranchFull)}</b> into the current branch:`,
              [
                { type: 'checkbox', name: 'noFf', label: 'Create a new commit even if fast-forward is possible (--no-ff)', default: false },
                { type: 'checkbox', name: 'squash', label: 'Squash Commits (--squash)', default: false }
              ],
              'Pull Branch',
              (vals) =>
                void this.runGitAction(`Pulling "${remoteBranchFull}"...`, 'Unable to Pull Branch', () =>
                  requestPlugin('git.pullBranch', {
                    repo,
                    branchName: bareBranch,
                    remote: remoteName!,
                    createNewCommit: Boolean(vals.noFf),
                    squash: Boolean(vals.squash)
                  })
                ),
              elem
            )
          }
        },
        { type: 'divider' },
        {
          title: 'Create Pull Request',
          visible: remoteName !== null,
          onClick: () => this.openCreatePullRequestFlow(bareBranch, remoteName)
        },
        {
          title: 'Create Archive...',
          onClick: () => this.openCreateArchiveDialog(remoteBranchFull, elem)
        },
        { type: 'divider' },
        {
          title: isSelectedInDropdown ? 'Unselect in Branches Dropdown' : 'Select in Branches Dropdown',
          onClick: () => this.toggleBranchFilter(dropdownValue)
        },
        {
          title: 'Copy Branch Name to Clipboard',
          onClick: () => void this.copyToClipboard(remoteBranchFull, 'Remote Branch Name')
        }
      ],
      e,
      elem
    )
  }

  private showTagMenu(tagName: string, annotated: boolean, _commit: GitCommitNode, e: MouseEvent, elem: HTMLElement): void {
    const repo = this.currentRepoRoot
    if (!repo) return

    this.contextMenu.show(
      [
        {
          title: 'View Details',
          visible: annotated,
          onClick: async () => {
            this.dialogs.showActionRunning(`Loading details for tag "${tagName}"...`)
            const res = await requestPlugin('graph.tagDetails', { repo, tagName })
            this.dialogs.close()
            if (res.error || !res.details) {
              this.dialogs.showError('Unable to Load Tag Details', res.error ?? 'Unknown error')
              return
            }
            const d = res.details
            const dateStr = formatDate(d.date, 'Date & Time').value
            const msgHtml = formatRichText(d.message, {
              markdown: this.config.markdown,
              linkUrls: true,
              issueLinking: this.getCurrentRepo()?.state.issueLinkingConfig ?? null
            }).replace(/\n/g, '<br>')
            this.dialogs.showInfo(
              `Tag: ${tagName}`,
              `<div><b>Hash:</b> <span class="monospace">${escapeHtml(d.tagHash)}</span></div>` +
                `<div><b>Tagger:</b> ${escapeHtml(d.name)}${d.email ? ` &lt;${escapeHtml(d.email)}&gt;` : ''}</div>` +
                `<div><b>Date:</b> ${escapeHtml(dateStr)}</div>` +
                (d.message ? `<div class="tagDetailsMsg">${msgHtml}</div>` : '')
            )
          }
        },
        {
          title: 'Delete Tag...',
          onClick: () => {
            this.dialogs.showForm(
              `Are you sure you want to delete tag <b>${escapeHtml(tagName)}</b>?`,
              this.remotes.length > 0
                ? [
                    {
                      type: 'select',
                      name: 'deleteOnRemote',
                      label: 'Delete on Remote',
                      options: [{ name: 'Do not delete on any remote', value: '' }, ...this.remotes.map((r) => ({ name: r, value: r }))],
                      default: ''
                    }
                  ]
                : [],
              'Delete Tag',
              (vals) =>
                void this.runGitAction(`Deleting tag "${tagName}"...`, 'Unable to Delete Tag', () =>
                  requestPlugin('git.deleteTag', {
                    repo,
                    tagName,
                    deleteOnRemote: String(vals.deleteOnRemote ?? '') || null
                  })
                ),
              elem
            )
          }
        },
        {
          title: 'Push Tag...',
          visible: this.remotes.length > 0,
          onClick: () => {
            this.dialogs.showForm(
              `Push tag <b>${escapeHtml(tagName)}</b> to remote(s):`,
              [
                {
                  type: 'multi-checkbox',
                  name: 'remotes',
                  label: 'Remotes',
                  options: this.remotes.map((r, i) => ({ name: r, value: r, checked: i === 0 }))
                }
              ],
              'Push Tag',
              (vals) =>
                void this.runGitAction(`Pushing tag "${tagName}"...`, 'Unable to Push Tag', () =>
                  requestPlugin('git.pushTag', { repo, tagName, remotes: vals.remotes as string[] })
                ),
              elem
            )
          }
        },
        {
          title: 'Create Archive...',
          onClick: () => this.openCreateArchiveDialog(tagName, elem)
        },
        { type: 'divider' },
        {
          title: 'Copy Tag Name to Clipboard',
          onClick: () => void this.copyToClipboard(tagName, 'Tag Name')
        }
      ],
      e,
      elem
    )
  }

  private showStashMenu(commit: GitCommitNode, e: MouseEvent, elem: HTMLElement): void {
    const repo = this.currentRepoRoot
    if (!repo || !commit.stash) return
    const selector = commit.stash.selector

    this.contextMenu.show(
      [
        {
          title: 'Apply Stash...',
          onClick: () => {
            this.dialogs.showForm(
              `Apply stash <b>${escapeHtml(selector)}</b>?`,
              [{ type: 'checkbox', name: 'reinstateIndex', label: 'Reinstate Index (--index)', default: false }],
              'Apply Stash',
              (vals) =>
                void this.runGitAction(`Applying ${selector}...`, 'Unable to Apply Stash', () =>
                  requestPlugin('git.applyStash', { repo, selector, reinstateIndex: Boolean(vals.reinstateIndex) })
                ),
              elem
            )
          }
        },
        {
          title: 'Create Branch from Stash...',
          onClick: () => {
            this.dialogs.showForm(
              `Create a new branch from stash <b>${escapeHtml(selector)}</b>:`,
              [{ type: 'text', name: 'branchName', label: 'Branch Name', default: '', required: true, isRef: true }],
              'Create Branch',
              (vals) =>
                void this.runGitAction(`Creating branch from ${selector}...`, 'Unable to Create Branch from Stash', () =>
                  requestPlugin('git.branchFromStash', { repo, selector, branchName: String(vals.branchName) })
                ),
              elem
            )
          }
        },
        {
          title: 'Pop Stash...',
          onClick: () => {
            this.dialogs.showForm(
              `Pop stash <b>${escapeHtml(selector)}</b> (apply and remove from stash list)?`,
              [{ type: 'checkbox', name: 'reinstateIndex', label: 'Reinstate Index (--index)', default: false }],
              'Pop Stash',
              (vals) =>
                void this.runGitAction(`Popping ${selector}...`, 'Unable to Pop Stash', () =>
                  requestPlugin('git.popStash', { repo, selector, reinstateIndex: Boolean(vals.reinstateIndex) })
                ),
              elem
            )
          }
        },
        {
          title: 'Drop Stash...',
          onClick: () => {
            this.dialogs.showConfirmation(
              `Are you sure you want to drop stash <b>${escapeHtml(selector)}</b>?`,
              'Drop Stash',
              () =>
                void this.runGitAction(`Dropping ${selector}...`, 'Unable to Drop Stash', () =>
                  requestPlugin('git.dropStash', { repo, selector })
                ),
              elem
            )
          }
        },
        { type: 'divider' },
        {
          title: 'Copy Stash Name to Clipboard',
          onClick: () => void this.copyToClipboard(selector, 'Stash Name')
        },
        {
          title: 'Copy Stash Hash to Clipboard',
          onClick: () => void this.copyToClipboard(commit.hash, 'Stash Hash')
        }
      ],
      e,
      elem
    )
  }

  private showUncommittedMenu(e: MouseEvent, row: HTMLElement): void {
    const repo = this.currentRepoRoot
    if (!repo) return
    this.contextMenu.show(
      [
        {
          title: 'Stash uncommitted changes...',
          onClick: () => {
            this.dialogs.showForm(
              'Stash uncommitted changes:',
              [
                { type: 'text', name: 'message', label: 'Message', default: '', placeholder: '(Optional stash message)' },
                { type: 'checkbox', name: 'includeUntracked', label: 'Include Untracked Files (-u)', default: true }
              ],
              'Stash Changes',
              (vals) =>
                void this.runGitAction('Stashing uncommitted changes...', 'Unable to Stash Changes', () =>
                  requestPlugin('git.pushStash', {
                    repo,
                    message: String(vals.message),
                    includeUntracked: Boolean(vals.includeUntracked)
                  })
                ),
              row
            )
          }
        },
        {
          title: 'Reset uncommitted changes...',
          onClick: () => {
            this.dialogs.showForm(
              'Reset uncommitted changes to <b>HEAD</b>:',
              [
                {
                  type: 'radio',
                  name: 'mode',
                  options: [
                    { name: 'Mixed - Keep working tree, reset index', value: 'mixed' },
                    { name: 'Hard - Discard all uncommitted changes', value: 'hard' }
                  ],
                  default: 'mixed'
                }
              ],
              'Reset',
              (vals) =>
                void this.runGitAction('Resetting uncommitted changes...', 'Unable to Reset', () =>
                  requestPlugin('git.resetToCommit', { repo, commit: 'HEAD', resetMode: vals.mode as ResetMode })
                ),
              row
            )
          }
        },
        {
          title: 'Clean untracked files...',
          onClick: () => {
            this.dialogs.showForm(
              'Are you sure you want to permanently delete untracked files?',
              [{ type: 'checkbox', name: 'directories', label: 'Also remove untracked directories (-d)', default: true }],
              'Clean Untracked Files',
              (vals) =>
                void this.runGitAction('Cleaning untracked files...', 'Unable to Clean Untracked Files', () =>
                  requestPlugin('git.cleanUntrackedFiles', { repo, directories: Boolean(vals.directories) })
                ),
              row
            )
          }
        },
        { type: 'divider' },
        {
          title: 'Open Source Control View',
          onClick: () => void requestPlugin('graph.viewScm', {})
        }
      ],
      e,
      row
    )
  }

  // ---- Reusable Action Dialogs ----

  private openAddTagDialog(commit: GitCommitNode, source: HTMLElement): void {
    const repo = this.currentRepoRoot!
    const short = abbrevCommit(commit.hash)
    this.dialogs.showForm(
      `Add tag to commit <b>${short}</b>:`,
      [
        { type: 'text', name: 'tagName', label: 'Name', default: '', required: true, isRef: true },
        {
          type: 'select',
          name: 'type',
          label: 'Type',
          options: [
            { name: 'Annotated', value: 'annotated' },
            { name: 'Lightweight', value: 'lightweight' }
          ],
          default: 'annotated'
        },
        { type: 'text', name: 'message', label: 'Message', default: '', placeholder: 'Optional for lightweight tags' },
        { type: 'checkbox', name: 'force', label: 'Force (replace existing tag)', default: false },
        ...(this.remotes.length > 0
          ? [
              {
                type: 'select' as const,
                name: 'pushToRemote',
                label: 'Push to Remote',
                options: [{ name: 'Do not push', value: '' }, ...this.remotes.map((r) => ({ name: r, value: r }))],
                default: ''
              }
            ]
          : [])
      ],
      'Add Tag',
      (vals) =>
        void this.runGitAction(`Adding tag "${String(vals.tagName)}"...`, 'Unable to Add Tag', () =>
          requestPlugin('git.addTag', {
            repo,
            tagName: String(vals.tagName),
            commitHash: commit.hash,
            type: vals.type as TagType,
            message: String(vals.message),
            force: Boolean(vals.force),
            pushToRemote: String(vals.pushToRemote ?? '') || null
          })
        ),
      source
    )
  }

  private openCreateBranchDialog(commit: GitCommitNode, source: HTMLElement): void {
    const repo = this.currentRepoRoot!
    const short = abbrevCommit(commit.hash)
    this.dialogs.showForm(
      `Create a new branch at commit <b>${short}</b>:`,
      [
        { type: 'text', name: 'branchName', label: 'Name', default: '', required: true, isRef: true },
        { type: 'checkbox', name: 'checkout', label: 'Check out after creating', default: true },
        { type: 'checkbox', name: 'force', label: 'Force (overwrite existing branch)', default: false }
      ],
      'Create Branch',
      (vals) =>
        void this.runGitAction(`Creating branch "${String(vals.branchName)}"...`, 'Unable to Create Branch', () =>
          requestPlugin('git.createBranch', {
            repo,
            branchName: String(vals.branchName),
            commitHash: commit.hash,
            checkout: Boolean(vals.checkout),
            force: Boolean(vals.force)
          })
        ),
      source
    )
  }

  private openCheckoutCommitDialog(commit: GitCommitNode, source: HTMLElement): void {
    const repo = this.currentRepoRoot!
    const short = abbrevCommit(commit.hash)
    const run = () =>
      void this.runGitAction(`Checking out commit ${short}...`, 'Unable to Checkout Commit', () =>
        requestPlugin('git.checkoutCommit', { repo, commitHash: commit.hash })
      )
    if (this.globalState.alwaysAcceptCheckoutCommit) {
      run()
      return
    }
    this.dialogs.showForm(
      `Checkout commit <b>${short}</b>? This will put the repository in a <b>detached HEAD</b> state.`,
      [{ type: 'checkbox', name: 'always', label: "Don't ask again", default: false }],
      'Yes, checkout',
      (vals) => {
        if (vals.always) {
          this.globalState.alwaysAcceptCheckoutCommit = true
          void requestPlugin('graph.setGlobalState', { state: this.globalState })
        }
        run()
      },
      source
    )
  }

  private openCherryPickDialog(commit: GitCommitNode, source: HTMLElement): void {
    const repo = this.currentRepoRoot!
    const short = abbrevCommit(commit.hash)
    const fields = [
      ...(commit.parents.length > 1
        ? [
            {
              type: 'select' as const,
              name: 'parentIndex',
              label: 'Mainline Parent',
              options: commit.parents.map((p, i) => ({ name: `Parent ${i + 1}: ${abbrevCommit(p)}`, value: String(i + 1) })),
              default: '1'
            }
          ]
        : []),
      { type: 'checkbox' as const, name: 'recordOrigin', label: 'Record Origin (-x)', default: false },
      { type: 'checkbox' as const, name: 'noCommit', label: 'No Commit (--no-commit)', default: false }
    ]
    this.dialogs.showForm(
      `Cherry-pick commit <b>${short}</b> onto the current branch:`,
      fields,
      'Yes, cherry pick',
      (vals) =>
        void this.runGitAction(`Cherry-picking ${short}...`, 'Unable to Cherry Pick Commit', () =>
          requestPlugin('git.cherrypickCommit', {
            repo,
            commitHash: commit.hash,
            parentIndex: commit.parents.length > 1 ? parseInt(String(vals.parentIndex), 10) : 0,
            recordOrigin: Boolean(vals.recordOrigin),
            noCommit: Boolean(vals.noCommit)
          })
        ),
      source
    )
  }

  private openRevertDialog(commit: GitCommitNode, source: HTMLElement): void {
    const repo = this.currentRepoRoot!
    const short = abbrevCommit(commit.hash)
    const fields =
      commit.parents.length > 1
        ? [
            {
              type: 'select' as const,
              name: 'parentIndex',
              label: 'Mainline Parent',
              options: commit.parents.map((p, i) => ({ name: `Parent ${i + 1}: ${abbrevCommit(p)}`, value: String(i + 1) })),
              default: '1'
            }
          ]
        : []
    this.dialogs.showForm(
      `Revert commit <b>${short}</b> by creating a new inverse commit:`,
      fields,
      'Yes, revert',
      (vals) =>
        void this.runGitAction(`Reverting ${short}...`, 'Unable to Revert Commit', () =>
          requestPlugin('git.revertCommit', {
            repo,
            commitHash: commit.hash,
            parentIndex: commit.parents.length > 1 ? parseInt(String(vals.parentIndex), 10) : 0
          })
        ),
      source
    )
  }

  private openMergeDialog(
    obj: string,
    actionOn: 'Branch' | 'Remote-tracking Branch' | 'Commit',
    display: string,
    source: HTMLElement
  ): void {
    const repo = this.currentRepoRoot!
    this.dialogs.showForm(
      `Merge ${actionOn.toLowerCase()} <b>${escapeHtml(display)}</b> into the current branch:`,
      [
        { type: 'checkbox', name: 'noFf', label: 'Create a new commit even if fast-forward is possible (--no-ff)', default: true },
        { type: 'checkbox', name: 'squash', label: 'Squash Commits (--squash)', default: false },
        { type: 'checkbox', name: 'noCommit', label: 'No Commit (--no-commit)', default: false }
      ],
      'Yes, merge',
      (vals) =>
        void this.runGitAction(`Merging ${display}...`, 'Unable to Merge', () =>
          requestPlugin('git.merge', {
            repo,
            obj,
            actionOn,
            createNewCommit: Boolean(vals.noFf),
            squash: Boolean(vals.squash),
            noCommit: Boolean(vals.noCommit)
          })
        ),
      source
    )
  }

  private openRebaseDialog(obj: string, actionOn: 'Branch' | 'Commit', display: string, source: HTMLElement): void {
    const repo = this.currentRepoRoot!
    this.dialogs.showForm(
      `Rebase the current branch onto ${actionOn.toLowerCase()} <b>${escapeHtml(display)}</b>:`,
      [
        { type: 'checkbox', name: 'ignoreDate', label: 'Ignore Date (non-interactive rebase only)', default: true },
        { type: 'checkbox', name: 'interactive', label: 'Launch Interactive Rebase in new Terminal', default: false }
      ],
      'Yes, rebase',
      (vals) =>
        void this.runGitAction(
          vals.interactive ? `Launching interactive rebase on ${display}...` : `Rebasing onto ${display}...`,
          'Unable to Rebase',
          () =>
            requestPlugin('git.rebase', {
              repo,
              obj,
              actionOn,
              ignoreDate: Boolean(vals.ignoreDate),
              interactive: Boolean(vals.interactive)
            })
        ),
      source
    )
  }

  private openResetDialog(commitHash: string, display: string, source: HTMLElement): void {
    const repo = this.currentRepoRoot!
    this.dialogs.showForm(
      `Reset the current branch to commit <b>${escapeHtml(display)}</b>:`,
      [
        {
          type: 'radio',
          name: 'mode',
          options: [
            { name: 'Soft - Keep all changes, but reset head', value: 'soft' },
            { name: 'Mixed - Keep working tree, but reset index', value: 'mixed' },
            { name: 'Hard - Discard all changes', value: 'hard' }
          ],
          default: 'mixed'
        }
      ],
      'Yes, reset',
      (vals) =>
        void this.runGitAction(`Resetting to ${display}...`, 'Unable to Reset', () =>
          requestPlugin('git.resetToCommit', { repo, commit: commitHash, resetMode: vals.mode as ResetMode })
        ),
      source
    )
  }

  private openPushBranchDialog(branchName: string, source: HTMLElement): void {
    const repo = this.currentRepoRoot!
    const defaultRemote =
      this.repoConfig?.branches[branchName]?.pushRemote ??
      this.repoConfig?.branches[branchName]?.remote ??
      this.repoConfig?.pushDefault ??
      this.remotes[0]
    this.dialogs.showForm(
      `Push branch <b>${escapeHtml(branchName)}</b> to remote(s):`,
      [
        {
          type: 'multi-checkbox',
          name: 'remotes',
          label: 'Remote(s)',
          options: this.remotes.map((r) => ({ name: r, value: r, checked: r === defaultRemote }))
        },
        {
          type: 'select',
          name: 'mode',
          label: 'Push Mode',
          options: [
            { name: 'Normal', value: '' },
            { name: 'Force With Lease (--force-with-lease)', value: 'force-with-lease' },
            { name: 'Force (--force)', value: 'force' }
          ],
          default: ''
        },
        { type: 'checkbox', name: 'setUpstream', label: 'Set Upstream (--set-upstream)', default: !this.repoConfig?.branches[branchName]?.remote }
      ],
      'Push Branch',
      (vals) =>
        void this.runGitAction(`Pushing branch "${branchName}"...`, 'Unable to Push Branch', () =>
          requestPlugin('git.pushBranch', {
            repo,
            branchName,
            remotes: vals.remotes as string[],
            setUpstream: Boolean(vals.setUpstream),
            mode: vals.mode as PushMode
          })
        ),
      source
    )
  }

  private openCreatePullRequestFlow(branchName: string, remoteOverride: string | null): void {
    const repo = this.getCurrentRepo()
    if (!repo) return
    let prCfg = repo.state.pullRequestConfig
    if (!prCfg) {
      const remName = remoteOverride ?? this.remotes[0]
      const remInfo = this.repoConfig?.remotes.find((r) => r.name === remName)
      const detected = detectRemoteProvider(remInfo?.url ?? null)
      if (!detected) {
        this.dialogs.showInfo(
          'Pull Request Creation Not Configured',
          'Configure Pull Request Creation in Repository Settings first.',
          'Open Settings',
          () => void this.settingsWidget.open()
        )
        return
      }
      prCfg = {
        provider: detected.provider,
        hostRootUrl: detected.hostRootUrl,
        sourceRemote: remName,
        sourceOwner: detected.owner,
        sourceRepo: detected.repo,
        destRemote: remName,
        destOwner: detected.owner,
        destRepo: detected.repo,
        destProjectId: '',
        destBranch: this.branches.includes('main') ? 'main' : this.branches.includes('master') ? 'master' : this.branches[0] ?? 'main'
      }
    }
    const url = buildPullRequestUrl(prCfg, branchName)
    if (!url) {
      this.dialogs.showError('Pull Request URL Error', 'Could not build a Pull Request URL from the current configuration.')
      return
    }
    this.dialogs.showForm(
      `Create a Pull Request for branch <b>${escapeHtml(branchName)}</b> &rarr; <b>${escapeHtml(prCfg.destBranch)}</b>:`,
      remoteOverride === null
        ? [{ type: 'checkbox', name: 'push', label: `Push branch to "${prCfg.sourceRemote}" before opening`, default: false }]
        : [],
      'Create Pull Request',
      async (vals) => {
        if (vals.push) {
          const ok = await this.runGitAction(`Pushing "${branchName}"...`, 'Unable to Push Branch', () =>
            requestPlugin('git.pushBranch', {
              repo: repo.root,
              branchName,
              remotes: [prCfg!.sourceRemote],
              setUpstream: true,
              mode: ''
            })
          )
          if (!ok) return
          // Show clickable open button so shell.openExternal runs under a fresh user gesture
          this.dialogs.showInfo(
            'Branch Pushed',
            `Branch <b>${escapeHtml(branchName)}</b> was pushed. Click below to open the Pull Request in your browser.`,
            'Open Pull Request',
            () => void orca.shell?.openExternal(url)
          )
        } else {
          void orca.shell?.openExternal(url)
        }
      }
    )
  }

  private openCreateArchiveDialog(ref: string, source: HTMLElement): void {
    const repo = this.currentRepoRoot!
    this.dialogs.showForm(
      `Create archive for <b>${escapeHtml(ref)}</b>:`,
      [
        {
          type: 'select',
          name: 'format',
          label: 'Format',
          options: [
            { name: 'ZIP (.zip)', value: 'zip' },
            { name: 'TAR (.tar)', value: 'tar' }
          ],
          default: 'zip'
        }
      ],
      'Create Archive',
      async (vals) => {
        this.dialogs.showActionRunning(`Archiving ${ref}...`)
        const res = await requestPlugin('graph.createArchive', {
          repo,
          ref,
          format: vals.format as ArchiveFormat
        })
        this.dialogs.close()
        if (res.error || !res.base64) {
          this.dialogs.showError('Unable to Create Archive', res.error ?? 'Archive generation failed.')
          return
        }
        const bytes = Uint8Array.from(atob(res.base64), (c) => c.charCodeAt(0))
        this.dialogs.showInfo(
          'Archive Ready',
          `Archive <b>${escapeHtml(res.suggestedName)}</b> (${Math.ceil(bytes.byteLength / 1024)} KiB) is ready to save.`,
          'Save Archive...',
          () => {
            void orca.files?.saveAs({
              suggestedName: res.suggestedName,
              mimeType: res.mimeType,
              data: bytes
            })
          }
        )
      },
      source
    )
  }

  private toggleBranchFilter(value: string): void {
    if (this.selectedBranches.includes(value)) {
      this.selectedBranches = this.selectedBranches.filter((v) => v !== value)
    } else {
      this.selectedBranches = [...this.selectedBranches, value]
    }
    this.updateBranchDropdown()
    void this.loadCommitsOnly(false)
  }

  private async fetchAllRemotes(): Promise<void> {
    if (!this.currentRepoRoot) return
    await this.runGitAction('Fetching from remote(s)...', 'Unable to Fetch from Remote(s)', () =>
      requestPlugin('git.fetch', {
        repo: this.currentRepoRoot!,
        name: null,
        prune: this.config.fetchAndPrune,
        pruneTags: this.config.fetchAndPrune && this.config.fetchAndPruneTags
      })
    )
  }

  private async openRepoTerminal(): Promise<void> {
    if (!this.currentRepoRoot) return
    const repo = this.getCurrentRepo()
    const res = await requestPlugin('graph.openTerminal', {
      repo: this.currentRepoRoot,
      name: `Git: ${repo?.state.name ?? repo?.workspaceName ?? 'Terminal'}`
    })
    if (res.error) this.dialogs.showError('Unable to Open Terminal', res.error)
  }

  private async openInEditorTab(): Promise<void> {
    const repo = this.getCurrentRepo()
    const payload: { repo?: string; workspaceId?: string } = {}
    if (repo?.root) payload.repo = repo.root
    if (repo?.workspaceId) payload.workspaceId = repo.workspaceId
    const res = await requestPlugin('graph.openTab', payload)
    if (!res.ok && res.error) this.dialogs.showError('Unable to Open Editor Tab', res.error)
  }

  private async copyToClipboard(text: string, label: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      this.showToast(`Copied ${label} to clipboard.`)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
      this.showToast(`Copied ${label} to clipboard.`)
    }
  }

  private showToast(msg: string): void {
    if (!this.toastElem) {
      this.toastElem = document.createElement('div')
      this.toastElem.id = 'gitGraphToast'
      document.body.appendChild(this.toastElem)
    }
    this.toastElem.textContent = msg
    this.toastElem.classList.add('visible')
    if (this.toastTimer) clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => {
      this.toastElem?.classList.remove('visible')
    }, 2200)
  }
}

new GitGraphApp()
