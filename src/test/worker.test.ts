import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { UNCOMMITTED_HASH } from '../shared/protocol.ts'
import * as workerMain from '../worker/main.ts'

let tempDirs: string[] = []

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'author@example.com'
    }
  }).trim()
}

function createTempRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-git-graph-test-')))
  tempDirs.push(dir)
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.name', 'Test Author')
  git(dir, 'config', 'user.email', 'author@example.com')

  writeFileSync(join(dir, 'hello.txt'), 'line 1\nline 2\n', 'utf8')
  git(dir, 'add', 'hello.txt')
  git(dir, 'commit', '-m', 'Initial commit')

  git(dir, 'checkout', '-b', 'feature')
  writeFileSync(join(dir, 'feature.ts'), 'export const x = 1\n', 'utf8')
  git(dir, 'add', 'feature.ts')
  git(dir, 'commit', '-m', 'Add feature module')

  git(dir, 'checkout', 'main')
  writeFileSync(join(dir, 'hello.txt'), 'line 1\nline 2 updated\n', 'utf8')
  git(dir, 'add', 'hello.txt')
  git(dir, 'commit', '-m', 'Update hello on main')

  git(dir, 'tag', '-a', 'v1.0.0', '-m', 'First release')
  return dir
}

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
  tempDirs = []
})

function buildMockHost(repoPath: string) {
  return mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-1',
            kind: 'worktree',
            name: 'main',
            project: 'demo',
            projectId: 'proj-1',
            path: repoPath,
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'demo',
        terminals: []
      },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
      'terminal.create': { terminalId: 'term-1' },
      'terminal.focus': { focused: true },
      'commands.run': { ran: true }
    }
  })
}

test('worker discovers repo, loads commits/details/diffs/tags, and executes Git actions cleanly', async () => {
  const repo = createTempRepo()
  const host = buildMockHost(repo)
  const worker = await mountWorker(workerMain, { host })

  try {
    // 1. Initialize & discover repository
    const init = await worker.request('graph.init')
    assert.equal(init.error, null)
    assert.equal(init.activeRepo, repo)
    assert.equal(init.repos.length, 1)
    assert.ok(init.gitVersion)

    // 2. Load repo info
    const info = await worker.request('graph.loadRepoInfo', {
      repo,
      showRemoteBranches: true,
      showStashes: true,
      hideRemotes: []
    })
    assert.equal(info.error, null)
    assert.equal(info.isRepo, true)
    assert.equal(info.head, 'main')
    assert.ok(info.branches.includes('main'))
    assert.ok(info.branches.includes('feature'))

    // 3. Create uncommitted tracked & untracked changes, verify uncommitted row & details
    writeFileSync(join(repo, 'untracked.txt'), 'brand new\n', 'utf8')
    const commitsRes = await worker.request('graph.loadCommits', {
      repo,
      branches: null,
      maxCommits: 100,
      showTags: true,
      showRemoteBranches: true,
      includeCommitsMentionedByReflogs: false,
      onlyFollowFirstParent: false,
      commitOrdering: 'date',
      remotes: [],
      hideRemotes: [],
      stashes: []
    })
    assert.equal(commitsRes.error, null)
    assert.equal(commitsRes.commits[0].hash, UNCOMMITTED_HASH)
    assert.equal(commitsRes.commits.length, 4) // uncommitted + 3 commits

    const uncDetails = await worker.request('graph.commitDetails', {
      repo,
      commitHash: UNCOMMITTED_HASH,
      hasParents: true,
      stash: null
    })
    assert.equal(uncDetails.error, null)
    assert.ok(uncDetails.commitDetails?.fileChanges.some((f) => f.newFilePath === 'untracked.txt' && f.type === 'U'))

    // 4. Read diff for untracked file and for committed file + revision view
    const uncDiff = await worker.request('graph.readDiff', {
      mode: 'diff',
      root: repo,
      workspaceId: 'ws-1',
      fromHash: 'HEAD',
      toHash: UNCOMMITTED_HASH,
      oldFilePath: 'untracked.txt',
      newFilePath: 'untracked.txt',
      status: 'U'
    })
    assert.equal(uncDiff.error, null)
    assert.equal(uncDiff.additions, 1)

    const headCommit = commitsRes.commits.find((c) => c.hash === commitsRes.head)!
    const headDiff = await worker.request('graph.readDiff', {
      mode: 'diff',
      root: repo,
      workspaceId: 'ws-1',
      fromHash: `${headCommit.hash}^`,
      toHash: headCommit.hash,
      oldFilePath: 'hello.txt',
      newFilePath: 'hello.txt',
      status: 'M'
    })
    assert.equal(headDiff.error, null)
    assert.equal(headDiff.additions, 1)
    assert.equal(headDiff.deletions, 1)

    const revRes = await worker.request('graph.readDiff', {
      mode: 'revision',
      root: repo,
      workspaceId: 'ws-1',
      fromHash: headCommit.hash,
      toHash: headCommit.hash,
      oldFilePath: 'hello.txt',
      newFilePath: 'hello.txt',
      status: 'M'
    })
    assert.equal(revRes.error, null)
    assert.ok(revRes.fullText?.includes('line 2 updated'))

    // 5. Annotated tag details
    const tagRes = await worker.request('graph.tagDetails', { repo, tagName: 'v1.0.0' })
    assert.equal(tagRes.error, null)
    assert.equal(tagRes.details?.message, 'First release')

    // 6. Stash push + stash details + pop
    const stashPush = await worker.request('git.pushStash', {
      repo,
      message: 'wip untracked',
      includeUntracked: true
    })
    assert.equal(stashPush.error, null)
    const infoAfterStash = await worker.request('graph.loadRepoInfo', {
      repo,
      showRemoteBranches: true,
      showStashes: true,
      hideRemotes: []
    })
    assert.equal(infoAfterStash.stashes.length, 1)

    const stashPop = await worker.request('git.popStash', {
      repo,
      selector: 'stash@{0}',
      reinstateIndex: false
    })
    assert.equal(stashPop.error, null)
    assert.equal(existsSync(join(repo, 'untracked.txt')), true)

    // Clean untracked file
    const cleanRes = await worker.request('git.cleanUntrackedFiles', { repo, directories: true })
    assert.equal(cleanRes.error, null)
    assert.equal(existsSync(join(repo, 'untracked.txt')), false)

    // 7. Create, rename, merge, and delete branch + add & delete lightweight tag
    const createBr = await worker.request('git.createBranch', {
      repo,
      branchName: 'topic',
      commitHash: headCommit.hash,
      checkout: false,
      force: false
    })
    assert.deepEqual(createBr.errors, [null])

    const renameBr = await worker.request('git.renameBranch', {
      repo,
      oldName: 'topic',
      newName: 'topic-renamed'
    })
    assert.equal(renameBr.error, null)

    const mergeRes = await worker.request('git.merge', {
      repo,
      obj: 'feature',
      actionOn: 'Branch',
      createNewCommit: true,
      squash: false,
      noCommit: false
    })
    assert.equal(mergeRes.error, null)

    const delBr = await worker.request('git.deleteBranch', {
      repo,
      branchName: 'topic-renamed',
      forceDelete: false,
      deleteOnRemotes: []
    })
    assert.deepEqual(delBr.errors, [null])

    const addTag = await worker.request('git.addTag', {
      repo,
      tagName: 'v1.0.1-light',
      commitHash: headCommit.hash,
      type: 'lightweight',
      message: '',
      force: false,
      pushToRemote: null
    })
    assert.deepEqual(addTag.errors, [null])

    const delTag = await worker.request('git.deleteTag', {
      repo,
      tagName: 'v1.0.1-light',
      deleteOnRemote: null
    })
    assert.equal(delTag.error, null)

    // 8. Commit comparison between root commit and feature commit
    const rootHash = commitsRes.commits[commitsRes.commits.length - 1].hash
    const cmp = await worker.request('graph.compareCommits', {
      repo,
      fromHash: rootHash,
      toHash: headCommit.hash
    })
    assert.equal(cmp.error, null)
    assert.ok(cmp.fileChanges.some((f) => f.newFilePath === 'hello.txt'))

    // 9. Code Review persistence & command clearing
    const cr = await worker.request('graph.startCodeReview', {
      repo,
      id: headCommit.hash,
      files: ['hello.txt'],
      lastViewedFile: null
    })
    assert.equal(cr.error, null)
    assert.deepEqual(cr.codeReview?.remainingFiles, ['hello.txt'])

    await worker.request('graph.updateCodeReview', {
      repo,
      id: headCommit.hash,
      remainingFiles: [],
      lastViewedFile: 'hello.txt'
    })

    const cmdOut = await worker.command('end-all-code-reviews')
    assert.match(String(cmdOut), /Ended 1 active Code Review/)

    // 10. Anchor files opened in editor tabs must be excluded in .git/info/exclude (git status stays clean!)
    const tabRes = await worker.request('graph.openTab', { repo, workspaceId: 'ws-1' })
    assert.equal(tabRes.ok, true)
    const diffTabRes = await worker.request('graph.openDiff', {
      repo,
      fromHash: `${headCommit.hash}^`,
      toHash: headCommit.hash,
      oldFilePath: 'hello.txt',
      newFilePath: 'hello.txt',
      status: 'M'
    })
    assert.equal(diffTabRes.ok, true)
    assert.equal(git(repo, 'status', '--porcelain'), '', 'Anchor files must never pollute git status')

    // 11. Version command & archive creation
    const verOut = await worker.command('version')
    assert.match(String(verOut), /Git Graph for Orca/)

    const archive = await worker.request('graph.createArchive', { repo, ref: 'main', format: 'zip' })
    assert.equal(archive.error, null)
    assert.ok(archive.base64 && archive.base64.length > 0)

    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('worker auto-switches active repo when Orca workspace.changed switches projects', async () => {
  const repoA = createTempRepo()
  const repoB = createTempRepo()

  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-a',
            kind: 'worktree',
            name: 'main',
            project: 'project-a',
            projectId: 'proj-a',
            path: repoA,
            branch: 'main',
            hostId: 'local'
          },
          {
            id: 'ws-b',
            kind: 'worktree',
            name: 'main',
            project: 'project-b',
            projectId: 'proj-b',
            path: repoB,
            branch: 'main',
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'workspace.readContext': {
        workspaceId: 'ws-a',
        branch: 'main',
        displayName: 'project-a',
        terminals: []
      },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(workerMain, { host })
  try {
    const init = await worker.request('graph.init')
    assert.equal(init.activeRepo, repoA)
    assert.equal(init.repos.length, 2)

    // Same workspace event (e.g. terminal opened) must NOT trigger a repo switch
    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-a',
        branch: 'main',
        displayName: 'project-a',
        terminals: [{ id: 't1', title: 'zsh' }]
      }
    })
    assert.equal(worker.posts.filter((p) => p.event === 'repos.updated').length, 0)

    // Switching to project B MUST broadcast repos.updated with workspaceSwitched: true & activeRepo: repoB
    host.respond('workspace.readContext', {
      workspaceId: 'ws-b',
      branch: 'main',
      displayName: 'project-b',
      terminals: []
    })
    await worker.emit('workspace.changed', {
      context: {
        workspaceId: 'ws-b',
        branch: 'main',
        displayName: 'project-b',
        terminals: []
      }
    })

    const updatePosts = worker.posts.filter((p) => p.event === 'repos.updated')
    assert.equal(updatePosts.length, 1)
    assert.deepEqual(updatePosts[0].payload, { activeRepo: repoB, workspaceSwitched: true })
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
