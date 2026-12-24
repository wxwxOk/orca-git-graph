export const UNCOMMITTED_HASH = '*'

export type CommitOrdering = 'date' | 'author-date' | 'topo'
export type DateFormat = 'Date & Time' | 'Date Only' | 'ISO Date & Time' | 'ISO Date Only' | 'Relative'
export type DateType = 'Author Date' | 'Commit Date'
export type GraphStyle = 'rounded' | 'angular'
export type GraphUncommittedStyle = 'open-circle-at-uncommitted' | 'open-circle-at-checked-out'
export type RefLabelAlignment =
  | 'Normal'
  | 'Branches (on the left) & Tags (on the right)'
  | 'Branches (aligned to the graph) & Tags (on the right)'
export type CommitDetailsLocation = 'Inline' | 'Docked to Bottom'
export type FileViewType = 'File Tree' | 'File List'
export type SpaceSubstitution = 'None' | 'Hyphen' | 'Underscore'
export type ResetMode = 'soft' | 'mixed' | 'hard'
export type PushMode = '' | 'force-with-lease' | 'force'
export type TagType = 'annotated' | 'lightweight'
export type ArchiveFormat = 'zip' | 'tar'
export type GitFileStatus = 'A' | 'M' | 'D' | 'R' | 'U'
export type GitSignatureStatus = 'G' | 'B' | 'U' | 'X' | 'Y' | 'R' | 'E'
export type GitConfigLocation = 'local' | 'global'

export interface GitSignature {
  key: string
  signer: string
  status: GitSignatureStatus
}

export interface GitTagRef {
  name: string
  annotated: boolean
}

export interface GitRemoteRef {
  name: string
  remote: string | null
}

export interface GitCommitStash {
  selector: string
  baseHash: string
  untrackedFilesHash: string | null
}

export interface GitCommitNode {
  hash: string
  parents: string[]
  author: string
  email: string
  date: number
  message: string
  heads: string[]
  tags: GitTagRef[]
  remotes: GitRemoteRef[]
  stash: GitCommitStash | null
}

export interface GitStash {
  hash: string
  baseHash: string
  untrackedFilesHash: string | null
  selector: string
  author: string
  email: string
  date: number
  message: string
}

export interface GitFileChange {
  oldFilePath: string
  newFilePath: string
  type: GitFileStatus
  additions: number | null
  deletions: number | null
}

export interface GitCommitDetails {
  hash: string
  parents: string[]
  author: string
  authorEmail: string
  authorDate: number
  committer: string
  committerEmail: string
  committerDate: number
  signature: GitSignature | null
  body: string
  fileChanges: GitFileChange[]
}

export interface GitTagDetails {
  tagHash: string
  name: string
  email: string
  date: number
  message: string
}

export interface GitRemoteConfig {
  name: string
  url: string | null
  pushUrl: string | null
}

export interface GitBranchConfig {
  remote: string | null
  pushRemote: string | null
}

export interface GitRepoConfig {
  branches: Record<string, GitBranchConfig>
  diffTool: string | null
  guiDiffTool: string | null
  pushDefault: string | null
  remotes: GitRemoteConfig[]
  user: {
    name: { local: string | null; global: string | null }
    email: { local: string | null; global: string | null }
  }
}

export interface IssueLinkingConfig {
  issue: string
  url: string
}

export type PullRequestProvider = 'github' | 'gitlab' | 'bitbucket' | 'custom'

export interface PullRequestConfig {
  provider: PullRequestProvider
  hostRootUrl: string
  sourceRemote: string
  sourceOwner: string
  sourceRepo: string
  destRemote: string | null
  destOwner: string
  destRepo: string
  destProjectId: string
  destBranch: string
  customTemplateUrl?: string
}

export interface CustomBranchGlobPattern {
  name: string
  glob: string
}

export interface RepoState {
  columnWidths: number[] | null
  commitOrdering: CommitOrdering | null
  fileViewType: FileViewType | null
  hideRemotes: string[]
  includeCommitsMentionedByReflogs: boolean | null
  initialBranches: string[] | null
  issueLinkingConfig: IssueLinkingConfig | null
  name: string | null
  onlyFollowFirstParent: boolean | null
  pullRequestConfig: PullRequestConfig | null
  showRemoteBranches: boolean | null
  showStashes: boolean | null
  showTags: boolean | null
}

export interface RepoEntry {
  root: string
  workspaceId: string | null
  workspaceName: string
  state: RepoState
}

export interface CodeReview {
  id: string
  lastActive: number
  lastViewedFile: string | null
  remainingFiles: string[]
}

export interface ColumnVisibility {
  Date: boolean
  Author: boolean
  Commit: boolean
}

export interface GlobalViewState {
  alwaysAcceptCheckoutCommit: boolean
  commitDetailsViewHeight: number
  commitDetailsViewSplitRatio: number
  columnVisibility: ColumnVisibility
  customBranchGlobPatterns: CustomBranchGlobPattern[]
}

export interface GraphPluginConfig {
  gitPath: string
  graphStyle: GraphStyle
  graphColours: string[]
  graphUncommittedChanges: GraphUncommittedStyle
  dateFormat: DateFormat
  dateType: DateType
  referenceLabelAlignment: RefLabelAlignment
  combineLocalAndRemoteBranchLabels: boolean
  commitDetailsLocation: CommitDetailsLocation
  commitDetailsAutoCenter: boolean
  defaultFileViewType: FileViewType
  compactFolders: boolean
  commitOrdering: CommitOrdering
  initialLoadCommits: number
  loadMoreCommits: number
  loadMoreCommitsAutomatically: boolean
  muteMergeCommits: boolean
  muteCommitsNotAncestorsOfHead: boolean
  showRemoteBranches: boolean
  showRemoteHeads: boolean
  showTags: boolean
  showCommitsOnlyReferencedByTags: boolean
  showStashes: boolean
  showUncommittedChanges: boolean
  showUntrackedFiles: boolean
  showSignatureStatus: boolean
  useMailmap: boolean
  fetchAndPrune: boolean
  fetchAndPruneTags: boolean
  signCommits: boolean
  signTags: boolean
  markdown: boolean
  enhancedAccessibility: boolean
  referenceInputSpaceSubstitution: SpaceSubstitution
  showStatusBarItem: boolean
}

export interface DiffAnchor {
  mode: 'diff' | 'revision'
  root: string
  workspaceId: string | null
  fromHash: string
  toHash: string
  oldFilePath: string
  newFilePath: string
  status: GitFileStatus
}

export interface GraphTabAnchor {
  root: string
  workspaceId: string | null
}

export interface DiffLine {
  type: 'context' | 'add' | 'del'
  oldLine: number | null
  newLine: number | null
  text: string
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export interface FileDiffResult {
  mode: 'diff' | 'revision'
  oldFilePath: string
  newFilePath: string
  fromHash: string
  toHash: string
  status: GitFileStatus
  isBinary: boolean
  additions: number
  deletions: number
  hunks: DiffHunk[]
  fullText?: string
  truncated?: boolean
  error: string | null
}

export interface ErrorResult {
  error: string | null
}

export interface MultiErrorResult {
  errors: (string | null)[]
}

export const DEFAULT_GRAPH_COLOURS = [
  '#0085d9',
  '#d9008f',
  '#00d90a',
  '#d98500',
  '#a300d9',
  '#ff0000',
  '#00d9cc',
  '#e138e8',
  '#85d900',
  '#dc5b23',
  '#6f24d6',
  '#ffcc00'
]

export function defaultRepoState(): RepoState {
  return {
    columnWidths: null,
    commitOrdering: null,
    fileViewType: null,
    hideRemotes: [],
    includeCommitsMentionedByReflogs: null,
    initialBranches: null,
    issueLinkingConfig: null,
    name: null,
    onlyFollowFirstParent: null,
    pullRequestConfig: null,
    showRemoteBranches: null,
    showStashes: null,
    showTags: null
  }
}

export function defaultGlobalViewState(): GlobalViewState {
  return {
    alwaysAcceptCheckoutCommit: false,
    commitDetailsViewHeight: 260,
    commitDetailsViewSplitRatio: 0.5,
    columnVisibility: { Date: true, Author: true, Commit: true },
    customBranchGlobPatterns: []
  }
}

declare module 'orca' {
  interface PluginRequests {
    'graph.init': {
      input?: { preferRoot?: string; preferWorkspaceId?: string }
      output: {
        repos: RepoEntry[]
        activeRepo: string | null
        config: GraphPluginConfig
        globalState: GlobalViewState
        gitVersion: string | null
        error: string | null
      }
    }
    'graph.loadRepos': {
      input?: { preferRoot?: string; preferWorkspaceId?: string }
      output: {
        repos: RepoEntry[]
        activeRepo: string | null
      }
    }
    'graph.loadRepoInfo': {
      input: {
        repo: string
        showRemoteBranches: boolean
        showStashes: boolean
        hideRemotes: string[]
      }
      output: {
        branches: string[]
        head: string | null
        remotes: string[]
        stashes: GitStash[]
        isRepo: boolean
        error: string | null
      }
    }
    'graph.loadCommits': {
      input: {
        repo: string
        branches: string[] | null
        maxCommits: number
        showTags: boolean
        showRemoteBranches: boolean
        includeCommitsMentionedByReflogs: boolean
        onlyFollowFirstParent: boolean
        commitOrdering: CommitOrdering
        remotes: string[]
        hideRemotes: string[]
        stashes: GitStash[]
      }
      output: {
        commits: GitCommitNode[]
        head: string | null
        tags: string[]
        moreCommitsAvailable: boolean
        error: string | null
      }
    }
    'graph.commitDetails': {
      input: {
        repo: string
        commitHash: string
        hasParents: boolean
        stash: GitCommitStash | null
      }
      output: {
        commitDetails: GitCommitDetails | null
        codeReview: CodeReview | null
        error: string | null
      }
    }
    'graph.compareCommits': {
      input: {
        repo: string
        fromHash: string
        toHash: string
      }
      output: {
        fileChanges: GitFileChange[]
        codeReview: CodeReview | null
        error: string | null
      }
    }
    'graph.tagDetails': {
      input: { repo: string; tagName: string }
      output: { details: GitTagDetails | null; error: string | null }
    }
    'graph.loadConfig': {
      input: { repo: string; remotes: string[] }
      output: { config: GitRepoConfig | null; error: string | null }
    }
    'graph.watchRepo': {
      input: { repo: string }
      output: { ok: boolean }
    }
    'graph.openTab': {
      input?: { repo?: string; workspaceId?: string }
      output: { ok: boolean; error: string | null }
    }
    'graph.openDiff': {
      input: {
        repo: string
        fromHash: string
        toHash: string
        oldFilePath: string
        newFilePath: string
        status: GitFileStatus
      }
      output: { ok: boolean; error: string | null }
    }
    'graph.openRevision': {
      input: { repo: string; hash: string; filePath: string }
      output: { ok: boolean; error: string | null }
    }
    'graph.openDiffWithWorking': {
      input: { repo: string; hash: string; filePath: string }
      output: { ok: boolean; error: string | null }
    }
    'graph.openFile': {
      input: { repo: string; filePath: string; hash?: string }
      output: { ok: boolean; error: string | null }
    }
    'graph.openExternalDirDiff': {
      input: { repo: string; fromHash: string; toHash: string; isGui: boolean }
      output: ErrorResult
    }
    'graph.openTerminal': {
      input: { repo: string; name?: string; command?: string }
      output: ErrorResult
    }
    'graph.viewScm': {
      input?: Record<string, never>
      output: ErrorResult
    }
    'graph.readDiff': {
      input: DiffAnchor
      output: FileDiffResult
    }
    'graph.createArchive': {
      input: { repo: string; ref: string; format: ArchiveFormat }
      output: { base64: string | null; suggestedName: string; mimeType: string; error: string | null }
    }
    'graph.exportRepoConfig': {
      input: { repo: string }
      output: { content: string; suggestedName: string; error: string | null }
    }
    'graph.setRepoState': {
      input: { repo: string; state: RepoState }
      output: { ok: true }
    }
    'graph.setGlobalState': {
      input: { state: GlobalViewState }
      output: { ok: true }
    }
    'graph.startCodeReview': {
      input: { repo: string; id: string; files: string[]; lastViewedFile: string | null }
      output: { codeReview: CodeReview | null; error: string | null }
    }
    'graph.updateCodeReview': {
      input: { repo: string; id: string; remainingFiles: string[]; lastViewedFile: string | null }
      output: ErrorResult
    }
    'graph.endCodeReview': {
      input: { repo: string; id: string }
      output: { ok: true }
    }
    'git.addRemote': {
      input: { repo: string; name: string; url: string; pushUrl: string | null; fetch: boolean }
      output: ErrorResult
    }
    'git.editRemote': {
      input: {
        repo: string
        nameOld: string
        nameNew: string
        urlOld: string | null
        urlNew: string | null
        pushUrlOld: string | null
        pushUrlNew: string | null
      }
      output: ErrorResult
    }
    'git.deleteRemote': {
      input: { repo: string; name: string }
      output: ErrorResult
    }
    'git.pruneRemote': {
      input: { repo: string; name: string }
      output: ErrorResult
    }
    'git.fetch': {
      input: { repo: string; name: string | null; prune: boolean; pruneTags: boolean }
      output: ErrorResult
    }
    'git.checkoutBranch': {
      input: {
        repo: string
        branchName: string
        remoteBranch: string | null
        pullAfterwards: {
          branchName: string
          remote: string
          createNewCommit: boolean
          squash: boolean
        } | null
      }
      output: MultiErrorResult
    }
    'git.createBranch': {
      input: { repo: string; branchName: string; commitHash: string; checkout: boolean; force: boolean }
      output: MultiErrorResult
    }
    'git.renameBranch': {
      input: { repo: string; oldName: string; newName: string }
      output: ErrorResult
    }
    'git.deleteBranch': {
      input: { repo: string; branchName: string; forceDelete: boolean; deleteOnRemotes: string[] }
      output: MultiErrorResult
    }
    'git.deleteRemoteBranch': {
      input: { repo: string; branchName: string; remote: string }
      output: ErrorResult
    }
    'git.fetchIntoLocalBranch': {
      input: { repo: string; remote: string; remoteBranch: string; localBranch: string; force: boolean }
      output: ErrorResult
    }
    'git.pullBranch': {
      input: { repo: string; branchName: string; remote: string; createNewCommit: boolean; squash: boolean }
      output: ErrorResult
    }
    'git.pushBranch': {
      input: { repo: string; branchName: string; remotes: string[]; setUpstream: boolean; mode: PushMode }
      output: MultiErrorResult
    }
    'git.merge': {
      input: {
        repo: string
        obj: string
        actionOn: 'Branch' | 'Remote-tracking Branch' | 'Commit'
        createNewCommit: boolean
        squash: boolean
        noCommit: boolean
      }
      output: ErrorResult
    }
    'git.rebase': {
      input: {
        repo: string
        obj: string
        actionOn: 'Branch' | 'Commit'
        ignoreDate: boolean
        interactive: boolean
      }
      output: ErrorResult
    }
    'git.checkoutCommit': {
      input: { repo: string; commitHash: string }
      output: ErrorResult
    }
    'git.cherrypickCommit': {
      input: { repo: string; commitHash: string; parentIndex: number; recordOrigin: boolean; noCommit: boolean }
      output: ErrorResult
    }
    'git.revertCommit': {
      input: { repo: string; commitHash: string; parentIndex: number }
      output: ErrorResult
    }
    'git.dropCommit': {
      input: { repo: string; commitHash: string }
      output: ErrorResult
    }
    'git.resetToCommit': {
      input: { repo: string; commit: string; resetMode: ResetMode }
      output: ErrorResult
    }
    'git.addTag': {
      input: {
        repo: string
        tagName: string
        commitHash: string
        type: TagType
        message: string
        force: boolean
        pushToRemote: string | null
      }
      output: MultiErrorResult
    }
    'git.deleteTag': {
      input: { repo: string; tagName: string; deleteOnRemote: string | null }
      output: ErrorResult
    }
    'git.pushTag': {
      input: { repo: string; tagName: string; remotes: string[] }
      output: MultiErrorResult
    }
    'git.pushStash': {
      input: { repo: string; message: string; includeUntracked: boolean }
      output: ErrorResult
    }
    'git.applyStash': {
      input: { repo: string; selector: string; reinstateIndex: boolean }
      output: ErrorResult
    }
    'git.popStash': {
      input: { repo: string; selector: string; reinstateIndex: boolean }
      output: ErrorResult
    }
    'git.dropStash': {
      input: { repo: string; selector: string }
      output: ErrorResult
    }
    'git.branchFromStash': {
      input: { repo: string; selector: string; branchName: string }
      output: ErrorResult
    }
    'git.cleanUntrackedFiles': {
      input: { repo: string; directories: boolean }
      output: ErrorResult
    }
    'git.editUserDetails': {
      input: {
        repo: string
        name: string
        email: string
        location: GitConfigLocation
        deleteLocalName: boolean
        deleteLocalEmail: boolean
      }
      output: MultiErrorResult
    }
    'git.deleteUserDetails': {
      input: { repo: string; name: boolean; email: boolean; location: GitConfigLocation }
      output: MultiErrorResult
    }
  }

  interface PluginPanelEvents {
    'repo.changed': { root: string }
    'repos.updated': { activeRepo: string | null; workspaceSwitched: boolean }
    'config.changed': { config: GraphPluginConfig }
    'action.fetch': { repo: string | null }
    'codeReviews.cleared': Record<string, never>
  }
}
