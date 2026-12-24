import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  DEFAULT_GRAPH_COLOURS,
  defaultGlobalViewState,
  defaultRepoState,
  type CodeReview,
  type CommitDetailsLocation,
  type CommitOrdering,
  type DateFormat,
  type DateType,
  type FileViewType,
  type GlobalViewState,
  type GraphPluginConfig,
  type GraphStyle,
  type GraphUncommittedStyle,
  type RefLabelAlignment,
  type RepoState,
  type SpaceSubstitution
} from '../shared/protocol.ts'

const KEY_GLOBAL_STATE = 'gitGraph.globalViewState'
const KEY_REPO_STATES = 'gitGraph.repoStates'
const KEY_LAST_ACTIVE_REPO = 'gitGraph.lastActiveRepo'
const KEY_CODE_REVIEWS = 'gitGraph.codeReviews'
const CODE_REVIEW_TTL_MS = 90 * 24 * 60 * 60 * 1000

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

export function parseGraphColours(raw: unknown): string[] {
  if (typeof raw !== 'string') return [...DEFAULT_GRAPH_COLOURS]
  const parsed = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => HEX_COLOR_RE.test(s))
  return parsed.length > 0 ? parsed : [...DEFAULT_GRAPH_COLOURS]
}

export async function readPluginConfig(orca: OrcaWorkerApi): Promise<GraphPluginConfig> {
  const get = async <T>(key: string, fallback: T): Promise<T> => {
    try {
      const val = await orca.settings.get(key)
      return (val === undefined || val === null ? fallback : val) as T
    } catch {
      return fallback
    }
  }

  return {
    gitPath: (await get<string>('gitPath', 'git')).trim() || 'git',
    graphStyle: (await get<GraphStyle>('graphStyle', 'rounded')) === 'angular' ? 'angular' : 'rounded',
    graphColours: parseGraphColours(await get<string>('graphColours', DEFAULT_GRAPH_COLOURS.join(','))),
    graphUncommittedChanges:
      (await get<GraphUncommittedStyle>('graphUncommittedChanges', 'open-circle-at-uncommitted')) ===
      'open-circle-at-checked-out'
        ? 'open-circle-at-checked-out'
        : 'open-circle-at-uncommitted',
    dateFormat: await get<DateFormat>('dateFormat', 'Date & Time'),
    dateType: await get<DateType>('dateType', 'Author Date'),
    referenceLabelAlignment: await get<RefLabelAlignment>('referenceLabelAlignment', 'Normal'),
    combineLocalAndRemoteBranchLabels: await get<boolean>('combineLocalAndRemoteBranchLabels', true),
    commitDetailsLocation: await get<CommitDetailsLocation>('commitDetailsLocation', 'Inline'),
    commitDetailsAutoCenter: await get<boolean>('commitDetailsAutoCenter', true),
    defaultFileViewType: await get<FileViewType>('defaultFileViewType', 'File Tree'),
    compactFolders: await get<boolean>('compactFolders', true),
    commitOrdering: await get<CommitOrdering>('commitOrdering', 'date'),
    initialLoadCommits: Math.max(20, Math.min(5000, Number(await get<number>('initialLoadCommits', 300)) || 300)),
    loadMoreCommits: Math.max(20, Math.min(2000, Number(await get<number>('loadMoreCommits', 100)) || 100)),
    loadMoreCommitsAutomatically: await get<boolean>('loadMoreCommitsAutomatically', true),
    muteMergeCommits: await get<boolean>('muteMergeCommits', true),
    muteCommitsNotAncestorsOfHead: await get<boolean>('muteCommitsNotAncestorsOfHead', false),
    showRemoteBranches: await get<boolean>('showRemoteBranches', true),
    showRemoteHeads: await get<boolean>('showRemoteHeads', true),
    showTags: await get<boolean>('showTags', true),
    showCommitsOnlyReferencedByTags: await get<boolean>('showCommitsOnlyReferencedByTags', true),
    showStashes: await get<boolean>('showStashes', true),
    showUncommittedChanges: await get<boolean>('showUncommittedChanges', true),
    showUntrackedFiles: await get<boolean>('showUntrackedFiles', true),
    showSignatureStatus: await get<boolean>('showSignatureStatus', false),
    useMailmap: await get<boolean>('useMailmap', false),
    fetchAndPrune: await get<boolean>('fetchAndPrune', false),
    fetchAndPruneTags: await get<boolean>('fetchAndPruneTags', false),
    signCommits: await get<boolean>('signCommits', false),
    signTags: await get<boolean>('signTags', false),
    markdown: await get<boolean>('markdown', true),
    enhancedAccessibility: await get<boolean>('enhancedAccessibility', false),
    referenceInputSpaceSubstitution: await get<SpaceSubstitution>('referenceInputSpaceSubstitution', 'None'),
    showStatusBarItem: await get<boolean>('showStatusBarItem', true)
  }
}

export class PluginStateStore {
  private readonly orca: OrcaWorkerApi

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
  }

  private async readJson<T>(key: string, fallback: T): Promise<T> {
    try {
      const value = await this.orca.storage.get(key)
      if (value === null || value === undefined) return fallback
      return value as unknown as T
    } catch {
      return fallback
    }
  }

  private async writeJson(key: string, value: unknown): Promise<void> {
    try {
      await this.orca.storage.set(key, value as JsonValue)
    } catch {
      // ignore storage write failures in degraded mode
    }
  }

  async getGlobalViewState(): Promise<GlobalViewState> {
    const defaults = defaultGlobalViewState()
    const saved = await this.readJson<Partial<GlobalViewState>>(KEY_GLOBAL_STATE, {})
    return {
      alwaysAcceptCheckoutCommit:
        typeof saved.alwaysAcceptCheckoutCommit === 'boolean'
          ? saved.alwaysAcceptCheckoutCommit
          : defaults.alwaysAcceptCheckoutCommit,
      commitDetailsViewHeight:
        typeof saved.commitDetailsViewHeight === 'number' && saved.commitDetailsViewHeight >= 120
          ? saved.commitDetailsViewHeight
          : defaults.commitDetailsViewHeight,
      commitDetailsViewSplitRatio:
        typeof saved.commitDetailsViewSplitRatio === 'number' &&
        saved.commitDetailsViewSplitRatio >= 0.15 &&
        saved.commitDetailsViewSplitRatio <= 0.85
          ? saved.commitDetailsViewSplitRatio
          : defaults.commitDetailsViewSplitRatio,
      columnVisibility: {
        Date: typeof saved.columnVisibility?.Date === 'boolean' ? saved.columnVisibility.Date : true,
        Author: typeof saved.columnVisibility?.Author === 'boolean' ? saved.columnVisibility.Author : true,
        Commit: typeof saved.columnVisibility?.Commit === 'boolean' ? saved.columnVisibility.Commit : true
      },
      customBranchGlobPatterns: Array.isArray(saved.customBranchGlobPatterns)
        ? saved.customBranchGlobPatterns.filter(
            (p) => p && typeof p.name === 'string' && typeof p.glob === 'string' && p.name && p.glob
          )
        : []
    }
  }

  async setGlobalViewState(state: GlobalViewState): Promise<void> {
    await this.writeJson(KEY_GLOBAL_STATE, state)
  }

  async getLastActiveRepo(): Promise<string | null> {
    const val = await this.readJson<string | null>(KEY_LAST_ACTIVE_REPO, null)
    return typeof val === 'string' && val.length > 0 ? val : null
  }

  async setLastActiveRepo(repo: string | null): Promise<void> {
    await this.writeJson(KEY_LAST_ACTIVE_REPO, repo)
  }

  async getAllRepoStates(): Promise<Record<string, RepoState>> {
    const saved = await this.readJson<Record<string, Partial<RepoState>>>(KEY_REPO_STATES, {})
    const out: Record<string, RepoState> = {}
    for (const [root, partial] of Object.entries(saved)) {
      out[root] = { ...defaultRepoState(), ...partial }
    }
    return out
  }

  async getRepoState(repo: string): Promise<RepoState> {
    const all = await this.getAllRepoStates()
    return all[repo] ?? defaultRepoState()
  }

  async setRepoState(repo: string, state: RepoState): Promise<void> {
    const all = await this.getAllRepoStates()
    all[repo] = { ...defaultRepoState(), ...state }
    await this.writeJson(KEY_REPO_STATES, all)
  }

  private async getAllCodeReviews(): Promise<Record<string, Record<string, CodeReview>>> {
    const saved = await this.readJson<Record<string, Record<string, CodeReview>>>(KEY_CODE_REVIEWS, {})
    const now = Date.now()
    let pruned = false
    for (const repo of Object.keys(saved)) {
      const repoReviews = saved[repo]
      if (!repoReviews || typeof repoReviews !== 'object') {
        delete saved[repo]
        pruned = true
        continue
      }
      for (const id of Object.keys(repoReviews)) {
        if (now - (repoReviews[id]?.lastActive ?? 0) > CODE_REVIEW_TTL_MS) {
          delete repoReviews[id]
          pruned = true
        }
      }
      if (Object.keys(repoReviews).length === 0) {
        delete saved[repo]
        pruned = true
      }
    }
    if (pruned) {
      await this.writeJson(KEY_CODE_REVIEWS, saved)
    }
    return saved
  }

  async getCodeReview(repo: string, id: string): Promise<CodeReview | null> {
    const all = await this.getAllCodeReviews()
    return all[repo]?.[id] ?? null
  }

  async startCodeReview(
    repo: string,
    id: string,
    files: string[],
    lastViewedFile: string | null
  ): Promise<CodeReview> {
    const all = await this.getAllCodeReviews()
    if (!all[repo]) all[repo] = {}
    const review: CodeReview = {
      id,
      lastActive: Date.now(),
      lastViewedFile,
      remainingFiles: [...files]
    }
    all[repo][id] = review
    await this.writeJson(KEY_CODE_REVIEWS, all)
    return review
  }

  async updateCodeReview(
    repo: string,
    id: string,
    remainingFiles: string[],
    lastViewedFile: string | null
  ): Promise<string | null> {
    const all = await this.getAllCodeReviews()
    const existing = all[repo]?.[id]
    if (!existing) return null
    existing.remainingFiles = [...remainingFiles]
    existing.lastViewedFile = lastViewedFile
    existing.lastActive = Date.now()
    await this.writeJson(KEY_CODE_REVIEWS, all)
    return null
  }

  async endCodeReview(repo: string, id: string): Promise<void> {
    const all = await this.getAllCodeReviews()
    if (all[repo]?.[id]) {
      delete all[repo][id]
      if (Object.keys(all[repo]).length === 0) delete all[repo]
      await this.writeJson(KEY_CODE_REVIEWS, all)
    }
  }

  async endAllCodeReviews(): Promise<number> {
    const all = await this.getAllCodeReviews()
    let count = 0
    for (const repo of Object.keys(all)) {
      count += Object.keys(all[repo]).length
    }
    await this.writeJson(KEY_CODE_REVIEWS, {})
    return count
  }
}
