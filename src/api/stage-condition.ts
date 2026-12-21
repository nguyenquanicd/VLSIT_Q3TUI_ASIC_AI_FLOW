type Fields = Record<string, unknown>

export function stageParameters(params: Fields, assigned: Fields) {
  const values = new Map<string, unknown>()
  for (const [name, config] of Object.entries(params)) {
    const fallback =
      config && typeof config === 'object' && 'default' in config
        ? config.default
        : undefined
    values.set(name, Object.hasOwn(assigned, name) ? assigned[name] : fallback)
  }
  return values
}

// Parse only the expression grammar from spec/stage.md. Never execute definition text.
export function stageSelected(
  when: string | undefined,
  values: Map<string, unknown>,
) {
  if (when === undefined) return true
  const tokens =
    when.match(/"(?:\\.|[^"\\])*"|==|!=|[()[\],]|[^\s"()[\],!=]+|[^\s]/g) ?? []
  let i = 0
  function take(value: string) {
    if (tokens[i] !== value) return false
    i++
    return true
  }
  function requireToken(value: string) {
    if (!take(value)) throw Error(`Expected ${value}`)
  }
  function factor(): boolean {
    if (take('not')) return !factor()
    if (take('(')) {
      const result = or()
      requireToken(')')
      return result
    }
    const name = tokens[i++] ?? ''
    const left = values.get(name)
    if (left === undefined) throw Error(`Missing parameter ${name}`)
    function equal() {
      const right: unknown = JSON.parse(tokens[i++] ?? '')
      if (
        (right !== null && typeof right === 'object') ||
        (left !== null && typeof left === 'object') ||
        (typeof left !== typeof right && left !== null && right !== null)
      )
        throw Error(`Incompatible operands for ${name}`)
      return left === right
    }
    if (take('==')) return equal()
    if (take('!=')) return !equal()
    requireToken('in')
    requireToken('[')
    if (take(']')) return false
    let match = equal()
    while (take(',')) match = equal() || match
    requireToken(']')
    return match
  }
  function and() {
    let value = factor()
    while (take('and')) value = factor() && value
    return value
  }
  function or() {
    let value = and()
    while (take('or')) value = and() || value
    return value
  }
  try {
    const result = or()
    if (i !== tokens.length) throw Error('Unexpected token')
    return result
  } catch (error) {
    throw Error(
      'Invalid condition ' +
        when +
        ': ' +
        (error instanceof Error ? error.message : 'Invalid expression'),
    )
  }
}
