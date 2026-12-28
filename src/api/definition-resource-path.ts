const protectedRoot = /^(?:state|config\.yaml|sites\.yaml|sites)$/i
const privateName =
  /^(?:\.git(?:-credentials|config)?|\.q3studio|\.ssh|\.aws|\.env(?:\..*)?|\.netrc|\.npmrc|\.?credentials(?:\..*)?|auth\.json|\.?keys|id_(?:rsa|dsa|ed25519|ecdsa)(?:_sk)?(?:\..*)?|.*\.(?:pem|p12|pfx|key)|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i

// Filesystem readers must separately reject directories, links and read errors.
export function isResourcePath(
  kind: 'assets' | 'skills',
  value: unknown,
): value is string {
  if (
    typeof value !== 'string' ||
    !value ||
    value.startsWith('/') ||
    /[\\:\0\r\n*?[{]|[!+@]\(/.test(value)
  )
    return false

  const raw = value.split('/')
  // Retain safe asset aliases such as ./reference.md, but require a file
  // spelling, not a directory spelling that happens to normalize to a file.
  const parts = raw.filter((part) => part && part !== '.')
  const first = parts[0]
  if (
    !first ||
    raw.at(-1) !== parts.at(-1) ||
    protectedRoot.test(first) ||
    parts.some(
      (part) =>
        part.startsWith('!') || /[. ]$/.test(part) || privateName.test(part),
    )
  )
    return false

  return (
    kind === 'assets' ||
    (raw.length === 3 &&
      raw[0] === 'skills' &&
      parts.length === 3 &&
      raw[2] === 'SKILL.md')
  )
}
