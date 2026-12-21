import { execFileSync } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'

// Untracked files outside the tool's lifetime have no proven owner.
// A failed or oversized listing only disables automatic cleanup.
export function untracked(checkout: string) {
  try {
    const bytes = execFileSync(
      'git',
      [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        'ls-files',
        '--others',
        '-z',
      ],
      {
        cwd: checkout,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_OPTIONAL_LOCKS: '0',
        },
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 4 * 1024 * 1024,
      },
    )
    const text = bytes.toString('utf8')
    if (!Buffer.from(text).equals(bytes)) return
    return new Set(text.split('\0').filter(Boolean))
  } catch {
    return
  }
}

function identity(checkout: string, path: string) {
  try {
    const file = join(checkout, path)
    if (relative(checkout, file) !== path || relative(file, realpathSync(file)))
      return
    const stat = lstatSync(file, { bigint: true })
    if (stat.isFile() && stat.nlink === 1n)
      return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(
        ':',
      )
  } catch {
    // Retain files that changed while collecting the inventory.
  }
}

export function matchesGenerated(
  checkout: string,
  path: string,
  generated?: Record<string, string>,
) {
  return (
    !!generated &&
    Object.hasOwn(generated, path) &&
    typeof generated[path] === 'string' &&
    generated[path] === identity(checkout, path)
  )
}

export function newFiles(checkout: string, before: Set<string> | undefined) {
  if (!before) return
  const after = untracked(checkout)
  if (!after) return
  const files: Record<string, string> = Object.create(null)
  for (const path of after) {
    if (before.has(path)) continue
    const key = identity(checkout, path)
    if (key) files[path] = key
  }
  return files
}
