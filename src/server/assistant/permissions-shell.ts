/**
 * A small POSIX/Bash command splitter for permission checks. It never executes
 * anything. Syntax it does not understand is reported as `unknown` so the
 * caller can ask.
 */

export interface ShellWord {
  /** Text after quote removal. Expansions keep their source form. */
  text: string
  raw: string
  /** Names of expanded variables. */
  variables: string[]
  substitution: boolean
  /** Unquoted pattern, brace or tilde expansion. */
  glob: boolean
}

export interface ShellRedirect {
  op: string
  target: ShellWord
  /** Here-document body. */
  body?: string
}

export interface ShellCommand {
  words: ShellWord[]
  redirects: ShellRedirect[]
  /** Standard input comes from a pipe. */
  piped: boolean
  /** Follows `&&` or `||`, so it may not run. */
  conditional: boolean
  /** Runs in a subshell of a pipeline or background list. */
  isolated: boolean
  /** Inside a condition, loop, group or function body. */
  nested: boolean
}

/** `open` and `close` bound a subshell or substitution. */
export type ShellItem =
  | { kind: 'command'; command: ShellCommand }
  | { kind: 'function'; name: string; body: ShellItem[] }
  | { kind: 'open' }
  | { kind: 'close' }

export interface ParsedShell {
  items: ShellItem[]
  /** Variables assigned by `for` and `select`. */
  loopVariables: string[]
  unknown: boolean
}

const blank = new Set([' ', '\t', '\r'])
const meta = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '(', ')', '<', '>'])
const redirectOperators = [
  '&>>',
  '<<<',
  '<<-',
  '&>',
  '>>',
  '>|',
  '>&',
  '<<',
  '<>',
  '<&',
  '>',
  '<',
]
const leadingKeywords = new Set([
  'if',
  'then',
  'elif',
  'else',
  'while',
  'until',
  'do',
  '!',
  'time',
  '{',
  'coproc',
])
const closingKeywords = new Set(['fi', 'done', '}'])
const openingBlocks = new Set(['if', 'while', 'until', 'for', 'select', '{'])
const maximumDepth = 20

interface Heredoc {
  redirect: ShellRedirect
  delimiter: string
  quoted: boolean
  stripTabs: boolean
}

class Parser {
  private position = 0
  private heredocs: Heredoc[] = []
  readonly items: ShellItem[] = []
  readonly loopVariables: string[] = []
  unknown = false
  private blocks = 0

  constructor(
    private readonly source: string,
    private readonly depth: number,
  ) {
    if (depth > maximumDepth) {
      this.unknown = true
      this.position = source.length
    }
  }

  private get done(): boolean {
    return this.position >= this.source.length
  }

  private peek(offset = 0): string {
    return this.source[this.position + offset] ?? ''
  }

  private starts(text: string): boolean {
    return this.source.startsWith(text, this.position)
  }

  list(end?: ')' | '}', piped = false): void {
    const start = (piped: boolean, conditional = false): ShellCommand => ({
      words: [],
      redirects: [],
      piped,
      conditional,
      isolated: piped,
      nested: false,
    })
    let command = start(piped)
    const finish = (nextPiped: boolean, conditional = false) => {
      this.finish(command)
      command = start(nextPiped, conditional)
    }
    // Where the current `&&`, `||` and `|` chain began.
    let chain = this.items.length
    let braces = 0
    const empty = () =>
      command.words.every((word) => leadingKeywords.has(word.raw))
    while (!this.done) {
      const character = this.peek()
      if (blank.has(character)) {
        this.position++
      } else if (this.starts('\\\n')) {
        this.position += 2
      } else if (character === '#') {
        while (!this.done && this.peek() !== '\n') this.position++
      } else if (character === '\n') {
        this.position++
        this.readHeredocs()
        // A pipe or list operator may continue on the next line.
        if (command.words.length || command.redirects.length) {
          finish(false)
          chain = this.items.length
        }
      } else if (
        (character === '<' || character === '>') &&
        this.peek(1) !== '('
      ) {
        this.redirect(command)
      } else if (this.starts('&>')) {
        this.redirect(command)
      } else if (this.starts('||') || this.starts('&&')) {
        this.position += 2
        finish(false, true)
      } else if (character === '|') {
        this.position += this.peek(1) === '&' ? 2 : 1
        command.isolated = true
        finish(true)
      } else if (character === ';' || character === '&') {
        this.position++
        finish(false)
        if (character === '&') isolate(this.items.slice(chain))
        chain = this.items.length
      } else if (character === '(') {
        if (!empty()) {
          if (this.definesFunction(command)) command = start(false)
          else {
            this.unknown = true
            this.position++
          }
        } else if (this.peek(1) === '(') {
          this.arithmetic()
        } else {
          this.position++
          this.items.push({ kind: 'open' })
          this.list(')', command.piped)
          this.items.push({ kind: 'close' })
          command.words = []
        }
      } else if (character === ')') {
        this.position++
        if (end === ')') {
          this.finish(command)
          return
        }
        this.unknown = true
      } else {
        const word = this.word()
        if (
          /^(\d+|\{\w+\})$/.test(word.raw) &&
          (this.peek() === '<' || this.peek() === '>') &&
          this.peek(1) !== '('
        )
          continue
        if (end === '}' && empty()) {
          if (word.raw === '{') braces++
          if (word.raw === '}' && braces-- === 0) {
            this.finish(command)
            return
          }
        }
        if (word.raw === '[[' && empty()) this.condition()
        else command.words.push(word)
      }
    }
    this.finish(command)
    if (end || this.heredocs.length) this.unknown = true
  }

  /** Reads `name() { ... }` from the parenthesis after the name. */
  private definesFunction(command: ShellCommand): boolean {
    const words = command.words
    const name = words.at(-1)?.raw ?? ''
    if (
      !/^[A-Za-z_][\w-]*$/.test(name) ||
      !words.slice(0, -1).every((word) => leadingKeywords.has(word.raw))
    )
      return false
    const header = /^\([ \t]*\)(?:[ \t\r\n]|#[^\n]*\n)*\{(?=[ \t\r\n])/.exec(
      this.source.slice(this.position),
    )
    if (!header) return false
    this.position += header[0].length
    words.pop()
    // Keywords before the name still open their blocks.
    this.finish(command)
    const from = this.items.length
    this.blocks++
    this.list('}')
    this.blocks--
    const body = this.items.splice(from)
    this.items.push({ kind: 'function', name, body })
    // A redirect or pipe here would apply to every call.
    if (!/^[ \t\r]*(;(?!;)|\n|#|$)/.test(this.source.slice(this.position)))
      this.unknown = true
    return true
  }

  private finish(command: ShellCommand): void {
    const words = command.words
    const before = this.blocks
    for (const { raw } of words) {
      if (openingBlocks.has(raw)) this.blocks++
      else if (closingKeywords.has(raw)) this.blocks--
      if (!leadingKeywords.has(raw) && !closingKeywords.has(raw)) break
    }
    command.nested = before > 0 || this.blocks > 0
    while (words[0] && leadingKeywords.has(words[0].raw)) words.shift()
    while (words[0] && closingKeywords.has(words[0].raw)) words.shift()
    const first = words[0]?.raw
    if (first === 'case' || first === 'function' || first === 'esac')
      this.unknown = true
    // The word list of a loop is data; its substitutions are already listed.
    if (first === 'for' || first === 'select') {
      if (words[1]) this.loopVariables.push(words[1].text)
      words.length = 0
    }
    if (words.length || command.redirects.length)
      this.items.push({ kind: 'command', command })
  }

  private redirect(command: ShellCommand): void {
    const op = redirectOperators.find((item) => this.starts(item)) ?? '>'
    this.position += op.length
    while (blank.has(this.peek())) this.position++
    if (
      this.done ||
      (meta.has(this.peek()) &&
        !((this.peek() === '<' || this.peek() === '>') && this.peek(1) === '('))
    ) {
      this.unknown = true
      return
    }
    const target = this.word()
    const redirect: ShellRedirect = { op, target }
    command.redirects.push(redirect)
    if (op === '<<' || op === '<<-')
      this.heredocs.push({
        redirect,
        delimiter: target.text,
        quoted: /['"\\]/.test(target.raw),
        stripTabs: op === '<<-',
      })
  }

  private readHeredocs(): void {
    for (const heredoc of this.heredocs.splice(0)) {
      const lines: string[] = []
      let closed = false
      while (!this.done && !closed) {
        const newline = this.source.indexOf('\n', this.position)
        const stop = newline < 0 ? this.source.length : newline
        let line = this.source.slice(this.position, stop)
        this.position = stop + 1
        if (heredoc.stripTabs) line = line.replace(/^\t+/, '')
        if (line === heredoc.delimiter) closed = true
        else lines.push(line)
      }
      if (!closed) this.unknown = true
      heredoc.redirect.body = lines.join('\n')
      if (!heredoc.quoted) this.expansions(heredoc.redirect.body)
    }
  }

  /** Lists the commands substituted into expanded text. */
  private expansions(text: string): void {
    const inner = new Parser(text, this.depth + 1)
    const word = emptyWord()
    while (!inner.done) {
      if (inner.peek() === '\\') inner.position += 2
      else if (inner.peek() === '$') inner.dollar(word)
      else if (inner.peek() === '`') inner.backticks(word)
      else inner.position++
    }
    this.adopt(inner)
  }

  private adopt(inner: Parser): void {
    this.items.push(...inner.items)
    this.loopVariables.push(...inner.loopVariables)
    this.unknown ||= inner.unknown
  }

  private condition(): void {
    while (!this.done) {
      if (meta.has(this.peek())) this.position++
      else if (this.word().raw === ']]') return
    }
    this.unknown = true
  }

  private arithmetic(): void {
    const start = this.position
    let level = 0
    while (!this.done) {
      const character = this.peek()
      this.position++
      if (character === '(') level++
      if (character === ')' && --level === 0) break
    }
    const body = this.source.slice(start, this.position)
    if (level !== 0 || body.includes('`') || /\$\((?!\()/.test(body))
      this.unknown = true
  }

  private word(): ShellWord {
    const word = emptyWord()
    const start = this.position
    let unquoted = ''
    while (!this.done) {
      const character = this.peek()
      if ((character === '<' || character === '>') && this.peek(1) === '(') {
        const from = this.position
        this.position += 2
        this.substitution(word)
        word.text += this.source.slice(from, this.position)
      } else if (
        character === '(' &&
        /^\w+\+?=$/.test(this.source.slice(start, this.position))
      ) {
        const from = this.position
        this.position++
        while (!this.done && this.peek() !== ')') {
          if (meta.has(this.peek())) this.position++
          else this.word()
        }
        this.position++
        word.text += this.source.slice(from, this.position)
      } else if (meta.has(character)) {
        break
      } else if (character === '\\') {
        const next = this.peek(1)
        this.position += 2
        if (next !== '\n') word.text += next
      } else if (character === "'") {
        const close = this.source.indexOf("'", this.position + 1)
        if (close < 0) {
          this.unknown = true
          this.position = this.source.length
        } else {
          word.text += this.source.slice(this.position + 1, close)
          this.position = close + 1
        }
      } else if (character === '"') {
        this.doubleQuoted(word)
      } else if (this.starts("$'")) {
        this.position += 1
        const match = /^'((?:\\.|[^\\'])*)'/s.exec(
          this.source.slice(this.position),
        )
        // Escapes can spell any command, so they are not interpreted.
        if (!match || match[1]?.includes('\\')) this.unknown = true
        word.text += match?.[1] ?? ''
        this.position += match?.[0].length ?? this.source.length
      } else if (character === '$') {
        this.dollar(word)
      } else if (character === '`') {
        this.backticks(word)
      } else {
        unquoted += character
        word.text += character
        this.position++
      }
    }
    word.raw = this.source.slice(start, this.position)
    word.glob =
      /[*?]|\[[^\]]*\]|\{[^}]*(,|\.\.)[^}]*\}/.test(unquoted) ||
      word.raw.startsWith('~')
    return word
  }

  private doubleQuoted(word: ShellWord): void {
    this.position++
    while (!this.done) {
      const character = this.peek()
      if (character === '"') {
        this.position++
        return
      }
      if (character === '\\' && '"\\$`\n'.includes(this.peek(1))) {
        if (this.peek(1) !== '\n') word.text += this.peek(1)
        this.position += 2
      } else if (character === '$') {
        this.dollar(word)
      } else if (character === '`') {
        this.backticks(word)
      } else {
        word.text += character
        this.position++
      }
    }
    this.unknown = true
  }

  private dollar(word: ShellWord): void {
    const start = this.position
    this.position++
    if (this.starts('((')) {
      this.arithmetic()
      word.variables.push('((')
    } else if (this.peek() === '(') {
      this.position++
      this.substitution(word)
    } else if (this.peek() === '{') {
      let level = 0
      while (!this.done) {
        const character = this.peek()
        this.position++
        if (character === '{') level++
        if (character === '}' && --level === 0) break
      }
      const body = this.source.slice(start + 2, this.position - 1)
      if (level !== 0 || body.includes('`') || body.includes('$('))
        this.unknown = true
      word.variables.push(body)
    } else {
      const match = /^([A-Za-z_]\w*|[0-9@*#?$!-])/.exec(
        this.source.slice(this.position),
      )
      if (match) {
        this.position += match[0].length
        word.variables.push(match[0])
      }
    }
    word.text += this.source.slice(start, this.position)
  }

  private substitution(word: ShellWord): void {
    word.substitution = true
    this.items.push({ kind: 'open' })
    if (this.depth >= maximumDepth) {
      this.unknown = true
      this.position = this.source.length
    } else {
      const inner = new Parser(this.source, this.depth + 1)
      inner.position = this.position
      inner.list(')')
      this.position = inner.position
      this.adopt(inner)
    }
    this.items.push({ kind: 'close' })
  }

  private backticks(word: ShellWord): void {
    const start = this.position
    this.position++
    let body = ''
    while (!this.done && this.peek() !== '`') {
      if (this.peek() === '\\' && '`\\$'.includes(this.peek(1))) this.position++
      body += this.peek()
      this.position++
    }
    if (this.done) this.unknown = true
    this.position++
    const inner = new Parser(body, this.depth + 1)
    inner.list()
    this.items.push({ kind: 'open' })
    this.adopt(inner)
    this.items.push({ kind: 'close' })
    word.substitution = true
    word.text += this.source.slice(start, this.position)
  }
}

function isolate(items: ShellItem[]) {
  for (const item of items)
    if (item.kind === 'command') item.command.isolated = true
}

function emptyWord(): ShellWord {
  return {
    text: '',
    raw: '',
    variables: [],
    substitution: false,
    glob: false,
  }
}

export function parseShell(source: string): ParsedShell {
  const parser = new Parser(source, 0)
  parser.list()
  const { items, loopVariables, unknown } = parser
  return { items, loopVariables, unknown }
}
