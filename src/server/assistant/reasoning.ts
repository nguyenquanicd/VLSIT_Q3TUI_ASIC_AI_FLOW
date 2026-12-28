import {
  type AssistantApi,
  type AssistantReasoning,
  isAssistantModelRef,
  isReasoningVariant,
} from '../../api/assistant'
import type { RequestOptions } from '../../api/common'
import { ApiError } from '../../api/error'
import type { AssistantStore } from '../persistence/assistant-store'

export type ReasoningCatalog = (
  model: string,
  options?: RequestOptions,
) => Promise<string[]>

export type ReasoningSnapshot = {
  model: string
  variant?: string
  revision?: string
}

const resetNotice =
  'The selected reasoning level is no longer available. Using Default.'

export function assistantReasoning(
  store: AssistantStore,
  inherited: () => string | null | undefined,
  catalog: ReasoningCatalog,
  closed: () => boolean,
) {
  let selection = 0
  let inheritedModel: string | null | undefined

  function observeInherited() {
    const model = inherited()
    // Invalid settings do not establish a new default.
    if (model === undefined) return null
    if (model !== inheritedModel) {
      inheritedModel = model
      store.updateInheritedReasoning(model)
      if (store.session().modelOverride === null) selection++
    }
    return model
  }
  observeInherited()

  function target(sessionId: string, observe = false) {
    if (closed())
      throw new ApiError('CONFLICT', 'Assistant selection has changed.')
    const session = store.session()
    if (session.id !== sessionId)
      throw new ApiError('CONFLICT', 'Assistant selection has changed.')
    return (
      session.modelOverride ??
      (observe ? observeInherited() : (inherited() ?? null))
    )
  }

  function recheck(
    revision: number,
    sessionId: string,
    model: string,
    options?: RequestOptions,
    observe = false,
  ) {
    options?.signal?.throwIfAborted()
    if (target(sessionId, observe) !== model || revision !== selection)
      throw new ApiError('CONFLICT', 'Assistant selection has changed.')
  }

  return {
    async get(
      sessionId: string,
      options?: RequestOptions,
    ): Promise<AssistantReasoning> {
      options?.signal?.throwIfAborted()
      const model = target(sessionId)
      if (model === null)
        return { sessionId, model, variants: [], variant: null }
      const revision = selection
      let choices: string[]
      try {
        choices = await catalog(model, options)
      } catch (error) {
        if (
          (error instanceof ApiError && error.code === 'CONFLICT') ||
          (error instanceof Error && error.name === 'AbortError')
        )
          throw error
        choices = []
      } finally {
        recheck(revision, sessionId, model, options)
      }
      const current = store.previewReasoning(sessionId, model)
      const { variant } = current
      return {
        sessionId,
        model,
        variants: [...new Set(choices.filter(isReasoningVariant))],
        variant: isReasoningVariant(variant) ? variant : null,
        ...(current.notice && { notice: current.notice }),
      }
    },
    async set(
      {
        sessionId,
        model,
        variant,
      }: Parameters<AssistantApi['setReasoning']>[0],
      options?: RequestOptions,
      authorize?: () => void,
    ) {
      options?.signal?.throwIfAborted()
      if (
        !isAssistantModelRef(model) ||
        (variant !== null && !isReasoningVariant(variant))
      )
        throw new ApiError(
          'VALIDATION_ERROR',
          'Invalid Assistant reasoning selection.',
        )
      if (target(sessionId, true) !== model)
        throw new ApiError('CONFLICT', 'Assistant model has changed.')
      // Default does not need a working connection or a current catalog.
      if (variant !== null) {
        const revision = selection
        const previousWrite = store.reasoning(sessionId)?.revision
        let choices: string[]
        try {
          choices = await catalog(model, options)
        } finally {
          recheck(revision, sessionId, model, options, true)
        }
        if (previousWrite !== store.reasoning(sessionId)?.revision)
          throw new ApiError(
            'CONFLICT',
            'Assistant reasoning selection has changed.',
          )
        if (!choices.includes(variant))
          throw new ApiError(
            'VALIDATION_ERROR',
            'Assistant reasoning level is unavailable.',
          )
      }
      authorize?.()
      store.saveReasoning(sessionId, model, variant)
    },
    changedSession() {
      selection++
    },
    create() {
      const model = observeInherited()
      const session = store.create(model)
      selection++
      return session
    },
    setModel(value: string | null) {
      const prior = store.session().modelOverride
      const defaultModel =
        prior === null || value === null ? observeInherited() : null
      const session = store.model(value, defaultModel)
      if ((prior ?? defaultModel) !== (value ?? defaultModel)) selection++
      return session
    },
    settingsChanged: observeInherited,
    snapshot(sessionId: string): ReasoningSnapshot {
      const model = store.session(sessionId).modelOverride ?? observeInherited()
      const saved = store.reasoning(sessionId)
      const variant = saved?.model === model ? saved?.variant : null
      return {
        model: model ?? '',
        ...(isReasoningVariant(variant) && {
          variant,
          revision: saved?.revision,
        }),
      }
    },
    reset(sessionId: string, { model, variant, revision }: ReasoningSnapshot) {
      if (closed() || variant === undefined || revision === undefined)
        return false
      const session = store.session(sessionId)
      if ((session.modelOverride ?? inherited()) !== model) return false
      return store.resetReasoning(
        sessionId,
        model,
        variant,
        revision,
        resetNotice,
      )
    },
  }
}
