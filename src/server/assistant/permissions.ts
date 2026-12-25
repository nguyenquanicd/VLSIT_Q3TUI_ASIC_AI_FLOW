/**
 * Decides whether one Assistant tool action runs, asks the user, or is refused.
 * Input and output are plain data. The only side effect is reading file system
 * metadata to resolve paths.
 */

import { homedir } from 'node:os'
import { analyzeScript, type ShellPart } from './permissions-commands'
import {
  type PathPolicy,
  type PermissionPaths,
  pathPolicy,
  refusals,
  resolvePath,
} from './permissions-paths'

export type PermissionAction =
  'read' | 'search' | 'edit' | 'shell' | 'webfetch' | 'websearch'

export type PermissionMode = 'ask' | 'full'

export interface PermissionRule {
  action: string
  pattern: string
}

export interface PermissionRequest {
  action: PermissionAction
  /**
   * File paths for read, search and edit; a search pattern may end in
   * wildcards. For shell, used only when `command` is absent.
   */
  resources: readonly string[]
  /** The exact shell command. */
  command?: string
  /** Working directory of the tool. Defaults to the project root. */
  cwd?: string
  mode: PermissionMode
  rules: readonly PermissionRule[]
  paths: Omit<PermissionPaths, 'home'> & { home?: string }
}

export type PermissionDecision =
  | { effect: 'allow' }
  | {
      effect: 'ask'
      reason: string
      /**
       * Shown verbatim. Always allow saves `{ action, pattern: rule }` with the
       * request's action.
       */
      rule?: string
      /** Deletes or discards work that cannot be recovered. */
      destructive: boolean
    }
  | { effect: 'deny'; reason: string }

const allow: PermissionDecision = { effect: 'allow' }
const deny = (reason: string): PermissionDecision => ({
  effect: 'deny',
  reason,
})

const unresolved = 'Cannot determine which file this targets.'

/** The part of a search pattern that names a directory. */
function searchRoot(resource: string): string | undefined {
  const wildcard = resource.search(/[*?[{]/)
  if (wildcard < 0) return resource
  if (resource.slice(wildcard).includes('..')) return
  const prefix = resource.slice(0, wildcard)
  return prefix.slice(0, prefix.lastIndexOf('/') + 1) || '.'
}

function fileDecision(
  request: PermissionRequest,
  policy: PathPolicy,
  base: string,
  home: string,
): PermissionDecision {
  const { action, mode, rules } = request
  const resources =
    action === 'search' && !request.resources.length ? ['.'] : request.resources
  if (!resources.length) return deny(unresolved)
  const external: string[] = []
  for (const resource of resources) {
    const target = action === 'search' ? searchRoot(resource) : resource
    const candidates =
      target === undefined ? undefined : resolvePath(target, base, home)
    if (!candidates) return deny(unresolved)
    if (candidates.some(policy.inCredentials)) return deny(refusals.credentials)
    if (action === 'search' && candidates.some(policy.containsCredentials))
      return deny(
        'This search would include stored credentials. Search a narrower directory.',
      )
    if (action !== 'edit') continue
    if (candidates.some(policy.inStepWorktree))
      return deny(refusals.stepWorktree)
    if (candidates.some(policy.inProjectState))
      return deny(refusals.projectState)
    if (candidates.some(policy.isSettings)) return deny(refusals.settings)
    const away = candidates.find(
      (path) => !policy.inProject(path) && !policy.inScratch(path),
    )
    if (away !== undefined) external.push(away)
  }
  const uncovered = [...new Set(external)].filter(
    (path) =>
      !rules.some((rule) => rule.action === 'edit' && rule.pattern === path),
  )
  if (mode === 'full' || !uncovered.length) return allow
  return {
    effect: 'ask',
    reason: 'Writes outside the project.',
    destructive: false,
    ...(uncovered.length === 1 ? { rule: uncovered[0] } : {}),
  }
}

function shellDecision(
  request: PermissionRequest,
  policy: PathPolicy,
  base: string,
  home: string,
): PermissionDecision {
  const { mode, rules } = request
  const sources = request.command?.trim()
    ? [request.command]
    : request.resources.filter((resource) => resource.trim())
  if (!sources.length && mode !== 'full')
    return {
      effect: 'ask',
      reason: 'Cannot determine what this command does.',
      destructive: false,
    }
  const projectRoot =
    resolvePath(request.paths.projectRoot, '/', home)?.[0] ??
    request.paths.projectRoot
  const cwd = resolvePath(base, projectRoot, home)?.[0]
  const parts: ShellPart[] = sources.flatMap((source) =>
    analyzeScript(source, { projectRoot, home, policy, cwd }),
  )
  const refused = parts
    .flatMap((part) => part.risks)
    .find((found) => found.deny)
  if (refused?.deny) return deny(refused.deny)
  if (mode === 'full') return allow
  const saved = new Set(
    rules.filter((rule) => rule.action === 'shell').map((rule) => rule.pattern),
  )
  const uncovered = parts.filter(
    (part) =>
      part.risks.length &&
      !(part.pattern !== undefined && saved.has(part.pattern)),
  )
  const worst = uncovered
    .flatMap((part) => part.risks)
    .sort((left, right) => left.rank - right.rank)[0]
  if (!worst) return allow
  // Only one rule can be saved, so it must cover everything still asked.
  const patterns = new Set(uncovered.map((part) => part.pattern))
  const [rule] = patterns
  return {
    effect: 'ask',
    reason: worst.reason,
    destructive: uncovered.some((part) =>
      part.risks.some((found) => found.destructive),
    ),
    ...(patterns.size === 1 && rule !== undefined ? { rule } : {}),
  }
}

export function evaluatePermission(
  request: PermissionRequest,
): PermissionDecision {
  const { action } = request
  if (action === 'webfetch' || action === 'websearch') return allow
  const home = request.paths.home ?? homedir()
  const policy = pathPolicy({ ...request.paths, home })
  const base = request.cwd ?? request.paths.projectRoot
  return action === 'shell'
    ? shellDecision(request, policy, base, home)
    : fileDecision(request, policy, base, home)
}
