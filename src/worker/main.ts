import { existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { UNCOMMITTED_HASH, type GraphPluginConfig } from '../shared/protocol.ts'
import { GitDataSource } from './dataSource.ts'
import { GitRunner } from './git.ts'
import { RepoManager } from './repoManager.ts'
import { PluginStateStore, readPluginConfig } from './state.ts'
import { createRepoWatcher, type RepoWatcherHandle } from './watcher.ts'

const PLUGIN_VERSION = '1.0.0'

let watchers = new Map<string, RepoWatcherHandle>()
let disposables: Disposable[] = []

function shellEscape(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  let config: GraphPluginConfig = await readPluginConfig(orca)
  const git = new GitRunner(config.gitPath)
  const stateStore = new PluginStateStore(orca)
  const dataSource = new GitDataSource(git, config)
  const repoManager = new RepoManager(orca, git, stateStore)

  const syncStatusBar = async () => {
    try {
      await orca.host.call('statusBar.update', {
        id: 'git-graph',
        text: 'Git Graph',
        icon: 'branch',
        tooltip: 'View Git Graph',
        visible: config.showStatusBarItem
      })
    } catch {
      // Status bar may not be available in headless test hosts
    }
  }
  await syncStatusBar()

  const ensureWatching = async (repoRoot: string): Promise<boolean> => {
    if (watchers.has(repoRoot)) return true
    const handle = await createRepoWatcher(git, repoRoot, () => {
      orca.panels.post('repo.changed', { root: repoRoot })
    })
    if (handle) {
      watchers.set(repoRoot, handle)
      return true
    }
    return false
  }

  const withMutation = async <T>(repoRoot: string, fn: (validRepo: string) => Promise<T>): Promise<T> => {
    const valid = await repoManager.ensureValidRepo(repoRoot)
    const watcher = watchers.get(valid)
    watcher?.mute()
    try {
      return await fn(valid)
    } finally {
      watcher?.unmute()
      orca.panels.post('repo.changed', { root: valid })
    }
  }

  const launchTerminalCommand = async (
    repoRoot: string,
    title: string,
    command?: string
  ): Promise<string | null> => {
    const valid = await repoManager.ensureValidRepo(repoRoot)
    const ws = await repoManager.findWorkspaceForRepo(valid)
    if (!ws) return 'Could not find an Orca workspace for this repository.'
    const fullCommand =
      command && resolve(ws.path) !== valid
        ? `cd ${shellEscape(valid)} && ${command}`
        : command ?? (resolve(ws.path) !== valid ? `cd ${shellEscape(valid)}` : undefined)
    try {
      const { terminalId } = await orca.host.call('terminal.create', {
        workspaceId: ws.id,
        title,
        ...(fullCommand ? { command: fullCommand } : {})
      })
      try {
        await orca.host.call('terminal.focus', { terminalId })
      } catch {
        // Focusing terminal is desktop-only
      }
      return null
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }

  // ---- Settings & Workspace Events ----

  disposables.push(
    orca.settings.onDidChange(async () => {
      config = await readPluginConfig(orca)
      dataSource.updateConfig(config)
      await syncStatusBar()
      orca.panels.post('config.changed', { config })
    })
  )

  let lastFocusedWorkspaceKey: string | null = null
  const workspaceKeyFromContext = (
    ctx: { workspaceId?: string; branch: string; displayName: string } | null | undefined
  ): string | null => {
    if (!ctx) return null
    return ctx.workspaceId ?? `${ctx.displayName}:${ctx.branch}`
  }

  try {
    const initialCtx = await orca.host.call('workspace.readContext', {})
    lastFocusedWorkspaceKey = workspaceKeyFromContext(initialCtx)
  } catch {
    // ignore
  }

  const notifyReposUpdated = async (options: { preferWorkspaceId?: string; workspaceSwitched: boolean }) => {
    const { activeRepo } = await repoManager.discoverRepos(undefined, options.preferWorkspaceId)
    if (options.workspaceSwitched && activeRepo) {
      await stateStore.setLastActiveRepo(activeRepo)
      await ensureWatching(activeRepo)
    }
    orca.panels.post('repos.updated', {
      activeRepo,
      workspaceSwitched: options.workspaceSwitched
    })
  }

  disposables.push(
    orca.events.on('workspace.changed', async (payload) => {
      const nextKey = workspaceKeyFromContext(payload.context)
      if (!nextKey || nextKey === lastFocusedWorkspaceKey) return
      lastFocusedWorkspaceKey = nextKey
      await notifyReposUpdated({
        preferWorkspaceId: payload.context?.workspaceId,
        workspaceSwitched: true
      })
    }),
    orca.events.on('workspace.created', async () => {
      await notifyReposUpdated({ workspaceSwitched: false })
    }),
    orca.events.on('workspace.removed', async () => {
      await notifyReposUpdated({ workspaceSwitched: false })
    })
  )

  // ---- Commands ----

  disposables.push(
    orca.commands.register('view', async () => {
      const res = await repoManager.openGraphEditorTab()
      if (!res.ok) {
        orca.log(`view: ${res.error}`)
        return res.error ?? 'Unable to open Git Graph.'
      }
      return 'Opened Git Graph.'
    }),
    orca.commands.register('fetch', async () => {
      const { activeRepo } = await repoManager.discoverRepos()
      if (!activeRepo) return 'No active Git repository found.'
      const err = await withMutation(activeRepo, (r) =>
        dataSource.fetch(r, null, config.fetchAndPrune, config.fetchAndPrune && config.fetchAndPruneTags)
      )
      orca.panels.post('action.fetch', { repo: activeRepo })
      if (err) {
        try {
          await orca.host.call('notifications.show', { title: 'Git Graph: Fetch Failed', body: err })
        } catch {
          // ignore
        }
        return err
      }
      try {
        await orca.host.call('notifications.show', { title: 'Git Graph', body: 'Fetched from remotes.' })
      } catch {
        // ignore
      }
      return 'Fetched from remotes.'
    }),
    orca.commands.register('end-all-code-reviews', async () => {
      const count = await stateStore.endAllCodeReviews()
      orca.panels.post('codeReviews.cleared', {})
      return count > 0 ? `Ended ${count} active Code Review(s).` : 'No active Code Reviews to end.'
    }),
    orca.commands.register('version', async () => {
      const ver = await git.getVersion()
      return `Git Graph for Orca v${PLUGIN_VERSION} | Git ${ver?.raw ?? 'not found'} | Orca Plugin API ${orca.api.major}.${orca.api.minor}`
    })
  )

  // ---- Query & UI Bridge Handlers ----

  disposables.push(
    orca.panels.handle('graph.init', async (input) => {
      const ver = await git.getVersion()
      if (!ver) {
        return {
          repos: [],
          activeRepo: null,
          config,
          globalState: await stateStore.getGlobalViewState(),
          gitVersion: null,
          error: `Unable to find Git executable ("${config.gitPath}"). Check your Git Graph settings.`
        }
      }
      const { repos, activeRepo } = await repoManager.discoverRepos(input?.preferRoot, input?.preferWorkspaceId)
      if (activeRepo) {
        await stateStore.setLastActiveRepo(activeRepo)
        await ensureWatching(activeRepo)
      }
      return {
        repos,
        activeRepo,
        config,
        globalState: await stateStore.getGlobalViewState(),
        gitVersion: ver.raw,
        error: null
      }
    }),

    orca.panels.handle('graph.loadRepos', async (input) => {
      return repoManager.discoverRepos(input?.preferRoot, input?.preferWorkspaceId)
    }),

    orca.panels.handle('graph.loadRepoInfo', async (input, { signal }) => {
      const valid = await repoManager.resolveRepoRoot(input.repo)
      if (!valid) {
        return { branches: [], head: null, remotes: [], stashes: [], isRepo: false, error: null }
      }
      await stateStore.setLastActiveRepo(valid)
      await ensureWatching(valid)
      const info = await dataSource.getRepoInfo(
        valid,
        input.showRemoteBranches,
        input.showStashes,
        input.hideRemotes,
        signal
      )
      return { ...info, isRepo: true }
    }),

    orca.panels.handle('graph.loadCommits', async (input, { signal }) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      return dataSource.getCommits(
        valid,
        input.branches,
        input.maxCommits,
        input.showTags,
        input.showRemoteBranches,
        input.includeCommitsMentionedByReflogs,
        input.onlyFollowFirstParent,
        input.commitOrdering,
        input.remotes,
        input.hideRemotes,
        input.stashes,
        signal
      )
    }),

    orca.panels.handle('graph.commitDetails', async (input, { signal }) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      const detailsRes =
        input.commitHash === UNCOMMITTED_HASH
          ? await dataSource.getUncommittedDetails(valid, signal)
          : input.stash !== null
            ? await dataSource.getStashDetails(valid, input.commitHash, input.stash, signal)
            : await dataSource.getCommitDetails(valid, input.commitHash, input.hasParents, signal)
      const codeReview =
        input.commitHash !== UNCOMMITTED_HASH ? await stateStore.getCodeReview(valid, input.commitHash) : null
      return { ...detailsRes, codeReview }
    }),

    orca.panels.handle('graph.compareCommits', async (input, { signal }) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      const res = await dataSource.getCommitComparison(valid, input.fromHash, input.toHash, signal)
      const codeReview =
        input.toHash !== UNCOMMITTED_HASH
          ? await stateStore.getCodeReview(valid, `${input.fromHash}-${input.toHash}`)
          : null
      return { ...res, codeReview }
    }),

    orca.panels.handle('graph.tagDetails', async (input, { signal }) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      return dataSource.getTagDetails(valid, input.tagName, signal)
    }),

    orca.panels.handle('graph.loadConfig', async (input, { signal }) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      return dataSource.getConfig(valid, input.remotes, signal)
    }),

    orca.panels.handle('graph.watchRepo', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      return { ok: await ensureWatching(valid) }
    }),

    orca.panels.handle('graph.openTab', async (input) => {
      return repoManager.openGraphEditorTab(input?.repo, input?.workspaceId)
    }),

    orca.panels.handle('graph.openDiff', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      return repoManager.openDiffEditorTab({
        mode: 'diff',
        root: valid,
        workspaceId: repoManager.getWorkspaceIdForRepo(valid),
        fromHash: input.fromHash,
        toHash: input.toHash,
        oldFilePath: input.oldFilePath,
        newFilePath: input.newFilePath,
        status: input.status
      })
    }),

    orca.panels.handle('graph.openRevision', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      return repoManager.openDiffEditorTab({
        mode: 'revision',
        root: valid,
        workspaceId: repoManager.getWorkspaceIdForRepo(valid),
        fromHash: input.hash,
        toHash: input.hash,
        oldFilePath: input.filePath,
        newFilePath: input.filePath,
        status: 'M'
      })
    }),

    orca.panels.handle('graph.openDiffWithWorking', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      let workingPath = input.filePath
      if (!existsSync(join(valid, workingPath))) {
        const renamed = await dataSource.getNewPathOfRenamedFile(valid, input.hash, input.filePath)
        if (renamed) workingPath = renamed
      }
      if (!existsSync(join(valid, workingPath))) {
        return { ok: false, error: `Working tree file does not exist: ${workingPath}` }
      }
      return repoManager.openDiffEditorTab({
        mode: 'diff',
        root: valid,
        workspaceId: repoManager.getWorkspaceIdForRepo(valid),
        fromHash: input.hash,
        toHash: UNCOMMITTED_HASH,
        oldFilePath: input.filePath,
        newFilePath: workingPath,
        status: input.filePath === workingPath ? 'M' : 'R'
      })
    }),

    orca.panels.handle('graph.openFile', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      let targetFile = input.filePath
      if (!existsSync(join(valid, targetFile)) && input.hash) {
        const renamed = await dataSource.getNewPathOfRenamedFile(valid, input.hash, input.filePath)
        if (renamed) targetFile = renamed
      }
      const absTarget = resolve(valid, targetFile)
      if (!existsSync(absTarget)) {
        return { ok: false, error: `File does not exist in working tree: ${targetFile}` }
      }
      const ws = await repoManager.findWorkspaceForRepo(valid)
      if (!ws) return { ok: false, error: 'Could not locate an Orca workspace for this repository.' }
      const relToWs = relative(resolve(ws.path), absTarget)
      try {
        await orca.host.call('editor.open', { workspaceId: ws.id, path: relToWs })
        return { ok: true, error: null }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }),

    orca.panels.handle('graph.openExternalDirDiff', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      if (input.isGui) {
        const err = await dataSource.openExternalDirDiffGui(valid, input.fromHash, input.toHash)
        return { error: err }
      }
      const range =
        input.fromHash === input.toHash
          ? input.toHash === UNCOMMITTED_HASH
            ? 'HEAD'
            : `${input.toHash}^..${input.toHash}`
          : input.toHash === UNCOMMITTED_HASH
            ? input.fromHash
            : `${input.fromHash}..${input.toHash}`
      const cmd = `${shellEscape(git.getGitPath())} difftool --dir-diff ${shellEscape(range)}`
      return { error: await launchTerminalCommand(valid, 'Git External Diff', cmd) }
    }),

    orca.panels.handle('graph.openTerminal', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      return { error: await launchTerminalCommand(valid, input.name ?? 'Git Graph Terminal', input.command) }
    }),

    orca.panels.handle('graph.viewScm', async () => {
      try {
        await orca.host.call('commands.run', { action: 'sidebar.sourceControl.toggle' })
        return { error: null }
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      }
    }),

    orca.panels.handle('graph.readDiff', async (input, { signal }) => {
      const valid = await repoManager.ensureValidRepo(input.root)
      return dataSource.readFileDiff({ ...input, root: valid }, signal)
    }),

    orca.panels.handle('graph.createArchive', async (input, { signal }) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      return dataSource.createArchive(valid, input.ref, input.format, signal)
    }),

    orca.panels.handle('graph.exportRepoConfig', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      const state = await stateStore.getRepoState(valid)
      const payload: Record<string, unknown> = {}
      if (state.issueLinkingConfig) payload.issueLinkingConfig = state.issueLinkingConfig
      if (state.pullRequestConfig) payload.pullRequestConfig = state.pullRequestConfig
      return {
        content: `${JSON.stringify(payload, null, 2)}\n`,
        suggestedName: 'vscode-git-graph.json',
        error: null
      }
    }),

    orca.panels.handle('graph.setRepoState', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      await stateStore.setRepoState(valid, input.state)
      return { ok: true }
    }),

    orca.panels.handle('graph.setGlobalState', async (input) => {
      await stateStore.setGlobalViewState(input.state)
      return { ok: true }
    }),

    orca.panels.handle('graph.startCodeReview', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      const codeReview = await stateStore.startCodeReview(valid, input.id, input.files, input.lastViewedFile)
      return { codeReview, error: null }
    }),

    orca.panels.handle('graph.updateCodeReview', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      return {
        error: await stateStore.updateCodeReview(valid, input.id, input.remainingFiles, input.lastViewedFile)
      }
    }),

    orca.panels.handle('graph.endCodeReview', async (input) => {
      const valid = await repoManager.ensureValidRepo(input.repo)
      await stateStore.endCodeReview(valid, input.id)
      return { ok: true }
    })
  )

  // ---- Git Mutation Handlers ----

  disposables.push(
    orca.panels.handle('git.addRemote', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.addRemote(r, input.name, input.url, input.pushUrl, input.fetch)
      )
    })),

    orca.panels.handle('git.editRemote', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.editRemote(
          r,
          input.nameOld,
          input.nameNew,
          input.urlOld,
          input.urlNew,
          input.pushUrlOld,
          input.pushUrlNew
        )
      )
    })),

    orca.panels.handle('git.deleteRemote', async (input) => ({
      error: await withMutation(input.repo, (r) => dataSource.deleteRemote(r, input.name))
    })),

    orca.panels.handle('git.pruneRemote', async (input) => ({
      error: await withMutation(input.repo, (r) => dataSource.pruneRemote(r, input.name))
    })),

    orca.panels.handle('git.fetch', async (input) => ({
      error: await withMutation(input.repo, (r) => dataSource.fetch(r, input.name, input.prune, input.pruneTags))
    })),

    orca.panels.handle('git.checkoutBranch', async (input) => ({
      errors: await withMutation(input.repo, async (r) => {
        const errors: (string | null)[] = [
          await dataSource.checkoutBranch(r, input.branchName, input.remoteBranch)
        ]
        if (errors[0] === null && input.pullAfterwards !== null) {
          errors.push(
            await dataSource.pullBranch(
              r,
              input.pullAfterwards.branchName,
              input.pullAfterwards.remote,
              input.pullAfterwards.createNewCommit,
              input.pullAfterwards.squash
            )
          )
        }
        return errors
      })
    })),

    orca.panels.handle('git.createBranch', async (input) => ({
      errors: await withMutation(input.repo, (r) =>
        dataSource.createBranch(r, input.branchName, input.commitHash, input.checkout, input.force)
      )
    })),

    orca.panels.handle('git.renameBranch', async (input) => ({
      error: await withMutation(input.repo, (r) => dataSource.renameBranch(r, input.oldName, input.newName))
    })),

    orca.panels.handle('git.deleteBranch', async (input) => ({
      errors: await withMutation(input.repo, async (r) => {
        const errors: (string | null)[] = [
          await dataSource.deleteBranch(r, input.branchName, input.forceDelete)
        ]
        if (errors[0] === null) {
          for (const remote of input.deleteOnRemotes) {
            errors.push(await dataSource.deleteRemoteBranch(r, input.branchName, remote))
          }
        }
        return errors
      })
    })),

    orca.panels.handle('git.deleteRemoteBranch', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.deleteRemoteBranch(r, input.branchName, input.remote)
      )
    })),

    orca.panels.handle('git.fetchIntoLocalBranch', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.fetchIntoLocalBranch(r, input.remote, input.remoteBranch, input.localBranch, input.force)
      )
    })),

    orca.panels.handle('git.pullBranch', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.pullBranch(r, input.branchName, input.remote, input.createNewCommit, input.squash)
      )
    })),

    orca.panels.handle('git.pushBranch', async (input) => ({
      errors: await withMutation(input.repo, (r) =>
        dataSource.pushBranchToMultipleRemotes(r, input.branchName, input.remotes, input.setUpstream, input.mode)
      )
    })),

    orca.panels.handle('git.merge', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.merge(r, input.obj, input.actionOn, input.createNewCommit, input.squash, input.noCommit)
      )
    })),

    orca.panels.handle('git.rebase', async (input) => {
      if (input.interactive) {
        const valid = await repoManager.ensureValidRepo(input.repo)
        const signFlag = config.signCommits ? '-S ' : ''
        const cmd = `${shellEscape(git.getGitPath())} rebase --interactive ${signFlag}${shellEscape(input.obj)}`
        const label = input.actionOn === 'Branch' ? input.obj : input.obj.slice(0, 8)
        return { error: await launchTerminalCommand(valid, `Rebase on "${label}"`, cmd) }
      }
      return {
        error: await withMutation(input.repo, (r) =>
          dataSource.rebaseNonInteractive(r, input.obj, input.ignoreDate)
        )
      }
    }),

    orca.panels.handle('git.checkoutCommit', async (input) => ({
      error: await withMutation(input.repo, (r) => dataSource.checkoutCommit(r, input.commitHash))
    })),

    orca.panels.handle('git.cherrypickCommit', async (input) => ({
      error: await withMutation(input.repo, async (r) => {
        const err = await dataSource.cherrypickCommit(
          r,
          input.commitHash,
          input.parentIndex,
          input.recordOrigin,
          input.noCommit
        )
        if (err === null && input.noCommit) {
          try {
            await orca.host.call('commands.run', { action: 'sidebar.sourceControl.toggle' })
          } catch {
            // ignore on non-desktop hosts
          }
        }
        return err
      })
    })),

    orca.panels.handle('git.revertCommit', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.revertCommit(r, input.commitHash, input.parentIndex)
      )
    })),

    orca.panels.handle('git.dropCommit', async (input) => ({
      error: await withMutation(input.repo, (r) => dataSource.dropCommit(r, input.commitHash))
    })),

    orca.panels.handle('git.resetToCommit', async (input) => ({
      error: await withMutation(input.repo, (r) => dataSource.resetToCommit(r, input.commit, input.resetMode))
    })),

    orca.panels.handle('git.addTag', async (input) => ({
      errors: await withMutation(input.repo, async (r) => {
        const errors: (string | null)[] = [
          await dataSource.addTag(r, input.tagName, input.commitHash, input.type, input.message, input.force)
        ]
        if (errors[0] === null && input.pushToRemote !== null) {
          errors.push(await dataSource.pushTag(r, input.tagName, input.pushToRemote))
        }
        return errors
      })
    })),

    orca.panels.handle('git.deleteTag', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.deleteTag(r, input.tagName, input.deleteOnRemote)
      )
    })),

    orca.panels.handle('git.pushTag', async (input) => ({
      errors: await withMutation(input.repo, (r) =>
        dataSource.pushTagToMultipleRemotes(r, input.tagName, input.remotes)
      )
    })),

    orca.panels.handle('git.pushStash', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.pushStash(r, input.message, input.includeUntracked)
      )
    })),

    orca.panels.handle('git.applyStash', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.applyStash(r, input.selector, input.reinstateIndex)
      )
    })),

    orca.panels.handle('git.popStash', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.popStash(r, input.selector, input.reinstateIndex)
      )
    })),

    orca.panels.handle('git.dropStash', async (input) => ({
      error: await withMutation(input.repo, (r) => dataSource.dropStash(r, input.selector))
    })),

    orca.panels.handle('git.branchFromStash', async (input) => ({
      error: await withMutation(input.repo, (r) =>
        dataSource.branchFromStash(r, input.selector, input.branchName)
      )
    })),

    orca.panels.handle('git.cleanUntrackedFiles', async (input) => ({
      error: await withMutation(input.repo, (r) => dataSource.cleanUntrackedFiles(r, input.directories))
    })),

    orca.panels.handle('git.editUserDetails', async (input) => ({
      errors: await withMutation(input.repo, async (r) => {
        const errors: (string | null)[] = [
          await dataSource.setConfigValue(r, 'user.name', input.name, input.location),
          await dataSource.setConfigValue(r, 'user.email', input.email, input.location)
        ]
        if (errors[0] === null && errors[1] === null) {
          if (input.deleteLocalName) {
            errors.push(await dataSource.unsetConfigValue(r, 'user.name', 'local'))
          }
          if (input.deleteLocalEmail) {
            errors.push(await dataSource.unsetConfigValue(r, 'user.email', 'local'))
          }
        }
        return errors
      })
    })),

    orca.panels.handle('git.deleteUserDetails', async (input) => ({
      errors: await withMutation(input.repo, async (r) => {
        const errors: (string | null)[] = []
        if (input.name) errors.push(await dataSource.unsetConfigValue(r, 'user.name', input.location))
        if (input.email) errors.push(await dataSource.unsetConfigValue(r, 'user.email', input.location))
        return errors
      })
    }))
  )
}

export function deactivate(): void {
  for (const w of watchers.values()) w.close()
  watchers.clear()
  for (const d of disposables) {
    try {
      d.dispose()
    } catch {
      // ignore
    }
  }
  disposables = []
}
