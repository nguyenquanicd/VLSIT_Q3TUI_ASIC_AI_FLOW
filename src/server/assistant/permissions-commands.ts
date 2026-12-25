/**
 * Classifies the parts of a shell command. This guards against unintended
 * actions; it is not a sandbox and does not inspect what programs do.
 */

import { basename, dirname, join, relative } from 'node:path'
import {
  fileKind,
  type PathPolicy,
  refusals,
  resolvePath,
} from './permissions-paths'
import {
  holdsSettings,
  matches,
  mayName,
  mentionsProtected,
  mentionsSettings,
  occupied,
  overlays,
  replaced,
  takes,
} from './permissions-protected'
import {
  assign,
  assignment,
  commandsOf,
  expandCommand,
  literalValue,
  type Tracking,
  tracking,
  type Variables,
} from './permissions-scope'
import {
  parseShell,
  type ShellCommand,
  type ShellItem,
  type ShellRedirect,
  type ShellWord,
} from './permissions-shell'

export interface Risk {
  reason: string
  /** Lower is more severe. */
  rank: number
  /** Too broad or unclear to remember as a rule. */
  once?: boolean
  /** Deletes or discards work that cannot be recovered. */
  destructive?: boolean
  /** Refused in every mode, with this reason. */
  deny?: string
}

export interface ShellPart {
  risks: Risk[]
  /** The rule that covers exactly this part. */
  pattern?: string
}

export interface ShellContext {
  projectRoot: string
  home: string
  policy: PathPolicy
  /** Undefined when an earlier `cd` cannot be followed. */
  cwd: string | undefined
  /** `HOME` or `PWD` when the script sets them itself. */
  untrusted?: ReadonlySet<string>
  /** What the script may still do freely in the temporary directory. */
  scratch?: { writes: boolean; deletes: boolean }
}

const maximumNesting = 8

const elevated: Risk = {
  reason: 'Runs with elevated privileges.',
  rank: 0,
  once: true,
}
const undeterminable: Risk = {
  reason: 'Cannot determine what this command does.',
  rank: 1,
  once: true,
}
const fromPipe: Risk = {
  reason: 'Runs commands received from a pipe.',
  rank: 1,
  once: true,
}
const unknownTarget: Risk = {
  reason: 'Cannot determine which file changes.',
  rank: 1,
  once: true,
}

const risk = (reason: string): Risk => ({ reason, rank: 2 })
const loses = (reason: string): Risk => ({
  ...risk(reason),
  destructive: true,
})
const deletes = loses('Deletes files.')
const overwrites = loses('Overwrites an existing file.')
const outside = risk('Writes outside the project.')
const refused = (reason: string): Risk => ({
  ...risk(reason),
  deny: reason,
})
const stateChange = refused(refusals.projectState)
const worktreeChange = refused(refusals.stepWorktree)
const credentialUse = refused(refusals.credentials)
const settingsChange = refused(refusals.settings)
const containerChange = refused(refusals.container)
const guarded: Risk = {
  reason: 'May change protected Q3 Studio files.',
  rank: 1,
  once: true,
}
const discards = loses('Discards uncommitted changes.')
const history = loses('Discards Git history.')
const sends = risk('Sends data to another system.')
const connects = risk('Connects to another system.')
const remote = risk('Changes data on another system.')
const system = risk('Changes the system.')
const installs = risk('Installs or removes software outside the project.')
const processes = risk('Stops other processes.')

const harmlessDevices = /^\/dev\/(null|zero|stdin|stdout|stderr|tty|fd\/\d+)$/
const riskyCode =
  /\b(remove|removedirs|unlink\w*|rmtree|rmdir\w*|rm\w*Sync|rm(?=\s*\()|rename\w*|truncate\w*|write\w*|append\w*File\w*|copyfile|copytree|copy2|cp(Sync)?(?=\s*\()|chmod\w*|chown\w*|shutil|subprocess|child_process|system|popen|spawn\w*|exec\w*|eval|socket|urllib|requests|https?|fetch|__import__)\b|\bopen\s*\([^)]*,\s*(mode\s*=\s*)?['"][rbt]*[wax+]/

const dynamic = (word: ShellWord) =>
  word.substitution || word.variables.length > 0

const literal = (text: string): ShellWord => ({
  text,
  raw: text,
  variables: [],
  substitution: false,
  glob: false,
})

function quote(text: string): string {
  return /^[\w\-./:=@%+,]+$/.test(text)
    ? text
    : `'${text.replaceAll("'", `'\\''`)}'`
}

const render = (word: ShellWord) =>
  word.glob || dynamic(word) ? word.raw : quote(word.text)

/** The file or directory a word names, or undefined when it is not known. */
function pathOf(word: ShellWord, context: ShellContext): string | undefined {
  if (word.substitution) return
  if (word.variables.some((name) => name !== 'HOME' && name !== 'PWD')) return
  if (word.variables.includes('PWD') && !context.cwd) return
  if (word.variables.some((name) => context.untrusted?.has(name))) return
  if (word.raw.startsWith('~') && context.untrusted?.has('HOME')) return
  let text = word.text
    .replace(/\$(\{HOME\}|HOME(?!\w))/g, () => context.home)
    .replace(/\$(\{PWD\}|PWD(?!\w))/g, () => context.cwd ?? '')
  if (word.glob) {
    if (/^~[^/]/.test(word.raw)) return
    const wildcard = text.search(/[*?[{]/)
    if (wildcard >= 0) {
      const rest = text.slice(wildcard)
      if (rest.includes('..') || /\{[^}]*\//.test(rest)) return
      const prefix = text.slice(0, wildcard)
      text = prefix.slice(0, prefix.lastIndexOf('/') + 1) || '.'
    }
  }
  if (text.startsWith('~') && !word.raw.startsWith('~')) text = `./${text}`
  if (!context.cwd && !text.startsWith('/') && !text.startsWith('~')) return
  return resolvePath(text, context.cwd ?? '/', context.home)?.[0]
}

/**
 * True when the word can only name something inside the temporary directory.
 * Only absolute words count: a `cd` may not have happened.
 */
function inScratch(
  word: ShellWord,
  context: ShellContext,
  /** Also accepts the directory itself, as a place to put files. */
  itself = false,
): boolean {
  const { policy } = context
  if (!context.scratch?.writes || dynamic(word) || !word.text.startsWith('/'))
    return false
  let text = word.text
  let contents = false
  const wildcard = word.glob ? text.search(/[*?[{]/) : -1
  if (wildcard >= 0) {
    const rest = text.slice(wildcard)
    const slash = text.lastIndexOf('/', wildcard)
    // A later component could pass through a link; `.*` can match `..`.
    if (/\/|\.\./.test(rest) || text[slash + 1] === '.') return false
    text = text.slice(0, slash) || '/'
    contents = true
  }
  const candidates = resolvePath(text, '/', context.home)
  return !!candidates?.every(
    (path) =>
      policy.inScratch(path) ||
      ((itself || contents) && path === policy.scratch),
  )
}

/** The operands of a removal that are not the Assistant's own files. */
const removed = (words: ShellWord[], context: ShellContext) =>
  context.scratch?.deletes
    ? words.filter((word) => !inScratch(word, context))
    : words

function location(path: string, context: ShellContext): Risk[] {
  if (context.policy.inStepWorktree(path)) return [worktreeChange]
  if (context.policy.inProjectState(path)) return [stateChange]
  if (context.policy.isSettings(path)) return [settingsChange]
  if (!context.policy.inProject(path)) return [outside]
  return []
}

/** The part of a glob word from its first wildcard segment. */
function patternOf(word: ShellWord): string | undefined {
  if (!word.glob) return
  const at = word.text.search(/[*?[{]/)
  if (at < 0) return
  return word.text.slice(word.text.lastIndexOf('/', at) + 1)
}

/** Acting on this word takes a directory or matches that hold protected files. */
function reaches(word: ShellWord, context: ShellContext): Risk[] {
  const path = pathOf(word, context)
  return path !== undefined && takes(path, patternOf(word), context.policy)
    ? [containerChange]
    : []
}

function write(
  word: ShellWord,
  context: ShellContext,
  overwrite = false,
): Risk[] {
  if (harmlessDevices.test(word.text)) return []
  const path = pathOf(word, context)
  if (path === undefined) return [unknownTarget]
  if (inScratch(word, context)) return []
  const found = location(path, context)
  // A pattern can match a protected name in the directory it searches.
  if (word.glob) found.push(...reaches(word, context))
  if (overwrite && fileKind(path) === 'file') found.push(overwrites)
  return found
}

const writeAll = (
  words: ShellWord[],
  context: ShellContext,
  overwrite = false,
) => words.flatMap((word) => write(word, context, overwrite))

/** Removal is asked about anyway; only a protected target adds to that. */
const protectedTargets = (words: ShellWord[], context: ShellContext) =>
  writeAll(words, context).filter((found) => found.deny)

/** Literal operands and input files that are inside a credential store. */
function usesCredentials(
  command: ShellCommand,
  context: ShellContext,
): boolean {
  const words = [
    ...command.words,
    ...command.redirects.map((redirect) => redirect.target),
  ]
  return words.some((word) => {
    // Also the file in `--option=file` and `@file`.
    const forms = [word.text, word.text.replace(/^[^=@]*[=@]+/, '')]
    return forms.some((text) => {
      const path = text ? pathOf({ ...word, text }, context) : undefined
      return path !== undefined && context.policy.inCredentials(path)
    })
  })
}

interface Arguments {
  /** Short letters and long names, without dashes. */
  flags: Set<string>
  values: Map<string, ShellWord>
  operands: ShellWord[]
}

/** `valued` lists the options that take an argument. */
function options(words: ShellWord[], valued: string[] = []): Arguments {
  const takes = new Set(valued)
  const result: Arguments = {
    flags: new Set(),
    values: new Map(),
    operands: [],
  }
  let ended = false
  for (let index = 0; index < words.length; index++) {
    const word = words[index]
    if (!word) continue
    const text = word.text
    if (ended || !text.startsWith('-') || text === '-') {
      result.operands.push(word)
    } else if (text === '--') {
      ended = true
    } else if (text.startsWith('--')) {
      const equals = text.indexOf('=')
      const name = text.slice(2, equals < 0 ? undefined : equals)
      result.flags.add(name)
      if (equals >= 0)
        result.values.set(name, { ...word, text: text.slice(equals + 1) })
      else if (takes.has(name)) {
        const value = words[++index]
        if (value) result.values.set(name, value)
      }
    } else {
      for (let letter = 1; letter < text.length; letter++) {
        const name = text[letter] ?? ''
        result.flags.add(name)
        if (!takes.has(name)) continue
        const value =
          letter + 1 < text.length
            ? { ...word, text: text.slice(letter + 1) }
            : words[++index]
        if (value) result.values.set(name, value)
        break
      }
    }
  }
  return result
}

const has = (parsed: Arguments, ...names: string[]) =>
  names.some((name) => parsed.flags.has(name))

/** Index of the first word that is not an option of a wrapper. */
function skip(words: ShellWord[], valued: string[] = []): number {
  let index = 0
  while (index < words.length) {
    const text = words[index]?.text ?? ''
    if (text === '--') return index + 1
    if (!text.startsWith('-')) break
    index += valued.includes(text) ? 2 : 1
  }
  return index
}

interface Invocation {
  words: ShellWord[]
  redirects: ShellRedirect[]
  piped: boolean
  context: ShellContext
  nesting: number
}

function script(source: string, invocation: Invocation): Risk[] {
  const parts = analyzeScript(
    source,
    { ...invocation.context },
    invocation.nesting + 1,
  )
  // A rule names the outer command, so changing inner effects cannot be kept.
  return parts.flatMap((part) =>
    part.pattern === undefined
      ? part.risks.map((item) => ({ ...item, once: true }))
      : part.risks,
  )
}

function inner(words: ShellWord[], invocation: Invocation): Risk[] {
  return classify({
    ...invocation,
    words,
    redirects: [],
    nesting: invocation.nesting + 1,
  })
}

/** A script that is only partly known still shows what must be refused. */
function unclear(source: string, invocation: Invocation): Risk[] {
  return [
    undeterminable,
    ...script(source, invocation).filter((found) => found.deny),
  ]
}

function wordsScript(words: ShellWord[], invocation: Invocation): Risk[] {
  const source = words.map((word) => word.text).join(' ')
  return words.some(dynamic)
    ? unclear(source, invocation)
    : script(source, invocation)
}

function standardInput(
  invocation: Invocation,
  run: (body: string) => Risk[],
): Risk[] {
  for (const redirect of invocation.redirects) {
    if (redirect.body !== undefined) return run(redirect.body)
    if (redirect.op === '<<<')
      return dynamic(redirect.target)
        ? [undeterminable]
        : run(redirect.target.text)
    if (redirect.op === '<')
      return dynamic(redirect.target) ? [undeterminable] : []
  }
  return invocation.piped ? [fromPipe] : []
}

function shell(args: ShellWord[], invocation: Invocation): Risk[] {
  let index = 0
  let command = false
  let input = false
  for (; index < args.length; index++) {
    const text = args[index]?.text ?? ''
    if (text === '--') {
      index++
      break
    }
    if (!/^[-+]./.test(text)) break
    if (text === '--version' || text === '--help') return []
    if (/^-[a-zA-Z]*c/.test(text)) command = true
    if (/^-[a-zA-Z]*s/.test(text)) input = true
    if (/^[-+][a-zA-Z]*[oO]$/.test(text)) index++
  }
  const operand = args[index]
  if (command) {
    if (!operand) return [undeterminable]
    return dynamic(operand)
      ? unclear(operand.text, invocation)
      : script(operand.text, invocation)
  }
  if (operand && !input) return dynamic(operand) ? [undeterminable] : []
  return standardInput(invocation, (body) => script(body, invocation))
}

const inlineCode: Risk = {
  reason: 'Runs inline code that may change files or send data.',
  rank: 1,
}

/** Without the deletions that only remove an entry from a collection. */
function entries(source: string): string {
  const collection = 'new\\s+(?:Weak)?(?:Map|Set)\\b'
  let text = source.replace(
    new RegExp(`(${collection}(?:\\([^()]*\\))?)\\.delete\\b`, 'g'),
    '$1',
  )
  const declared = new RegExp(`\\b(\\w+)\\s*=\\s*${collection}`, 'g')
  for (const [, name] of source.matchAll(declared))
    text = text.replace(new RegExp(`(^|[^\\w.])${name}\\.delete\\b`, 'g'), '$1')
  return text
}

/** Any other `delete` call may remove a file. */
const deletion = /(\.|::)\s*delete\b|\bFileUtils\b/

function code(source: string, context: ShellContext): Risk[] {
  const text = source.replace(/\bstd(out|err)\.write\b/g, '')
  const { cwd, policy, home } = context
  const writes = riskyCode.test(text) || deletion.test(entries(text))
  if (writes && mentionsSettings(source, cwd, policy, home))
    return [settingsChange]
  if (mentionsProtected(source, cwd, policy, home)) return [guarded]
  return writes ? [inlineCode] : []
}

/** The files a patch names are not visible in the command. */
function patching(parsed: Arguments, reports: string[]): Risk[] {
  return has(parsed, 'help', 'version', ...reports) ? [] : [unknownTarget]
}

function awk(args: ShellWord[], invocation: Invocation): Risk[] {
  const { context } = invocation
  const parsed = options(args, ['F', 'f', 'v', 'e', 'i', 'file', 'source'])
  const loaded = parsed.values.has('f') || parsed.values.has('file')
  const inline = parsed.values.get('e') ?? parsed.values.get('source')
  const program = inline ?? (loaded ? undefined : parsed.operands[0])
  const found: Risk[] = []
  if (parsed.values.get('i')?.text === 'inplace')
    found.push(...writeAll(parsed.operands.slice(program ? 1 : 0), context))
  if (!program) return found
  if (dynamic(program)) return [...found, undeterminable]
  // Comparisons and alternation inside strings and patterns are data.
  const bare = program.text
    .replace(/"(\\.|[^"\\\n])*"/g, '""')
    .replace(/(^|[~(,;{!&|]\s*)\/(\\.|[^/\\\n])+\//g, '$1x')
  const { cwd, policy, home } = context
  const acts = /\bsystem\s*\(|(^|[^|])\|(?!\|)|\bprintf?\b[^;}\n]*>/.test(bare)
  if (acts && mentionsSettings(program.text, cwd, policy, home))
    found.push(settingsChange)
  if (mentionsProtected(program.text, cwd, policy, home)) found.push(guarded)
  if (acts) found.push(inlineCode)
  return found
}

/** `w file` writes and `e` runs a command inside a sed script. */
function sed(args: ShellWord[], invocation: Invocation): Risk[] {
  const { context } = invocation
  const parsed = options(args, ['e', 'f', 'expression', 'file', 'l'])
  const given = parsed.values.get('e') ?? parsed.values.get('expression')
  const scripted = has(parsed, 'e', 'f', 'expression', 'file')
  const script = given ?? (scripted ? undefined : parsed.operands[0])
  const found: Risk[] = []
  if (script && dynamic(script)) found.push(undeterminable)
  else if (script) {
    const written = /(?:^|[;{}\n]|[\d$/][gpiI\d]*)\s*[wW]\s+([^\s;}]+)/g
    for (const [, target = ''] of script.text.matchAll(written))
      found.push(...write(literal(target), context))
    if (/(?:^|[;{}\n])\s*[\d$]*\s*e(\s|;|$)/.test(script.text))
      found.push(undeterminable)
  }
  if (has(parsed, 'i', 'in-place'))
    found.push(...writeAll(parsed.operands.slice(scripted ? 0 : 1), context))
  return found
}

function sqlite(args: ShellWord[], invocation: Invocation): Risk[] {
  const { context } = invocation
  const valued =
    /^-{1,2}(cmd|init|separator|newline|nullvalue|mmap|maxsize|vfs)$/
  const operands: ShellWord[] = []
  const commands: ShellWord[] = []
  let readonly = false
  // Doubts are added to what the database itself shows, never instead of it.
  const found: Risk[] = []
  for (let index = 0; index < args.length; index++) {
    const word = args[index]
    if (!word) continue
    if (/^-{1,2}readonly$/.test(word.text)) readonly = true
    else if (/^-{1,2}init$/.test(word.text)) {
      found.push(undeterminable)
      index++
    } else if (valued.test(word.text)) {
      const value = args[++index]
      if (value && word.text.endsWith('cmd')) commands.push(value)
    } else if (!word.text.startsWith('-')) operands.push(word)
  }
  const [database, ...statements] = operands
  const input = invocation.redirects.map(
    (item) => item.body ?? item.target.text,
  )
  const sql = [
    ...[...statements, ...commands].map((word) => word.text),
    ...(invocation.redirects.some((item) => item.op.startsWith('<'))
      ? input
      : []),
  ].join('\n')
  // These reach files or programs other than the database, even read-only.
  if (
    /(^|[\n;])\s*\.(sh|sy|ou|on|ex|ba|sa|cl|lo|op|re|tr|im|ar)\w*|\bATTACH\b|\bVACUUM\b[^;]*\bINTO\b|\b(writefile|edit)\s*\(/i.test(
      sql,
    )
  )
    found.push(undeterminable)
  if (invocation.piped) found.push(fromPipe)
  if (!database || database.text === ':memory:') return found
  if (dynamic(database)) return [...found, unknownTarget]
  const name = database.text.replace(/^file:/, '').replace(/\?.*$/, '')
  const target = { ...database, text: name }
  if (!readonly) found.push(...write(target, context))
  else if (pathOf(target, context) === undefined) found.push(unknownTarget)
  return found
}

const compressors = /^(gzip|gunzip|bzip2|bunzip2|xz|unxz|zstd|unzstd)$/

/** Commands that only read the files they are given. */
const readers = new Set(
  (
    ': [ [[ basename cal cat cd cksum cmp column comm cut date df diff ' +
    'dirname du echo egrep expr false fgrep file fmt fold grep head ' +
    'hexdump hostname id join jq less ls md5sum more nl od paste popd pr ' +
    'printenv printf ps pushd pwd readlink realpath rev rg seq sha1sum ' +
    'sha256sum sha512sum shift sleep sort stat strings tac tail test tr ' +
    'tree true type uname wc which whoami ag exit return set export ' +
    'local declare readonly read unset source . fd'
  ).split(' '),
)

/** Commands whose file arguments are examined above. */
const examined = new Set(
  (
    'ash awk bash chattr chgrp chmod chown cp csh curl dash dd ed emacs env ' +
    'ex find fish flock gawk git install ksh ln mawk mkdir mv nano nawk ' +
    'rm rmdir rsync scp sed setfacl sh shred sponge sqlite3 tar tcsh tee ' +
    'touch truncate uniq unlink unzip vi vim wget xargs xxd yq zsh ' +
    // Wrappers: the command they run is judged on its own.
    'builtin busybox chronic chrt command exec ionice ltrace nice nohup ' +
    'patch prlimit setsid stdbuf strace taskset time timeout trap unbuffer watch'
  ).split(' '),
)

/** `fd -x` runs a command on every match. */
function fd(args: ShellWord[], invocation: Invocation): Risk[] {
  const at = args.findIndex((word) =>
    /^(-[a-zA-Z]*[xX]|--exec(-batch)?)(=|$)/.test(word.text),
  )
  if (at < 0) return []
  const command: ShellWord[] = []
  const joined = args[at]?.text.split('=')[1]
  if (joined) command.push(literal(joined))
  for (const word of args.slice(at + 1)) {
    if (word.text === ';') break
    command.push(/\{.?.?\}/.test(word.text) ? matched : word)
  }
  if (!command.some((word) => word === matched)) command.push(matched)
  return inner(command, invocation)
}

const matched: ShellWord = { ...literal(''), raw: '{}', substitution: true }

/** A command without rules of its own that is pointed at protected files. */
function unlisted(name: string, invocation: Invocation): boolean {
  const { context, words } = invocation
  // Their writing options are examined above; reading stays free.
  if (readers.has(name) || examined.has(name) || compressors.test(name))
    return false
  return words.some((word) =>
    // Also the value in `NAME=value`, `--option=value` and `@file`.
    [word.text, word.text.replace(/^[^=@]*[=@]+/, '')].some((text) => {
      const path = text ? pathOf({ ...word, text }, context) : undefined
      return (
        path !== undefined &&
        context.policy.isProtected(path) &&
        // A bare word that names nothing is not a file argument.
        (/[/.]/.test(text) || fileKind(path) !== 'missing')
      )
    }),
  )
}

function interpreter(
  name: string,
  args: ShellWord[],
  invocation: Invocation,
  local: boolean,
): Risk[] {
  const evaluators = name.startsWith('python')
    ? /^-[bBdEhiIOPqsSuvx]*c/
    : name === 'perl'
      ? /^-[acnpwlsW0-9]*[eE]/
      : name === 'ruby'
        ? /^-[acnpwls]*e/
        : name === 'php'
          ? /^-r/
          : /^(-e|-p|-pe|--eval|--print)$/
  for (let index = 0; index < args.length; index++) {
    const word = args[index]
    if (!word) continue
    const text = word.text
    if (/^(perl|ruby)$/.test(name) && /^-[a-zA-Z0-9]*i/.test(text)) {
      const parsed = options(args, ['e', 'E'])
      const inline = parsed.values.get('e') ?? parsed.values.get('E')
      return [
        ...writeAll(parsed.operands, invocation.context),
        ...(inline ? code(inline.text, invocation.context) : []),
      ]
    }
    // Code with expansions is unclear, but may still show what is refused.
    const inline = (source: string, expands: boolean) => {
      const found = code(source, invocation.context)
      return expands
        ? [undeterminable, ...found.filter((item) => item.deny)]
        : found
    }
    const joined = /^--(eval|print)=/.exec(text)
    if (joined) return inline(text.slice(joined[0].length), dynamic(word))
    if (evaluators.test(text) || (name === 'deno' && text === 'eval')) {
      const source = args[index + 1]
      return source ? inline(source.text, dynamic(source)) : [undeterminable]
    }
    if (name.startsWith('python') && text === '-m') {
      const module = args[index + 1]?.text ?? ''
      const rest = args.slice(index + 2)
      if (module === 'pip') return pip(rest, invocation, local)
      if (module === 'twine') return twine(rest)
      return []
    }
    if (['-W', '-X', '-r', '--require', '--import'].includes(text)) index++
    else if (text === '--version' || text === '--help') return []
    else if (text !== '-' && !text.startsWith('-')) return []
  }
  return standardInput(invocation, (body) => code(body, invocation.context))
}

function pip(
  args: ShellWord[],
  invocation: Invocation,
  local: boolean,
): Risk[] {
  const parsed = options(args, ['target', 'prefix', 't', 'r', 'c'])
  const verb = parsed.operands[0]?.text
  if (verb !== 'install' && verb !== 'uninstall') return []
  const target =
    parsed.values.get('target') ??
    parsed.values.get('t') ??
    parsed.values.get('prefix')
  if (target) return write(target, invocation.context)
  return local ? [] : [installs]
}

function twine(args: ShellWord[]): Risk[] {
  return args[0]?.text === 'upload' ? [sends] : []
}

function packages(args: ShellWord[]): Risk[] {
  const parsed = options(args)
  const verbs = parsed.operands.map((word) => word.text)
  const [verb = '', next = ''] = verbs
  if (/^(publish|unpublish|deprecate|dist-tag|owner|access)$/.test(verb))
    return [sends]
  if (verb === 'npm' && next === 'publish') return [sends]
  const global =
    has(parsed, 'g', 'global') ||
    args.some((word) => word.text === '--location=global')
  if (
    verb === 'global' ||
    verb === 'link' ||
    (global &&
      /^(i|in|install|add|remove|rm|uninstall|un|update|up|upgrade)$/.test(
        verb,
      ))
  )
    return [installs]
  if (verb === 'config' && /^(set|delete)$/.test(next)) return [system]
  return []
}

/** What the sources write over when they arrive at the destination. */
function placed(
  sources: ShellWord[],
  path: string,
  into: boolean,
  overwrite: boolean,
  context: ShellContext,
): Risk[] {
  const { policy, projectRoot } = context
  return sources.flatMap((source): Risk[] => {
    if (dynamic(source) || source.glob) {
      if (!into) return []
      const found: Risk[] = []
      const origin = source.glob ? pathOf(source, context) : undefined
      if (origin && replaced(source.text, origin, path, policy))
        found.push(settingsChange)
      else if (
        holdsSettings(path, policy, projectRoot) &&
        (dynamic(source) || mayName(source.text, path, policy))
      )
        found.push(unknownTarget)
      // The names are unknown, so any existing entry may be replaced.
      if (overwrite && occupied(path)) found.push(overwrites)
      return found
    }
    const from = pathOf(source, context)
    // `source/` with rsync, and `source/.`, copy the contents.
    const target = into ? join(path, basename(source.text)) : path
    const hit = from === undefined ? undefined : overlays(from, target, policy)
    if (hit !== undefined) return location(hit, context)
    if (!into || !overwrite) return []
    const existing = fileKind(target)
    return existing === 'file' ||
      (existing === 'directory' &&
        from !== undefined &&
        fileKind(from) === 'directory' &&
        occupied(target))
      ? [overwrites]
      : []
  })
}

function copy(name: string, args: ShellWord[], invocation: Invocation): Risk[] {
  const { context } = invocation
  const parsed = options(args, [
    't',
    'target-directory',
    'S',
    'suffix',
    ...(name === 'install' ? ['m', 'o', 'g'] : []),
  ])
  const named =
    parsed.values.get('t') ?? parsed.values.get('target-directory') ?? undefined
  const sources = [...parsed.operands]
  if (name === 'install' && has(parsed, 'd', 'directory'))
    return writeAll(sources, context)
  let destination = named
  if (!destination && sources.length > 1) destination = sources.pop()
  if (!destination) {
    if (name !== 'ln') return []
    destination = literal('.')
  }
  const found: Risk[] = []
  const overwrite =
    !has(parsed, 'n', 'no-clobber') &&
    (name !== 'ln' || has(parsed, 'f', 'force'))
  const path = pathOf(destination, context)
  const temporary = inScratch(destination, context, true)
  if (path === undefined) found.push(unknownTarget)
  else {
    const into = fileKind(path) === 'directory'
    if (!into) found.push(...write(destination, context, overwrite))
    else if (!temporary) found.push(...location(path, context))
    if (!temporary)
      found.push(...placed(sources, path, into, overwrite, context))
  }
  // Moving also removes the source.
  if (name === 'mv')
    found.push(
      ...writeAll(sources, context),
      ...sources.flatMap((source) => reaches(source, context)),
    )
  // A link gives a protected file another name to write through.
  if (
    name === 'ln' ||
    (name === 'cp' && has(parsed, 'l', 's', 'link', 'symbolic-link'))
  )
    found.push(
      ...protectedTargets(sources, context),
      ...sources.flatMap((source) => reaches(source, context)),
    )
  // The temporary directory is discarded, so this can remove project files.
  if (
    name === 'mv' &&
    temporary &&
    sources.some((source) => {
      if (inScratch(source, context)) return false
      const from = pathOf(source, context)
      return from === undefined || context.policy.inProject(from)
    })
  )
    found.push(loses('Moves project files into temporary storage.'))
  return found
}

function permissions(args: ShellWord[], invocation: Invocation): Risk[] {
  const parsed = options(args.filter((word) => !/^-[rwxXst]+$/.test(word.text)))
  const modeGiven =
    parsed.flags.has('reference') ||
    args.some((word) => /^-[rwxXst]+$/.test(word.text))
  return writeAll(parsed.operands.slice(modeGiven ? 0 : 1), invocation.context)
}

function find(args: ShellWord[], invocation: Invocation): Risk[] {
  const found: Risk[] = []
  let first = 0
  while (/^-[HLP]$/.test(args[first]?.text ?? '')) first++
  const start = args[first]
  const root = start && !/^[-(!]/.test(start.text) ? start : literal('.')
  const expression = args.findIndex(
    (word, index) => index >= first && /^[-(!]/.test(word.text),
  )
  const starts = args.slice(first, expression < 0 ? args.length : expression)
  const temporary =
    starts.length > 0 &&
    !removed(starts, invocation.context).length &&
    !args.some((word) => word.text === '-L' || word.text === '-follow')
  const { context } = invocation
  const tested = args.some((word) =>
    /^-(i?name|i?path|i?regex|type|newer|mtime|size|empty)$/.test(word.text),
  )
  const named = args[args.findIndex((word) => word.text === '-name') + 1]
  const at = pathOf(root, context)
  // The matches of this search can include a settings or state file.
  const exposed =
    at !== undefined &&
    context.policy.protectedWithin(at).length > 0 &&
    (!args.some((word) => word.text === '-name') ||
      !named ||
      matches(named.text, 'config.yaml') ||
      /(\.db|\.sqlite\d?)\*?$/.test(named.text))
  for (let index = first; index < args.length; index++) {
    const text = args[index]?.text ?? ''
    if (text === '-delete') {
      if (!temporary)
        found.push(
          deletes,
          ...protectedTargets([root], context),
          // Without a test everything below goes, state included.
          ...(!tested || at !== context.projectRoot
            ? reaches(root, context)
            : []),
        )
    } else if (/^-(fprint0?|fprintf|fls)$/.test(text)) {
      const target = args[++index]
      if (target) found.push(...write(target, invocation.context, true))
    } else if (/^-(exec|execdir|ok|okdir)$/.test(text)) {
      const command: ShellWord[] = []
      while (++index < args.length) {
        const word = args[index]
        if (!word || word.text === ';' || word.text === '+') break
        command.push(
          word.text !== '{}'
            ? word
            : exposed
              ? { ...root, substitution: true }
              : root,
        )
      }
      found.push(...inner(command, invocation))
    }
  }
  return found
}

function xargs(args: ShellWord[], invocation: Invocation): Risk[] {
  const valued = ['-I', '-n', '-P', '-L', '-d', '-a', '-E', '-s']
  const start = skip(args, valued)
  const flags = args.slice(0, start).map((word) => word.text)
  const at = flags.findIndex((text) => text.startsWith('-I'))
  const marker =
    at < 0
      ? flags.includes('-i')
        ? '{}'
        : undefined
      : flags[at]?.slice(2) || flags[at + 1]
  const command = args
    .slice(start)
    .map((word) =>
      marker && word.text.includes(marker)
        ? { ...word, substitution: true }
        : word,
    )
  if (!command.length) return []
  if (!marker)
    command.push({ ...literal(''), raw: '$input', substitution: true })
  return inner(command, invocation)
}

function git(args: ShellWord[], invocation: Invocation): Risk[] {
  let context = invocation.context
  let index = 0
  let configured = false
  for (; index < args.length; index++) {
    const word = args[index]
    const text = word?.text ?? ''
    if (!text.startsWith('-')) break
    if (text === '-C' || text === '--work-tree' || text === '--git-dir') {
      const target = args[++index]
      if (!target) break
      if (text !== '--git-dir')
        context = { ...context, cwd: pathOf(target, context) }
    } else if (text.startsWith('--work-tree=')) {
      context = {
        ...context,
        cwd: pathOf(literal(text.slice(12)), context),
      }
    } else if (text === '-c' || text === '--config-env') {
      const setting = args[++index]?.text ?? ''
      if (
        /^(alias\.|core\.(pager|sshcommand|hookspath|fsmonitor))/i.test(setting)
      )
        configured = true
    }
  }
  const command = args[index]
  if (!command) return configured ? [undeterminable] : []
  if (dynamic(command)) return [undeterminable]
  const verb = command.text
  const rest = args.slice(index + 1)
  const parsed = options(rest, [
    'm',
    'b',
    'x',
    'exec',
    'source',
    's',
    'prefix',
    'output',
    'output-directory',
    ...(verb === 'config' ? ['f', 'file'] : []),
    ...(/^(archive|format-patch)$/.test(verb) ? ['o'] : []),
  ])
  const operands = parsed.operands.map((word) => word.text)
  const force = has(parsed, 'f', 'force')
  const found: Risk[] = configured ? [undeterminable] : []
  let readOnly = false
  switch (verb) {
    case 'status':
    case 'log':
    case 'diff':
    case 'show':
    case 'rev-parse':
    case 'rev-list':
    case 'ls-files':
    case 'check-ignore':
    case 'ls-tree':
    case 'ls-remote':
    case 'blame':
    case 'grep':
    case 'cat-file':
    case 'describe':
    case 'shortlog':
    case 'merge-base':
    case 'name-rev':
    case 'for-each-ref':
    case 'help':
    case 'version':
      readOnly = true
      break
    case 'push':
    case 'send-email':
      found.push(risk('Sends project data to a remote.'))
      break
    case 'lfs':
      if (operands[0] === 'push') found.push(sends)
      break
    case 'svn':
      if (operands[0] === 'dcommit') found.push(sends)
      break
    case 'reset':
      if (has(parsed, 'hard', 'merge', 'keep')) found.push(discards)
      break
    case 'clean':
      if (!has(parsed, 'n', 'dry-run'))
        found.push(loses('Deletes untracked files.'))
      break
    case 'checkout': {
      if (has(parsed, 'B')) found.push(loses('Resets an existing branch.'))
      const creates = has(parsed, 'b', 'orphan')
      const pathspec =
        rest.some((word) => word.text === '--') ||
        has(parsed, 'pathspec-from-file') ||
        (!creates && !has(parsed, 'B') && operands.length > 1) ||
        parsed.operands.some(
          (word) =>
            word.glob ||
            word.text === '.' ||
            (!creates &&
              !has(parsed, 'B') &&
              fileKind(pathOf(word, context) ?? '') !== 'missing'),
        )
      if (force || pathspec || has(parsed, 'p', 'patch', 'ours', 'theirs'))
        found.push(discards)
      break
    }
    case 'restore':
      if (!has(parsed, 'staged', 'S') || has(parsed, 'worktree', 'W'))
        found.push(discards)
      break
    case 'switch':
      if (force || has(parsed, 'discard-changes')) found.push(discards)
      if (has(parsed, 'C', 'force-create'))
        found.push(loses('Resets an existing branch.'))
      break
    case 'branch':
      readOnly = !operands.length && !has(parsed, 'd', 'D', 'm', 'M')
      if (force || has(parsed, 'D', 'M', 'C'))
        found.push(loses('Deletes or overwrites a branch.'))
      break
    case 'tag':
      readOnly = !operands.length || has(parsed, 'l', 'list')
      if (force || has(parsed, 'd', 'delete'))
        found.push(loses('Deletes or moves a tag.'))
      break
    case 'stash':
      readOnly = operands[0] === 'list' || operands[0] === 'show'
      if (operands[0] === 'drop' || operands[0] === 'clear')
        found.push(loses('Discards stashed changes.'))
      break
    case 'rm':
      if (force && !has(parsed, 'cached')) found.push(deletes)
      break
    case 'remote':
      readOnly = /^(|show|get-url)$/.test(operands[0] ?? '')
      break
    case 'worktree':
      readOnly = operands[0] === 'list'
      if (operands[0] === 'remove') {
        if (force) found.push(discards)
        found.push(...writeAll(parsed.operands.slice(1), context))
      }
      break
    case 'update-ref':
    case 'prune':
    case 'filter-branch':
    case 'filter-repo':
      found.push(history)
      break
    case 'reflog':
      readOnly = /^(|show)$/.test(operands[0] ?? '')
      if (operands[0] === 'expire' || operands[0] === 'delete')
        found.push(history)
      break
    case 'gc':
      if (has(parsed, 'prune')) found.push(history)
      break
    case 'apply': {
      const reports = ['stat', 'numstat', 'summary', 'check']
      // `--apply` applies the patch after reporting on it.
      readOnly = has(parsed, ...reports) && !has(parsed, 'apply')
      if (!readOnly) found.push(...patching(parsed, []))
      break
    }
    case 'am':
      readOnly = has(parsed, 'show-current-patch')
      if (!readOnly && !has(parsed, 'abort', 'quit'))
        found.push(...patching(parsed, []))
      break
    case 'checkout-index':
      if (force) found.push(discards)
      break
    case 'read-tree':
      if (has(parsed, 'reset', 'u')) found.push(discards)
      break
    case 'config':
      readOnly = has(parsed, 'get', 'get-all', 'list', 'l')
      if (
        has(parsed, 'global', 'system') &&
        (operands.length > 1 ||
          has(parsed, 'unset', 'unset-all', 'add', 'remove-section', 'e'))
      )
        found.push(risk('Changes user or system Git settings.'))
      break
    case 'submodule':
      if (operands[0] === 'deinit' && force) found.push(discards)
      if (operands[0] === 'foreach') {
        const at = rest.findIndex((word) => word.text === 'foreach')
        const run = rest.slice(at + 1)
        found.push(...wordsScript(run.slice(skip(run)), invocation))
      }
      break
    case 'rebase': {
      const run = parsed.values.get('x') ?? parsed.values.get('exec')
      if (run) found.push(...wordsScript([run], invocation))
      break
    }
    case 'bisect':
      if (operands[0] === 'run') found.push(...inner(rest.slice(1), invocation))
      break
    case 'clone': {
      const cloned = options(rest, ['b', 'branch', 'depth', 'o', 'origin'])
      const [source, target] = cloned.operands
      if (source) {
        const name = basename(source.text).replace(/\.git$/, '')
        return write(target ?? literal(name), context)
      }
      break
    }
    case 'init':
      return write(parsed.operands[0] ?? literal('.'), context)
  }
  // These write or remove the files they are given.
  if (/^(checkout|restore|rm|mv|checkout-index|read-tree)$/.test(verb))
    for (const word of parsed.operands) {
      const path = pathOf(word, context)
      if (path === undefined) continue
      found.push(...location(path, context).filter((item) => item.deny))
      if (path !== context.projectRoot) found.push(...reaches(word, context))
    }
  const prefix = parsed.values.get('prefix')
  if (verb === 'checkout-index' && prefix)
    found.push(...write(prefix, context), ...reaches(prefix, context))
  const file = parsed.values.get('file') ?? parsed.values.get('f')
  if (verb === 'config' && !readOnly && file)
    found.push(...write(file, context))
  // A file the command writes its report to, even when it only reads.
  for (const name of ['output', 'output-directory', 'o']) {
    const target = parsed.values.get(name)
    if (target) found.push(...write(target, context, true))
  }
  // Ignored files include the project state.
  if (
    ((verb === 'clean' && has(parsed, 'x', 'X')) ||
      (verb === 'stash' && has(parsed, 'a', 'all'))) &&
    !has(parsed, 'n', 'dry-run') &&
    context.cwd !== undefined &&
    takes(context.cwd, undefined, context.policy)
  )
    found.push(containerChange)
  if (!readOnly) {
    if (context.cwd === undefined) found.push(unknownTarget)
    else found.push(...location(context.cwd, context))
  }
  return found
}

function github(args: ShellWord[]): Risk[] {
  const parsed = options(args, ['X', 'method', 'R', 'repo', 'f', 'F'])
  const [group = '', verb = ''] = parsed.operands.map((word) => word.text)
  if (group === 'api') {
    const method = (
      parsed.values.get('X') ?? parsed.values.get('method')
    )?.text.toUpperCase()
    return (method && method !== 'GET') ||
      has(parsed, 'f', 'F', 'field', 'raw-field', 'input')
      ? [sends]
      : []
  }
  if (group === 'auth')
    return /^(login|logout|refresh|setup-git|switch)$/.test(verb)
      ? [risk('Changes stored account access.')]
      : []
  const shared =
    /^(pr|issue|release|repo|gist|workflow|run|secret|variable|label|cache|project|ssh-key|gpg-key)$/
  const reading =
    /^(|view|list|status|diff|checks|checkout|clone|download|watch)$/
  return shared.test(group) && !reading.test(verb)
    ? [risk('Publishes or changes data on GitHub.')]
    : []
}

const curlValued = [...'dFTXoHuAebcKwDmxrCEyYzPQtUh']
const curlLongValued = [
  'data',
  'data-raw',
  'data-binary',
  'data-ascii',
  'data-urlencode',
  'form',
  'form-string',
  'json',
  'upload-file',
  'request',
  'output',
  'output-dir',
  'cookie-jar',
  'dump-header',
  'header',
  'user',
  'config',
]

function curl(args: ShellWord[], invocation: Invocation): Risk[] {
  const parsed = options(args, [...curlValued, ...curlLongValued])
  const found: Risk[] = has(parsed, 'K', 'config') ? [undeterminable] : []
  const method = (
    parsed.values.get('X') ?? parsed.values.get('request')
  )?.text.toUpperCase()
  if (
    has(
      parsed,
      'd',
      'F',
      'T',
      'data',
      'data-raw',
      'data-binary',
      'data-ascii',
      'data-urlencode',
      'form',
      'form-string',
      'json',
      'upload-file',
    ) ||
    (method && !['GET', 'HEAD', 'OPTIONS'].includes(method)) ||
    args.some((word) => word.substitution)
  )
    found.push(sends)
  for (const name of ['o', 'output', 'c', 'cookie-jar', 'D', 'dump-header']) {
    const target = parsed.values.get(name)
    if (target && target.text !== '-')
      found.push(...write(target, invocation.context, true))
  }
  if (has(parsed, 'O', 'remote-name', 'remote-name-all'))
    found.push(
      ...unpack(
        parsed.values.get('output-dir') ?? literal('.'),
        invocation.context,
      ),
    )
  return found
}

function wget(args: ShellWord[], invocation: Invocation): Risk[] {
  const parsed = options(args, [
    'O',
    'output-document',
    'P',
    'directory-prefix',
    'o',
    'a',
  ])
  const found: Risk[] = []
  const method = parsed.values.get('method')?.text.toUpperCase()
  if (
    has(parsed, 'post-data', 'post-file', 'body-data', 'body-file') ||
    (method && method !== 'GET' && method !== 'HEAD') ||
    args.some((word) => word.substitution)
  )
    found.push(sends)
  const output =
    parsed.values.get('O') ?? parsed.values.get('output-document') ?? undefined
  if (output) {
    if (output.text !== '-')
      found.push(...write(output, invocation.context, true))
  } else if (!has(parsed, 'spider')) {
    const directory =
      parsed.values.get('P') ?? parsed.values.get('directory-prefix')
    found.push(...unpack(directory ?? literal('.'), invocation.context))
  }
  return found
}

function transfer(
  name: string,
  args: ShellWord[],
  invocation: Invocation,
): Risk[] {
  const parsed = options(
    args,
    name === 'scp'
      ? ['i', 'P', 'o', 'F', 'c', 'l', 'S', 'J']
      : ['e', 'rsh', 'exclude', 'include', 'f', 'M', 'remote-option'].concat([
          'log-file',
          'read-batch',
          'write-batch',
          'only-write-batch',
        ]),
  )
  const away = (word: ShellWord) => /^([^/]*:|rsync:\/\/)/.test(word.text)
  const operands = parsed.operands
  const rsync = name === 'rsync'
  // A batch is applied to its only operand.
  const applies = rsync && parsed.values.has('read-batch')
  const destination =
    operands.length > 1 || applies ? operands.at(-1) : undefined
  const found: Risk[] = []
  const { context } = invocation
  const sources = destination ? operands.slice(0, -1) : []
  const removes = [...parsed.flags].some((flag) => flag.startsWith('delete'))
  // A preview changes nothing here; what concerns another system still counts.
  const preview = rsync && has(parsed, 'n', 'dry-run')
  const untouched = preview || (rsync && parsed.values.has('only-write-batch'))
  if (rsync)
    found.push(...records(args, parsed, preview, destination, invocation))
  if (removes && (!untouched || (destination && away(destination))))
    found.push(deletes)
  if (!preview && has(parsed, 'remove-source-files'))
    found.push(
      deletes,
      ...protectedTargets(sources, context),
      ...sources.flatMap((source) => reaches(source, context)),
    )
  if (destination && away(destination)) found.push(sends)
  else if (destination && !untouched && !has(parsed, 'n', 'dry-run')) {
    // The names a batch holds are not visible in the command.
    if (applies) found.push(unknownTarget)
    const overwrite = !has(parsed, 'ignore-existing')
    const path = pathOf(destination, context)
    const into = path !== undefined && fileKind(path) === 'directory'
    found.push(...write(destination, context, overwrite && !into))
    if (path !== undefined && !inScratch(destination, context, true)) {
      if (removes) found.push(...reaches(destination, context))
      // A trailing slash sends the contents rather than the directory.
      const local = sources
        .filter((word) => !away(word))
        .map((word) =>
          word.text.endsWith('/') ? { ...word, text: `${word.text}.` } : word,
        )
      found.push(...placed(local, path, into, overwrite, context))
      if (into)
        for (const word of sources.filter(away))
          found.push(...arriving(word, path, overwrite, context))
    }
  }
  return found
}

/** The log and batch files rsync writes besides the transfer itself. */
function records(
  args: ShellWord[],
  parsed: Arguments,
  preview: boolean,
  destination: ShellWord | undefined,
  invocation: Invocation,
): Risk[] {
  const { context } = invocation
  const found: Risk[] = []
  // The log is appended to, also in a dry run.
  const log = parsed.values.get('log-file')
  if (log) found.push(...write(log, context))
  // In a local copy the receiving process takes its own, from its directory.
  const away = (word: ShellWord) => /^([^/]*:|rsync:\/\/)/.test(word.text)
  if (!parsed.operands.some(away)) {
    const into = destination && pathOf(destination, context)
    const receiving =
      into && fileKind(into) === 'directory'
        ? { ...context, cwd: into }
        : context
    for (const [index, word] of args.entries()) {
      const joined = /^(-M|--remote-option=)(?=.)/.exec(word.text)
      const value = joined
        ? { ...word, text: word.text.slice(joined[0].length) }
        : /^(-M|--remote-option)$/.test(word.text)
          ? args[index + 1]
          : undefined
      if (value?.text.startsWith('--log-file='))
        found.push(
          ...write({ ...value, text: value.text.slice(11) }, receiving),
        )
    }
  }
  if (preview) return found
  const batch =
    parsed.values.get('write-batch') ?? parsed.values.get('only-write-batch')
  if (batch)
    // A script that replays the batch is written beside it.
    for (const text of [batch.text, `${batch.text}.sh`])
      found.push(...write({ ...batch, text }, context, true))
  return found
}

/** What a file from another system writes over in a local directory. */
function arriving(
  source: ShellWord,
  directory: string,
  overwrite: boolean,
  context: ShellContext,
): Risk[] {
  const remote = source.text.replace(/^(rsync:\/\/)?[^:]*:/, '')
  const name = basename(remote)
  // Contents, patterns and variables arrive under names not known here.
  if (dynamic(source) || /(^|\/)\.{0,2}$|[*?[{]/.test(remote))
    return placed(
      [{ ...source, substitution: true }],
      directory,
      true,
      overwrite,
      context,
    )
  const target = join(directory, name)
  if (context.policy.isProtected(target)) return location(target, context)
  return overwrite && fileKind(target) !== 'missing' ? [overwrites] : []
}

/** Writes files with names that are not visible here into a directory. */
function unpack(word: ShellWord, context: ShellContext): Risk[] {
  const path = pathOf(word, context)
  return [
    ...write(word, context),
    ...(path !== undefined &&
    holdsSettings(path, context.policy, context.projectRoot)
      ? [guarded]
      : []),
  ]
}

function archive(
  name: string,
  args: ShellWord[],
  invocation: Invocation,
): Risk[] {
  const { context } = invocation
  if (name === 'unzip') {
    const parsed = options(args, ['d', 'P'])
    if (has(parsed, 'l', 'p', 't', 'v', 'Z')) return []
    const found = unpack(parsed.values.get('d') ?? literal('.'), context)
    if (has(parsed, 'o')) found.push(overwrites)
    return found
  }
  // tar also accepts its first option group without a dash.
  const first = args[0]
  const words =
    first && !first.text.startsWith('-')
      ? [{ ...first, text: `-${first.text}` }, ...args.slice(1)]
      : args
  const parsed = options(words, ['f', 'file', 'C', 'directory'])
  const found: Risk[] = has(
    parsed,
    'to-command',
    'checkpoint-action',
    'use-compress-program',
    'I',
  )
    ? [undeterminable]
    : []
  if (has(parsed, 'x', 'extract', 'get')) {
    if (has(parsed, 'O', 'to-stdout')) return found
    const directory = parsed.values.get('C') ?? parsed.values.get('directory')
    return [...found, ...unpack(directory ?? literal('.'), context)]
  }
  const output = parsed.values.get('f') ?? parsed.values.get('file')
  if (has(parsed, 'remove-files')) found.push(deletes)
  if (output && output.text !== '-' && has(parsed, 'c', 'create'))
    found.push(...write(output, context))
  return found
}

/** Verbs of a management tool that only report. */
function reportsOnly(args: ShellWord[], reading: RegExp): boolean {
  const verb = options(args).operands[0]?.text
  return verb === undefined || reading.test(verb)
}

function classify(invocation: Invocation): Risk[] {
  const found = effects(invocation)
  const program = invocation.words.find((word) => !assignment.test(word.raw))
  return !found.length &&
    program &&
    unlisted(basename(program.text), invocation)
    ? [guarded]
    : found
}

function effects(invocation: Invocation): Risk[] {
  if (invocation.nesting > maximumNesting) return [undeterminable]
  const { context } = invocation
  let start = 0
  while (assignment.test(invocation.words[start]?.raw ?? '')) start++
  const [program, ...args] = invocation.words.slice(start)
  if (!program) return []
  // Only the home and working directory may be spelled as variables.
  if (
    program.substitution ||
    program.glob ||
    (program.variables.length &&
      (!program.text.includes('/') ||
        program.variables.some((item) => item !== 'HOME' && item !== 'PWD')))
  )
    return [undeterminable]
  const name = basename(program.text)
  // A virtual environment's interpreter is a symlink out of the project, so
  // the directory that holds the program decides where it installs.
  const directory = program.text.includes('/')
    ? pathOf({ ...program, text: dirname(program.text) }, context)
    : undefined
  const local = directory !== undefined && context.policy.inProject(directory)
  const rest = (index: number) => inner(args.slice(index), invocation)

  if (/^(python[\d.]*|node|nodejs|ruby|perl|deno|php)$/.test(name))
    return interpreter(name, args, invocation, local)
  if (name.startsWith('mkfs')) return [system]

  switch (name) {
    case 'sudo':
    case 'doas':
    case 'su':
    case 'pkexec':
    case 'run0':
    case 'runuser':
      // The inner command only tells whether something is also deleted.
      return [
        elevated,
        ...rest(skip(args, ['-u', '-g', '-C', '-D', '-h', '-p'])).filter(
          (found) => found.destructive || found.deny,
        ),
      ]
    case 'eval':
      return unclear(args.map((word) => word.text).join(' '), invocation)
    case 'parallel':
      return [undeterminable]
    case 'source':
    case '.':
      return args[0] && !dynamic(args[0]) && args[0].text !== '-'
        ? []
        : [undeterminable]
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'dash':
    case 'ksh':
    case 'ash':
      return shell(args, invocation)
    case 'fish':
    case 'csh':
    case 'tcsh':
    case 'pwsh':
      return args.some((word) => /^-[a-z]*c/i.test(word.text))
        ? [undeterminable]
        : standardInput(invocation, () => [undeterminable])
    case 'env': {
      let index = 0
      let moved = context
      for (; index < args.length; index++) {
        const word = args[index]
        const text = word?.text ?? ''
        if (text === '-u' || text === '--unset') index++
        else if (text === '-C' || text === '--chdir') {
          const target = args[++index]
          if (target) moved = { ...moved, cwd: pathOf(target, context) }
        } else if (text.startsWith('-S') || text.startsWith('--split-string'))
          return wordsScript(
            [
              literal(text.replace(/^(-S|--split-string=?)/, '')),
              ...args.slice(index + 1),
            ],
            invocation,
          )
        else if (!text.startsWith('-') && !assignment.test(text)) break
      }
      return inner(args.slice(index), { ...invocation, context: moved })
    }
    case 'timeout':
      return rest(skip(args, ['-s', '--signal', '-k', '--kill-after']) + 1)
    case 'nohup':
    case 'setsid':
    case 'unbuffer':
    case 'chronic':
    case 'busybox':
    case 'builtin':
      return rest(skip(args))
    case 'nice':
      return rest(skip(args, ['-n', '--adjustment']))
    case 'ionice':
      return rest(skip(args, ['-c', '-n', '-p']))
    case 'stdbuf':
      return rest(skip(args, ['-i', '-o', '-e']))
    case 'exec':
      return rest(skip(args, ['-a']))
    case 'command': {
      const index = skip(args)
      return args.slice(0, index).some((word) => /^-[vV]/.test(word.text))
        ? []
        : rest(index)
    }
    case 'time': {
      const index = skip(args, ['-o', '-f'])
      const output = args.findIndex((word) => word.text === '-o')
      const target = output >= 0 && output < index ? args[output + 1] : null
      return [...(target ? write(target, context, true) : []), ...rest(index)]
    }
    case 'watch':
      return wordsScript(
        args.slice(skip(args, ['-n', '--interval'])),
        invocation,
      )
    case 'flock': {
      const after = args.slice(skip(args, ['-w', '-E']) + 1)
      return after[0]?.text === '-c'
        ? wordsScript(after.slice(1, 2), invocation)
        : inner(after, invocation)
    }
    case 'trap':
      return args[0] && args.length > 1 && !args[0].text.startsWith('-')
        ? wordsScript([args[0]], invocation)
        : []
    case 'strace':
    case 'ltrace': {
      const index = skip(args, ['-o', '-e', '-p', '-s', '-u', '-E', '-P'])
      const output = args.findIndex((word) => word.text === '-o')
      const target = output >= 0 && output < index ? args[output + 1] : null
      return [...(target ? write(target, context, true) : []), ...rest(index)]
    }
    case 'prlimit':
      return rest(skip(args))
    case 'taskset':
    case 'chrt':
      return rest(skip(args) + 1)
    case 'script': {
      const at = args.findIndex((word) => /^(-\w*c|--command)$/.test(word.text))
      return at < 0
        ? [undeterminable]
        : wordsScript(args.slice(at + 1, at + 2), invocation)
    }
    case 'xargs':
      return xargs(args, invocation)
    case 'fd':
    case 'fdfind':
      return fd(args, invocation)
    case 'rg':
      return args.some((word) => /^--pre(=|$)/.test(word.text))
        ? [undeterminable]
        : []
    case 'tree': {
      const output = options(args, ['o', 'L', 'P', 'I']).values.get('o')
      return output ? write(output, context, true) : []
    }
    case 'less': {
      const parsed = options(args, ['o', 'O'])
      const output =
        parsed.values.get('o') ??
        parsed.values.get('O') ??
        parsed.values.get('log-file') ??
        parsed.values.get('LOG-FILE')
      return output ? write(output, context, true) : []
    }
    case 'patch': {
      const parsed = options(args, ['i', 'o', 'p', 'd', 'r'])
      if (has(parsed, 'dry-run')) return []
      const output = parsed.values.get('o')
      return [
        ...patching(parsed, ['v']),
        ...writeAll(parsed.operands.slice(0, 1), context),
        ...(output ? write(output, context, true) : []),
      ]
    }
    case 'gzip':
    case 'gunzip':
    case 'bzip2':
    case 'bunzip2':
    case 'xz':
    case 'unxz':
    case 'zstd':
    case 'unzstd': {
      const parsed = options(args)
      return has(parsed, 'c', 'l', 't', 'stdout', 'list', 'test')
        ? []
        : writeAll(parsed.operands, context)
    }
    case 'find':
      return find(args, invocation)

    case 'rm':
    case 'unlink':
    case 'shred': {
      const parsed = options(args)
      return has(parsed, 'help', 'version') ||
        (parsed.operands.length && !removed(parsed.operands, context).length)
        ? []
        : [
            deletes,
            ...protectedTargets(parsed.operands, context),
            ...(has(parsed, 'r', 'R', 'recursive')
              ? parsed.operands.flatMap((word) => reaches(word, context))
              : []),
          ]
    }
    case 'rmdir':
      return protectedTargets(options(args).operands, context)
    case 'truncate': {
      const files = options(args, ['s', 'size', 'r', 'reference']).operands
      return files.length && !removed(files, context).length
        ? []
        : [
            loses('Discards file contents.'),
            ...protectedTargets(files, context),
          ]
    }
    case 'cp':
    case 'mv':
    case 'ln':
    case 'install':
      return copy(name, args, invocation)
    case 'mkdir':
      return writeAll(options(args, ['m']).operands, context)
    case 'touch':
      return writeAll(options(args, ['d', 'r', 't']).operands, context)
    case 'tee': {
      const parsed = options(args)
      return writeAll(parsed.operands, context, !has(parsed, 'a', 'append'))
    }
    case 'sed':
      return sed(args, invocation)
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk':
      return awk(args, invocation)
    case 'sqlite3':
      return sqlite(args, invocation)
    case 'ed':
    case 'ex':
    case 'vi':
    case 'vim':
    case 'nano':
    case 'emacs':
    case 'sponge':
      return writeAll(options(args, ['c', 's']).operands, context)
    case 'uniq': {
      const [, output] = options(args, ['f', 's', 'w']).operands
      return output ? write(output, context, true) : []
    }
    case 'xxd': {
      const [, output] = options(args, ['l', 's', 'c', 'g', 'o']).operands
      return output ? write(output, context, true) : []
    }
    case 'yq': {
      const parsed = options(args)
      return has(parsed, 'i', 'inplace')
        ? writeAll(parsed.operands.slice(1), context)
        : []
    }
    case 'sort': {
      const parsed = options(args, ['o', 'output', 'k', 't', 'T', 'S'])
      const output = parsed.values.get('o') ?? parsed.values.get('output')
      return output ? write(output, context, true) : []
    }
    case 'dd': {
      const output = args.find((word) => word.text.startsWith('of='))
      return output
        ? write({ ...output, text: output.text.slice(3) }, context, true)
        : []
    }
    case 'chmod':
    case 'chown':
    case 'chgrp':
    case 'chattr':
    case 'setfacl':
      return permissions(args, invocation)
    case 'tar':
    case 'unzip':
      return archive(name, args, invocation)

    case 'git':
      return git(args, invocation)
    case 'gh':
      return github(args)
    case 'curl':
      return curl(args, invocation)
    case 'wget':
      return wget(args, invocation)
    case 'scp':
    case 'rsync':
      return transfer(name, args, invocation)
    case 'ssh':
    case 'sftp':
    case 'ftp':
    case 'telnet':
    case 'nc':
    case 'ncat':
    case 'netcat':
    case 'socat':
      return [connects]
    case 'mail':
    case 'mailx':
    case 'mutt':
    case 'sendmail':
    case 'rclone':
      return [sends]

    case 'npm':
    case 'pnpm':
    case 'yarn':
      return packages(args)
    case 'bun': {
      // Options of bun itself come before its subcommand or script.
      const operand = args.findIndex((word) => !/^-./.test(word.text))
      const own = operand < 0 ? args : args.slice(0, operand)
      return own.some((word) =>
        /^(-e|-p|--eval|--print)(=|$)/.test(word.text),
      ) ||
        args[0]?.text === '-' ||
        (!args.length && invocation.redirects.length)
        ? interpreter(name, args, invocation, local)
        : packages(args)
    }
    case 'pip':
    case 'pip3':
      return pip(args, invocation, local)
    case 'pipx':
      return reportsOnly(args, /^(list|run|environment)$/) ? [] : [installs]
    case 'uv': {
      const [group, verb] = args.map((word) => word.text)
      if (group === 'pip') return pip(args.slice(1), invocation, false)
      if (group === 'publish') return [sends]
      return (group === 'tool' || group === 'python') &&
        /^(install|uninstall|upgrade)$/.test(verb ?? '')
        ? [installs]
        : []
    }
    case 'twine':
      return twine(args)
    case 'cargo': {
      const verb = options(args).operands[0]?.text ?? ''
      if (/^(publish|yank|owner)$/.test(verb)) return [sends]
      return /^(install|uninstall)$/.test(verb) ? [installs] : []
    }
    case 'gem': {
      const verb = options(args).operands[0]?.text ?? ''
      if (verb === 'push' || verb === 'yank') return [sends]
      return /^(install|uninstall|update)$/.test(verb) ? [installs] : []
    }
    case 'go':
      return args[0]?.text === 'install' ? [installs] : []
    case 'apt':
    case 'apt-get':
    case 'aptitude':
    case 'dnf':
    case 'yum':
    case 'zypper':
    case 'apk':
    case 'brew':
    case 'snap':
    case 'flatpak':
    case 'conda':
    case 'mamba':
      return reportsOnly(
        args,
        /^(list|search|show|info|policy|depends|rdepends)$/,
      )
        ? []
        : [installs]
    case 'pacman':
    case 'dpkg':
    case 'rpm':
      return args.every((word) =>
        /^([^-]|-Q|-Ss|-Si|-q|-l|-L|-s|-S$|--version|--list|--status|--query)/.test(
          word.text,
        ),
      ) && args.some((word) => word.text !== '-S')
        ? []
        : [installs]
    case 'nix-env':
      return [installs]
    case 'make':
    case 'gmake':
    case 'ninja':
      return args.some((word) => /^(install|uninstall)$/.test(word.text))
        ? [installs]
        : []
    case 'cmake':
      return args.some((word) => word.text === '--install') ||
        args.some(
          (word, index) =>
            word.text === 'install' && args[index - 1]?.text === '--target',
        )
        ? [installs]
        : []
    case 'docker':
    case 'podman': {
      const [verb = '', next = ''] = options(args).operands.map(
        (word) => word.text,
      )
      if (verb === 'push') return [sends]
      if (verb === 'login' || verb === 'logout') return [system]
      return /^(rm|rmi)$/.test(verb) || /^(rm|rmi|prune|down)$/.test(next)
        ? [loses('Deletes containers or their data.')]
        : []
    }
    case 'systemctl':
      return reportsOnly(args, /^(status|show|list-.*|is-.*|cat|help)$/)
        ? []
        : [system]
    case 'service':
    case 'mount':
    case 'umount':
    case 'useradd':
    case 'userdel':
    case 'usermod':
    case 'groupadd':
    case 'groupdel':
    case 'passwd':
    case 'chpasswd':
    case 'visudo':
    case 'iptables':
    case 'nft':
    case 'ufw':
    case 'modprobe':
    case 'insmod':
    case 'rmmod':
    case 'shutdown':
    case 'reboot':
    case 'halt':
    case 'poweroff':
    case 'ldconfig':
    case 'update-alternatives':
    case 'swapon':
    case 'swapoff':
    case 'fdisk':
    case 'parted':
    case 'wipefs':
    case 'at':
    case 'batch':
    case 'systemd-run':
      return args.length || name !== 'mount' ? [system] : []
    case 'sysctl':
      return args.some((word) => /^-(w|p)|=/.test(word.text)) ? [system] : []
    case 'crontab':
      return args.some((word) => word.text === '-l') ? [] : [system]
    case 'pkill':
    case 'killall':
      return [processes]
    case 'kill':
      return args.slice(1).some((word) => word.text === '-1') ? [processes] : []
    case 'aws':
      return args.some((word) =>
        /^(cp|sync|mv|rm|rb|mb|(put|create|delete|update|terminate)(-.+)?)$/.test(
          word.text,
        ),
      )
        ? [remote]
        : []
    case 'gcloud':
    case 'az':
    case 'kubectl':
    case 'helm':
    case 'terraform':
      return args.some((word) =>
        /^(apply|destroy|delete|create|update|deploy|patch|replace|scale|install|uninstall|upgrade|rollback|import|cp|exec|set|upload)$/.test(
          word.text,
        ),
      )
        ? [remote]
        : []
    default:
      return []
  }
}

function redirected(command: ShellCommand, context: ShellContext): Risk[] {
  return command.redirects.flatMap(({ op, target }) => {
    if (/^\/dev\/(tcp|udp)\//.test(target.text)) return [sends]
    if (op.startsWith('<') && op !== '<>') return []
    if (op === '>&' && /^(\d+-?|-)$/.test(target.text)) return []
    return write(target, context, op !== '>>' && op !== '&>>' && op !== '<>')
  })
}

function changeDirectory(command: ShellCommand, context: ShellContext): void {
  let start = 0
  while (
    assignment.test(command.words[start]?.raw ?? '') ||
    /^(builtin|command|-p)$/.test(command.words[start]?.text ?? '')
  )
    start++
  const [program, ...args] = command.words.slice(start)
  const name = program?.text
  if (name === 'popd') context.cwd = undefined
  if (name !== 'cd' && name !== 'pushd') return
  const target = args.find((word) => !/^(--|-[LPe@]+)$/.test(word.text))
  if (!target)
    context.cwd =
      name === 'cd' && !context.untrusted?.has('HOME')
        ? context.home
        : undefined
  // A leading tilde counts as a glob for the parser but names one directory.
  else if (target.text === '-' || /^[+-]\d|[*?[{]/.test(target.text))
    context.cwd = undefined
  else context.cwd = pathOf(target, context)
}

function pattern(
  command: ShellCommand,
  context: ShellContext,
): string | undefined {
  const { words, redirects } = command
  if (context.cwd === undefined || command.piped) return
  if (words.some(dynamic)) return
  if (redirects.some((item) => item.op.startsWith('<') || dynamic(item.target)))
    return
  const text = [
    ...words.map(render),
    ...redirects.map((item) => `${item.op} ${render(item.target)}`),
  ].join(' ')
  const directory = relative(context.projectRoot, context.cwd)
  return directory ? `${text} (in ${quote(directory)})` : text
}

/** A function with one of these names would change what a command means. */
const knownCommands = new Set(
  (
    'alias apk apt apt-get aptitude ash at aws awk az bash batch brew builtin ' +
    'bun busybox cargo cat cd chattr chgrp chmod chown chpasswd chronic cmake ' +
    'cmp command conda cp crontab csh curl cut dash dd deno diff dnf doas ' +
    'docker dpkg echo env eval exec export false fdisk find fish flatpak ' +
    'flock ftp gcloud gem gh git gmake go grep groupadd groupdel halt head ' +
    'helm ifconfig insmod install ionice iptables kill killall ksh kubectl ' +
    'ldconfig ln ls mail mailx make mamba mkdir modprobe mount mutt mv nc ' +
    'ncat netcat nft nice ninja nix-env node nodejs nohup npm pacman ' +
    'parallel parted passwd perl php pip pip3 pipx pkexec pkill pnpm podman ' +
    'popd poweroff printf pushd pwd pwsh python python3 rclone read reboot ' +
    'rm rmdir rmmod rpm rsync ruby run0 runuser scp sed sendmail service ' +
    'setfacl setsid sftp sh shred shutdown snap socat sort source ssh stdbuf ' +
    'su sudo swapoff swapon sysctl systemctl systemd-run tail tar tcsh tee ' +
    'telnet terraform test time timeout touch tr trap true truncate twine ' +
    'ufw umount unbuffer unlink unzip update-alternatives useradd userdel ' +
    'usermod uv visudo watch wc wget wipefs xargs yarn yum zip zsh zypper'
  ).split(' '),
)

/** Calls of script functions that are classified with their arguments. */
const maximumCalls = 32

interface Run {
  context: ShellContext
  nesting: number
  tracked: Tracking
  values: Variables
  functions: Map<string, ShellItem[][]>
  /** Functions being called, to stop recursion. */
  calling: ReadonlySet<string>
  calls: { left: number }
  parts: ShellPart[]
  state: { environmentChanged: boolean }
  inFunction: boolean
  /** The call of this body reads from a pipe. */
  piped: boolean
}

const programOf = (command: ShellCommand) =>
  command.words.findIndex((word) => !assignment.test(word.raw))

/** `HOME` and `PWD` as the shell would expand them here. */
function ambient({ context, tracked }: Run): Variables {
  const found: Variables = new Map()
  for (const [name, value] of [
    ['HOME', context.home],
    ['PWD', context.cwd],
  ] as const)
    if (value !== undefined && !tracked.assigned.has(name))
      found.set(name, value)
  return found
}

function define(name: string, body: ShellItem[], run: Run): void {
  const recursive = commandsOf(body).some(
    (command) => command.words[programOf(command)]?.text === name,
  )
  if (knownCommands.has(name) || recursive)
    run.parts.push({ risks: [undeterminable] })
  run.functions.set(name, [...(run.functions.get(name) ?? []), body])
  // Also classified here, for calls that are not visible, such as a trap.
  const { cwd } = run.context
  walk(body, { ...run, values: new Map(), inFunction: true })
  run.context.cwd = cwd
}

/** Classifies a call with its arguments, as if the body were written out. */
function call(name: string, command: ShellCommand, run: Run): void {
  if (run.calling.has(name) || run.calls.left-- <= 0) {
    run.parts.push({ risks: [undeterminable] })
    return
  }
  const start = programOf(command)
  const args = command.words.slice(start + 1)
  if (
    command.redirects.some((item) => item.op.startsWith('<')) ||
    args.some(
      (word) => word.text.startsWith('-') && literalValue(word) === undefined,
    )
  )
    run.parts.push({ risks: [undeterminable] })
  for (const body of run.functions.get(name) ?? []) {
    const values = new Map(run.values)
    // Assignments before the call apply inside the function.
    for (const word of command.words.slice(0, start))
      values.delete(/^\w*/.exec(word.text)?.[0] ?? '')
    const moves = commandsOf(body).some((item) =>
      item.words.some((word) => word.text === 'shift' || word.text === 'set'),
    )
    for (let index = 0; index < 9; index++) {
      const word = args[index]
      const value = word && !moves ? literalValue(word) : undefined
      if (value === undefined) values.delete(String(index + 1))
      else values.set(String(index + 1), value)
    }
    walk(body, {
      ...run,
      values,
      calling: new Set([...run.calling, name]),
      inFunction: true,
      piped: run.piped || command.piped,
    })
  }
}

function visit(original: ShellCommand, run: Run): void {
  const { context, nesting } = run
  const expanded = expandCommand(original, run.values)
  const command = { ...expanded, piped: expanded.piped || run.piped }
  const risks = [
    ...classify({ ...command, context, nesting }),
    ...redirected(command, context),
    ...(usesCredentials(command, context) ? [credentialUse] : []),
  ]
  const rule =
    run.inFunction ||
    run.state.environmentChanged ||
    risks.some((found) => found.once)
      ? undefined
      : pattern(command, context)
  run.parts.push({ risks, pattern: rule })
  const name = command.words[programOf(command)]?.text ?? ''
  if (run.functions.has(name)) call(name, command, run)
  else changeDirectory(command, context)
  assign(original, run.values, run.tracked, ambient(run))
  const first = command.words[0]?.text ?? ''
  run.state.environmentChanged ||=
    /^(export|declare|typeset|source|\.)$/.test(first) ||
    (command.words.length > 0 &&
      command.words.every((word) => assignment.test(word.raw)))
}

function walk(items: ShellItem[], run: Run): void {
  const scopes: { cwd: string | undefined; values: Variables }[] = []
  for (const item of items) {
    if (item.kind === 'open')
      scopes.push({ cwd: run.context.cwd, values: new Map(run.values) })
    else if (item.kind === 'close') {
      const scope = scopes.pop()
      run.context.cwd = scope?.cwd
      run.values = scope?.values ?? new Map()
    } else if (item.kind === 'function') define(item.name, item.body, run)
    else visit(item.command, run)
  }
}

/** Lists every command the source runs with what makes it risky. */
export function analyzeScript(
  source: string,
  context: ShellContext,
  nesting = 0,
): ShellPart[] {
  if (nesting > maximumNesting) return [{ risks: [undeterminable] }]
  const parsed = parseShell(source)
  const tracked = tracking(source, parsed)
  context.untrusted = new Set([
    ...(context.untrusted ?? []),
    ...['HOME', 'PWD'].filter((name) => tracked.assigned.has(name)),
  ])
  // A link made by this script does not exist yet when its paths are read.
  const writes =
    (context.scratch?.writes ?? true) &&
    !/\bln\b|symlink|--symbolic|\bcp\s+-\w*s/.test(source)
  context.scratch = {
    writes,
    deletes:
      writes &&
      (context.scratch?.deletes ?? true) &&
      !/\b(cp|mv|rsync|tar|unzip|cpio|clone|checkout|worktree|restore)\b/.test(
        source,
      ),
  }
  const parts: ShellPart[] = []
  walk(parsed.items, {
    context,
    nesting,
    tracked,
    values: new Map(),
    functions: new Map(),
    calling: new Set(),
    calls: { left: maximumCalls },
    parts,
    state: { environmentChanged: false },
    inFunction: false,
    piped: false,
  })
  if (parsed.unknown) parts.push({ risks: [undeterminable] })
  return parts
}
