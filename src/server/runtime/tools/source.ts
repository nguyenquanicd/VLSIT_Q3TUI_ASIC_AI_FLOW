import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { ApiError } from '../../../api/error'
import type { ResolvedFlow, ResolvedStep } from '../../../api/workflow'
import { splitCommand, toolArgv, workingDirectory } from './command'

export type Source = { source: string; revision: string }

export function script(path: string, source = path): Source {
  try {
    if (statSync(path).isFile())
      return {
        source,
        revision: createHash('sha256').update(readFileSync(path)).digest('hex'),
      }
  } catch {}
  throw new ApiError('BLOCKED', `Script or executable unavailable: ${source}`)
}

function unwrap(argv: string[]) {
  let index = 0
  while (basename(argv[index] ?? '') === 'env') {
    index++
    while (index < argv.length) {
      const word = argv[index] ?? ''
      if (word === '-u' || word === '--unset') index += 2
      else if (
        /^(?:-i|--ignore-environment|--unset=.+|[A-Za-z_]\w*=.*)$/.test(word)
      )
        index++
      else if (word === '--') {
        index++
        break
      } else if (word.startsWith('-'))
        throw new ApiError(
          'BLOCKED',
          'Use an explicit env command without splitting or changing directories.',
        )
      else break
    }
  }
  return argv.slice(index)
}

// Arguments after the interpreter entry belong to the script.
export function scriptArgument(argv: string[]): string | undefined {
  argv = unwrap(argv)
  const name = basename(argv[0] ?? '')
  const python = /^python(?:[23](?:\.\d+)?)?$/.test(name)
  const shell = /^(?:ba|da|k|z)?sh$/.test(name)
  const node = name === 'node' || name === 'nodejs'
  const bun = name === 'bun'
  const tcl = /^tclsh(?:\d+(?:\.\d+)?)?$/.test(name)
  if (!python && !shell && !node && !bun && !tcl) return
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg || arg === '-') return
    if (arg === '--') return argv[i + 1]
    if (bun && i === 1 && arg === 'run') continue
    if (!arg.startsWith('-')) return arg
    if (python) {
      if (/^-[bBdEhiIOPqRsSuvVx]*[cm]/.test(arg)) return
      if (arg === '-X' || arg === '-W' || arg === '--check-hash-based-pycs') {
        i++
        continue
      }
      if (/^-[bBdEhiIOPqRsSuvVx]+$|^-[XW].+/.test(arg)) continue
    }
    if (shell) {
      if (/^-[a-zA-Z]*[cs]/.test(arg)) return
      if (arg === '-o' || arg === '-O') {
        i++
        continue
      }
      if (/^-[a-zA-Z]+$/.test(arg) || arg === '--noprofile' || arg === '--norc')
        continue
    }
    if (node || bun) {
      if (
        ['-r', '--require', '--import', '--preload', '--loader'].includes(arg)
      ) {
        i++
        continue
      }
      if (/^-(?:e|p|pe)$|^--(?:eval|print)(?:=|$)/.test(arg)) return
      if (
        /^--(?:no-warnings|enable-source-maps|silent|bun|watch|inspect|inspect-brk|check|strict|smol)$/.test(
          arg,
        )
      )
        continue
      if (/^--[\w-]+=/.test(arg)) continue
    }
    if (arg === '--help' || arg === '--version') return
    throw new ApiError(
      'BLOCKED',
      `Cannot determine the entry script for ${name}. Use an explicit wrapper script.`,
    )
  }
}

function inside(root: string, path: string) {
  const key = relative(root, path)
  return key !== '..' && !key.startsWith(`..${sep}`) && !isAbsolute(key)
}

export function scriptSource(
  file: string,
  cwd?: string,
  worktree?: string,
): Source | null {
  if (!isAbsolute(file) && (!cwd || !worktree)) return null
  const path = resolve(cwd ?? '/', file)
  // A symlink followed by .. can make lexical normalization point at a
  // different file from the one the interpreter will open.
  if (file.split(sep).includes('..')) {
    const original = isAbsolute(file) ? file : `${cwd}${sep}${file}`
    try {
      if (realpathSync.native(original) !== realpathSync.native(path))
        throw Error()
    } catch {
      throw new ApiError(
        'BLOCKED',
        'Cannot verify the script path across parent directories.',
      )
    }
  }
  if (worktree && inside(worktree, path)) {
    const key = relative(worktree, path)
    try {
      if (inside(worktree, realpathSync(path)))
        return script(path, `worktree-script:${key}`)
    } catch {}
    throw new ApiError(
      'BLOCKED',
      `Script missing or outside the worktree: ${key}`,
    )
  }
  if (!isAbsolute(file))
    throw new ApiError('BLOCKED', 'Relative script is outside the worktree.')
  return script(path, `script:${path}`)
}

// Follow literal source directives and interpreter launches without evaluating
// command strings. Never treat trailing arguments to an ordinary tool as code.
export function inspectScripts(
  argv: string[],
  cwd: string | null | undefined,
  worktree: string | undefined,
  trust: (item: Source) => void,
  target?: string,
) {
  const seen = new Set<string>()
  let ready = true
  function visit(file: string, shell = false) {
    if (!file || /[$\x60*?]/.test(file))
      throw new ApiError('BLOCKED', 'Use a literal script path.')
    if (!isAbsolute(file) && cwd === null)
      throw new ApiError(
        'BLOCKED',
        'Relative tool scripts require a worktree cwd.',
      )
    const tree = worktree ?? (isAbsolute(file) ? undefined : target)
    const item = scriptSource(file, cwd ?? undefined, tree)
    if (!item) {
      ready = false
      return
    }
    if (seen.has(item.source)) return
    if (seen.size >= 128)
      throw new ApiError('BLOCKED', 'Too many script dependencies.')
    seen.add(item.source)
    trust(item)
    if (shell) {
      const path = resolve(cwd ?? '/', file)
      const content = readFileSync(path)
      if (createHash('sha256').update(content).digest('hex') !== item.revision)
        throw new ApiError('BLOCKED', 'Script changed during inspection.')
      commands(content.toString())
    }
  }
  function commands(text: string) {
    // Only split on unquoted separators. An echoed command is data.
    let quote = ''
    let start = 0
    for (let i = 0; i <= text.length; i++) {
      const c = text[i] ?? '\n'
      if (c === '\\' && quote !== "'") {
        i++
        continue
      }
      if (quote) {
        if (quote === c) quote = ''
        continue
      }
      if (c === "'" || c === '"') {
        quote = c
        continue
      }
      if (!'\n;|&'.includes(c)) continue
      const command = text
        .slice(start, i)
        .trim()
        .replace(/^(?:(?:then|do|exec|command)\s+)+/, '')
      start = i + 1
      if (
        !/^(?:\.|source|(?:\S*\/)?(?:env|(?:ba|da|k|z)?sh|python[\d.]*|tclsh[\d.]*|nodejs|node|bun)|\S*\/\S+\.(?:sh|bash|tcl|py|js|ts))(?:\s|$)/.test(
          command,
        )
      )
        continue
      const words = splitCommand(command)
      if (words[0] === '.' || words[0] === 'source') visit(words[1] ?? '', true)
      else inspect(words, true)
    }
  }
  function inspect(args: string[], nested = false) {
    const words = unwrap(args)
    const name = basename(words[0] ?? '')
    // Direct executables already have their own trust identity. Resolve the
    // executable relative to the checkout, its dependencies relative to cwd.
    if (
      !nested &&
      words.length === args.length &&
      words[0]?.includes('/') &&
      /\.(?:sh|bash|tcl)$/.test(name)
    ) {
      const file = words[0]
      const tree = worktree ?? target
      if (!isAbsolute(file) && !tree) {
        ready = false
        return
      }
      const path = resolve(tree ?? '/', file)
      if (!isAbsolute(file)) scriptSource(file, tree, tree)
      try {
        if (!statSync(path).isFile()) throw Error()
        const content = readFileSync(path, 'utf8')
        commands(content)
      } catch (error) {
        if (error instanceof ApiError) throw error
        throw new ApiError('BLOCKED', 'Cannot inspect executable script.')
      }
      return
    }
    if ((nested || words.length !== args.length) && words[0]?.includes('/')) {
      if (/\.(?:sh|bash|tcl|py|js|ts)$/.test(name))
        visit(words[0], /\.(?:sh|bash|tcl)$/.test(name))
    }
    const shell = /^(?:ba|da|k|z)?sh$|^tclsh[\d.]*$/.test(name)
    const entry = scriptArgument(words)
    if (shell && !entry) {
      const index = words.findIndex((word) => /^-[a-zA-Z]*c/.test(word))
      if (index > 0) commands(words[index + 1] ?? '')
    }
    if (/^(?:nodejs|node|bun)$/.test(name)) {
      for (let i = 1; i < words.length; i++) {
        const word = words[i] ?? ''
        if (i === 1 && name === 'bun' && word === 'run') continue
        if (
          !word.startsWith('-') ||
          word === '--' ||
          /^-(?:e|p|pe)$|^--(?:eval|print)(?:=|$)/.test(word)
        )
          break
        const option =
          /^(?:-r|--require|--import|--preload|--loader)(?:=(.*))?$/.exec(word)
        if (!option) continue
        const path = option[1] ?? words[++i] ?? ''
        if (
          !isAbsolute(path) &&
          !path.startsWith('./') &&
          !path.startsWith('../')
        )
          throw new ApiError(
            'BLOCKED',
            'Use an explicit file path for preloaded scripts.',
          )
        visit(path)
      }
    }
    if (entry) visit(entry, shell)
  }
  inspect(argv)
  return ready
}

// Inspection can resolve literal and scalar arguments before checkout. Artifact
// arguments need the assigned worktree. Never run an extension to obtain them.
export async function checkScripts(
  flow: ResolvedFlow,
  step: ResolvedStep,
  tool: string,
  cmd: string,
  cwd: string | null,
  worktree: string | undefined,
  trust: (item: Source) => void,
  { blockedSource, target }: { blockedSource?: string; target?: string } = {},
) {
  const words = splitCommand(cmd)
  const command = unwrap(words)
  const name = basename(command[0] ?? '')
  if (
    words.length === command.length &&
    !/\.(?:sh|bash|tcl)$/.test(name) &&
    !/^(?:(?:ba|da|k|z)?sh|python[\d.]*|tclsh[\d.]*|nodejs|node|bun)$/.test(
      name,
    )
  )
    return true
  async function inspect(argv: string[]) {
    const tree = worktree ?? target
    const base =
      cwd === null
        ? null
        : tree
          ? await workingDirectory(tree, cwd, '')
          : undefined
    return inspectScripts(argv, base, worktree, trust, target)
  }
  if (!words.some((word) => word.includes('{'))) return inspect(words)
  const entry = scriptArgument(words)
  if (
    entry &&
    !entry.includes('{') &&
    !words.slice(0, words.indexOf(entry)).some((word) => word.includes('{'))
  )
    return inspect(words)
  if (step.taskFlow.runner !== 'builtin') {
    // A runner supplies its own arguments. Recheck only a path recorded by
    // dispatch, without loading the addon or accepting paths from the client.
    if (
      worktree &&
      blockedSource &&
      /^(worktree-)?script:/.test(blockedSource)
    ) {
      const file = blockedSource.slice(blockedSource.indexOf(':') + 1)
      const item = scriptSource(file, worktree, worktree)
      if (item?.source === blockedSource) trust(item)
    }
    return false
  }
  let ready = true
  for (const invocation of step.taskFlow.invocations) {
    const task = step.tasks.find((t) => t.id === invocation.taskId)
    if (task?.type !== 'tool' || task.tool !== tool) continue
    // Later input/output operands do not prevent discovery of a scalar entry.
    // An artifact that supplies the entry itself still needs a real checkout.
    const args = { ...task.arguments, ...invocation.arguments }
    if (!worktree) {
      const prefix = entry ? words.slice(0, words.indexOf(entry) + 1) : words
      for (const [name, value] of Object.entries(args)) {
        if (!value || typeof value !== 'object' || Array.isArray(value))
          continue
        if (prefix.some((word) => word.includes(`{${name}}`))) return false
        args[name] = ''
      }
    }
    const argv = await toolArgv(
      cmd,
      task,
      { ...invocation, arguments: args },
      flow,
      worktree ?? '',
    )
    if (!(await inspect(argv))) ready = false
  }
  return ready
}
