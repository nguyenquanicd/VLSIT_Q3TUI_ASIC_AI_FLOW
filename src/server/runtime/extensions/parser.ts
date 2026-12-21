import { ApiError } from '../../../api/error'
import { isToolDiagnostic, type ToolCallDetails } from '../../../api/tools'
import type { ResolvedStep } from '../../../api/workflow'
import type { ProjectState } from '../../persistence/project-state'
import { checkedLog } from '../tools/log'
import { invokeAddon } from './host'
import { trustedAddon } from './source'

export async function parseToolLog(
  root: string,
  state: ProjectState,
  step: ResolvedStep,
  call: ToolCallDetails,
  name: string,
  signal: AbortSignal,
  revision?: string,
): Promise<void> {
  signal.throwIfAborted()
  call.errors = call.warnings = call.diagnostics = null
  delete call.parseError
  try {
    if (call.stepId !== step.id || !name.trim())
      throw new ApiError('VALIDATION_ERROR', 'Invalid parser assignment.')
    const addon = await trustedAddon(state.tools, step, revision)
    signal.throwIfAborted()
    const logPath = checkedLog(root, call.executionId, call.id).path
    const result = await invokeAddon(
      addon,
      { kind: 'parser', name, callId: call.id, logPath },
      signal,
    )
    signal.throwIfAborted()
    if (!Array.isArray(result) || !result.every(isToolDiagnostic))
      throw new ApiError('VALIDATION_ERROR', 'Invalid parser diagnostics.')
    call.diagnostics = result
    call.errors = result.filter((d) => d.severity === 'error').length
    call.warnings = result.filter((d) => d.severity === 'warning').length
  } catch (error) {
    signal.throwIfAborted()
    call.parseError =
      error instanceof ApiError ? error.message : 'Log parser failed.'
  }
}
