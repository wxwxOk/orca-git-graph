import { spawn } from 'node:child_process'

export const EOL_REGEX = /\r\n|\r|\n/g

export interface GitRunResult {
  code: number
  stdout: Buffer
  stderr: string
  error: Error | null
}

export interface GitVersion {
  raw: string
  major: number
  minor: number
  patch: number
}

export function parseGitVersion(output: string): GitVersion | null {
  const m = output.match(/(\d+)\.(\d+)\.(\d+)/)
  if (!m) return null
  return {
    raw: `${m[1]}.${m[2]}.${m[3]}`,
    major: parseInt(m[1], 10),
    minor: parseInt(m[2], 10),
    patch: parseInt(m[3], 10)
  }
}

export function versionAtLeast(version: GitVersion | null, minMajor: number, minMinor: number, minPatch = 0): boolean {
  if (!version) return true
  if (version.major !== minMajor) return version.major > minMajor
  if (version.minor !== minMinor) return version.minor > minMinor
  return version.patch >= minPatch
}

export function formatGitError(error: Error | null, stdout: Buffer, stderr: string): string {
  const out = stdout.toString('utf8')
  const combined = `${stderr}${out}`.trim()
  if (combined) return combined
  if (error) return error.message
  return 'Git command failed.'
}

export class GitRunner {
  private gitPath: string
  private versionPromise: Promise<GitVersion | null> | null = null

  constructor(gitPath = 'git') {
    this.gitPath = gitPath.trim() || 'git'
  }

  setGitPath(next: string): void {
    const clean = next.trim() || 'git'
    if (clean !== this.gitPath) {
      this.gitPath = clean
      this.versionPromise = null
    }
  }

  getGitPath(): string {
    return this.gitPath
  }

  async getVersion(): Promise<GitVersion | null> {
    if (!this.versionPromise) {
      this.versionPromise = this.execRaw(['--version'], process.cwd())
        .then((res) => (res.code === 0 ? parseGitVersion(res.stdout.toString('utf8')) : null))
        .catch(() => null)
    }
    return this.versionPromise
  }

  execRaw(args: string[], cwd: string, signal?: AbortSignal): Promise<GitRunResult> {
    return new Promise((resolve) => {
      const child = spawn(this.gitPath, args, {
        cwd,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C'
        },
        windowsHide: true
      })

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let settled = false

      const finish = (code: number, error: Error | null) => {
        if (settled) return
        settled = true
        if (signal) signal.removeEventListener('abort', onAbort)
        resolve({
          code,
          stdout: Buffer.concat(stdoutChunks),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          error
        })
      }

      const onAbort = () => {
        child.kill('SIGTERM')
        finish(-1, new Error('Cancelled'))
      }

      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
      child.on('error', (err) => finish(-1, err))
      child.on('close', (code) => finish(code ?? -1, null))
    })
  }

  async out(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
    const res = await this.execRaw(args, cwd, signal)
    if (res.code !== 0) {
      throw new Error(formatGitError(res.error, res.stdout, res.stderr))
    }
    return res.stdout.toString('utf8')
  }

  async outBuffer(args: string[], cwd: string, signal?: AbortSignal): Promise<Buffer> {
    const res = await this.execRaw(args, cwd, signal)
    if (res.code !== 0) {
      throw new Error(formatGitError(res.error, res.stdout, res.stderr))
    }
    return res.stdout
  }

  async run(args: string[], cwd: string, signal?: AbortSignal): Promise<string | null> {
    const res = await this.execRaw(args, cwd, signal)
    if (res.code === 0) return null
    return formatGitError(res.error, res.stdout, res.stderr)
  }
}
