import { join } from 'node:path'
import {
  inertUrl,
  maxSearchResponseBytes,
  type searchTransportReply,
  textField,
} from './step-search'
import {
  type SearchFailureReason,
  type SearchOutbound,
  type SearchProvider,
  searchFailureReasons,
} from './step-search-wire'

export type SearchReply = Awaited<ReturnType<typeof searchTransportReply>>
export type SearchResult = {
  provider: SearchProvider
  results: { title: string; excerpt: string; url?: string }[]
}
export type SearchResponseMessage = SearchReply & {
  type: 'reply'
  attempt: number
}
export type SearchWorkerMessage =
  | { type: 'send'; attempt: number; outbound: SearchOutbound }
  | { type: 'done'; result: SearchResult }
  | { type: 'failed'; reason: SearchFailureReason }

export function searchWorkerEnvironment(directory: string) {
  return {
    HOME: directory,
    XDG_CONFIG_HOME: join(directory, 'config'),
    XDG_DATA_HOME: join(directory, 'data'),
    XDG_STATE_HOME: join(directory, 'state'),
    XDG_CACHE_HOME: join(directory, 'cache'),
    TMPDIR: directory,
    PATH: directory,
    GIT_CONFIG_NOSYSTEM: '1',
  }
}

export function ipcRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {}
}

export function hasFields(value: Record<string, unknown>, ...keys: string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

export function searchFailureReason(
  value: unknown,
): value is SearchFailureReason {
  return searchFailureReasons.some((reason) => reason === value)
}

export function parseSearchReply(
  input: unknown,
  attempt: number,
): SearchReply | undefined {
  const message = ipcRecord(input)
  if (message.type !== 'reply' || message.attempt !== attempt) return
  if (message.status === 429 && hasFields(message, 'type', 'attempt', 'status'))
    return { status: 429 }
  if (
    message.status === 200 &&
    hasFields(message, 'type', 'attempt', 'status', 'content') &&
    typeof message.content === 'string' &&
    Buffer.byteLength(message.content) <= maxSearchResponseBytes
  )
    return { status: 200, content: message.content }
}

export function parseSearchResult(
  input: unknown,
  winner: SearchProvider,
): SearchResult | undefined {
  const result = ipcRecord(input)
  if (
    !hasFields(result, 'provider', 'results') ||
    result.provider !== winner ||
    !Array.isArray(result.results) ||
    result.results.length > 8
  )
    return
  const results: SearchResult['results'] = []
  for (const item of result.results) {
    const row = ipcRecord(item)
    if (
      !(
        hasFields(row, 'title', 'excerpt') ||
        hasFields(row, 'title', 'excerpt', 'url')
      ) ||
      typeof row.title !== 'string' ||
      row.title !== textField(row.title, 256) ||
      typeof row.excerpt !== 'string' ||
      row.excerpt !== textField(row.excerpt, 2048)
    )
      return
    const { title, excerpt, url } = row
    if (Object.hasOwn(row, 'url')) {
      if (typeof url !== 'string' || !url || url !== inertUrl(url)) return
      results.push({ title, excerpt, url })
    } else {
      results.push({ title, excerpt })
    }
  }
  return { provider: winner, results }
}
