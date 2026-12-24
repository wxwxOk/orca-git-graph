import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  UNCOMMITTED_HASH,
  type ArchiveFormat,
  type CommitOrdering,
  type DiffAnchor,
  type DiffHunk,
  type DiffLine,
  type FileDiffResult,
  type GitCommitDetails,
  type GitCommitNode,
  type GitCommitStash,
  type GitConfigLocation,
  type GitFileChange,
  type GitFileStatus,
  type GitRepoConfig,
  type GitSignatureStatus,
  type GitStash,
  type GitTagDetails,
  type GraphPluginConfig,
  type PushMode,
  type ResetMode,
  type TagType
} from '../shared/protocol.ts'
import { EOL_REGEX, versionAtLeast, type GitRunner } from './git.ts'

const GIT_LOG_SEPARATOR = 'XX7Nal-YARtTpjCikii9nJxER19D6diSyk-AWkPb'
const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const INVALID_BRANCH_REGEXP = /^\(.* .*\)$/
const REMOTE_HEAD_BRANCH_REGEXP = /^remotes\/.*\/HEAD$/
const MAX_DIFF_BYTES = 750 * 1024

interface NameStatusRecord {
  type: GitFileStatus
  oldFilePath: string
  newFilePath: string
}

interface NumStatRecord {
  filePath: string
  additions: number | null
  deletions: number | null
}

interface StatusInfo {
  deleted: string[]
  untracked: string[]
}

function normalizeGitPath(raw: string): string {
  return raw.replace(/\\/g, '/')
}

function removeTrailingBlankLines(lines: string[]): string[] {
  const copy = [...lines]
  while (copy.length > 0 && copy[copy.length - 1] === '') copy.pop()
  return copy
}

function uniqueStrings(items: string[]): string[] {
  return Array.from(new Set(items))
}

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8000)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

export function parseUnifiedDiff(raw: string): {
  isBinary: boolean
  additions: number
  deletions: number
  hunks: DiffHunk[]
} {
  if (!raw.trim()) {
    return { isBinary: false, additions: 0, deletions: 0, hunks: [] }
  }
  const lines = raw.split(/\r?\n/)
  let isBinary = false
  let additions = 0
  let deletions = 0
  const hunks: DiffHunk[] = []
  let current: DiffHunk | null = null
  let oldLine = 0
  let newLine = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      isBinary = true
      continue
    }
    const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/)
    if (hunkMatch) {
      const oldStart = parseInt(hunkMatch[1], 10)
      const oldLines = hunkMatch[2] !== undefined ? parseInt(hunkMatch[2], 10) : 1
      const newStart = parseInt(hunkMatch[3], 10)
      const newLines = hunkMatch[4] !== undefined ? parseInt(hunkMatch[4], 10) : 1
      current = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: []
      }
      hunks.push(current)
      oldLine = oldStart
      newLine = newStart
      continue
    }
    if (!current) continue
    if (line.startsWith('+')) {
      additions++
      current.lines.push({ type: 'add', oldLine: null, newLine: newLine++, text: line.slice(1) })
    } else if (line.startsWith('-')) {
      deletions++
      current.lines.push({ type: 'del', oldLine: oldLine++, newLine: null, text: line.slice(1) })
    } else if (line.startsWith(' ')) {
      current.lines.push({ type: 'context', oldLine: oldLine++, newLine: newLine++, text: line.slice(1) })
    } else if (line.startsWith('\\ No newline at end of file')) {
      // Skip marker line
    }
  }

  return { isBinary, additions, deletions, hunks }
}

function buildFileChanges(
  nameStatus: NameStatusRecord[],
  numStat: NumStatRecord[],
  status: StatusInfo | null
): GitFileChange[] {
  const changes: GitFileChange[] = []
  const lookup = new Map<string, number>()

  for (const rec of nameStatus) {
    lookup.set(rec.newFilePath, changes.length)
    changes.push({
      oldFilePath: rec.oldFilePath,
      newFilePath: rec.newFilePath,
      type: rec.type,
      additions: null,
      deletions: null
    })
  }

  if (status) {
    for (const del of status.deleted) {
      const p = normalizeGitPath(del)
      const idx = lookup.get(p)
      if (idx !== undefined) {
        changes[idx].type = 'D'
      } else {
        lookup.set(p, changes.length)
        changes.push({ oldFilePath: p, newFilePath: p, type: 'D', additions: null, deletions: null })
      }
    }
    for (const unt of status.untracked) {
      const p = normalizeGitPath(unt)
      if (!lookup.has(p)) {
        lookup.set(p, changes.length)
        changes.push({ oldFilePath: p, newFilePath: p, type: 'U', additions: null, deletions: null })
      }
    }
  }

  for (const stat of numStat) {
    const idx = lookup.get(stat.filePath)
    if (idx !== undefined) {
      changes[idx].additions = stat.additions
      changes[idx].deletions = stat.deletions
    }
  }

  return changes
}

export class GitDataSource {
  private readonly git: GitRunner
  private config: GraphPluginConfig

  constructor(git: GitRunner, config: GraphPluginConfig) {
    this.git = git
    this.config = config
  }

  updateConfig(config: GraphPluginConfig): void {
    this.config = config
    this.git.setGitPath(config.gitPath)
  }

  private getLogFormat(): string {
    const dateToken = this.config.dateType === 'Commit Date' ? '%ct' : '%at'
    const aName = this.config.useMailmap ? '%aN' : '%an'
    const aEmail = this.config.useMailmap ? '%aE' : '%ae'
    return ['%H', '%P', aName, aEmail, dateToken, '%s'].join(GIT_LOG_SEPARATOR)
  }

  private getStashFormat(): string {
    const dateToken = this.config.dateType === 'Commit Date' ? '%ct' : '%at'
    const aName = this.config.useMailmap ? '%aN' : '%an'
    const aEmail = this.config.useMailmap ? '%aE' : '%ae'
    return ['%H', '%P', '%gD', aName, aEmail, dateToken, '%s'].join(GIT_LOG_SEPARATOR)
  }

  private async getCommitDetailsFormat(): Promise<string> {
    const ver = await this.git.getVersion()
    const aName = this.config.useMailmap ? '%aN' : '%an'
    const aEmail = this.config.useMailmap ? '%aE' : '%ae'
    const cName = this.config.useMailmap ? '%cN' : '%cn'
    const cEmail = this.config.useMailmap ? '%cE' : '%ce'
    const sigTokens =
      this.config.showSignatureStatus && versionAtLeast(ver, 2, 4, 0)
        ? ['%G?', '%GS', '%GK']
        : ['', '', '']
    return ['%H', '%P', aName, aEmail, '%at', cName, cEmail, '%ct', ...sigTokens, '%B'].join(GIT_LOG_SEPARATOR)
  }

  async getRepoInfo(
    repo: string,
    showRemoteBranches: boolean,
    showStashes: boolean,
    hideRemotes: string[],
    signal?: AbortSignal
  ): Promise<{
    branches: string[]
    head: string | null
    remotes: string[]
    stashes: GitStash[]
    error: string | null
  }> {
    try {
      const [branchData, remotes, stashes] = await Promise.all([
        this.getBranches(repo, showRemoteBranches, hideRemotes, signal),
        this.getRemotes(repo, signal),
        showStashes ? this.getStashes(repo, signal) : Promise.resolve([])
      ])
      return {
        branches: branchData.branches,
        head: branchData.head,
        remotes,
        stashes,
        error: null
      }
    } catch (err) {
      return {
        branches: [],
        head: null,
        remotes: [],
        stashes: [],
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  async getBranches(
    repo: string,
    showRemoteBranches: boolean,
    hideRemotes: string[],
    signal?: AbortSignal
  ): Promise<{ branches: string[]; head: string | null }> {
    const args = ['branch']
    if (showRemoteBranches) args.push('-a')
    args.push('--no-color')
    const hidePatterns = hideRemotes.map((r) => `remotes/${r}/`)
    const stdout = await this.git.out(args, repo, signal)
    const lines = stdout.split(EOL_REGEX)
    const branches: string[] = []
    let head: string | null = null
    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i]
      if (line.length < 2) continue
      const name = line.slice(2).split(' -> ')[0]
      if (
        INVALID_BRANCH_REGEXP.test(name) ||
        hidePatterns.some((p) => name.startsWith(p)) ||
        (!this.config.showRemoteHeads && REMOTE_HEAD_BRANCH_REGEXP.test(name))
      ) {
        continue
      }
      if (line[0] === '*') {
        head = name
        branches.unshift(name)
      } else {
        branches.push(name)
      }
    }
    return { branches, head }
  }

  async getRemotes(repo: string, signal?: AbortSignal): Promise<string[]> {
    const stdout = await this.git.out(['remote'], repo, signal)
    const lines = stdout.split(EOL_REGEX)
    lines.pop()
    return lines.filter(Boolean)
  }

  async getStashes(repo: string, signal?: AbortSignal): Promise<GitStash[]> {
    try {
      const stdout = await this.git.out(['reflog', `--format=${this.getStashFormat()}`, 'refs/stash', '--'], repo, signal)
      const lines = stdout.split(EOL_REGEX)
      const stashes: GitStash[] = []
      for (let i = 0; i < lines.length - 1; i++) {
        const parts = lines[i].split(GIT_LOG_SEPARATOR)
        if (parts.length !== 7 || !parts[1]) continue
        const parents = parts[1].split(' ')
        stashes.push({
          hash: parts[0],
          baseHash: parents[0],
          untrackedFilesHash: parents.length === 3 ? parents[2] : null,
          selector: parts[2],
          author: parts[3],
          email: parts[4],
          date: parseInt(parts[5], 10) || 0,
          message: parts[6]
        })
      }
      return stashes
    } catch {
      return []
    }
  }

  async getCommits(
    repo: string,
    branches: string[] | null,
    maxCommits: number,
    showTags: boolean,
    showRemoteBranches: boolean,
    includeCommitsMentionedByReflogs: boolean,
    onlyFollowFirstParent: boolean,
    commitOrdering: CommitOrdering,
    remotes: string[],
    hideRemotes: string[],
    stashes: GitStash[],
    signal?: AbortSignal
  ): Promise<{
    commits: GitCommitNode[]
    head: string | null
    tags: string[]
    moreCommitsAvailable: boolean
    error: string | null
  }> {
    try {
      const [logCommits, refDataOrErr] = await Promise.all([
        this.getLog(
          repo,
          branches,
          maxCommits + 1,
          showTags && this.config.showCommitsOnlyReferencedByTags,
          showRemoteBranches,
          includeCommitsMentionedByReflogs,
          onlyFollowFirstParent,
          commitOrdering,
          remotes,
          hideRemotes,
          stashes,
          signal
        ).catch((err: Error) => {
          // Empty repository with no commits yet
          if (/does not have any commits yet|bad default revision|unknown revision/i.test(err.message)) {
            return [] as Array<{
              hash: string
              parents: string[]
              author: string
              email: string
              date: number
              message: string
            }>
          }
          throw err
        }),
        this.getRefs(repo, showRemoteBranches, this.config.showRemoteHeads, hideRemotes, signal).catch((err: Error) => err.message)
      ])

      const commits = [...logCommits]
      const moreCommitsAvailable = commits.length === maxCommits + 1
      if (moreCommitsAvailable) commits.pop()

      let refData: {
        head: string | null
        heads: { hash: string; name: string }[]
        tags: { hash: string; name: string; annotated: boolean }[]
        remotes: { hash: string; name: string }[]
      }

      if (typeof refDataOrErr === 'string') {
        if (commits.length > 0) throw new Error(refDataOrErr)
        refData = { head: null, heads: [], tags: [], remotes: [] }
      } else {
        refData = refDataOrErr
      }

      if (refData.head !== null && this.config.showUncommittedChanges) {
        if (commits.some((c) => c.hash === refData.head)) {
          const count = await this.getUncommittedChangesCount(repo, signal)
          if (count > 0) {
            commits.unshift({
              hash: UNCOMMITTED_HASH,
              parents: [refData.head],
              author: '*',
              email: '',
              date: Math.round(Date.now() / 1000),
              message: `Uncommitted Changes (${count})`
            })
          }
        }
      }

      const commitNodes: GitCommitNode[] = []
      const commitLookup = new Map<string, number>()

      for (let i = 0; i < commits.length; i++) {
        commitLookup.set(commits[i].hash, i)
        commitNodes.push({
          ...commits[i],
          heads: [],
          tags: [],
          remotes: [],
          stash: null
        })
      }

      const toAdd: { index: number; data: GitStash }[] = []
      for (const stash of stashes) {
        const existingIdx = commitLookup.get(stash.hash)
        if (existingIdx !== undefined) {
          commitNodes[existingIdx].stash = {
            selector: stash.selector,
            baseHash: stash.baseHash,
            untrackedFilesHash: stash.untrackedFilesHash
          }
        } else {
          const baseIdx = commitLookup.get(stash.baseHash)
          if (baseIdx !== undefined) {
            toAdd.push({ index: baseIdx, data: stash })
          }
        }
      }

      toAdd.sort((a, b) => (a.index !== b.index ? a.index - b.index : b.data.date - a.data.date))
      for (let i = toAdd.length - 1; i >= 0; i--) {
        const stash = toAdd[i].data
        commitNodes.splice(toAdd[i].index, 0, {
          hash: stash.hash,
          parents: [stash.baseHash],
          author: stash.author,
          email: stash.email,
          date: stash.date,
          message: stash.message,
          heads: [],
          tags: [],
          remotes: [],
          stash: {
            selector: stash.selector,
            baseHash: stash.baseHash,
            untrackedFilesHash: stash.untrackedFilesHash
          }
        })
      }

      commitLookup.clear()
      for (let i = 0; i < commitNodes.length; i++) {
        commitLookup.set(commitNodes[i].hash, i)
      }

      for (const h of refData.heads) {
        const idx = commitLookup.get(h.hash)
        if (idx !== undefined) commitNodes[idx].heads.push(h.name)
      }

      if (showTags) {
        for (const t of refData.tags) {
          const idx = commitLookup.get(t.hash)
          if (idx !== undefined) {
            // Avoid duplicate tag entry when show-ref -d emits both tag object and peeled commit
            const existing = commitNodes[idx].tags.find((x) => x.name === t.name)
            if (existing) {
              existing.annotated = existing.annotated || t.annotated
            } else {
              commitNodes[idx].tags.push({ name: t.name, annotated: t.annotated })
            }
          }
        }
      }

      for (const r of refData.remotes) {
        const idx = commitLookup.get(r.hash)
        if (idx !== undefined) {
          const matchedRemote = remotes.find((rem) => r.name.startsWith(`${rem}/`)) ?? null
          commitNodes[idx].remotes.push({ name: r.name, remote: matchedRemote })
        }
      }

      return {
        commits: commitNodes,
        head: refData.head,
        tags: uniqueStrings(refData.tags.map((t) => t.name)),
        moreCommitsAvailable,
        error: null
      }
    } catch (err) {
      return {
        commits: [],
        head: null,
        tags: [],
        moreCommitsAvailable: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  private async getLog(
    repo: string,
    branches: string[] | null,
    num: number,
    includeTags: boolean,
    includeRemotes: boolean,
    includeCommitsMentionedByReflogs: boolean,
    onlyFollowFirstParent: boolean,
    order: CommitOrdering,
    remotes: string[],
    hideRemotes: string[],
    stashes: GitStash[],
    signal?: AbortSignal
  ) {
    const args = ['-c', 'log.showSignature=false', 'log', `--max-count=${num}`, `--format=${this.getLogFormat()}`, `--${order}-order`]
    if (onlyFollowFirstParent) args.push('--first-parent')
    if (branches !== null) {
      for (const b of branches) args.push(b)
    } else {
      args.push('--branches')
      if (includeTags) args.push('--tags')
      if (includeCommitsMentionedByReflogs) args.push('--reflog')
      if (includeRemotes) {
        if (hideRemotes.length === 0) {
          args.push('--remotes')
        } else {
          for (const remote of remotes) {
            if (!hideRemotes.includes(remote)) args.push(`--glob=refs/remotes/${remote}`)
          }
        }
      }
      const stashBases = uniqueStrings(stashes.map((s) => s.baseHash))
      for (const h of stashBases) args.push(h)
      args.push('HEAD')
    }
    args.push('--')

    const stdout = await this.git.out(args, repo, signal)
    const lines = stdout.split(EOL_REGEX)
    const commits: Array<{
      hash: string
      parents: string[]
      author: string
      email: string
      date: number
      message: string
    }> = []
    for (let i = 0; i < lines.length - 1; i++) {
      const parts = lines[i].split(GIT_LOG_SEPARATOR)
      if (parts.length !== 6) break
      commits.push({
        hash: parts[0],
        parents: parts[1] ? parts[1].split(' ') : [],
        author: parts[2],
        email: parts[3],
        date: parseInt(parts[4], 10) || 0,
        message: parts[5]
      })
    }
    return commits
  }

  private async getRefs(
    repo: string,
    showRemoteBranches: boolean,
    showRemoteHeads: boolean,
    hideRemotes: string[],
    signal?: AbortSignal
  ) {
    const args = ['show-ref']
    if (!showRemoteBranches) args.push('--heads', '--tags')
    args.push('-d', '--head')
    const hidePatterns = hideRemotes.map((r) => `refs/remotes/${r}/`)
    const stdout = await this.git.out(args, repo, signal)
    const refData = {
      head: null as string | null,
      heads: [] as { hash: string; name: string }[],
      tags: [] as { hash: string; name: string; annotated: boolean }[],
      remotes: [] as { hash: string; name: string }[]
    }
    const lines = stdout.split(EOL_REGEX)
    for (let i = 0; i < lines.length - 1; i++) {
      const parts = lines[i].split(' ')
      if (parts.length < 2) continue
      const hash = parts.shift()!
      const ref = parts.join(' ')
      if (ref.startsWith('refs/heads/')) {
        refData.heads.push({ hash, name: ref.slice(11) })
      } else if (ref.startsWith('refs/tags/')) {
        const annotated = ref.endsWith('^{}')
        const name = annotated ? ref.slice(10, -3) : ref.slice(10)
        refData.tags.push({ hash, name, annotated })
      } else if (ref.startsWith('refs/remotes/')) {
        if (!hidePatterns.some((p) => ref.startsWith(p)) && (showRemoteHeads || !ref.endsWith('/HEAD'))) {
          refData.remotes.push({ hash, name: ref.slice(13) })
        }
      } else if (ref === 'HEAD') {
        refData.head = hash
      }
    }
    return refData
  }

  private async getUncommittedChangesCount(repo: string, signal?: AbortSignal): Promise<number> {
    const untracked = this.config.showUntrackedFiles ? 'all' : 'no'
    const stdout = await this.git.out(['status', `--untracked-files=${untracked}`, '--porcelain'], repo, signal)
    const lines = stdout.split(EOL_REGEX).filter((l) => l.length > 0)
    return lines.length
  }

  private async getStatus(repo: string, signal?: AbortSignal): Promise<StatusInfo> {
    const untracked = this.config.showUntrackedFiles ? 'all' : 'no'
    const stdout = await this.git.out(['status', '-s', `--untracked-files=${untracked}`, '--porcelain', '-z'], repo, signal)
    const parts = stdout.split('\0')
    const status: StatusInfo = { deleted: [], untracked: [] }
    let i = 0
    while (i < parts.length && parts[i] !== '') {
      if (parts[i].length < 4) break
      const c1 = parts[i][0]
      const c2 = parts[i][1]
      const filePath = parts[i].slice(3)
      if (c1 === 'D' || c2 === 'D') status.deleted.push(filePath)
      else if (c1 === '?' || c2 === '?') status.untracked.push(filePath)
      if (c1 === 'R' || c2 === 'R' || c1 === 'C' || c2 === 'C') i += 2
      else i += 1
    }
    return status
  }

  private async execDiffMeta(
    repo: string,
    fromHash: string,
    toHash: string,
    modeFlag: '--name-status' | '--numstat',
    filter = 'AMDR',
    signal?: AbortSignal
  ): Promise<string[]> {
    let args: string[]
    if (fromHash === toHash) {
      args = ['diff-tree', modeFlag, '-r', '--root', '--find-renames', `--diff-filter=${filter}`, '-z', fromHash]
    } else {
      args = ['diff', modeFlag, '--find-renames', `--diff-filter=${filter}`, '-z', fromHash]
      if (toHash !== '') args.push(toHash)
    }
    const stdout = await this.git.out(args, repo, signal)
    const parts = stdout.split('\0')
    if (fromHash === toHash) parts.shift()
    return parts
  }

  private async getDiffNameStatus(
    repo: string,
    fromHash: string,
    toHash: string,
    filter = 'AMDR',
    signal?: AbortSignal
  ): Promise<NameStatusRecord[]> {
    const parts = await this.execDiffMeta(repo, fromHash, toHash, '--name-status', filter, signal)
    const records: NameStatusRecord[] = []
    let i = 0
    while (i < parts.length && parts[i] !== '') {
      const code = parts[i][0]
      if (code === 'A' || code === 'D' || code === 'M') {
        const p = normalizeGitPath(parts[i + 1] ?? '')
        records.push({ type: code, oldFilePath: p, newFilePath: p })
        i += 2
      } else if (code === 'R') {
        records.push({
          type: 'R',
          oldFilePath: normalizeGitPath(parts[i + 1] ?? ''),
          newFilePath: normalizeGitPath(parts[i + 2] ?? '')
        })
        i += 3
      } else {
        break
      }
    }
    return records
  }

  private async getDiffNumStat(
    repo: string,
    fromHash: string,
    toHash: string,
    filter = 'AMDR',
    signal?: AbortSignal
  ): Promise<NumStatRecord[]> {
    const parts = await this.execDiffMeta(repo, fromHash, toHash, '--numstat', filter, signal)
    const records: NumStatRecord[] = []
    let i = 0
    while (i < parts.length && parts[i] !== '') {
      const fields = parts[i].split('\t')
      if (fields.length !== 3) break
      const add = fields[0] === '-' ? null : parseInt(fields[0], 10)
      const del = fields[1] === '-' ? null : parseInt(fields[1], 10)
      if (fields[2] !== '') {
        records.push({
          filePath: normalizeGitPath(fields[2]),
          additions: Number.isNaN(add) ? null : add,
          deletions: Number.isNaN(del) ? null : del
        })
        i += 1
      } else {
        records.push({
          filePath: normalizeGitPath(parts[i + 2] ?? ''),
          additions: Number.isNaN(add) ? null : add,
          deletions: Number.isNaN(del) ? null : del
        })
        i += 3
      }
    }
    return records
  }

  private async getCommitDetailsBase(repo: string, commitHash: string, signal?: AbortSignal): Promise<GitCommitDetails> {
    const fmt = await this.getCommitDetailsFormat()
    const stdout = await this.git.out(
      ['-c', 'log.showSignature=false', 'show', '--quiet', commitHash, `--format=${fmt}`],
      repo,
      signal
    )
    const info = stdout.split(GIT_LOG_SEPARATOR)
    const sigStatus = info[8] as GitSignatureStatus
    const validSig = (['G', 'U', 'X', 'Y', 'R', 'E', 'B'] as string[]).includes(sigStatus)
    return {
      hash: info[0] ?? commitHash,
      parents: info[1] ? info[1].split(' ') : [],
      author: info[2] ?? '',
      authorEmail: info[3] ?? '',
      authorDate: parseInt(info[4] ?? '0', 10) || 0,
      committer: info[5] ?? '',
      committerEmail: info[6] ?? '',
      committerDate: parseInt(info[7] ?? '0', 10) || 0,
      signature: validSig
        ? { status: sigStatus, signer: (info[9] ?? '').trim(), key: (info[10] ?? '').trim() }
        : null,
      body: removeTrailingBlankLines(info.slice(11).join(GIT_LOG_SEPARATOR).split(EOL_REGEX)).join('\n'),
      fileChanges: []
    }
  }

  async getCommitDetails(
    repo: string,
    commitHash: string,
    hasParents: boolean,
    signal?: AbortSignal
  ): Promise<{ commitDetails: GitCommitDetails | null; error: string | null }> {
    try {
      const fromCommit = hasParents ? `${commitHash}^` : commitHash
      const [base, nameStatus, numStat] = await Promise.all([
        this.getCommitDetailsBase(repo, commitHash, signal),
        this.getDiffNameStatus(repo, fromCommit, commitHash, 'AMDR', signal),
        this.getDiffNumStat(repo, fromCommit, commitHash, 'AMDR', signal)
      ])
      base.fileChanges = buildFileChanges(nameStatus, numStat, null)
      return { commitDetails: base, error: null }
    } catch (err) {
      return { commitDetails: null, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async getStashDetails(
    repo: string,
    commitHash: string,
    stash: GitCommitStash,
    signal?: AbortSignal
  ): Promise<{ commitDetails: GitCommitDetails | null; error: string | null }> {
    try {
      const [base, nameStatus, numStat, uNameStatus, uNumStat] = await Promise.all([
        this.getCommitDetailsBase(repo, commitHash, signal),
        this.getDiffNameStatus(repo, stash.baseHash, commitHash, 'AMDR', signal),
        this.getDiffNumStat(repo, stash.baseHash, commitHash, 'AMDR', signal),
        stash.untrackedFilesHash
          ? this.getDiffNameStatus(repo, stash.untrackedFilesHash, stash.untrackedFilesHash, 'AMDR', signal)
          : Promise.resolve([]),
        stash.untrackedFilesHash
          ? this.getDiffNumStat(repo, stash.untrackedFilesHash, stash.untrackedFilesHash, 'AMDR', signal)
          : Promise.resolve([])
      ])
      base.fileChanges = buildFileChanges(nameStatus, numStat, null)
      if (stash.untrackedFilesHash) {
        for (const fc of buildFileChanges(uNameStatus, uNumStat, null)) {
          if (fc.type === 'A') {
            fc.type = 'U'
            base.fileChanges.push(fc)
          }
        }
      }
      return { commitDetails: base, error: null }
    } catch (err) {
      return { commitDetails: null, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async getUncommittedDetails(
    repo: string,
    signal?: AbortSignal
  ): Promise<{ commitDetails: GitCommitDetails | null; error: string | null }> {
    try {
      const [nameStatus, numStat, status] = await Promise.all([
        this.getDiffNameStatus(repo, 'HEAD', '', 'AMDR', signal),
        this.getDiffNumStat(repo, 'HEAD', '', 'AMDR', signal),
        this.getStatus(repo, signal)
      ])
      return {
        commitDetails: {
          hash: UNCOMMITTED_HASH,
          parents: [],
          author: '',
          authorEmail: '',
          authorDate: 0,
          committer: '',
          committerEmail: '',
          committerDate: 0,
          signature: null,
          body: '',
          fileChanges: buildFileChanges(nameStatus, numStat, status)
        },
        error: null
      }
    } catch (err) {
      return { commitDetails: null, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async getCommitComparison(
    repo: string,
    fromHash: string,
    toHash: string,
    signal?: AbortSignal
  ): Promise<{ fileChanges: GitFileChange[]; error: string | null }> {
    try {
      const gitTo = toHash === UNCOMMITTED_HASH ? '' : toHash
      const [nameStatus, numStat, status] = await Promise.all([
        this.getDiffNameStatus(repo, fromHash, gitTo, 'AMDR', signal),
        this.getDiffNumStat(repo, fromHash, gitTo, 'AMDR', signal),
        toHash === UNCOMMITTED_HASH ? this.getStatus(repo, signal) : Promise.resolve(null)
      ])
      return { fileChanges: buildFileChanges(nameStatus, numStat, status), error: null }
    } catch (err) {
      return { fileChanges: [], error: err instanceof Error ? err.message : String(err) }
    }
  }

  async getTagDetails(repo: string, tagName: string, signal?: AbortSignal): Promise<{ details: GitTagDetails | null; error: string | null }> {
    try {
      const fmt = ['%(objectname)', '%(taggername)', '%(taggeremail)', '%(taggerdate:unix)', '%(contents)'].join(GIT_LOG_SEPARATOR)
      const stdout = await this.git.out(['for-each-ref', `refs/tags/${tagName}`, `--format=${fmt}`], repo, signal)
      const data = stdout.split(GIT_LOG_SEPARATOR)
      const rawEmail = data[2] ?? ''
      const email = rawEmail.replace(/^</, '').replace(/>$/, '')
      return {
        details: {
          tagHash: data[0] ?? '',
          name: data[1] ?? '',
          email,
          date: parseInt(data[3] ?? '0', 10) || 0,
          message: removeTrailingBlankLines((data[4] ?? '').split(EOL_REGEX)).join('\n')
        },
        error: null
      }
    } catch (err) {
      return { details: null, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async getConfig(repo: string, remotes: string[], signal?: AbortSignal): Promise<{ config: GitRepoConfig | null; error: string | null }> {
    try {
      const [allCfg, localCfg, globalCfg] = await Promise.all([
        this.getConfigList(repo, undefined, signal),
        this.getConfigList(repo, 'local', signal),
        this.getConfigList(repo, 'global', signal)
      ])
      const branches: GitRepoConfig['branches'] = {}
      for (const [k, v] of Object.entries(localCfg)) {
        if (k.startsWith('branch.')) {
          if (k.endsWith('.remote')) {
            const b = k.slice(7, -7)
            branches[b] = { remote: v, pushRemote: branches[b]?.pushRemote ?? null }
          } else if (k.endsWith('.pushremote')) {
            const b = k.slice(7, -11)
            branches[b] = { remote: branches[b]?.remote ?? null, pushRemote: v }
          }
        }
      }
      return {
        config: {
          branches,
          diffTool: allCfg['diff.tool'] ?? null,
          guiDiffTool: allCfg['diff.guitool'] ?? null,
          pushDefault: allCfg['remote.pushdefault'] ?? null,
          remotes: remotes.map((r) => ({
            name: r,
            url: localCfg[`remote.${r}.url`] ?? null,
            pushUrl: localCfg[`remote.${r}.pushurl`] ?? null
          })),
          user: {
            name: { local: localCfg['user.name'] ?? null, global: globalCfg['user.name'] ?? null },
            email: { local: localCfg['user.email'] ?? null, global: globalCfg['user.email'] ?? null }
          }
        },
        error: null
      }
    } catch (err) {
      return { config: null, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async getConfigList(repo: string, location?: GitConfigLocation, signal?: AbortSignal): Promise<Record<string, string>> {
    const args = ['--no-pager', 'config', '--list', '-z', '--includes']
    if (location) args.push(`--${location}`)
    try {
      const stdout = await this.git.out(args, repo, signal)
      const configs: Record<string, string> = {}
      const pairs = stdout.split('\0')
      for (let i = 0; i < pairs.length - 1; i++) {
        const idx = pairs[i].indexOf('\n')
        if (idx !== -1) {
          configs[pairs[i].slice(0, idx)] = pairs[i].slice(idx + 1)
        } else {
          configs[pairs[i]] = ''
        }
      }
      return configs
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : ''
      if (msg.includes('unable to read config file') && msg.includes('no such file')) {
        return {}
      }
      throw err
    }
  }

  async getNewPathOfRenamedFile(repo: string, commitHash: string, oldFilePath: string): Promise<string | null> {
    try {
      const renamed = await this.getDiffNameStatus(repo, commitHash, '', 'R')
      const hit = renamed.find((r) => r.oldFilePath === oldFilePath)
      return hit ? hit.newFilePath : null
    } catch {
      return null
    }
  }

  async readFileDiff(anchor: DiffAnchor, signal?: AbortSignal): Promise<FileDiffResult> {
    const base: FileDiffResult = {
      mode: anchor.mode,
      oldFilePath: anchor.oldFilePath,
      newFilePath: anchor.newFilePath,
      fromHash: anchor.fromHash,
      toHash: anchor.toHash,
      status: anchor.status,
      isBinary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
      error: null
    }

    try {
      if (anchor.mode === 'revision') {
        let buf: Buffer
        if (anchor.toHash === UNCOMMITTED_HASH) {
          const full = join(anchor.root, anchor.newFilePath)
          if (!existsSync(full)) {
            return { ...base, error: `File does not exist in working tree: ${anchor.newFilePath}` }
          }
          buf = readFileSync(full)
        } else {
          buf = await this.git.outBuffer(['show', `${anchor.toHash}:${anchor.newFilePath}`], anchor.root, signal)
        }
        if (isBinaryBuffer(buf)) {
          return { ...base, isBinary: true }
        }
        const truncated = buf.length > MAX_DIFF_BYTES
        const text = (truncated ? buf.subarray(0, MAX_DIFF_BYTES) : buf).toString('utf8')
        return { ...base, fullText: text, truncated }
      }

      // Diff mode: handle untracked files specially
      if (anchor.status === 'U' && anchor.toHash === UNCOMMITTED_HASH) {
        const full = join(anchor.root, anchor.newFilePath)
        if (!existsSync(full)) {
          return { ...base, error: `Untracked file no longer exists: ${anchor.newFilePath}` }
        }
        const buf = readFileSync(full)
        if (isBinaryBuffer(buf)) return { ...base, isBinary: true }
        const truncated = buf.length > MAX_DIFF_BYTES
        const text = (truncated ? buf.subarray(0, MAX_DIFF_BYTES) : buf).toString('utf8')
        const rawLines = text.split(/\r?\n/)
        if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop()
        const diffLines: DiffLine[] = rawLines.map((t, idx) => ({
          type: 'add',
          oldLine: null,
          newLine: idx + 1,
          text: t
        }))
        return {
          ...base,
          additions: diffLines.length,
          deletions: 0,
          truncated,
          hunks: [
            {
              header: `@@ -0,0 +1,${diffLines.length} @@ (Untracked File)`,
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: diffLines.length,
              lines: diffLines
            }
          ]
        }
      }

      const pathSpecs =
        anchor.oldFilePath && anchor.oldFilePath !== anchor.newFilePath
          ? [anchor.oldFilePath, anchor.newFilePath]
          : [anchor.newFilePath || anchor.oldFilePath]

      let args: string[]
      if (anchor.toHash === UNCOMMITTED_HASH) {
        const from = anchor.fromHash || 'HEAD'
        args = ['diff', '--unified=3', '--no-color', '--no-ext-diff', '-M', from, '--', ...pathSpecs]
      } else if (!anchor.fromHash || anchor.fromHash === anchor.toHash) {
        args = ['diff', '--unified=3', '--no-color', '--no-ext-diff', '-M', EMPTY_TREE_HASH, anchor.toHash, '--', ...pathSpecs]
      } else {
        args = ['diff', '--unified=3', '--no-color', '--no-ext-diff', '-M', anchor.fromHash, anchor.toHash, '--', ...pathSpecs]
      }

      const buf = await this.git.outBuffer(args, anchor.root, signal)
      const truncated = buf.length > MAX_DIFF_BYTES
      const raw = (truncated ? buf.subarray(0, MAX_DIFF_BYTES) : buf).toString('utf8')
      const parsed = parseUnifiedDiff(raw)
      return {
        ...base,
        isBinary: parsed.isBinary,
        additions: parsed.additions,
        deletions: parsed.deletions,
        hunks: parsed.hunks,
        truncated
      }
    } catch (err) {
      return { ...base, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async createArchive(
    repo: string,
    ref: string,
    format: ArchiveFormat,
    signal?: AbortSignal
  ): Promise<{ base64: string | null; suggestedName: string; mimeType: string; error: string | null }> {
    const safeRef = ref.replace(/[^a-zA-Z0-9._-]/g, '_')
    const suggestedName = `${safeRef}.${format}`
    const mimeType = format === 'zip' ? 'application/zip' : 'application/x-tar'
    try {
      const buf = await this.git.outBuffer(['archive', `--format=${format}`, ref], repo, signal)
      if (buf.length > 700 * 1024) {
        return {
          base64: null,
          suggestedName,
          mimeType,
          error: 'Archive exceeds 700 KiB transfer limit for in-frame Save As. Run `git archive` in the repository terminal for large repositories.'
        }
      }
      return { base64: buf.toString('base64'), suggestedName, mimeType, error: null }
    } catch (err) {
      return { base64: null, suggestedName, mimeType, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ---- Git Mutation Actions (1:1 with VS Code Git Graph) ----

  async addRemote(repo: string, name: string, url: string, pushUrl: string | null, shouldFetch: boolean): Promise<string | null> {
    let status = await this.git.run(['remote', 'add', name, url], repo)
    if (status !== null) return status
    if (pushUrl) {
      status = await this.git.run(['remote', 'set-url', name, '--push', pushUrl], repo)
      if (status !== null) return status
    }
    return shouldFetch ? this.fetch(repo, name, false, false) : null
  }

  async editRemote(
    repo: string,
    nameOld: string,
    nameNew: string,
    urlOld: string | null,
    urlNew: string | null,
    pushUrlOld: string | null,
    pushUrlNew: string | null
  ): Promise<string | null> {
    if (nameOld !== nameNew) {
      const status = await this.git.run(['remote', 'rename', nameOld, nameNew], repo)
      if (status !== null) return status
    }
    if (urlOld !== urlNew) {
      const args = ['remote', 'set-url', nameNew]
      if (urlNew === null && urlOld !== null) args.push('--delete', urlOld)
      else if (urlOld === null && urlNew !== null) args.push('--add', urlNew)
      else if (urlNew !== null && urlOld !== null) args.push(urlNew, urlOld)
      const status = await this.git.run(args, repo)
      if (status !== null) return status
    }
    if (pushUrlOld !== pushUrlNew) {
      const args = ['remote', 'set-url', '--push', nameNew]
      if (pushUrlNew === null && pushUrlOld !== null) args.push('--delete', pushUrlOld)
      else if (pushUrlOld === null && pushUrlNew !== null) args.push('--add', pushUrlNew)
      else if (pushUrlNew !== null && pushUrlOld !== null) args.push(pushUrlNew, pushUrlOld)
      const status = await this.git.run(args, repo)
      if (status !== null) return status
    }
    return null
  }

  deleteRemote(repo: string, name: string): Promise<string | null> {
    return this.git.run(['remote', 'remove', name], repo)
  }

  pruneRemote(repo: string, name: string): Promise<string | null> {
    return this.git.run(['remote', 'prune', name], repo)
  }

  async fetch(repo: string, remote: string | null, prune: boolean, pruneTags: boolean): Promise<string | null> {
    const args = ['fetch', remote === null ? '--all' : remote]
    if (prune) args.push('--prune')
    if (pruneTags) {
      if (!prune) {
        return 'In order to Prune Tags, pruning must also be enabled when fetching.'
      }
      const ver = await this.git.getVersion()
      if (!versionAtLeast(ver, 2, 17, 0)) {
        return 'Pruning tags when fetching requires Git >= 2.17.0.'
      }
      args.push('--prune-tags')
    }
    return this.git.run(args, repo)
  }

  checkoutBranch(repo: string, branchName: string, remoteBranch: string | null): Promise<string | null> {
    const args = remoteBranch === null ? ['checkout', branchName] : ['checkout', '-b', branchName, remoteBranch]
    return this.git.run(args, repo)
  }

  async createBranch(
    repo: string,
    branchName: string,
    commitHash: string,
    checkout: boolean,
    force: boolean
  ): Promise<(string | null)[]> {
    const args: string[] = []
    if (checkout && !force) {
      args.push('checkout', '-b')
    } else {
      args.push('branch')
      if (force) args.push('-f')
    }
    args.push(branchName, commitHash)
    const results: (string | null)[] = [await this.git.run(args, repo)]
    if (results[0] === null && checkout && force) {
      results.push(await this.checkoutBranch(repo, branchName, null))
    }
    return results
  }

  renameBranch(repo: string, oldName: string, newName: string): Promise<string | null> {
    return this.git.run(['branch', '-m', oldName, newName], repo)
  }

  deleteBranch(repo: string, branchName: string, forceDelete: boolean): Promise<string | null> {
    const args = ['branch', '--delete']
    if (forceDelete) args.push('--force')
    args.push(branchName)
    return this.git.run(args, repo)
  }

  async deleteRemoteBranch(repo: string, branchName: string, remote: string): Promise<string | null> {
    const remoteStatus = await this.git.run(['push', remote, '--delete', branchName], repo)
    if (remoteStatus !== null && /remote ref does not exist/i.test(remoteStatus)) {
      const tracking = await this.git.run(['branch', '-d', '-r', `${remote}/${branchName}`], repo)
      return tracking === null
        ? null
        : `Branch does not exist on remote; deleting tracking branch ${remote}/${branchName}.\n${tracking}`
    }
    return remoteStatus
  }

  fetchIntoLocalBranch(
    repo: string,
    remote: string,
    remoteBranch: string,
    localBranch: string,
    force: boolean
  ): Promise<string | null> {
    const args = ['fetch']
    if (force) args.push('-f')
    args.push(remote, `${remoteBranch}:${localBranch}`)
    return this.git.run(args, repo)
  }

  private async areStagedChanges(repo: string): Promise<boolean> {
    try {
      const out = await this.git.out(['diff-index', '--cached', 'HEAD'], repo)
      return out.trim().length > 0
    } catch {
      return false
    }
  }

  private async commitSquashIfNeeded(repo: string, obj: string, actionOn: string): Promise<string | null> {
    if (!(await this.areStagedChanges(repo))) return null
    const args = ['commit']
    if (this.config.signCommits) args.push('-S')
    args.push('-m', `Merge ${actionOn.toLowerCase()} '${obj}'`)
    return this.git.run(args, repo)
  }

  async pullBranch(
    repo: string,
    branchName: string,
    remote: string,
    createNewCommit: boolean,
    squash: boolean
  ): Promise<string | null> {
    const args = ['pull', remote, branchName]
    if (squash) args.push('--squash')
    else if (createNewCommit) args.push('--no-ff')
    if (this.config.signCommits) args.push('-S')
    const status = await this.git.run(args, repo)
    if (status === null && squash) {
      return this.commitSquashIfNeeded(repo, `${remote}/${branchName}`, 'Branch')
    }
    return status
  }

  pushBranch(
    repo: string,
    branchName: string,
    remote: string,
    setUpstream: boolean,
    mode: PushMode
  ): Promise<string | null> {
    const args = ['push', remote, branchName]
    if (setUpstream) args.push('--set-upstream')
    if (mode !== '') args.push(`--${mode}`)
    return this.git.run(args, repo)
  }

  async pushBranchToMultipleRemotes(
    repo: string,
    branchName: string,
    remotes: string[],
    setUpstream: boolean,
    mode: PushMode
  ): Promise<(string | null)[]> {
    if (remotes.length === 0) return [`No remote(s) were specified to push branch ${branchName}.`]
    const results: (string | null)[] = []
    for (const remote of remotes) {
      const res = await this.pushBranch(repo, branchName, remote, setUpstream, mode)
      results.push(res)
      if (res !== null) break
    }
    return results
  }

  async merge(
    repo: string,
    obj: string,
    actionOn: 'Branch' | 'Remote-tracking Branch' | 'Commit',
    createNewCommit: boolean,
    squash: boolean,
    noCommit: boolean
  ): Promise<string | null> {
    const args = ['merge', obj]
    if (squash) args.push('--squash')
    else if (createNewCommit) args.push('--no-ff')
    if (noCommit) args.push('--no-commit')
    if (this.config.signCommits) args.push('-S')
    const status = await this.git.run(args, repo)
    if (status === null && squash && !noCommit) {
      return this.commitSquashIfNeeded(repo, obj, actionOn)
    }
    return status
  }

  rebaseNonInteractive(repo: string, obj: string, ignoreDate: boolean): Promise<string | null> {
    const args = ['rebase', obj]
    if (ignoreDate) args.push('--ignore-date')
    if (this.config.signCommits) args.push('-S')
    return this.git.run(args, repo)
  }

  checkoutCommit(repo: string, commitHash: string): Promise<string | null> {
    return this.git.run(['checkout', commitHash], repo)
  }

  cherrypickCommit(
    repo: string,
    commitHash: string,
    parentIndex: number,
    recordOrigin: boolean,
    noCommit: boolean
  ): Promise<string | null> {
    const args = ['cherry-pick']
    if (noCommit) args.push('--no-commit')
    if (recordOrigin) args.push('-x')
    if (this.config.signCommits) args.push('-S')
    if (parentIndex > 0) args.push('-m', String(parentIndex))
    args.push(commitHash)
    return this.git.run(args, repo)
  }

  revertCommit(repo: string, commitHash: string, parentIndex: number): Promise<string | null> {
    const args = ['revert', '--no-edit']
    if (this.config.signCommits) args.push('-S')
    if (parentIndex > 0) args.push('-m', String(parentIndex))
    args.push(commitHash)
    return this.git.run(args, repo)
  }

  dropCommit(repo: string, commitHash: string): Promise<string | null> {
    const args = ['rebase']
    if (this.config.signCommits) args.push('-S')
    args.push('--onto', `${commitHash}^`, commitHash)
    return this.git.run(args, repo)
  }

  resetToCommit(repo: string, commit: string, resetMode: ResetMode): Promise<string | null> {
    return this.git.run(['reset', `--${resetMode}`, commit], repo)
  }

  addTag(
    repo: string,
    tagName: string,
    commitHash: string,
    type: TagType,
    message: string,
    force: boolean
  ): Promise<string | null> {
    const args = ['tag']
    if (force) args.push('-f')
    if (type === 'lightweight') {
      args.push(tagName)
    } else {
      args.push(this.config.signTags ? '-s' : '-a', tagName, '-m', message)
    }
    args.push(commitHash)
    return this.git.run(args, repo)
  }

  async deleteTag(repo: string, tagName: string, deleteOnRemote: string | null): Promise<string | null> {
    if (deleteOnRemote !== null) {
      const status = await this.git.run(['push', deleteOnRemote, '--delete', tagName], repo)
      if (status !== null) return status
    }
    return this.git.run(['tag', '-d', tagName], repo)
  }

  pushTag(repo: string, tagName: string, remote: string): Promise<string | null> {
    return this.git.run(['push', remote, tagName], repo)
  }

  async pushTagToMultipleRemotes(repo: string, tagName: string, remotes: string[]): Promise<(string | null)[]> {
    if (remotes.length === 0) return [`No remote(s) were specified to push tag ${tagName}.`]
    const results: (string | null)[] = []
    for (const remote of remotes) {
      const res = await this.pushTag(repo, tagName, remote)
      results.push(res)
      if (res !== null) break
    }
    return results
  }

  pushStash(repo: string, message: string, includeUntracked: boolean): Promise<string | null> {
    const args = ['stash', 'push']
    if (includeUntracked) args.push('--include-untracked')
    if (message !== '') args.push('--message', message)
    return this.git.run(args, repo)
  }

  applyStash(repo: string, selector: string, reinstateIndex: boolean): Promise<string | null> {
    const args = ['stash', 'apply']
    if (reinstateIndex) args.push('--index')
    args.push(selector)
    return this.git.run(args, repo)
  }

  popStash(repo: string, selector: string, reinstateIndex: boolean): Promise<string | null> {
    const args = ['stash', 'pop']
    if (reinstateIndex) args.push('--index')
    args.push(selector)
    return this.git.run(args, repo)
  }

  dropStash(repo: string, selector: string): Promise<string | null> {
    return this.git.run(['stash', 'drop', selector], repo)
  }

  branchFromStash(repo: string, selector: string, branchName: string): Promise<string | null> {
    return this.git.run(['stash', 'branch', branchName, selector], repo)
  }

  cleanUntrackedFiles(repo: string, directories: boolean): Promise<string | null> {
    return this.git.run(['clean', directories ? '-fd' : '-f'], repo)
  }

  setConfigValue(repo: string, key: string, value: string, location: GitConfigLocation): Promise<string | null> {
    return this.git.run(['config', `--${location}`, key, value], repo)
  }

  unsetConfigValue(repo: string, key: string, location: GitConfigLocation): Promise<string | null> {
    return this.git.run(['config', `--${location}`, '--unset-all', key], repo)
  }

  openExternalDirDiffGui(repo: string, fromHash: string, toHash: string): Promise<string | null> {
    const args = ['difftool', '--dir-diff', '-g']
    if (fromHash === toHash) {
      args.push(toHash === UNCOMMITTED_HASH ? 'HEAD' : `${toHash}^..${toHash}`)
    } else {
      args.push(toHash === UNCOMMITTED_HASH ? fromHash : `${fromHash}..${toHash}`)
    }
    return this.git.run(args, repo)
  }
}
