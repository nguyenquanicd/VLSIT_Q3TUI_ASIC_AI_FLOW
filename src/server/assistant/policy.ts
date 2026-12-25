/** Maps the agent's SDK actions to the permission rules. */

import type { PermissionDecision, PermissionPolicy } from './agent'
import {
  evaluatePermission,
  type PermissionMode,
  type PermissionRule,
  type PermissionRequest as Rules,
} from './permissions'
import { patchChanges, quoted } from './policy-patch'

export type PolicySources = {
  /** Read at each evaluation, so a changed setting applies at once. */
  mode(): Promise<PermissionMode>
  rules(): readonly PermissionRule[]
  paths(): Rules['paths']
}

const allow: PermissionDecision = { effect: 'allow' }
/**
 * The SDK asks for the directory before the action itself. The action that
 * follows is evaluated against the same target.
 */
const free = new Set(['external_directory', 'todowrite'])

const field = (input: unknown, name: string) => {
  const value = (input as Record<string, unknown> | undefined)?.[name]
  return typeof value === 'string' && value ? value : undefined
}

/** Search resources are patterns, so the searched path comes from the input. */
function searched(action: string, input: unknown) {
  if (!input || typeof input !== 'object') return
  const path = field(input, 'path') ?? '.'
  const pattern = action === 'glob' ? field(input, 'pattern') : undefined
  if (!pattern) return [path]
  // Not normalized: `..` must stay visible to the rules.
  return [path, pattern.startsWith('/') ? pattern : `${path}/${pattern}`]
}

export function permissionPolicy(sources: PolicySources): PermissionPolicy {
  return async ({ action, resources, command, input, scratch }) => {
    // Q3 tools check and confirm their own operations.
    if (free.has(action) || action.startsWith('q3_')) return allow
    const mode = await sources.mode()
    const ask = (reason: string): PermissionDecision =>
      mode === 'full' ? allow : { effect: 'ask', reason }
    const evaluate = (request: Pick<Rules, 'action'> & Partial<Rules>) =>
      evaluatePermission({
        resources,
        mode,
        rules: sources.rules(),
        paths: { ...sources.paths(), ...(scratch && { scratch }) },
        ...request,
      })
    /** A patch is refused or asked for by its worst change. */
    const patched = (patch: unknown): PermissionDecision => {
      // A refusal of the named files holds whether or not the patch parses.
      const named = evaluate({ action: 'edit' })
      if (named.effect === 'deny') return named
      const changes =
        typeof patch === 'string' ? patchChanges(patch) : undefined
      if (!changes) return ask('Cannot determine which files this changes.')
      const decisions = [
        evaluate({
          action: 'edit',
          resources: [
            ...resources,
            ...changes.flatMap((c) => (c.to ? [c.path, c.to] : [c.path])),
          ],
        }),
      ]
      // Saved edit rules never cover removing a file.
      for (const change of changes) {
        const command = change.to
          ? `mv -- ${quoted(change.path)} ${quoted(change.to)}`
          : change.kind === 'delete'
            ? `rm -- ${quoted(change.path)}`
            : undefined
        if (!command) continue
        const found = evaluate({ action: 'shell', command, rules: [] })
        decisions.push(
          found.effect === 'ask' ? { ...found, rule: undefined } : found,
        )
      }
      return (
        decisions.find((d) => d.effect === 'deny') ??
        decisions.find((d) => d.effect === 'ask' && d.destructive) ??
        decisions.find((d) => d.effect === 'ask') ??
        allow
      )
    }
    const patch = (input as { patchText?: unknown } | undefined)?.patchText
    if (action === 'edit' && patch !== undefined) return patched(patch)
    switch (action) {
      case 'read':
      case 'edit':
      case 'webfetch':
      case 'websearch':
        return evaluate({ action })
      case 'grep':
      case 'glob': {
        const targets = searched(action, input)
        if (!targets) return ask('Cannot determine what this searches.')
        return evaluate({ action: 'search', resources: targets })
      }
      case 'shell': {
        const script = field(input, 'command') ?? command
        const cwd = field(input, 'workdir')
        return evaluate({
          action,
          ...(script !== undefined && { command: script }),
          // A relative directory resolves from the project root.
          ...(cwd && {
            cwd: /^(\/|~(\/|$))/.test(cwd)
              ? cwd
              : `${sources.paths().projectRoot}/${cwd}`,
          }),
        })
      }
      default:
        return ask('This action needs your permission.')
    }
  }
}
