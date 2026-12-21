import type { CheckResult as AddonVerdict, ToolResult } from '@q3studio/sdk'
import { ApiError } from '../../../api/error'
import type { StepRun } from '../../../api/execution'
import type { ResolvedStep } from '../../../api/workflow'
import type { ExtensionEvidence } from '../../artifacts/checks'
import { fingerprint } from '../../artifacts/evidence'
import {
  applicableTools,
  artifact,
  finishResult,
} from '../../artifacts/results'
import type { ExecutionRecord } from '../../persistence/execution-store'
import type { ProjectState } from '../../persistence/project-state'
import { artifactOperation } from './artifacts'
import { invokeAddon } from './host'
import { trustedAddon } from './source'

export async function finishExtensionResult(
  root: string,
  state: ProjectState,
  run: StepRun,
  record: ExecutionRecord,
  step: ResolvedStep,
  inputs: Record<string, string>,
  signal: AbortSignal,
  revision?: string,
) {
  signal.throwIfAborted()
  if (!step.checks.some((check) => check.kind === 'extension'))
    return finishResult(root, state, run, record, step, inputs)
  const addon = await trustedAddon(state.tools, step, revision)
  const calls = applicableTools(state, run, record.flow, step, inputs)
  const extensions = new Map<number, ExtensionEvidence>()
  for (const [index, check] of step.checks.entries()) {
    if (check.kind !== 'extension') continue
    signal.throwIfAborted()
    const evidence: ExtensionEvidence['evidence'] = [
      { kind: 'extension', id: check.check, revision: addon.revision },
    ]
    async function operation(method: string, args: unknown[]) {
      signal.throwIfAborted()
      const [id] = args
      if (typeof id !== 'string' || !id.trim())
        throw new ApiError('VALIDATION_ERROR', 'Expected a check input name.')
      if (method === 'tool') {
        if (args.length !== 1)
          throw new ApiError(
            'VALIDATION_ERROR',
            'Expected one tool invocation name.',
          )
        const call = calls.get(id)
        if (!call || call.exitCode === null) return null
        if (
          !evidence.some(
            (ref) => ref.kind === 'tool_call' && ref.id === call.id,
          )
        )
          evidence.push({ kind: 'tool_call', id: call.id })
        return {
          type: 'tool',
          invocationId: call.taskInvocationId,
          callId: call.id,
          exitCode: call.exitCode,
          errors: call.errors,
          warnings: call.warnings,
          diagnostics: call.diagnostics ?? null,
        } satisfies ToolResult
      }
      const value = await artifactOperation(
        step,
        record.flow,
        run,
        method,
        args,
        false,
      )
      if (!evidence.some((ref) => ref.kind === 'artifact' && ref.id === id))
        evidence.push({
          kind: 'artifact',
          id,
          revision: fingerprint(run.worktree, artifact(record.flow, id)),
        })
      return value
    }
    try {
      // The host validates the SDK verdict. Only the server supplies evidence.
      const verdict = (await invokeAddon(
        addon,
        { kind: 'check', name: check.check, inputs: step.parameters },
        signal,
        operation,
      )) as AddonVerdict
      extensions.set(index, { verdict, evidence })
    } catch (error) {
      signal.throwIfAborted()
      const reason =
        error instanceof ApiError ? error.message : 'Extension check failed.'
      extensions.set(index, { verdict: { passed: false, reason }, evidence })
    }
  }
  signal.throwIfAborted()
  return finishResult(
    root,
    state,
    run,
    record,
    step,
    inputs,
    undefined,
    false,
    [],
    extensions,
  )
}
