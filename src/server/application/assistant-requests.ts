import {
  type AssistantApi,
  type AssistantContext,
  assistantMessageLimit,
  assistantOutputLimit,
  isAssistantModelRef,
  isReasoningVariant,
} from '../../api/assistant'
import type { DefinitionSource, FlowKey, PageRequest } from '../../api/common'
import { ApiError } from '../../api/error'
import type { DefinitionKey } from '../../api/workflow'

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid Assistant request.')
}

function fields(value: unknown, ...keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    invalid()
  return value as Record<string, unknown>
}

function text(value: unknown) {
  if (typeof value !== 'string' || value.includes('\0')) invalid()
  return value
}

function id(value: unknown) {
  const result = text(value)
  if (!result.trim()) invalid()
  return result
}

function integer(value: unknown, min: number, max: number) {
  if (value === undefined) return undefined
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    invalid()
  return value
}

function page(value: unknown): PageRequest | undefined {
  if (value === undefined) return undefined
  const { cursor, limit } = fields(value, 'cursor', 'limit')
  const result: PageRequest = {}
  if (cursor !== undefined) result.cursor = id(cursor)
  if (limit !== undefined) result.limit = integer(limit, 1, 500)
  return result
}

function source(value: unknown): DefinitionSource {
  const { kind, siteId } = fields(value, 'kind', 'siteId')
  if (kind === 'site') return { kind, siteId: id(siteId) }
  if ((kind === 'user' || kind === 'project') && siteId === undefined)
    return { kind }
  return invalid()
}

function key(value: unknown, flow: true): FlowKey
function key(value: unknown, flow?: false): DefinitionKey
function key(value: unknown, flow = false) {
  const item = fields(value, 'kind', 'source', 'id')
  const base = { id: id(item.id), source: source(item.source) }
  const { kind } = item
  if (flow && (kind === undefined || kind === 'flow')) return base
  if (!flow && (kind === 'flow' || kind === 'stage' || kind === 'step'))
    return { ...base, kind }
  return invalid()
}

function context(value: unknown): AssistantContext {
  if (!value || typeof value !== 'object' || !('workbench' in value)) invalid()
  const { workbench } = value
  switch (workbench) {
    case 'home': {
      const { flow } = fields(value, 'workbench', 'flow')
      return flow === undefined
        ? { workbench }
        : { workbench, flow: key(flow, true) }
    }
    case 'settings': {
      const { layer, setting } = fields(value, 'workbench', 'layer', 'setting')
      if (layer !== 'user' && layer !== 'project' && layer !== 'session')
        invalid()
      return {
        workbench,
        layer,
        setting: setting === undefined ? undefined : id(setting),
      }
    }
    case 'flow_manager': {
      const { definition, nodeId, draft, site } = fields(
        value,
        'site',
        'workbench',
        'definition',
        'nodeId',
        'draft',
      )
      const result: AssistantContext = { workbench }
      if (site !== undefined) {
        if (
          definition !== undefined ||
          draft !== undefined ||
          nodeId !== undefined
        )
          invalid()
        const item = fields(site, 'scope', 'id', 'commit')
        const scope = item.scope
        if (scope !== 'user' && scope !== 'project') invalid()
        result.site = { scope, id: id(item.id), commit: id(item.commit) }
      }
      if (definition !== undefined) result.definition = key(definition)
      if (nodeId !== undefined) result.nodeId = id(nodeId)
      if (draft !== undefined) {
        const data = fields(draft, 'key', 'content')
        result.draft = { key: key(data.key), content: text(data.content) }
      }
      return result
    }
    case 'execution': {
      const { executionId, stepRunId, revision } = fields(
        value,
        'workbench',
        'executionId',
        'stepRunId',
        'revision',
      )
      return {
        workbench,
        executionId: id(executionId),
        stepRunId: optionalId(stepRunId),
        revision: optionalId(revision),
      }
    }
    case 'group_chat': {
      const { ticketId, questionId, messageId } = fields(
        value,
        'workbench',
        'ticketId',
        'questionId',
        'messageId',
      )
      return {
        workbench,
        ticketId: optionalId(ticketId),
        questionId: optionalId(questionId),
        messageId: optionalId(messageId),
      }
    }
    case 'task_manager': {
      const { toolCallId } = fields(value, 'workbench', 'toolCallId')
      return { workbench, toolCallId: optionalId(toolCallId) }
    }
    default:
      return invalid()
  }
}

function optionalId(value: unknown) {
  return value === undefined ? undefined : id(value)
}

export async function assistantRequest(
  route: string,
  input: unknown,
  api: AssistantApi,
  transport?: {
    signal?: AbortSignal
    setReasoning?: AssistantApi['setReasoning']
  },
): Promise<unknown> {
  switch (route) {
    case 'GET /assistant/getSession':
      if (input !== undefined) invalid()
      return api.getSession()
    case 'GET /assistant/getDraft':
      if (input !== undefined) invalid()
      return api.getDraft()
    case 'GET /assistant/getReasoning':
      return api.getReasoning(id(input), { signal: transport?.signal })
    case 'GET /assistant/cachedModels': {
      const connectionId = id(input)
      if (
        connectionId.includes('/') ||
        !isAssistantModelRef(`${connectionId}/model`)
      )
        invalid()
      return api.cachedModels(connectionId, { signal: transport?.signal })
    }
    case 'GET /assistant/getConfirmationDiff':
      return api.getConfirmationDiff(id(input))
    case 'GET /assistant/listSessions':
      return api.listSessions(page(input))
    case 'GET /assistant/listMessages': {
      const request = fields(input, 'sessionId', 'page')
      return api.listMessages(id(request.sessionId), page(request.page))
    }
    case 'POST /assistant/newSession':
      if (input !== null) invalid()
      return api.newSession()
    case 'POST /assistant/switchSession':
      return api.switchSession(id(input))
    case 'POST /assistant/setModel': {
      if (input === null) return api.setModel(null)
      if (!isAssistantModelRef(input)) invalid()
      return api.setModel(input)
    }
    case 'POST /assistant/setReasoning': {
      const { sessionId, model, variant } = fields(
        input,
        'sessionId',
        'model',
        'variant',
      )
      if (
        !isAssistantModelRef(model) ||
        (variant !== null && !isReasoningVariant(variant))
      )
        invalid()
      return (transport?.setReasoning ?? api.setReasoning)({
        sessionId: id(sessionId),
        model,
        variant,
      })
    }
    case 'POST /assistant/saveDraft': {
      if (typeof input === 'string') return api.saveDraft(text(input))
      const request = fields(input, 'text', 'sessionId')
      return api.saveDraft(text(request.text), id(request.sessionId))
    }
    case 'POST /assistant/send': {
      const request = fields(
        input,
        'sessionId',
        'message',
        'context',
        'delivery',
      )
      const { delivery } = request
      if (
        delivery !== undefined &&
        delivery !== 'queue' &&
        delivery !== 'steer'
      )
        invalid()
      return api.send({
        sessionId: id(request.sessionId),
        message: id(request.message),
        context: context(request.context),
        delivery,
      })
    }
    case 'POST /assistant/stop':
      return api.stop(id(input))
    case 'POST /assistant/confirm': {
      const { confirmationId, decision, message } = fields(
        input,
        'confirmationId',
        'decision',
        'message',
      )
      if (decision !== 'once' && decision !== 'always' && decision !== 'reject')
        invalid()
      if (message === undefined)
        return api.confirm(id(confirmationId), decision)
      if (decision !== 'reject' || id(message).length > assistantMessageLimit)
        invalid()
      return api.confirm(id(confirmationId), decision, id(message))
    }
    case 'GET /assistant/getOperationOutput': {
      const { operationId, offset, limit } = fields(
        input,
        'operationId',
        'offset',
        'limit',
      )
      return api.getOperationOutput(id(operationId), {
        offset: integer(offset, 0, Number.MAX_SAFE_INTEGER),
        limit: integer(limit, 2, assistantOutputLimit),
      })
    }
    case 'GET /assistant/getOperationDiff':
      return api.getOperationDiff(id(input))
    case 'GET /assistant/listPermissionRules':
      if (input !== undefined) invalid()
      return api.listPermissionRules()
    case 'POST /assistant/removePermissionRule':
      return api.removePermissionRule(id(input))
    default:
      throw new ApiError('NOT_FOUND', 'Unknown Assistant operation.')
  }
}
