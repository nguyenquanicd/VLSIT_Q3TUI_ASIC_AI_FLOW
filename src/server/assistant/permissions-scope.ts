/**
 * Which shell variables can be followed through a script. A value is used only
 * when it is certain to be what the shell would expand; otherwise the variable
 * stays unknown.
 */

import type {
  ParsedShell,
  ShellCommand,
  ShellItem,
  ShellWord,
} from './permissions-shell'

export type Variables = Map<string, string>

export const assignment = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=/

/** No word splitting, globbing or further expansion can change these. */
const plain = /^[\w\-./:=@%+,]+$/

/** Builtins that set, remove or export the variables named by their words. */
const mutators = new Set([
  'declare',
  'export',
  'getopts',
  'let',
  'local',
  'mapfile',
  'printf',
  'read',
  'readarray',
  'readonly',
  'typeset',
  'unset',
  'wait',
])

export function commandsOf(items: ShellItem[]): ShellCommand[] {
  return items.flatMap((item) =>
    item.kind === 'command'
      ? [item.command]
      : item.kind === 'function'
        ? commandsOf(item.body)
        : [],
  )
}

export interface Tracking {
  /** False when something may change any variable. */
  enabled: boolean
  /** Variables whose value cannot be followed anywhere in the script. */
  unsteady: Set<string>
  /** Every variable the script may set. */
  assigned: Set<string>
}

export function tracking(source: string, parsed: ParsedShell): Tracking {
  const unsteady = new Set(parsed.loopVariables)
  const assigned = new Set(parsed.loopVariables)
  // Arithmetic assigns without an assignment word.
  let enabled = !source.includes('((')
  for (const [, name = ''] of source.matchAll(/\$\{(\w+):?=|\{(\w+)\}[<>]/g))
    unsteady.add(name)
  for (const command of commandsOf(parsed.items)) {
    const texts = command.words.map((word) => word.text)
    const named = texts.map((text) => /^[A-Za-z_]\w*/.exec(text)?.[0] ?? '')
    const at = texts.findIndex(
      (text) =>
        !assignment.test(text) && text !== 'builtin' && text !== 'command',
    )
    const head = texts[at] ?? ''
    // These run or rewrite code that is not visible here.
    if (
      /^(\.|source|eval|trap|shopt)$/.test(head) ||
      // Only the options that stop or trace a script leave values alone.
      (head === 'set' &&
        !texts
          .slice(at + 1)
          .every((text) =>
            /^(-[euxE]*o?|pipefail|errexit|nounset)$/.test(text),
          )) ||
      (/^(declare|local|typeset)$/.test(head) &&
        texts.some((text) => /^-[a-zA-Z]*n/.test(text))) ||
      named.includes('IFS')
    )
      enabled = false
    const sets =
      mutators.has(head) && (head !== 'printf' || texts.includes('-v'))
    // A substitution runs before the assignments beside it are visible here.
    const substituted = command.words.some((word) => word.substitution)
    for (const [index, name] of named.entries()) {
      const assigns = assignment.test(command.words[index]?.raw ?? '')
      if (!name || (!sets && !assigns)) continue
      assigned.add(name)
      if (sets || command.nested || substituted) unsteady.add(name)
    }
  }
  return { enabled, unsteady, assigned }
}

/** Replaces the variables whose value is known. */
export function expand(word: ShellWord, values: Variables): ShellWord {
  // Quoted or escaped `$` text cannot be told apart from an expansion.
  if (!word.variables.length || /'|\\\$/.test(word.raw)) return word
  let text = word.text
  const variables: string[] = []
  for (const name of word.variables) {
    const value = values.get(name)
    if (value === undefined) {
      variables.push(name)
      continue
    }
    const boundary = /^\d$/.test(name) ? '' : '(?![A-Za-z0-9_])'
    text = text.replace(
      new RegExp(`\\$\\{${name}\\}|\\$${name}${boundary}`),
      () => value,
    )
  }
  return { ...word, text, variables }
}

export function expandCommand(
  command: ShellCommand,
  values: Variables,
): ShellCommand {
  return {
    ...command,
    words: command.words.map((word) => expand(word, values)),
    redirects: command.redirects.map((redirect) => ({
      ...redirect,
      target: expand(redirect.target, values),
    })),
  }
}

/** A value that stays the same wherever the variable is used. */
export function literalValue(word: ShellWord): string | undefined {
  return !word.substitution &&
    !word.variables.length &&
    !word.glob &&
    plain.test(word.text)
    ? word.text
    : undefined
}

/** Applies a command that only assigns variables. */
export function assign(
  command: ShellCommand,
  values: Variables,
  { enabled, unsteady }: Tracking,
  /** `HOME` and `PWD` while the script does not set them. */
  ambient: Variables,
): void {
  const { words } = command
  // Assignments before a program do not outlast it; subshells keep theirs.
  if (command.isolated || !words.every((word) => assignment.test(word.raw)))
    return
  for (const original of words) {
    const word = expand(original, new Map([...ambient, ...values]))
    const equals = word.text.indexOf('=')
    const name = word.text.slice(0, equals).replace(/(\[.*)?\+?$/, '')
    const value = literalValue({ ...word, text: word.text.slice(equals + 1) })
    if (
      enabled &&
      value !== undefined &&
      !command.conditional &&
      !command.nested &&
      !unsteady.has(name) &&
      /^\w+=/.test(word.text)
    )
      values.set(name, value)
    else values.delete(name)
  }
}
