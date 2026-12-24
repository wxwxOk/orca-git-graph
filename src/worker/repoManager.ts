import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  defaultRepoState,
  type DiffAnchor,
  type GraphTabAnchor,
  type RepoEntry,
  type RepoState
} from '../shared/protocol.ts'
import type { GitRunner } from './git.ts'
import type { PluginStateStore } from './state.ts'

export const GRAPH_ANCHOR_FILE = '.orca-git-graph.gitgraph'
export const DIFF_ANCHOR_DIR = '.orca-git-graph-diffs'

export interface ListedWorkspace {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  hostId: string | null
}

function isLocalHost(hostId: string | null | undefined): boolean {
  return !hostId || hostId === 'local'
}

export class RepoManager {
  private readonly orca: OrcaWorkerApi
  private readonly git: GitRunner
  private readonly stateStore: PluginStateStore
  private knownRepos = new Map<string, RepoEntry>()

  constructor(orca: OrcaWorkerApi, git: GitRunner, stateStore: PluginStateStore) {
    this.orca = orca
    this.git = git
    this.stateStore = stateStore
  }

  async resolveRepoRoot(candidatePath: string): Promise<string | null> {
    if (!candidatePath || !existsSync(candidatePath)) return null
    try {
      const top = (await this.git.out(['rev-parse', '--show-toplevel'], candidatePath)).trim()
      return top ? resolve(top) : null
    } catch {
      return null
    }
  }

  private async discoverSubmodules(repoRoot: string): Promise<string[]> {
    const gitmodulesPath = join(repoRoot, '.gitmodules')
    if (!existsSync(gitmodulesPath)) return []
    try {
      const content = readFileSync(gitmodulesPath, 'utf8')
      const lines = content.split(/\r?\n/)
      const out: string[] = []
      let inSubmodule = false
      for (const line of lines) {
        if (/^\s*\[.*\]\s*$/.test(line)) {
          inSubmodule = /^\s*\[submodule\s+"[^"]+"\]\s*$/.test(line)
          continue
        }
        if (inSubmodule) {
          const m = line.match(/^\s*path\s*=\s*(.+?)\s*$/)
          if (m) {
            const subRoot = await this.resolveRepoRoot(join(repoRoot, m[1]))
            if (subRoot && subRoot !== repoRoot && !out.includes(subRoot)) {
              out.push(subRoot)
            }
          }
        }
      }
      return out
    } catch {
      return []
    }
  }

  private loadExportedRepoConfig(repoRoot: string): Partial<RepoState> | null {
    const file = join(repoRoot, '.vscode', 'vscode-git-graph.json')
    if (!existsSync(file)) return null
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object') return null
      const patch: Partial<RepoState> = {}
      if (parsed.issueLinkingConfig && typeof parsed.issueLinkingConfig.issue === 'string' && typeof parsed.issueLinkingConfig.url === 'string') {
        patch.issueLinkingConfig = {
          issue: parsed.issueLinkingConfig.issue,
          url: parsed.issueLinkingConfig.url
        }
      }
      if (parsed.pullRequestConfig && typeof parsed.pullRequestConfig === 'object') {
        patch.pullRequestConfig = parsed.pullRequestConfig
      }
      return patch
    } catch {
      return null
    }
  }

  async discoverRepos(preferRoot?: string, preferWorkspaceId?: string): Promise<{
    repos: RepoEntry[]
    activeRepo: string | null
  }> {
    let workspaces: ListedWorkspace[] = []
    try {
      const list = await this.orca.host.call('workspace.list', {})
      workspaces = list.workspaces.filter((w) => isLocalHost(w.hostId))
    } catch {
      workspaces = []
    }

    let focusedWorkspaceId: string | null = preferWorkspaceId ?? null
    let focusedDisplayName: string | null = null
    let focusedBranch: string | null = null
    if (!focusedWorkspaceId) {
      try {
        const ctx = await this.orca.host.call('workspace.readContext', {})
        if (ctx?.workspaceId) focusedWorkspaceId = ctx.workspaceId
        if (ctx?.displayName) focusedDisplayName = ctx.displayName
        if (ctx?.branch) focusedBranch = ctx.branch
      } catch {
        // ignore
      }
    }

    const savedStates = await this.stateStore.getAllRepoStates()
    const nextMap = new Map<string, RepoEntry>()
    let focusedRepoRoot: string | null = null

    const register = async (dir: string, workspaceId: string | null, workspaceName: string, isFocused: boolean) => {
      const root = await this.resolveRepoRoot(dir)
      if (!root) return
      if (isFocused && !focusedRepoRoot) focusedRepoRoot = root
      if (!nextMap.has(root)) {
        const exported = this.loadExportedRepoConfig(root)
        const stored = savedStates[root]
        const state: RepoState = {
          ...defaultRepoState(),
          ...(exported ?? {}),
          ...(stored ?? {})
        }
        nextMap.set(root, {
          root,
          workspaceId,
          workspaceName: workspaceName || basename(root),
          state
        })
      }
      const submodules = await this.discoverSubmodules(root)
      for (const subRoot of submodules) {
        if (!nextMap.has(subRoot)) {
          const stored = savedStates[subRoot]
          nextMap.set(subRoot, {
            root: subRoot,
            workspaceId,
            workspaceName: basename(subRoot),
            state: { ...defaultRepoState(), ...(stored ?? {}) }
          })
        }
      }
    }

    for (const ws of workspaces) {
      const matchesById = focusedWorkspaceId !== null && ws.id === focusedWorkspaceId
      const matchesByContext =
        focusedWorkspaceId === null &&
        focusedDisplayName !== null &&
        (ws.name === focusedDisplayName || ws.project === focusedDisplayName) &&
        (!focusedBranch || !ws.branch || ws.branch === focusedBranch)
      const isFocused = matchesById || matchesByContext
      const displayName = ws.project ? `${ws.project} (${ws.name})` : ws.name
      await register(ws.path, ws.id, displayName, isFocused)
    }

    if (preferRoot && !nextMap.has(preferRoot)) {
      await register(preferRoot, preferWorkspaceId ?? null, basename(preferRoot), false)
    }

    this.knownRepos = nextMap
    const repos = Array.from(nextMap.values())

    let activeRepo: string | null = null
    if (preferRoot && nextMap.has(preferRoot)) {
      activeRepo = preferRoot
    } else if (focusedRepoRoot && nextMap.has(focusedRepoRoot)) {
      activeRepo = focusedRepoRoot
    } else {
      const last = await this.stateStore.getLastActiveRepo()
      if (last && nextMap.has(last)) {
        activeRepo = last
      } else if (repos.length > 0) {
        activeRepo = repos[0].root
      }
    }

    return { repos, activeRepo }
  }

  async ensureValidRepo(repoRoot: string): Promise<string> {
    if (!repoRoot || typeof repoRoot !== 'string') {
      throw new Error('Repository path is required.')
    }
    const normalized = resolve(repoRoot)
    if (this.knownRepos.has(normalized)) return normalized
    const resolved = await this.resolveRepoRoot(normalized)
    if (!resolved || resolved !== normalized) {
      throw new Error(`Not a valid Git repository: ${repoRoot}`)
    }
    const state = await this.stateStore.getRepoState(resolved)
    this.knownRepos.set(resolved, {
      root: resolved,
      workspaceId: null,
      workspaceName: basename(resolved),
      state
    })
    return resolved
  }

  getWorkspaceIdForRepo(repoRoot: string): string | null {
    return this.knownRepos.get(resolve(repoRoot))?.workspaceId ?? null
  }

  async findWorkspaceForRepo(repoRoot: string, preferWorkspaceId?: string | null): Promise<{ id: string; path: string } | null> {
    const normalized = resolve(repoRoot)
    try {
      const { workspaces } = await this.orca.host.call('workspace.list', {})
      const local = workspaces.filter((w) => isLocalHost(w.hostId))
      if (preferWorkspaceId) {
        const hit = local.find((w) => w.id === preferWorkspaceId)
        if (hit) return { id: hit.id, path: hit.path }
      }
      const exact = local.find((w) => resolve(w.path) === normalized)
      if (exact) return { id: exact.id, path: exact.path }
      const parent = local.find((w) => {
        const p = resolve(w.path)
        return normalized.startsWith(p + '/') || p.startsWith(normalized + '/')
      })
      if (parent) return { id: parent.id, path: parent.path }
      const ctx = await this.orca.host.call('workspace.readContext', {})
      if (ctx?.workspaceId) {
        const focused = local.find((w) => w.id === ctx.workspaceId)
        if (focused) return { id: focused.id, path: focused.path }
      }
      return local[0] ? { id: local[0].id, path: local[0].path } : null
    } catch {
      return null
    }
  }

  async ensureGitExclude(repoRoot: string, pattern: string): Promise<void> {
    try {
      const rel = (await this.git.out(['rev-parse', '--git-path', 'info/exclude'], repoRoot)).trim()
      const excludeFile = resolve(repoRoot, rel)
      const current = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
      const lines = current.split(/\r?\n/)
      if (lines.includes(pattern)) return
      mkdirSync(dirname(excludeFile), { recursive: true })
      const prefix = current.length > 0 && !current.endsWith('\n') ? '\n' : ''
      appendFileSync(excludeFile, `${prefix}${pattern}\n`, 'utf8')
    } catch {
      // ignore exclude failures
    }
  }

  async openGraphEditorTab(preferRepo?: string, preferWorkspaceId?: string): Promise<{ ok: boolean; error: string | null }> {
    const { repos, activeRepo } = await this.discoverRepos(preferRepo, preferWorkspaceId)
    const targetRoot = preferRepo && repos.some((r) => r.root === resolve(preferRepo))
      ? resolve(preferRepo)
      : activeRepo
    if (!targetRoot) {
      return { ok: false, error: 'No Git repository found in the current Orca workspace.' }
    }
    const ws = await this.findWorkspaceForRepo(targetRoot, preferWorkspaceId ?? this.getWorkspaceIdForRepo(targetRoot))
    if (!ws) {
      return { ok: false, error: 'Could not locate an Orca workspace for this repository.' }
    }
    const anchor: GraphTabAnchor = { root: targetRoot, workspaceId: ws.id }
    const anchorPath = join(ws.path, GRAPH_ANCHOR_FILE)
    writeFileSync(anchorPath, `${JSON.stringify(anchor, null, 2)}\n`, 'utf8')
    await this.ensureGitExclude(targetRoot, GRAPH_ANCHOR_FILE)
    await this.orca.host.call('editor.open', { workspaceId: ws.id, path: GRAPH_ANCHOR_FILE })
    return { ok: true, error: null }
  }

  async openDiffEditorTab(anchor: DiffAnchor): Promise<{ ok: boolean; error: string | null }> {
    const repoRoot = await this.ensureValidRepo(anchor.root)
    const ws = await this.findWorkspaceForRepo(repoRoot, anchor.workspaceId ?? this.getWorkspaceIdForRepo(repoRoot))
    if (!ws) {
      return { ok: false, error: 'Could not locate an Orca workspace for this repository.' }
    }
    const safeBase = basename(anchor.newFilePath || anchor.oldFilePath || 'file').replace(/[^a-zA-Z0-9._-]/g, '_')
    const digest = createHash('sha1')
      .update(`${anchor.mode}:${anchor.fromHash}:${anchor.toHash}:${anchor.oldFilePath}:${anchor.newFilePath}`)
      .digest('hex')
      .slice(0, 10)
    const suffix = anchor.mode === 'revision' ? `${anchor.toHash.slice(0, 7)}` : `${digest}`
    const relPath = `${DIFF_ANCHOR_DIR}/${safeBase}.${suffix}.gitgraph-diff`
    const fullPath = join(ws.path, relPath)
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, `${JSON.stringify({ ...anchor, root: repoRoot, workspaceId: ws.id }, null, 2)}\n`, 'utf8')
    await this.ensureGitExclude(repoRoot, `${DIFF_ANCHOR_DIR}/`)
    await this.orca.host.call('editor.open', { workspaceId: ws.id, path: relPath })
    return { ok: true, error: null }
  }
}
