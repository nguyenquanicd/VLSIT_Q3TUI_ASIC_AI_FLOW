/**
 * The user home of the test process. Importing this module points
 * Q3STUDIO_HOME at a fresh private directory, so no test can resolve the real
 * one, not even after an abandoned body or a late server outlived its project.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'

/** Directories no test may use as its user home, or use a path inside. */
export const protectedHomes = [
  join(userInfo().homedir, '.q3studio'),
  join(homedir(), '.q3studio'),
]

export const testUserHome = realpathSync(
  mkdtempSync(join(tmpdir(), 'q3-test-user-')),
)
process.env.Q3STUDIO_HOME = testUserHome

// Follows links in the part of the path that exists.
function canonical(path: string): string {
  const full = resolve(path)
  try {
    return realpathSync(full)
  } catch {
    const parent = dirname(full)
    return parent === full ? full : join(canonical(parent), basename(full))
  }
}

export function assertTestHome(path: string) {
  for (const real of protectedHomes) {
    const inside = relative(canonical(real), canonical(path))
    if (
      inside !== '..' &&
      !inside.startsWith(`..${sep}`) &&
      !isAbsolute(inside)
    )
      throw Error(`A test must not use the real user home: ${path}`)
  }
}

/**
 * Uses `path` as the user home. The returned function restores the previous
 * one and never leaves the variable unset.
 */
export function enterUserHome(path: string) {
  assertTestHome(path)
  const previous = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = path
  return () => restoreUserHome(previous)
}

export function restoreUserHome(previous: string | undefined) {
  process.env.Q3STUDIO_HOME = previous || testUserHome
}

export function removeTestUserHome() {
  try {
    rmSync(testUserHome, { recursive: true, force: true })
  } catch (error) {
    // NFS keeps a deleted file that a late server still holds open.
    const { code } = error as NodeJS.ErrnoException
    if (code !== 'EBUSY' && code !== 'ENOTEMPTY') throw error
  }
}
