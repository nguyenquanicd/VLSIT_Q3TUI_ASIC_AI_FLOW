import { isResourcePath } from './definition-resource-path'

export const companionByteLimit = 1024 * 1024
export const companionMaxDepth = 16
export const companionInternalPrefix = '.q3studio-companion-'
const utf8 = new TextEncoder()

/** Filesystem callers must also check the definition root and every entry. */
export function isCompanionPath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > 4096 ||
    !isResourcePath('assets', value) ||
    /[\p{Cc}\u2028\u2029]/u.test(value) ||
    !value.isWellFormed() ||
    utf8.encode(value).length > 4096
  )
    return false
  const parts = value.split('/')
  return (
    parts.length <= companionMaxDepth &&
    parts.every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        !/^(?:flow|stage|step)\.md$/i.test(part) &&
        !part.toLowerCase().startsWith(companionInternalPrefix) &&
        utf8.encode(part).length <= 255,
    )
  )
}

export function isCompanionContent(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= companionByteLimit &&
    !value.includes('\0') &&
    value.isWellFormed() &&
    utf8.encode(value).length <= companionByteLimit
  )
}
