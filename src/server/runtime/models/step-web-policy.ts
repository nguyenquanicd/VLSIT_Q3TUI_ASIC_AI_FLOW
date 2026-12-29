import { types } from 'node:util'
import { sanitize } from '../../assistant/context'
import { fetchStepWebText, validateStepWebUrl } from './step-web'

const maxQueryBytes = 4096
const maxDecodingPasses = 4
const credentialPatterns = [
  /-----BEGIN PGP PRIVATE KEY BLOCK-----|PuTTY-User-Key-File-[23]:/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[\w-]{35}\b|\bxox[baprs]-[\w-]{8,}/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/,
  /[?&](?:x-(?:amz|goog)-(?:credential|signature|security-token)|refresh_token|id_token)=[^&#\s]+/i,
]

function fields(proposal: unknown, count: number): object {
  if (
    typeof proposal === 'object' &&
    proposal !== null &&
    !types.isProxy(proposal)
  ) {
    const prototype = Object.getPrototypeOf(proposal)
    if (
      (prototype === Object.prototype || prototype === null) &&
      Reflect.ownKeys(proposal).length === count
    )
      return proposal
  }
  throw new Error('STEP web: arguments rejected')
}

function argument(proposal: object, field: 'query' | 'url' | 'kind'): string {
  const value = Object.getOwnPropertyDescriptor(proposal, field)
  if (
    value?.enumerable &&
    Object.hasOwn(value, 'value') &&
    typeof value.value === 'string' &&
    value.value.trim()
  )
    return value.value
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
  const query = argument(fields(proposal, 1), 'query')
  if (
    Buffer.byteLength(query) > maxQueryBytes ||
    /[\p{Cc}\p{Cs}]/u.test(query) ||
    !clearOutboundText(query)
  )
    throw new Error('STEP web: query rejected')
  return query
}

/** Snapshot the exact permitted scalar before hashing or crossing an await. */
export function resolveStepWebProposal(
  proposal: unknown,
): { kind: 'search'; query: string } | { kind: 'fetch'; url: string } {
  const record = fields(proposal, 2)
  const kind = argument(record, 'kind')
  if (kind === 'search')
    return {
      kind,
      query: resolveStepWebSearch({ query: argument(record, 'query') }),
    }
  if (kind === 'fetch') {
    const url = argument(record, 'url')
    validateStepWebUrl(url, clearOutboundText)
    return { kind, url }
  }
  throw new Error('STEP web: arguments rejected')
}

/** Isolated webfetch policy; callers still need separate runtime authorization. */
export async function fetchPublicStepWebText(
  proposal: unknown,
  signal?: AbortSignal,
  dependencies?: Parameters<typeof fetchStepWebText>[2],
) {
  return fetchStepWebText(
    argument(fields(proposal, 1), 'url'),
    signal,
    dependencies,
    clearOutboundText,
  )
}
