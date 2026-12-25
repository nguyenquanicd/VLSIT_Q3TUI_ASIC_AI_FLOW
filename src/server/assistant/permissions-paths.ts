import { lstatSync, readlinkSync, statSync } from 'node:fs'
import { dirname, join, normalize, sep } from 'node:path'

export interface PermissionPaths {
  projectRoot: string
  /** Directories or files holding Q3 Studio credentials. */
  credentialStores: readonly string[]
  projectState: string
  stepWorktrees: readonly string[]
  /** Settings files that change only through the settings operation. */
  settingsFiles?: readonly string[]
  /** Expands `~`. */
  home: string
  /** The Assistant's private temporary directory. */
  scratch?: string
}

export const refusals = {
  credentials: 'Stored credentials are not available to the Assistant.',
  stepWorktree: 'An active step worktree can only be changed by its step.',
  projectState:
    'Q3 Studio project state can only change through its operations.',
  settings: 'Change Q3 Studio settings with q3_apply_settings.',
  container: 'This reaches Q3 Studio state or settings files.',
}

const maximumLinks = 40

/**
 * Follows symlinks component by component, so `..` applies to the link target
 * and missing files resolve through their nearest existing parent. Returns
 * undefined for a link loop.
 */
function physical(path: string): string | undefined {
  const pending = path.split(sep)
  let current: string = sep
  let links = 0
  while (pending.length) {
    const segment = pending.shift()
    if (!segment || segment === '.') continue
    if (segment === '..') {
      current = dirname(current)
      continue
    }
    const next = join(current, segment)
    let target: string | undefined
    try {
      if (lstatSync(next).isSymbolicLink()) target = readlinkSync(next)
    } catch {
      target = undefined
    }
    if (target === undefined) {
      current = next
      continue
    }
    if (++links > maximumLinks) return
    if (target.startsWith(sep)) current = sep
    pending.unshift(...target.split(sep))
  }
  return current
}

/**
 * Both readings of a path: as the kernel walks it and after the lexical
 * normalization a tool may apply first. Undefined when it cannot be resolved.
 */
export function resolvePath(
  input: string,
  base: string,
  home: string,
): string[] | undefined {
  if (!input || input.includes('\0')) return
  const expanded =
    input === '~' || input.startsWith(`~${sep}`) ? home + input.slice(1) : input
  const absolute = expanded.startsWith(sep) ? expanded : base + sep + expanded
  const walked = physical(absolute)
  const normalized = physical(normalize(absolute))
  if (walked === undefined || normalized === undefined) return
  return walked === normalized ? [walked] : [walked, normalized]
}

function inside(path: string, root: string): boolean {
  return (
    path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)
  )
}

export interface PathPolicy {
  inCredentials(path: string): boolean
  containsCredentials(path: string): boolean
  inProjectState(path: string): boolean
  inStepWorktree(path: string): boolean
  inProject(path: string): boolean
  isSettings(path: string): boolean
  /** Project state, an active step worktree or a settings file. */
  isProtected(path: string): boolean
  /** Protected files and directories at or below this directory. */
  protectedWithin(path: string): string[]
  /** The private temporary directory itself, when there is one. */
  scratch: string | undefined
  /** Strictly inside the private temporary directory. */
  inScratch(path: string): boolean
}

export function pathPolicy(paths: PermissionPaths): PathPolicy {
  const resolve = (path: string) => physical(path) ?? normalize(path)
  const root = resolve(paths.projectRoot)
  const state = resolve(paths.projectState)
  const credentials = paths.credentialStores.map(resolve)
  const worktrees = paths.stepWorktrees.map(resolve)
  const settings = (paths.settingsFiles ?? []).map(resolve)
  const scratch = paths.scratch ? resolve(paths.scratch) : undefined
  return {
    scratch,
    inScratch: (path) => !!scratch && path !== scratch && inside(path, scratch),
    inCredentials: (path) => credentials.some((item) => inside(path, item)),
    containsCredentials: (path) =>
      credentials.some((item) => inside(item, path)),
    inProjectState: (path) => inside(path, state),
    inStepWorktree: (path) => worktrees.some((item) => inside(path, item)),
    inProject: (path) => inside(path, root),
    isSettings: (path) => settings.includes(path),
    isProtected: (path) =>
      settings.includes(path) ||
      inside(path, state) ||
      worktrees.some((item) => inside(path, item)),
    protectedWithin: (path) =>
      [state, ...settings, ...worktrees].filter((item) => inside(item, path)),
  }
}

export function fileKind(
  path: string,
): 'missing' | 'directory' | 'file' | 'empty' | 'other' {
  try {
    const stats = statSync(path)
    if (stats.isDirectory()) return 'directory'
    if (!stats.isFile()) return 'other'
    return stats.size ? 'file' : 'empty'
  } catch {
    return 'missing'
  }
}
