import { existsSync, watch, type FSWatcher } from 'node:fs'
import { resolve } from 'node:path'
import type { GitRunner } from './git.ts'

export interface RepoWatcherHandle {
  mute(): void
  unmute(): void
  close(): void
}

const DEBOUNCE_MS = 450
const UNMUTE_GRACE_MS = 900

export async function createRepoWatcher(
  git: GitRunner,
  repoRoot: string,
  onChange: () => void
): Promise<RepoWatcherHandle | null> {
  let gitDir: string
  let commonDir: string
  try {
    gitDir = resolve(repoRoot, (await git.out(['rev-parse', '--git-dir'], repoRoot)).trim())
    commonDir = resolve(repoRoot, (await git.out(['rev-parse', '--git-common-dir'], repoRoot)).trim())
  } catch {
    return null
  }

  const watchers: FSWatcher[] = []
  let muted = false
  let muteUntil = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let closed = false

  const trigger = (filename?: string | Buffer | null) => {
    if (closed) return
    if (muted || Date.now() < muteUntil) return
    const name = filename ? String(filename) : ''
    if (
      name.endsWith('.lock') ||
      name.includes('.orca-git-graph') ||
      name.startsWith('objects/') ||
      name.startsWith('objects\\')
    ) {
      return
    }
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (!closed && !muted && Date.now() >= muteUntil) {
        onChange()
      }
    }, DEBOUNCE_MS)
  }

  const tryWatch = (target: string, recursive = false) => {
    if (!existsSync(target)) return
    try {
      const w = watch(target, { recursive }, (_event, fname) => trigger(fname))
      w.on('error', () => {
        // Ignore transient watch errors (e.g. git gc / worktree removal)
      })
      watchers.push(w)
    } catch {
      // Recursive fs.watch may not be supported on all filesystems; fallback to non-recursive
      if (recursive) {
        try {
          const w = watch(target, (_event, fname) => trigger(fname))
          w.on('error', () => {})
          watchers.push(w)
        } catch {
          // ignore
        }
      }
    }
  }

  tryWatch(gitDir, false)
  tryWatch(resolve(commonDir, 'refs'), true)
  tryWatch(resolve(commonDir, 'logs', 'refs'), true)
  if (commonDir !== gitDir) {
    tryWatch(commonDir, false)
  }

  return {
    mute() {
      muted = true
    },
    unmute() {
      muted = false
      muteUntil = Date.now() + UNMUTE_GRACE_MS
    },
    close() {
      closed = true
      if (debounceTimer) {
        clearTimeout(debounceTimer)
        debounceTimer = null
      }
      for (const w of watchers) {
        try {
          w.close()
        } catch {
          // ignore
        }
      }
      watchers.length = 0
    }
  }
}
