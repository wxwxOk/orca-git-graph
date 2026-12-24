import type {
  DateFormat,
  GitFileChange,
  GitRemoteRef,
  IssueLinkingConfig,
  PullRequestConfig,
  SpaceSubstitution
} from '../shared/protocol.ts'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function abbrevCommit(hash: string): string {
  if (hash.endsWith('^')) {
    const base = hash.slice(0, -1)
    return `${base.length > 8 ? base.slice(0, 8) : base}^`
  }
  return hash.length > 8 ? hash.slice(0, 8) : hash
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`
}

export function formatDate(unixSeconds: number, format: DateFormat, nowMs = Date.now()): { title: string; value: string } {
  const d = new Date(unixSeconds * 1000)
  const year = d.getFullYear()
  const monthNum = pad2(d.getMonth() + 1)
  const day = pad2(d.getDate())
  const hours = pad2(d.getHours())
  const minutes = pad2(d.getMinutes())
  const fullReadable = `${d.getDate()} ${MONTHS[d.getMonth()]} ${year} ${hours}:${minutes}`
  const isoDate = `${year}-${monthNum}-${day}`

  if (format === 'Date Only') {
    return { title: fullReadable, value: `${d.getDate()} ${MONTHS[d.getMonth()]} ${year}` }
  }
  if (format === 'ISO Date & Time') {
    return { title: fullReadable, value: `${isoDate} ${hours}:${minutes}` }
  }
  if (format === 'ISO Date Only') {
    return { title: fullReadable, value: isoDate }
  }
  if (format === 'Relative') {
    const diffSec = Math.max(0, Math.round(nowMs / 1000) - unixSeconds)
    let value: string
    if (diffSec < 60) value = `${diffSec} second${diffSec === 1 ? '' : 's'} ago`
    else if (diffSec < 3600) {
      const m = Math.round(diffSec / 60)
      value = `${m} minute${m === 1 ? '' : 's'} ago`
    } else if (diffSec < 86400) {
      const h = Math.round(diffSec / 3600)
      value = `${h} hour${h === 1 ? '' : 's'} ago`
    } else if (diffSec < 2592000) {
      const days = Math.round(diffSec / 86400)
      value = `${days} day${days === 1 ? '' : 's'} ago`
    } else if (diffSec < 31536000) {
      const months = Math.round(diffSec / 2592000)
      value = `${months} month${months === 1 ? '' : 's'} ago`
    } else {
      const years = Math.round(diffSec / 31536000)
      value = `${years} year${years === 1 ? '' : 's'} ago`
    }
    return { title: fullReadable, value }
  }
  return { title: fullReadable, value: fullReadable }
}

export function applySpaceSubstitution(value: string, mode: SpaceSubstitution): string {
  if (mode === 'Hyphen') return value.replace(/ /g, '-')
  if (mode === 'Underscore') return value.replace(/ /g, '_')
  return value
}

export interface CombinedHeadRef {
  name: string
  remotes: string[]
}

export interface CombinedRefsResult {
  heads: CombinedHeadRef[]
  remotes: GitRemoteRef[]
}

/** Combines local & remote branches when they point to the same branch name on the same commit. */
export function combineRefs(
  heads: string[],
  remotes: GitRemoteRef[],
  combine: boolean
): CombinedRefsResult {
  if (!combine) {
    return {
      heads: heads.map((name) => ({ name, remotes: [] })),
      remotes: [...remotes]
    }
  }
  const combinedHeads: CombinedHeadRef[] = heads.map((name) => ({ name, remotes: [] }))
  const remainingRemotes: GitRemoteRef[] = []

  for (const rem of remotes) {
    let matched = false
    if (rem.remote) {
      const prefix = `${rem.remote}/`
      if (rem.name.startsWith(prefix)) {
        const bare = rem.name.slice(prefix.length)
        const target = combinedHeads.find((h) => h.name === bare)
        if (target) {
          target.remotes.push(rem.remote)
          matched = true
        }
      }
    }
    if (!matched) {
      remainingRemotes.push(rem)
    }
  }
  return { heads: combinedHeads, remotes: remainingRemotes }
}

export interface FileTreeFolder {
  type: 'folder'
  name: string
  folderPath: string
  folders: FileTreeFolder[]
  files: GitFileChange[]
}

export function buildFileTree(files: GitFileChange[], compactFolders: boolean): FileTreeFolder {
  const root: FileTreeFolder = { type: 'folder', name: '', folderPath: '', folders: [], files: [] }

  for (const file of files) {
    const parts = file.newFilePath.split('/')
    let cur = root
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]
      let child = cur.folders.find((f) => f.name === seg)
      if (!child) {
        child = {
          type: 'folder',
          name: seg,
          folderPath: cur.folderPath ? `${cur.folderPath}/${seg}` : seg,
          folders: [],
          files: []
        }
        cur.folders.push(child)
      }
      cur = child
    }
    cur.files.push(file)
  }

  const sortAndCompact = (folder: FileTreeFolder): void => {
    folder.folders.sort((a, b) => a.name.localeCompare(b.name))
    folder.files.sort((a, b) => a.newFilePath.localeCompare(b.newFilePath))
    for (let i = 0; i < folder.folders.length; i++) {
      let child = folder.folders[i]
      sortAndCompact(child)
      if (compactFolders) {
        while (child.files.length === 0 && child.folders.length === 1) {
          const grand = child.folders[0]
          child = {
            type: 'folder',
            name: `${child.name}/${grand.name}`,
            folderPath: grand.folderPath,
            folders: grand.folders,
            files: grand.files
          }
        }
        folder.folders[i] = child
      }
    }
  }

  sortAndCompact(root)
  return root
}

function applyInlineMarkdown(escapedText: string): string {
  // Inline code first so asterisks inside backticks stay literal
  const codeSegments: string[] = []
  let out = escapedText.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    const idx = codeSegments.length
    codeSegments.push(`<code>${inner}</code>`)
    return `\u0000CODE${idx}\u0000`
  })
  // Bold + italic
  out = out.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<b><i>$1</i></b>')
  // Bold
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
  // Italic
  out = out.replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,!?:;]|$)/g, '$1<i>$2</i>')
  // Restore code segments
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeSegments[parseInt(idx, 10)] ?? '')
  return out
}

export function highlightMatchesInHtml(html: string, regex: RegExp | null): string {
  if (!regex) return html
  // Only replace inside text nodes (outside HTML tags)
  return html.replace(/(<[^>]+>)|([^<]+)/g, (segment, tag: string | undefined, text: string | undefined) => {
    if (tag) return tag
    if (!text) return segment
    const cloned = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`)
    return text.replace(cloned, (m) => (m ? `<span class="findMatch">${m}</span>` : m))
  })
}

export function formatRichText(
  raw: string,
  options: {
    markdown: boolean
    linkUrls: boolean
    issueLinking: IssueLinkingConfig | null
    highlightRegex?: RegExp | null
  }
): string {
  const placeholders: string[] = []
  const stash = (html: string): string => {
    const id = placeholders.length
    placeholders.push(html)
    return `\u0001LINK${id}\u0001`
  }

  let working = raw

  // 1. Extract URLs before escaping/markdown so URLs remain intact
  if (options.linkUrls) {
    working = working.replace(/https?:\/\/[^\s<>"'`)\]]+/g, (url) => {
      const safe = escapeHtml(url)
      return stash(`<a class="externalLink" data-url="${safe}" href="${safe}">${safe}</a>`)
    })
  }

  // 2. Apply Issue Linking regex if valid
  if (options.issueLinking && options.issueLinking.issue && options.issueLinking.url) {
    try {
      const re = new RegExp(options.issueLinking.issue, 'g')
      working = working.replace(re, (...args) => {
        const fullMatch = args[0] as string
        if (fullMatch.includes('\u0001LINK')) return fullMatch
        let targetUrl = options.issueLinking!.url
        for (let g = 1; g < args.length - 2; g++) {
          const cap = args[g]
          if (typeof cap === 'string') {
            targetUrl = targetUrl.replace(new RegExp(`\\$${g}`, 'g'), encodeURIComponent(cap))
          }
        }
        const safeUrl = escapeHtml(targetUrl)
        const safeText = escapeHtml(fullMatch)
        return stash(`<a class="externalLink issueLink" data-url="${safeUrl}" href="${safeUrl}">${safeText}</a>`)
      })
    } catch {
      // Invalid user regex; ignore safely
    }
  }

  let html = escapeHtml(working)
  if (options.markdown) {
    html = applyInlineMarkdown(html)
  }

  html = html.replace(/\u0001LINK(\d+)\u0001/g, (_m, idx: string) => placeholders[parseInt(idx, 10)] ?? '')
  if (options.highlightRegex) {
    html = highlightMatchesInHtml(html, options.highlightRegex)
  }
  return html
}

export function detectRemoteProvider(remoteUrl: string | null): {
  provider: 'github' | 'gitlab' | 'bitbucket'
  hostRootUrl: string
  owner: string
  repo: string
} | null {
  if (!remoteUrl) return null
  const trimmed = remoteUrl.trim().replace(/\.git$/, '')
  let host = ''
  let pathPart = ''

  const httpsMatch = trimmed.match(/^https?:\/\/(?:[^@]+@)?([^/]+)\/(.+)$/)
  const sshMatch = trimmed.match(/^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/)
  if (httpsMatch) {
    host = httpsMatch[1]
    pathPart = httpsMatch[2]
  } else if (sshMatch) {
    host = sshMatch[1]
    pathPart = sshMatch[2]
  } else {
    return null
  }

  const segs = pathPart.split('/').filter(Boolean)
  if (segs.length < 2) return null
  const repo = segs.pop()!
  const owner = segs.join('/')
  const lowerHost = host.toLowerCase()
  const provider: 'github' | 'gitlab' | 'bitbucket' = lowerHost.includes('gitlab')
    ? 'gitlab'
    : lowerHost.includes('bitbucket')
      ? 'bitbucket'
      : 'github'
  return {
    provider,
    hostRootUrl: `https://${host}`,
    owner,
    repo
  }
}

export function buildPullRequestUrl(
  config: PullRequestConfig,
  sourceBranch: string
): string | null {
  const host = config.hostRootUrl.replace(/\/+$/, '')
  const encBranch = encodeURIComponent(sourceBranch)
  const encDest = encodeURIComponent(config.destBranch || 'main')
  const sameRepo = config.sourceOwner === config.destOwner && config.sourceRepo === config.destRepo

  if (config.provider === 'github') {
    const compare = sameRepo
      ? `${encDest}...${encBranch}`
      : `${encDest}...${encodeURIComponent(config.sourceOwner)}:${encBranch}`
    return `${host}/${config.destOwner}/${config.destRepo}/compare/${compare}?expand=1`
  }
  if (config.provider === 'gitlab') {
    const targetProject = config.destProjectId ? `&merge_request[target_project_id]=${encodeURIComponent(config.destProjectId)}` : ''
    return `${host}/${config.sourceOwner}/${config.sourceRepo}/-/merge_requests/new?merge_request[source_branch]=${encBranch}&merge_request[target_branch]=${encDest}${targetProject}`
  }
  if (config.provider === 'bitbucket') {
    return `${host}/${config.sourceOwner}/${config.sourceRepo}/pull-requests/new?source=${encBranch}&dest=${encodeURIComponent(config.destOwner)}/${encodeURIComponent(config.destRepo)}::${encDest}`
  }
  if (config.provider === 'custom' && config.customTemplateUrl) {
    const vars: Record<string, string> = {
      $1: host,
      $2: config.sourceOwner,
      $3: config.sourceRepo,
      $4: encBranch,
      $5: config.destOwner,
      $6: config.destRepo,
      $7: encDest,
      $8: config.destProjectId
    }
    return config.customTemplateUrl.replace(/\$[1-8]/g, (tok) => vars[tok] ?? tok)
  }
  return null
}
