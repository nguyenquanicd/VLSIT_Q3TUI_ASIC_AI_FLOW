import { readFileSync, writeFileSync } from 'node:fs'
import { Lexer, type Token } from 'marked'

const number = '(?:0|[1-9][0-9]*)'
const version = `${number}\\.${number}\\.${number}`
const stableTag = new RegExp(`^v(${version})(?![\\s\\S])`)
const releaseHeading = new RegExp(
  `^## \\[(${version})\\] - ([0-9]{4}-[0-9]{2}-[0-9]{2})$`,
)
const sectionLabel =
  /^(?:unreleased\b|\[\s*v?[0-9]+\.[0-9]+\.[0-9]+(?:\]|[\s-]))/i

function validDate(date: string) {
  const parsed = new Date(`${date}T00:00:00.000Z`)
  return (
    !date.startsWith('0000-') &&
    Number.isFinite(parsed.valueOf()) &&
    parsed.toISOString().slice(0, 10) === date
  )
}

function hasNotes(tokens: Token[]): boolean {
  return tokens.some((token) => {
    switch (token.type) {
      case 'space':
      case 'heading':
      case 'hr':
      case 'def':
        return false
      case 'blockquote':
        return hasNotes(token.tokens ?? [])
      case 'list':
        return token.items.some((item: { tokens: Token[] }) =>
          hasNotes(item.tokens),
        )
      case 'code':
        return token.text.trim().length > 0
      default:
        return token.raw.replace(/<!--[\s\S]*?(?:-->|$)/g, '').trim().length > 0
    }
  })
}

export function releaseNotes(tag: string, changelog: string) {
  const target = stableTag.exec(tag)?.[1]
  if (!target) throw new Error('Expected a stable vMAJOR.MINOR.PATCH tag')
  const source = changelog.replace(/\r\n?/g, '\n')
  // Use Markdown's top-level blocks so a heading in a code example, HTML
  // comment, list or quote is not a changelog section. Slice the source, not
  // rendered HTML, to preserve the release author's Markdown.
  const mentioned = new RegExp(
    `^\\[?\\s*v?${target.replaceAll('.', '\\.')}($|[^0-9a-zA-Z_.+-])`,
  )
  let start: number | undefined
  let end: number | undefined
  let offset = 0
  for (const token of Lexer.lex(source)) {
    if (!source.startsWith(token.raw, offset))
      throw new Error('Cannot identify changelog section boundaries')
    const next = offset + token.raw.length
    if (token.type === 'heading') {
      if (token.depth <= 2 && start !== undefined) end ??= offset
      if (mentioned.test(token.text)) {
        const line = token.raw.split('\n', 1)[0] ?? ''
        const match = releaseHeading.exec(line)
        if (!match || match[1] !== target || !match[2] || !validDate(match[2]))
          throw new Error(`Invalid changelog heading or date for ${tag}`)
        if (start !== undefined)
          throw new Error(`Duplicate changelog section for ${tag}`)
        start = next
      }
    } else if (token.type === 'paragraph' || token.type === 'text') {
      // An omitted space after ## prevents Markdown from recognizing a
      // heading. Refuse a malformed target and don't leak a later section.
      let position = offset
      for (const line of token.raw.split('\n')) {
        const malformed = /^ {0,3}(#{1,6})(?=[^\s#])(.*)$/.exec(line)
        if (malformed?.[1] && malformed[2]) {
          if (mentioned.test(malformed[2]))
            throw new Error(`Invalid changelog heading or date for ${tag}`)
          if (
            malformed[1].length <= 2 &&
            start !== undefined &&
            sectionLabel.test(malformed[2])
          )
            end ??= position
        }
        position += line.length + 1
      }
    }
    offset = next
  }
  if (offset !== source.length)
    throw new Error('Cannot identify changelog section boundaries')
  if (start === undefined) throw new Error(`No changelog section for ${tag}`)
  const body = source
    .slice(start, end)
    .replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, '')
  if (!hasNotes(Lexer.lex(body))) throw new Error(`No release notes for ${tag}`)
  return `${body}\n`
}

if (import.meta.main) {
  try {
    const [tag, changelog, output, ...extra] = Bun.argv.slice(2)
    if (!tag || !changelog || !output || extra.length)
      throw new Error(
        'Usage: release-notes.ts vMAJOR.MINOR.PATCH CHANGELOG.md OUTPUT.md',
      )
    const source = new TextDecoder('utf-8', { fatal: true }).decode(
      readFileSync(changelog),
    )
    const notes = releaseNotes(tag, source)
    // The caller must stop on failure. Never replace a stale file (or follow
    // an existing symlink), and never create output for invalid input.
    writeFileSync(output, notes, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Release notes failed',
    )
    process.exitCode = 1
  }
}
