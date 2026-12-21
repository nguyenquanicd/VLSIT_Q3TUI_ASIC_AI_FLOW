import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Diagnostic } from '../../api/workflow'

const run = promisify(execFile)

function blocked(code: string, message: string): { blocker: Diagnostic } {
  return { blocker: { severity: 'error', code, message } }
}

export async function gitTarget(
  root: string,
): Promise<{ branch: string; commit: string } | { blocker: Diagnostic }> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  )
  async function git(...args: string[]) {
    const { stdout } = await run('git', args, {
      cwd: root,
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_TERMINAL_PROMPT: '0',
      },
    })
    return stdout.replace(/\r?\n$/, '')
  }

  const missing = blocked(
    'GIT_REPOSITORY_MISSING',
    'Open a project rooted at a Git working tree or initialize a repository here.',
  )
  if (!root) return missing
  let ref: string
  try {
    // A linked worktree has a .git file instead of a directory.
    const marker = await lstat(join(root, '.git'))
    if (!marker.isDirectory() && !marker.isFile()) return missing
    // A non-empty prefix means Git discovered an enclosing checkout.
    const location = await git(
      'rev-parse',
      '--show-prefix',
      '--is-inside-work-tree',
    )
    if (!/^\r?\ntrue$/.test(location)) return missing
    ref = await git('symbolic-ref', '--quiet', 'HEAD')
  } catch (error) {
    const code = (error as { code?: string | number }).code
    if (code === 1)
      return blocked(
        'GIT_HEAD_DETACHED',
        'HEAD is detached. Check out a local branch before executing the flow.',
      )
    if (
      typeof code === 'number' ||
      (error as NodeJS.ErrnoException).syscall === 'lstat'
    )
      return missing
    return blocked(
      'GIT_UNAVAILABLE',
      'Cannot run Git in the project directory.',
    )
  }
  if (!ref.startsWith('refs/heads/')) {
    return blocked(
      'GIT_HEAD_DETACHED',
      'Check out a local branch before executing the flow.',
    )
  }
  const branch = ref.slice('refs/heads/'.length)
  try {
    const commit = await git('rev-parse', '--verify', 'HEAD^{commit}')
    // Walk only the target snapshot. This checks missing objects without
    // creating a worktree, refreshing the index or fetching from a remote.
    await git(
      'rev-list',
      '--objects',
      '--quiet',
      '--no-walk',
      '--missing=error',
      commit,
      '--',
    )
    if (
      (await git('symbolic-ref', '--quiet', 'HEAD')) !== ref ||
      (await git('rev-parse', '--verify', ref)) !== commit
    ) {
      return blocked(
        'GIT_TARGET_CHANGED',
        'The target branch or commit changed. Retry execution.',
      )
    }
    return { branch, commit }
  } catch {
    return blocked(
      'GIT_COMMIT_MISSING',
      'The target branch has no checkoutable commit. Create an initial commit or restore missing Git objects.',
    )
  }
}
