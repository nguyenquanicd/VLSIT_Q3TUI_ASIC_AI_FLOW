import type { Database } from 'bun:sqlite'
import { isAssistantModelRef, isReasoningVariant } from '../../api/assistant'

type Entries = [string, string[]][]
const fingerprint = /^[0-9a-f]{64}$/u

function identifiers(value: unknown): Entries {
  if (!Array.isArray(value)) return []
  const result = new Map<string, string[]>()
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [model, variants] = entry
    if (
      typeof model !== 'string' ||
      !isAssistantModelRef(`catalog/${model}`) ||
      !Array.isArray(variants) ||
      result.has(model)
    )
      continue
    result.set(model, [...new Set(variants.filter(isReasoningVariant))])
  }
  return [...result]
}

/** A project-local catalog of identifiers only, keyed by connection fingerprint. */
export class AssistantCatalog {
  constructor(private readonly db: Database) {}

  read = (key: string): Entries | undefined => {
    if (!fingerprint.test(key)) return undefined
    const row = this.db
      .query<{ entries: string }, [string]>(
        'SELECT entries FROM assistant_catalog WHERE fingerprint=?',
      )
      .get(key)
    return row ? identifiers(JSON.parse(row.entries)) : undefined
  }

  write = (key: string, entries: Entries): void => {
    if (!fingerprint.test(key)) return
    this.db.run(
      `INSERT INTO assistant_catalog(fingerprint,entries) VALUES (?,?)
       ON CONFLICT(fingerprint) DO UPDATE SET entries=excluded.entries`,
      [key, JSON.stringify(identifiers(entries))],
    )
  }
}
