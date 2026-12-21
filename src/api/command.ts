import { ApiError } from './error'

export const placeholder = /\{([^{}\s]+)\}/g

/** Split before interpolation. Quoting groups text but never invokes a shell. */
export function splitCommand(cmd: string): string[] {
  const words: string[] = []
  let quote = '',
    word = '',
    started = false
  function invalid(message: string): never {
    throw new ApiError('VALIDATION_ERROR', message)
  }
  function finish() {
    if (!words.length && (!word || /[{}]/.test(word)))
      invalid('Use a literal executable name or path.')
    if (/[{}]/.test(word.replace(placeholder, '')))
      invalid('Invalid argument placeholder.')
    words.push(word)
    word = ''
    started = false
  }
  if (cmd.includes('\0')) invalid('Invalid command character.')
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] ?? ''
    if (!quote && /\s/.test(c)) {
      if (started) finish()
      continue
    }
    if (c === '\\' && quote !== "'") {
      const next = cmd[++i]
      if (next === undefined) invalid('Incomplete escape sequence.')
      if (next === '\n') continue
      if (quote === '"' && !['"', '\\', '$', '`'].includes(next)) word += '\\'
      word += next
    } else if (c === quote) quote = ''
    else if (!quote && (c === '"' || c === "'")) quote = c
    else word += c
    started = true
  }
  if (quote) invalid('Unclosed quote in command.')
  if (started || !words.length) finish()
  return words
}
