import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { same } from '../../api/definition-preview'
import { ApiError } from '../../api/error'
import type { DefinitionUpdate, ExecuteRequest } from '../../api/execution'
import type { SettingsApi, SettingsView } from '../../api/settings'
import type { ResolvedFlow } from '../../api/workflow'
import { matchingPaths } from '../artifacts/evidence'
import type { CapturedDocument } from '../definitions/resources'
import type { DefinitionStore } from '../definitions/workflow'
import { selectedFlow } from '../definitions/workflow'
import type { ProjectState } from '../persistence/project-state'
import { gitTarget } from '../workspace/git-target'
import { choiceAffectedSteps, planExecution } from './plan'
import { inspectSelection, selectivePlan } from './selective-plan'
import { captureTools, type ToolResources } from './tool-resources'

// One instance per project session. Retain only the request and fingerprint.
export function executionPreviews(
  root: string,
  definitions: DefinitionStore,
  settings: SettingsApi,
  usable?: (
    flow: ResolvedFlow,
    docs: CapturedDocument[],
    config: SettingsView,
    request: ExecuteRequest,
    resources: ToolResources,
  ) => ReadonlyMap<string, string>,
  checkUpdate?: (
    flow: ResolvedFlow,
    documents: CapturedDocument[],
    revision: string,
  ) => DefinitionUpdate,
  home = resolve(process.env.Q3STUDIO_HOME || join(homedir(), '.q3studio')),
  state?: ProjectState,
) {
  const resources = (flow: ResolvedFlow, config: SettingsView) =>
    captureTools(root, home, flow, config)
  const pending = new Map<
    string,
    { request: ExecuteRequest; fingerprint: string; revision?: string }
  >()
  async function prepare(request: ExecuteRequest, revision?: string) {
    const target = await gitTarget(root)
    const config = await settings.get('user')
    if (revision) {
      const selected = await selectedFlow(root)
      if (!selected || !same(selected, request.flow))
        throw new ApiError('CONFLICT', 'Selected flow changed.')
    }
    const { flow, documents } = definitions.captureFlow(request.flow)
    const update = revision
      ? checkUpdate?.(flow, documents, revision)
      : undefined
    if (revision && !update) throw new ApiError('CONFLICT', 'Update changed.')
    const captured = await resources(flow, config)
    let previous = usable?.(flow, documents, config, request, captured)
    const affected = choiceAffectedSteps(flow)
    if (previous && affected.size)
      previous = new Map(
        [...previous].filter(([stepId]) => !affected.has(stepId)),
      )
    const scope = request.scope
    if (scope?.type !== 'selected' && previous && state) {
      // Legacy execution sees actual optional bytes; a result that deliberately
      // excluded them is not a reusable legacy result when those bytes exist.
      previous = new Map(
        [...previous].filter(([stepId, runId]) => {
          const run = state.executions.run(runId)
          const record = state.executions.get(run.executionId)
          return !record.selectiveEvidence?.[stepId]?.some(
            ({ artifactId, omitted }) => {
              if (!omitted) return false
              const artifact = flow.artifacts.find(
                ({ id }) => id === artifactId,
              )
              return artifact && matchingPaths(root, artifact).length > 0
            },
          )
        }),
      )
    }
    const selective =
      scope?.type === 'selected'
        ? await inspectSelection(
            root,
            'commit' in target ? target.commit : undefined,
            flow,
            documents,
            config,
            request,
            captured,
            state,
            previous,
          ).then(({ inspect, reusable }) =>
            selectivePlan(flow, { ...request, scope }, inspect, reusable),
          )
        : undefined
    const preview =
      selective?.preview ??
      planExecution(flow, request, new Set(previous?.keys()), update)
    if ('blocker' in target) preview.blockers.push(target.blocker)
    const toolResources: ToolResources = Object.create(null)
    for (const { stepId } of preview.steps) {
      const entries = captured[stepId]
      if (!entries) continue
      toolResources[stepId] = entries
      for (const entry of entries)
        if (!entry.revision)
          preview.blockers.push({
            severity: 'warning',
            code: 'TOOL_RESOURCE',
            message: `${stepId}: ${entry.source}`,
          })
    }
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          toolResources,
          previous: preview.steps
            .filter((row) => row.action === 'reuse')
            .map((row) => [row.stepId, previous?.get(row.stepId)]),
          target,
          flow,
          definitions: documents.map((d) => [
            d.key,
            d.revision,
            d.resourceHash,
          ]),
          revision: config.revision,
          preview: { ...preview, id: undefined },
          evidence: selective?.evidence,
          outputs: selective?.outputEvidence,
        }),
      )
      .digest('hex')
    return {
      preview,
      target,
      config,
      documents,
      flow,
      previous,
      fingerprint,
      toolResources,
      selectiveEvidence: selective?.evidence,
    }
  }
  return {
    resources,
    async preview(
      request: ExecuteRequest,
      manager: boolean,
      revision?: string,
    ) {
      const { preview, fingerprint } = await prepare(request, revision)
      if (manager) {
        if (pending.size >= 32)
          pending.delete(pending.keys().next().value ?? '')
        pending.set(preview.id, {
          request: structuredClone(request),
          fingerprint,
          revision,
        })
      }
      return preview
    },
    async confirm(id: string) {
      const entry = pending.get(id)
      const conflict = new ApiError(
        'CONFLICT',
        'Execution plan changed. Preview again.',
      )
      if (!entry) throw conflict
      pending.delete(id)
      const current = await prepare(entry.request, entry.revision).catch(
        (error) => {
          if (
            error instanceof ApiError &&
            (error.code === 'NOT_FOUND' || error.code === 'VALIDATION_ERROR')
          )
            throw conflict
          throw error
        },
      )
      if (current.fingerprint !== entry.fingerprint) throw conflict
      const { target, preview } = current
      if (
        'blocker' in target ||
        preview.blockers.some((b) => b.severity === 'error') ||
        !preview.steps.length
      )
        throw new ApiError(
          'BLOCKED',
          preview.blockers.find(({ severity }) => severity === 'error')
            ?.message ?? 'Select at least one runnable or reusable step.',
        )
      return { ...current, target, preview: { ...preview, id } }
    },
  }
}
