import { types } from 'node:util'
import { sanitize } from '../../assistant/context'
import { fetchStepWebText } from './step-web'

const maxQueryBytes = 4096
const maxDecodingPasses = 4
const credentialPatterns = [
  /-----BEGIN PGP PRIVATE KEY BLOCK-----|PuTTY-User-Key-File-[23]:/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{35}\b|\bxox[baprs]-[\w-]{8,}/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/,
  /[?&](?:x-(?:amz|goog)-(?:credential|signature|security-token)|refresh_token|id_token)=[^&#\s]+/i,
]

function argument(proposal: unknown, field: 'query' | 'url'): string {
  if (
    typeof proposal === 'object' &&
    proposal !== null &&
    !types.isProxy(proposal)
  ) {
    const prototype = Object.getPrototypeOf(proposal)
    if (
      (prototype === Object.prototype || prototype === null) &&
      Reflect.ownKeys(proposal).length === 1
    ) {
      const value = Object.getOwnPropertyDescriptor(proposal, field)
      if (
        value?.enumerable &&
        Object.hasOwn(value, 'value') &&
        typeof value.value === 'string' &&
        value.value.trim()
      )
        return value.value
    }
  }
  throw new Error('STEP web: arguments rejected')
}

function clearText(text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/\s+/gu, ' ')
  return (
    sanitize(text) === text &&
    sanitize(normalized) === normalized &&
    credentialPatterns.every((pattern) => !pattern.test(normalized))
  )
}

function clearOutboundText(text: string): boolean {
  // Screen copies only. Never rewrite the query or URL sent by the caller.
  for (let pass = 0; ; pass++) {
    if (!clearText(text) || !clearText(text.replace(/\+/g, ' '))) return false
    if (!/%[\da-f]{2}/i.test(text)) return true
    if (pass === maxDecodingPasses) return false
    try {
      text = decodeURIComponent(text)
    } catch {
      // Some public URLs contain non-UTF-8 octets or literal percent signs.
      // Still inspect any encoded ASCII credential syntax around them.
      text = text.replace(/%([\da-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
    }
  }
}

/** Returns only the validated search query. Does not call a provider. */
export function resolveStepWebSearch(proposal: unknown): string {
  const query = argument(proposal, 'query')
  if (
    Buffer.byteLength(query) > maxQueryBytes ||
    /[\p{Cc}\p{Cs}]/u.test(query) ||
    !clearOutboundText(query)
  )
    throw new Error('STEP web: query rejected')
  return query
}

/** Isolated webfetch policy; callers still need separate runtime authorization. */
export async function fetchPublicStepWebText(
  proposal: unknown,
  signal?: AbortSignal,
  dependencies?: Parameters<typeof fetchStepWebText>[2],
) {
  return fetchStepWebText(
    argument(proposal, 'url'),
    signal,
    dependencies,
    clearOutboundText,
  )
}
