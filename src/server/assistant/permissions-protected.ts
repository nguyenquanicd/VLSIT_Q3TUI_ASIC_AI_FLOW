/**
 * Ways a command can reach project state, step worktrees or settings files
 * without naming them as the file it writes.
 */

import { readdirSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { fileKind, type PathPolicy, resolvePath } from './permissions-paths'

/** Whether a shell pattern for one name can match it. */
export function matches(pattern: string, name: string): boolean {
  // A wildcard does not match a leading dot.
  if (name.startsWith('.') && !pattern.startsWith('.')) return false
  const source = pattern
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.')
  try {
    return new RegExp(`^${source}$`).test(name)
  } catch {
    return true
  }
}

/**
 * True when acting on this directory, or on what `pattern` matches below it,
 * reaches protected files.
 */
export function takes(
  path: string,
  pattern: string | undefined,
  policy: PathPolicy,
): boolean {
  return policy.protectedWithin(path).some((item) => {
    if (pattern === undefined) return true
    const wanted = pattern.split('/').filter(Boolean)
    const names = relative(path, item).split('/')
    // A longer pattern reaches into a directory, never past a settings file.
    if (wanted.length > names.length && policy.isSettings(item)) return false
    return wanted.every(
      (part, index) =>
        index >= names.length || matches(part, names[index] ?? ''),
    )
  })
}

/** A directory that directly holds a settings file, other than the project. */
export function holdsSettings(
  directory: string,
  policy: PathPolicy,
  root: string,
): boolean {
  return (
    directory !== root &&
    policy
      .protectedWithin(directory)
      .some((item) => policy.isSettings(item) && dirname(item) === directory)
  )
}

/**
 * What copying `source` to `target` would write over: a protected path, or
 * undefined when it writes none.
 */
export function overlays(
  source: string,
  target: string,
  policy: PathPolicy,
): string | undefined {
  if (policy.isProtected(target)) return target
  if (fileKind(source) !== 'directory') return
  return policy
    .protectedWithin(target)
    .find(
      (item) => fileKind(join(source, relative(target, item))) !== 'missing',
    )
}

/** A source pattern that could bring a settings file into the directory. */
export function mayName(
  pattern: string,
  directory: string,
  policy: PathPolicy,
): boolean {
  return policy
    .protectedWithin(directory)
    .some(
      (item) =>
        policy.isSettings(item) &&
        dirname(item) === directory &&
        matches(basename(pattern), basename(item)),
    )
}

/** An existing directory with entries that a copy could replace. */
export function occupied(directory: string): boolean {
  try {
    return readdirSync(directory).length > 0
  } catch {
    return false
  }
}

/** Whether inline code mentions a protected path or its directory. */
export function mentionsProtected(
  source: string,
  cwd: string | undefined,
  policy: PathPolicy,
  home: string,
): boolean {
  return (
    named(source, cwd, home).some(policy.isProtected) ||
    /(^|[^\w.-])\.q3studio\/?($|[^\w./-])/.test(source)
  )
}

/** Whether inline code names a settings file itself. */
export function mentionsSettings(
  source: string,
  cwd: string | undefined,
  policy: PathPolicy,
  home: string,
): boolean {
  return named(source, cwd, home).some(policy.isSettings)
}

/** The files that path-like text in inline code would name. */
function named(source: string, cwd: string | undefined, home: string) {
  return (source.match(/[~\w./-]+/g) ?? []).flatMap((token) =>
    !/[./]/.test(token) || (!cwd && !/^[/~]/.test(token))
      ? []
      : (resolvePath(token, cwd ?? '/', home) ?? []),
  )
}

/** A settings file that the matches of this source pattern would replace. */
export function replaced(
  pattern: string,
  from: string,
  directory: string,
  policy: PathPolicy,
): string | undefined {
  return policy
    .protectedWithin(directory)
    .find(
      (item) =>
        policy.isSettings(item) &&
        dirname(item) === directory &&
        matches(basename(pattern), basename(item)) &&
        fileKind(join(from, basename(item))) !== 'missing',
    )
}
