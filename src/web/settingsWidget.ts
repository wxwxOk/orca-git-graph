import type {
  CommitOrdering,
  CustomBranchGlobPattern,
  FileViewType,
  GitRepoConfig,
  GlobalViewState,
  GraphPluginConfig,
  IssueLinkingConfig,
  PullRequestConfig,
  PullRequestProvider,
  RepoEntry,
  RepoState
} from '../shared/protocol.ts'
import type { DialogManager } from './dialogs.ts'
import { detectRemoteProvider, escapeHtml } from './format.ts'
import { ICONS } from './icons.ts'

export interface SettingsWidgetCallbacks {
  getRepo: () => RepoEntry | null
  getPluginConfig: () => GraphPluginConfig
  getGlobalState: () => GlobalViewState
  getBranches: () => string[]
  getRemotes: () => string[]
  loadRepoConfig: (repo: string, remotes: string[]) => Promise<{ config: GitRepoConfig | null; error: string | null }>
  updateRepoState: (repo: string, state: RepoState, reloadCommits: boolean) => Promise<void>
  updateGlobalState: (state: GlobalViewState) => Promise<void>
  runRemoteAction: (action: 'add' | 'edit' | 'delete' | 'fetch' | 'prune', payload: Record<string, unknown>) => Promise<void>
  runUserAction: (action: 'edit' | 'delete', payload: Record<string, unknown>) => Promise<void>
  exportRepoConfig: (repo: string) => Promise<void>
}

export class SettingsWidget {
  private readonly widget: HTMLElement
  private readonly contentElem: HTMLElement
  private readonly loadingElem: HTMLElement
  private readonly dialogs: DialogManager
  private readonly cb: SettingsWidgetCallbacks
  private visible = false
  private repoConfig: GitRepoConfig | null = null

  constructor(dialogs: DialogManager, cb: SettingsWidgetCallbacks) {
    this.dialogs = dialogs
    this.cb = cb
    this.widget = document.createElement('div')
    this.widget.id = 'settingsWidget'
    this.widget.innerHTML =
      `<div id="settingsClose" title="Close">${ICONS.close}</div>` +
      `<h2>Repository Settings</h2>` +
      `<div id="settingsLoading">${ICONS.loading}<span>Loading...</span></div>` +
      `<div id="settingsContent"></div>`

    document.body.appendChild(this.widget)
    this.contentElem = this.widget.querySelector('#settingsContent') as HTMLElement
    this.loadingElem = this.widget.querySelector('#settingsLoading') as HTMLElement
    this.widget.querySelector('#settingsClose')?.addEventListener('click', () => this.close())
  }

  isOpen(): boolean {
    return this.visible
  }

  async open(): Promise<void> {
    this.visible = true
    this.widget.classList.add('active', 'transition')
    await this.refresh()
  }

  close(): void {
    if (!this.visible) return
    this.visible = false
    this.widget.classList.remove('active')
  }

  async refresh(): Promise<void> {
    const repo = this.cb.getRepo()
    if (!repo) return
    this.widget.classList.add('loading')
    this.loadingElem.style.display = 'block'
    const res = await this.cb.loadRepoConfig(repo.root, this.cb.getRemotes())
    this.repoConfig = res.config
    this.widget.classList.remove('loading')
    this.loadingElem.style.display = 'none'
    this.render(repo, res.error)
  }

  private render(repo: RepoEntry, configError: string | null): void {
    const state = repo.state
    const cfg = this.cb.getPluginConfig()
    const globalState = this.cb.getGlobalState()
    const displayName = state.name ?? repo.workspaceName
    const initialBranchesLabel =
      state.initialBranches && state.initialBranches.length > 0 ? state.initialBranches.join(', ') : 'Show All'
    const effectiveOrder: CommitOrdering = state.commitOrdering ?? cfg.commitOrdering
    const effectiveShowRemotes = state.showRemoteBranches ?? cfg.showRemoteBranches
    const effectiveShowStashes = state.showStashes ?? cfg.showStashes
    const effectiveShowTags = state.showTags ?? cfg.showTags
    const effectiveFirstParent = state.onlyFollowFirstParent ?? false
    const effectiveReflogs = state.includeCommitsMentionedByReflogs ?? false
    const effectiveFileView: FileViewType = state.fileViewType ?? cfg.defaultFileViewType

    // 1. General section
    const generalHtml = `
      <div class="settingsSection general">
        <h3>General</h3>
        <table>
          <tr class="lineAbove">
            <td class="left">Name:</td>
            <td class="leftWithEllipsis" title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</td>
            <td class="btns right">
              <div id="editRepoName" title="Edit Name...">${ICONS.pencil}</div>
              ${state.name !== null ? `<div id="deleteRepoName" title="Reset to Default Name">${ICONS.close}</div>` : ''}
            </td>
          </tr>
          <tr class="lineAbove">
            <td class="left">Initial Branches:</td>
            <td class="leftWithEllipsis" title="${escapeHtml(initialBranchesLabel)}">${escapeHtml(initialBranchesLabel)}</td>
            <td class="btns right">
              <div id="editInitialBranches" title="Edit Initial Branches...">${ICONS.pencil}</div>
              ${state.initialBranches !== null ? `<div id="clearInitialBranches" title="Clear Initial Branches">${ICONS.close}</div>` : ''}
            </td>
          </tr>
          <tr class="lineAbove">
            <td class="left">Commit Ordering:</td>
            <td colspan="2" class="right">
              <select id="swCommitOrdering" class="swSelect">
                <option value="date"${effectiveOrder === 'date' ? ' selected' : ''}>Commit Timestamp (date)</option>
                <option value="author-date"${effectiveOrder === 'author-date' ? ' selected' : ''}>Author Timestamp (author-date)</option>
                <option value="topo"${effectiveOrder === 'topo' ? ' selected' : ''}>Topological (topo)</option>
              </select>
            </td>
          </tr>
          <tr class="lineAbove lineBelow">
            <td class="left">File View Type:</td>
            <td colspan="2" class="right">
              <select id="swFileViewType" class="swSelect">
                <option value="File Tree"${effectiveFileView === 'File Tree' ? ' selected' : ''}>File Tree</option>
                <option value="File List"${effectiveFileView === 'File List' ? ' selected' : ''}>File List</option>
              </select>
            </td>
          </tr>
        </table>
        <div class="swCheckboxList">
          <label><input id="swShowRemoteBranches" type="checkbox"${effectiveShowRemotes ? ' checked' : ''}/><span class="customCheckbox"></span>Show Remote Branches</label>
          <label><input id="swShowTags" type="checkbox"${effectiveShowTags ? ' checked' : ''}/><span class="customCheckbox"></span>Show Tags</label>
          <label><input id="swShowStashes" type="checkbox"${effectiveShowStashes ? ' checked' : ''}/><span class="customCheckbox"></span>Show Stashes</label>
          <label><input id="swFirstParent" type="checkbox"${effectiveFirstParent ? ' checked' : ''}/><span class="customCheckbox"></span>Only Follow First Parent</label>
          <label><input id="swReflogs" type="checkbox"${effectiveReflogs ? ' checked' : ''}/><span class="customCheckbox"></span>Include Commits Mentioned by Reflogs</label>
        </div>
      </div>`

    // 2. Remotes section
    const remotes = this.repoConfig?.remotes ?? []
    const remotesRows =
      remotes.length > 0
        ? remotes
            .map((r) => {
              const hidden = state.hideRemotes.includes(r.name)
              const urlLabel = r.url ?? '(no fetch URL)'
              return `<tr class="lineAbove">
                <td class="left">
                  <span class="hideRemoteBtn" data-remote="${escapeHtml(r.name)}" title="${hidden ? 'Show Remote in Graph' : 'Hide Remote in Graph'}">${hidden ? ICONS.eyeOff : ICONS.eye}</span>
                  <span class="swRemoteName${hidden ? ' muted' : ''}">${escapeHtml(r.name)}</span>
                </td>
                <td class="leftWithEllipsis" title="${escapeHtml(urlLabel)}">${escapeHtml(urlLabel)}</td>
                <td class="btns remoteBtns right">
                  <div class="fetchRemote" data-remote="${escapeHtml(r.name)}" title="Fetch Remote...">${ICONS.fetch}</div>
                  <div class="pruneRemote" data-remote="${escapeHtml(r.name)}" title="Prune Remote...">${ICONS.prune}</div>
                  <div class="editRemote" data-remote="${escapeHtml(r.name)}" title="Edit Remote...">${ICONS.pencil}</div>
                  <div class="deleteRemote" data-remote="${escapeHtml(r.name)}" title="Delete Remote...">${ICONS.trash}</div>
                </td>
              </tr>`
            })
            .join('')
        : `<tr><td colspan="3" class="muted">No remotes configured.</td></tr>`

    const remotesHtml = `
      <div class="settingsSection">
        <h3>Remote Configuration</h3>
        ${configError ? `<div class="swError">${escapeHtml(configError)}</div>` : ''}
        <table>${remotesRows}</table>
        <div class="settingsSectionButtons lineAbove">
          <div id="swAddRemote" class="addBtn">${ICONS.plus}Add Remote</div>
        </div>
      </div>`

    // 3. User Details section
    const user = this.repoConfig?.user
    const effectiveName = user?.name.local ?? user?.name.global ?? 'Not Set'
    const effectiveEmail = user?.email.local ?? user?.email.global ?? 'Not Set'
    const userScope = user?.name.local || user?.email.local ? 'Local' : user?.name.global || user?.email.global ? 'Global' : ''
    const userHtml = `
      <div class="settingsSection">
        <h3>User Details${userScope ? ` <span class="muted">(${userScope})</span>` : ''}</h3>
        <table>
          <tr class="lineAbove"><td class="left">User Name:</td><td class="leftWithEllipsis">${escapeHtml(effectiveName)}</td></tr>
          <tr class="lineAbove lineBelow"><td class="left">User Email:</td><td class="leftWithEllipsis">${escapeHtml(effectiveEmail)}</td></tr>
        </table>
        <div class="settingsSectionButtons">
          <div id="swEditUser" class="editBtn">${ICONS.pencil}Edit</div>
          ${user?.name.local || user?.email.local || user?.name.global || user?.email.global ? `<div id="swDeleteUser" class="removeBtn">${ICONS.trash}Delete</div>` : ''}
        </div>
      </div>`

    // 4. Issue Linking section
    const issueCfg = state.issueLinkingConfig
    const issueHtml = `
      <div class="settingsSection">
        <h3>Issue Linking</h3>
        ${
          issueCfg
            ? `<table>
                <tr class="lineAbove"><td class="left">Regex:</td><td class="leftWithEllipsis" title="${escapeHtml(issueCfg.issue)}"><code>${escapeHtml(issueCfg.issue)}</code></td></tr>
                <tr class="lineAbove lineBelow"><td class="left">URL:</td><td class="leftWithEllipsis" title="${escapeHtml(issueCfg.url)}">${escapeHtml(issueCfg.url)}</td></tr>
              </table>
              <div class="settingsSectionButtons">
                <div id="swEditIssue" class="editBtn">${ICONS.pencil}Edit</div>
                <div id="swRemoveIssue" class="removeBtn">${ICONS.trash}Remove</div>
              </div>`
            : `<div class="muted centered">Convert issue numbers in commit messages into clickable links.</div>
              <div class="settingsSectionButtons"><div id="swEditIssue" class="addBtn">${ICONS.plus}Configure Issue Linking</div></div>`
        }
      </div>`

    // 5. Pull Request Creation section
    const prCfg = state.pullRequestConfig
    const prHtml = `
      <div class="settingsSection">
        <h3>Pull Request Creation</h3>
        ${
          prCfg
            ? `<table>
                <tr class="lineAbove"><td class="left">Provider:</td><td class="leftWithEllipsis">${escapeHtml(prCfg.provider)}</td></tr>
                <tr class="lineAbove"><td class="left">Source:</td><td class="leftWithEllipsis">${escapeHtml(`${prCfg.sourceOwner}/${prCfg.sourceRepo}`)}</td></tr>
                <tr class="lineAbove lineBelow"><td class="left">Destination:</td><td class="leftWithEllipsis">${escapeHtml(`${prCfg.destOwner}/${prCfg.destRepo} (${prCfg.destBranch})`)}</td></tr>
              </table>
              <div class="settingsSectionButtons">
                <div id="swEditPr" class="editBtn">${ICONS.pencil}Edit</div>
                <div id="swRemovePr" class="removeBtn">${ICONS.trash}Remove</div>
              </div>`
            : `<div class="muted centered">Open pre-filled Pull Request forms from any branch context menu.</div>
              <div class="settingsSectionButtons"><div id="swEditPr" class="addBtn">${ICONS.plus}Configure Pull Request</div></div>`
        }
      </div>`

    // 6. Custom Branch Glob Patterns
    const globs = globalState.customBranchGlobPatterns
    const globRows =
      globs.length > 0
        ? globs
            .map(
              (g, idx) => `<tr class="lineAbove">
                <td class="left">${escapeHtml(g.name)}</td>
                <td class="leftWithEllipsis"><code>${escapeHtml(g.glob)}</code></td>
                <td class="btns right"><div class="deleteGlob" data-idx="${idx}" title="Delete Pattern">${ICONS.trash}</div></td>
              </tr>`
            )
            .join('')
        : ''
    const globsHtml = `
      <div class="settingsSection">
        <h3>Custom Branch Glob Patterns</h3>
        ${globRows ? `<table>${globRows}</table>` : '<div class="muted centered">Add glob filters (e.g. <code>heads/feature/*</code>) to the Branches dropdown.</div>'}
        <div class="settingsSectionButtons ${globRows ? 'lineAbove' : ''}">
          <div id="swAddGlob" class="addBtn">${ICONS.plus}Add Glob Pattern</div>
        </div>
      </div>`

    // 7. Export Repository Configuration
    const exportHtml = `
      <div class="settingsSection centered">
        <div class="settingsSectionButtons">
          <div id="exportRepositoryConfig">${ICONS.exportIcon}Export Repository Configuration</div>
        </div>
      </div>`

    this.contentElem.innerHTML = generalHtml + remotesHtml + userHtml + issueHtml + prHtml + globsHtml + exportHtml
    this.wireEvents(repo)
  }

  private wireEvents(repo: RepoEntry): void {
    const saveState = async (patch: Partial<RepoState>, reloadCommits = true) => {
      const next: RepoState = { ...repo.state, ...patch }
      await this.cb.updateRepoState(repo.root, next, reloadCommits)
      await this.refresh()
    }

    this.contentElem.querySelector('#editRepoName')?.addEventListener('click', () => {
      this.dialogs.showForm(
        'Enter a custom display name for this repository:',
        [{ type: 'text', name: 'name', label: 'Name', default: repo.state.name ?? repo.workspaceName, required: true }],
        'Save Name',
        (vals) => void saveState({ name: String(vals.name) }, false)
      )
    })

    this.contentElem.querySelector('#deleteRepoName')?.addEventListener('click', () => {
      void saveState({ name: null }, false)
    })

    this.contentElem.querySelector('#editInitialBranches')?.addEventListener('click', () => {
      const branches = this.cb.getBranches()
      const current = repo.state.initialBranches ?? []
      this.dialogs.showForm(
        'Select branches to show initially when opening this repository (leave all unchecked for Show All):',
        [
          {
            type: 'multi-checkbox',
            name: 'branches',
            label: 'Initial Branches',
            options: branches.map((b) => ({ name: b, value: b, checked: current.includes(b) }))
          }
        ],
        'Save',
        (vals) => {
          const picked = vals.branches as string[]
          void saveState({ initialBranches: picked.length > 0 ? picked : null }, false)
        }
      )
    })

    this.contentElem.querySelector('#clearInitialBranches')?.addEventListener('click', () => {
      void saveState({ initialBranches: null }, false)
    })

    this.contentElem.querySelector('#swCommitOrdering')?.addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value as CommitOrdering
      void saveState({ commitOrdering: val }, true)
    })

    this.contentElem.querySelector('#swFileViewType')?.addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value as FileViewType
      void saveState({ fileViewType: val }, false)
    })

    const bindCheckbox = (id: string, key: keyof RepoState) => {
      this.contentElem.querySelector(`#${id}`)?.addEventListener('change', (e) => {
        const checked = (e.target as HTMLInputElement).checked
        void saveState({ [key]: checked } as Partial<RepoState>, true)
      })
    }
    bindCheckbox('swShowRemoteBranches', 'showRemoteBranches')
    bindCheckbox('swShowTags', 'showTags')
    bindCheckbox('swShowStashes', 'showStashes')
    bindCheckbox('swFirstParent', 'onlyFollowFirstParent')
    bindCheckbox('swReflogs', 'includeCommitsMentionedByReflogs')

    // Hide/Show remote toggles
    this.contentElem.querySelectorAll('.hideRemoteBtn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = (btn as HTMLElement).dataset.remote!
        const cur = repo.state.hideRemotes
        const next = cur.includes(name) ? cur.filter((r) => r !== name) : [...cur, name]
        void saveState({ hideRemotes: next }, true)
      })
    })

    // Add Remote
    this.contentElem.querySelector('#swAddRemote')?.addEventListener('click', () => {
      this.dialogs.showForm(
        'Add a new remote to this repository:',
        [
          { type: 'text', name: 'name', label: 'Name', default: '', placeholder: 'origin', required: true, isRef: true },
          { type: 'text', name: 'url', label: 'Fetch URL', default: '', placeholder: 'https://github.com/owner/repo.git', required: true },
          { type: 'text', name: 'pushUrl', label: 'Push URL', default: '', placeholder: '(Optional, same as Fetch URL)' },
          { type: 'checkbox', name: 'fetch', label: 'Fetch Immediately', default: true }
        ],
        'Add Remote',
        (vals) => {
          void this.cb.runRemoteAction('add', {
            name: vals.name,
            url: vals.url,
            pushUrl: String(vals.pushUrl) || null,
            fetch: Boolean(vals.fetch)
          })
        }
      )
    })

    // Remote row actions
    this.contentElem.querySelectorAll('.fetchRemote').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = (btn as HTMLElement).dataset.remote!
        const cfg = this.cb.getPluginConfig()
        this.dialogs.showForm(
          `Fetch from remote <b>${escapeHtml(name)}</b>:`,
          [
            { type: 'checkbox', name: 'prune', label: 'Prune remote-tracking references', default: cfg.fetchAndPrune },
            { type: 'checkbox', name: 'pruneTags', label: 'Prune tags (requires Prune)', default: cfg.fetchAndPruneTags }
          ],
          'Fetch Remote',
          (vals) => void this.cb.runRemoteAction('fetch', { name, prune: Boolean(vals.prune), pruneTags: Boolean(vals.pruneTags) })
        )
      })
    })

    this.contentElem.querySelectorAll('.pruneRemote').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = (btn as HTMLElement).dataset.remote!
        this.dialogs.showConfirmation(
          `Are you sure you want to prune stale remote-tracking branches on remote <b>${escapeHtml(name)}</b>?`,
          'Prune Remote',
          () => void this.cb.runRemoteAction('prune', { name })
        )
      })
    })

    this.contentElem.querySelectorAll('.editRemote').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = (btn as HTMLElement).dataset.remote!
        const info = this.repoConfig?.remotes.find((r) => r.name === name)
        this.dialogs.showForm(
          `Edit remote <b>${escapeHtml(name)}</b>:`,
          [
            { type: 'text', name: 'nameNew', label: 'Name', default: name, required: true, isRef: true },
            { type: 'text', name: 'urlNew', label: 'Fetch URL', default: info?.url ?? '', required: true },
            { type: 'text', name: 'pushUrlNew', label: 'Push URL', default: info?.pushUrl ?? '', placeholder: '(Optional)' }
          ],
          'Save Changes',
          (vals) =>
            void this.cb.runRemoteAction('edit', {
              nameOld: name,
              nameNew: vals.nameNew,
              urlOld: info?.url ?? null,
              urlNew: String(vals.urlNew) || null,
              pushUrlOld: info?.pushUrl ?? null,
              pushUrlNew: String(vals.pushUrlNew) || null
            })
        )
      })
    })

    this.contentElem.querySelectorAll('.deleteRemote').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = (btn as HTMLElement).dataset.remote!
        this.dialogs.showConfirmation(
          `Are you sure you want to delete remote <b>${escapeHtml(name)}</b>?`,
          'Delete Remote',
          () => void this.cb.runRemoteAction('delete', { name })
        )
      })
    })

    // User details
    this.contentElem.querySelector('#swEditUser')?.addEventListener('click', () => {
      const u = this.repoConfig?.user
      this.dialogs.showForm(
        'Edit Git user details:',
        [
          { type: 'text', name: 'name', label: 'User Name', default: u?.name.local ?? u?.name.global ?? '', required: true },
          { type: 'text', name: 'email', label: 'User Email', default: u?.email.local ?? u?.email.global ?? '', required: true },
          {
            type: 'select',
            name: 'location',
            label: 'Location',
            options: [
              { name: 'Local (this repository)', value: 'local' },
              { name: 'Global (all repositories)', value: 'global' }
            ],
            default: 'local'
          }
        ],
        'Save User Details',
        (vals) =>
          void this.cb.runUserAction('edit', {
            name: vals.name,
            email: vals.email,
            location: vals.location,
            deleteLocalName: false,
            deleteLocalEmail: false
          })
      )
    })

    this.contentElem.querySelector('#swDeleteUser')?.addEventListener('click', () => {
      this.dialogs.showForm(
        'Delete Git user configuration values:',
        [
          { type: 'checkbox', name: 'name', label: 'Delete user.name', default: true },
          { type: 'checkbox', name: 'email', label: 'Delete user.email', default: true },
          {
            type: 'select',
            name: 'location',
            label: 'Location',
            options: [
              { name: 'Local (this repository)', value: 'local' },
              { name: 'Global (all repositories)', value: 'global' }
            ],
            default: 'local'
          }
        ],
        'Delete',
        (vals) =>
          void this.cb.runUserAction('delete', {
            name: Boolean(vals.name),
            email: Boolean(vals.email),
            location: vals.location
          })
      )
    })

    // Issue Linking
    this.contentElem.querySelector('#swEditIssue')?.addEventListener('click', () => {
      const existing = repo.state.issueLinkingConfig
      const detected = detectRemoteProvider(this.repoConfig?.remotes[0]?.url ?? null)
      const defaultUrl =
        existing?.url ??
        (detected
          ? detected.provider === 'gitlab'
            ? `${detected.hostRootUrl}/${detected.owner}/${detected.repo}/-/issues/$1`
            : `${detected.hostRootUrl}/${detected.owner}/${detected.repo}/issues/$1`
          : 'https://github.com/owner/repo/issues/$1')
      this.dialogs.showForm(
        'Configure Issue Linking (capture groups <code>$1</code>, <code>$2</code> are substituted into the URL):',
        [
          { type: 'text', name: 'issue', label: 'Issue Regex', default: existing?.issue ?? '#(\\d+)', required: true },
          { type: 'text', name: 'url', label: 'Issue URL', default: defaultUrl, required: true }
        ],
        'Save Configuration',
        (vals) => {
          const next: IssueLinkingConfig = { issue: String(vals.issue), url: String(vals.url) }
          void saveState({ issueLinkingConfig: next }, false)
        }
      )
    })

    this.contentElem.querySelector('#swRemoveIssue')?.addEventListener('click', () => {
      void saveState({ issueLinkingConfig: null }, false)
    })

    // Pull Request Config
    this.contentElem.querySelector('#swEditPr')?.addEventListener('click', () => {
      const existing = repo.state.pullRequestConfig
      const firstRemote = this.repoConfig?.remotes[0]
      const detected = detectRemoteProvider(firstRemote?.url ?? null)
      this.dialogs.showForm(
        'Configure Pull Request Creation:',
        [
          {
            type: 'select',
            name: 'provider',
            label: 'Provider',
            options: [
              { name: 'GitHub', value: 'github' },
              { name: 'GitLab', value: 'gitlab' },
              { name: 'Bitbucket', value: 'bitbucket' },
              { name: 'Custom Template URL', value: 'custom' }
            ],
            default: existing?.provider ?? detected?.provider ?? 'github'
          },
          { type: 'text', name: 'hostRootUrl', label: 'Host Root URL', default: existing?.hostRootUrl ?? detected?.hostRootUrl ?? 'https://github.com', required: true },
          { type: 'text', name: 'sourceRemote', label: 'Source Remote', default: existing?.sourceRemote ?? firstRemote?.name ?? 'origin', required: true },
          { type: 'text', name: 'sourceOwner', label: 'Source Owner', default: existing?.sourceOwner ?? detected?.owner ?? '', required: true },
          { type: 'text', name: 'sourceRepo', label: 'Source Repo', default: existing?.sourceRepo ?? detected?.repo ?? '', required: true },
          { type: 'text', name: 'destOwner', label: 'Dest Owner', default: existing?.destOwner ?? detected?.owner ?? '', required: true },
          { type: 'text', name: 'destRepo', label: 'Dest Repo', default: existing?.destRepo ?? detected?.repo ?? '', required: true },
          { type: 'text', name: 'destBranch', label: 'Dest Branch', default: existing?.destBranch ?? 'main', required: true },
          { type: 'text', name: 'customTemplateUrl', label: 'Custom URL', default: existing?.customTemplateUrl ?? '', placeholder: 'Only for Custom ($1..$8)' }
        ],
        'Save Configuration',
        (vals) => {
          const customUrl = String(vals.customTemplateUrl ?? '').trim()
          const next: PullRequestConfig = {
            provider: vals.provider as PullRequestProvider,
            hostRootUrl: String(vals.hostRootUrl),
            sourceRemote: String(vals.sourceRemote),
            sourceOwner: String(vals.sourceOwner),
            sourceRepo: String(vals.sourceRepo),
            destRemote: String(vals.sourceRemote),
            destOwner: String(vals.destOwner),
            destRepo: String(vals.destRepo),
            destProjectId: existing?.destProjectId ?? '',
            destBranch: String(vals.destBranch),
            ...(customUrl ? { customTemplateUrl: customUrl } : {})
          }
          void saveState({ pullRequestConfig: next }, false)
        }
      )
    })

    this.contentElem.querySelector('#swRemovePr')?.addEventListener('click', () => {
      void saveState({ pullRequestConfig: null }, false)
    })

    // Custom Branch Glob Patterns
    this.contentElem.querySelector('#swAddGlob')?.addEventListener('click', () => {
      this.dialogs.showForm(
        'Add a custom branch glob pattern for the Branches dropdown:',
        [
          { type: 'text', name: 'name', label: 'Display Name', default: '', placeholder: 'Feature Branches', required: true },
          { type: 'text', name: 'glob', label: 'Glob Pattern', default: '', placeholder: 'heads/feature/*', required: true }
        ],
        'Add Pattern',
        async (vals) => {
          const gs = this.cb.getGlobalState()
          const nextPatterns: CustomBranchGlobPattern[] = [
            ...gs.customBranchGlobPatterns,
            { name: String(vals.name), glob: String(vals.glob) }
          ]
          await this.cb.updateGlobalState({ ...gs, customBranchGlobPatterns: nextPatterns })
          await this.refresh()
        }
      )
    })

    this.contentElem.querySelectorAll('.deleteGlob').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = parseInt((btn as HTMLElement).dataset.idx ?? '-1', 10)
        if (idx < 0) return
        const gs = this.cb.getGlobalState()
        const nextPatterns = gs.customBranchGlobPatterns.filter((_p, i) => i !== idx)
        await this.cb.updateGlobalState({ ...gs, customBranchGlobPatterns: nextPatterns })
        await this.refresh()
      })
    })

    // Export config
    this.contentElem.querySelector('#exportRepositoryConfig')?.addEventListener('click', () => {
      void this.cb.exportRepoConfig(repo.root)
    })
  }
}
