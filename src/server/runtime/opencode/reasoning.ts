import type { OpenCode } from '@opencode/sdk'
import { isReasoningVariant } from '../../../api/assistant'
import type { ConnectionConfig } from '../../../api/settings'

export type Catalog = Awaited<
  ReturnType<OpenCode.Interface['model']['list']>
>['data']
export type ReasoningCatalog = [model: string, variants: string[]][]

export function allowsReasoning(config: ConnectionConfig) {
  // Native SDK settings cannot establish capabilities at a custom destination.
  return (
    config.provider !== 'openai-compatible' &&
    (!('base_url' in config) || config.base_url === undefined)
  )
}

export function chatModels(models: Catalog, providerID: string) {
  return models.filter(
    (m) =>
      m.enabled &&
      m.providerID === providerID &&
      (!m.type || m.type === 'chat'),
  )
}

function isThinking(value: unknown) {
  return (
    value !== null &&
    typeof value === 'object' &&
    'type' in value &&
    (value.type === 'enabled' ||
      value.type === 'disabled' ||
      value.type === 'adaptive')
  )
}

export function reasoningIds(model: Catalog[number]): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const { id, settings } of model.variants ?? []) {
    if (!isReasoningVariant(id) || seen.has(id)) continue
    // Like the SDK, use the first variant with a given ID.
    seen.add(id)
    if (!settings) continue
    // Variants are generic overlays in the SDK (e.g. service tiers). Advertise
    // only settings known to drive reasoning for the matching native adapter.
    const reasoning =
      model.providerID === 'openai'
        ? isReasoningVariant(settings.reasoningEffort)
        : model.providerID === 'anthropic' ||
            model.providerID === 'claude-agent'
          ? isReasoningVariant(settings.effort) ||
            (model.providerID === 'anthropic' && isThinking(settings.thinking))
          : false
    if (reasoning) ids.push(id)
  }
  return ids
}

export function modelSnapshot(catalog: Catalog, providerID: string) {
  const entries = new Map<string, string[]>()
  for (const model of chatModels(catalog, providerID))
    if (!entries.has(model.id)) entries.set(model.id, reasoningIds(model))
  return { models: [...entries.keys()], reasoning: [...entries] }
}
