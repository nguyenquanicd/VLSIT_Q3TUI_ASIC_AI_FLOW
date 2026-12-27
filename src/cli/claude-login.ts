import { lstat, mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { ApiError } from '../api/error'
import {
  connectionKey,
  privateDirectory,
} from '../server/runtime/opencode/hosts'

const cancelled = () =>
  new DOMException('Claude Code sign-in was cancelled.', 'AbortError')

async function privateClaudeConfig(dir: string) {
  const config = join(dir, '.claude')
  try {
    await mkdir(config, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const entry = await lstat(config)
  if (
    !entry.isDirectory() ||
    entry.uid !== process.getuid?.() ||
    (entry.mode & 0o7777) !== 0o700
  )
    throw new ApiError(
      'PERMISSION_DENIED',
      'Private Claude profile directory required.',
    )
  return config
}

/** Isolated login only. Verification of the resulting profile belongs to the server. */
export async function signInClaude(
  id: string,
  signal: AbortSignal,
  timeoutMs = 300_000,
): Promise<void> {
  if (signal.aborted) throw cancelled()
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY)
    throw new ApiError(
      'UNAVAILABLE',
      'Open an interactive terminal to sign in with Claude Code.',
    )
  if (!id.trim())
    throw new ApiError('VALIDATION_ERROR', 'A connection ID is required.')

  // Only use an installed executable from the operator's absolute PATH
  // entries. No implicit project-relative or empty PATH components.
  const path = (process.env.PATH ?? '')
    .split(delimiter)
    .filter(isAbsolute)
    .join(delimiter)
  const cli = path && Bun.which('claude', { PATH: path })
  const executable = cli && (await realpath(cli).catch(() => undefined))
  if (!executable)
    throw new ApiError('UNAVAILABLE', 'Install Claude Code and try again.')
  let dir: string
  let config: string
  try {
    dir = await privateDirectory(
      resolve(process.env.Q3STUDIO_HOME || join(homedir(), '.q3studio')),
      connectionKey(id, { provider: 'claude-agent' }),
    )
    config = await privateClaudeConfig(dir)
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(
      'UNAVAILABLE',
      'Unable to open the Claude login directory.',
    )
  }
  if (signal.aborted) throw cancelled()

  let child: Bun.Subprocess<'inherit', 'inherit', 'inherit'>
  try {
    // Remain in the terminal's foreground group. The TUI owns raw mode and
    // SIGINT while the child runs. Never pipe or inspect the sign-in dialogue.
    child = Bun.spawn([executable, 'auth', 'login'], {
      cwd: dir,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
      env: {
        HOME: dir,
        CLAUDE_CONFIG_DIR: config,
        PATH: [dirname(executable), '/usr/bin', '/bin'].join(delimiter),
        TERM: process.env.TERM,
        LANG: process.env.LANG,
      },
    })
  } catch {
    throw new ApiError('UNAVAILABLE', 'Unable to start Claude Code sign-in.')
  }

  let stopped: 'cancelled' | 'timeout' | undefined
  let force: ReturnType<typeof setTimeout> | undefined
  const terminate = (reason: NonNullable<typeof stopped>) => {
    if (stopped) return
    stopped = reason
    child.kill('SIGTERM')
    force = setTimeout(() => child.kill('SIGKILL'), 750)
  }
  const abort = () => terminate('cancelled')
  signal.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(() => terminate('timeout'), timeoutMs)
  try {
    if (signal.aborted) abort()
    // Do not let the caller resume the renderer while the CLI still owns I/O.
    const code = await child.exited.catch(() => null)
    if (stopped === 'timeout')
      throw new ApiError('UNAVAILABLE', 'Claude Code sign-in timed out.')
    if (signal.aborted) throw cancelled()
    if (code !== 0)
      throw new ApiError('UNAVAILABLE', 'Claude Code sign-in failed.')
  } finally {
    clearTimeout(timeout)
    clearTimeout(force)
    signal.removeEventListener('abort', abort)
  }
}
