import { createHash } from 'node:crypto'
import { matchesArtifact } from '../../api/artifact-claims'
import { ApiError } from '../../api/error'
import type {
  ExecuteRequest,
  ExecutionPreview,
  SelectiveArtifactPlan,
  SelectiveStepPlan,
} from '../../api/execution'
import type { SettingsView } from '../../api/settings'
import type {
  ArtifactId,
  DefinitionDocument,
  ResolvedFlow,
  ResolvedStep,
  StepInstanceId,
} from '../../api/workflow'
import { fingerprint, matchingPaths } from '../artifacts/evidence'
import {
  isOmittedInput,
  projectedArtifact,
  projectSelectiveInputs,
} from '../artifacts/selective-inputs'
import type { ExecutionRecord } from '../persistence/execution-store'
import type { ProjectState } from '../persistence/project-state'
import type { StoredResult } from '../persistence/result-store'
import { signature } from './definition-update'
import { choiceAffectedSteps, delegation } from './plan'
import { resourcesFresh, type ToolResources } from './tool-resources'

type Selection = Extract<
  NonNullable<ExecuteRequest['scope']>,
  { type: 'selected' }
>
type Version = {
  revision: string
  producer?: StepInstanceId
  runId?: string
  resultRevision?: string
  stale?: boolean
}
type Input = {
  artifactId: ArtifactId
  version?: Version
  pending?: StepInstanceId
  omitted?: true
}
export type SelectiveEvidence = Record<string, Input[]>
type Inspect = (
  artifactId: ArtifactId,
  producers: readonly StepInstanceId[],
  supplied: boolean,
) => Version | undefined

export function validateSelection(
  stepIds: string[],
  steps: ReadonlySet<string>,
) {
  if (new Set(stepIds).size !== stepIds.length)
    throw new ApiError(
      'VALIDATION_ERROR',
      'The selection contains duplicate steps.',
    )
  for (const id of stepIds)
    if (!steps.has(id))
      throw new ApiError('VALIDATION_ERROR', `Unknown active step: ${id}.`)
}

function inputSources(flow: ResolvedFlow) {
  const artifacts = new Map(
    flow.artifacts.map((artifact) => [artifact.id, artifact]),
  )
  const validator = new Map<ArtifactId, StepInstanceId>()
  for (const stage of flow.stages)
    for (const step of stage.steps)
      for (const id of step.outputs)
        if (
          artifacts.get(id)?.source.kind === 'supplied' &&
          !step.modifies.includes(id)
        )
          validator.set(id, step.id)
  return {
    validator,
    producers(step: StepInstanceId, id: ArtifactId) {
      const artifact = artifacts.get(id)
      if (!artifact) return { chain: [], supplied: false }
      const origin =
        artifact.source.kind === 'output'
          ? artifact.source.stepId
          : validator.get(id)
      const index = artifact.modifiers.indexOf(step)
      const prefix =
        index < 0 ? artifact.modifiers : artifact.modifiers.slice(0, index)
      const chain =
        origin === step ? [] : [...(origin ? [origin] : []), ...prefix]
      return {
        chain,
        supplied:
          artifact.source.kind === 'supplied' && (!origin || origin === step),
      }
    },
  }
}

function missingBranchControllers(
  flow: ResolvedFlow,
  steps: ResolvedStep[],
  available: ReadonlySet<StepInstanceId>,
) {
  const controllers = steps.filter(({ next }) => next !== undefined)
  const unavailable = new Set(
    controllers.map(({ id }) => id).filter((id) => !available.has(id)),
  )
  const missing = new Map<StepInstanceId, StepInstanceId>()
  if (!unavailable.size) return missing

  const edges = [
    ...flow.dependencies.filter(({ reason }) => reason === 'stage_order'),
    ...controllers.flatMap(({ id: from, next }) =>
      (next ?? []).flatMap(({ target: to, returning }) =>
        returning || to === '$end' || to === '$fail' ? [] : [{ from, to }],
      ),
    ),
  ]
  const incoming = new Set(edges.map(({ to }) => to))
  const outgoing = Map.groupBy(edges, ({ from }) => from)
  const reachable = new Set(
    steps.map(({ id }) => id).filter((id) => !incoming.has(id)),
  )
  for (const from of reachable)
    for (const { to } of outgoing.get(from) ?? []) {
      // Ordinary unchecked steps contract within the lane. An unavailable
      // decision cannot authorize either an explicit or a bypassed path.
      if (unavailable.has(from)) missing.set(to, from)
      else reachable.add(to)
    }
  for (const [id, controller] of missing) {
    if (reachable.has(id)) {
      missing.delete(id)
      continue
    }
    for (const { to } of outgoing.get(id) ?? [])
      if (!missing.has(to) && !reachable.has(to)) missing.set(to, controller)
  }
  return missing
}

export function selectivePlan(
  flow: ResolvedFlow,
  request: ExecuteRequest & { scope: Selection },
  inspect: Inspect,
  reusable: (step: StepInstanceId) => boolean,
) {
  const { scope, mode = 'default', force = false } = request
  const steps = flow.stages.flatMap((stage) => stage.steps)
  const definitions = new Map(steps.map((step) => [step.id, step]))
  const { producers, validator } = inputSources(flow)
  const affected = choiceAffectedSteps(flow)
  const selected = new Set(scope.stepIds)
  validateSelection(scope.stepIds, new Set(definitions.keys()))
  const available = new Set(selected)
  let missingControllers = missingBranchControllers(flow, steps, available)
  const rows = new Map<string, SelectiveStepPlan>()
  const evidence: SelectiveEvidence = Object.create(null)
  const outputEvidence: Version[] = []
  const visiting = new Set<string>()

  function evaluate(step: ResolvedStep): SelectiveStepPlan {
    const seen = rows.get(step.id)
    if (seen) return seen
    if (visiting.has(step.id))
      throw new ApiError('VALIDATION_ERROR', 'Dependency cycle in flow.')
    visiting.add(step.id)
    const checked = selected.has(step.id)
    const controller = missingControllers.get(step.id)
    const inputs = new Map(
      step.inputs.map(({ id, required }) => [id, required]),
    )
    const feedback = new Map(
      step.inputs.flatMap(({ id, feedbackFrom }) =>
        feedbackFrom ? [[id, feedbackFrom] as const] : [],
      ),
    )
    for (const id of step.modifies) inputs.set(id, true)
    for (const id of step.outputs)
      if (validator.get(id) === step.id) inputs.set(id, true)
    const bindings: Input[] = []
    const details: SelectiveArtifactPlan[] = []
    for (const [artifactId, required] of inputs) {
      const feedbackFrom = feedback.get(artifactId)
      if (feedbackFrom) {
        // A preview never binds feedback from its target commit or from a
        // planned producer. A new receiving run may bind an accepted return.
        details.push({
          artifactId,
          direction: 'input',
          required,
          status: 'missing',
          producer: feedbackFrom,
          reason: 'Available only on an accepted return carrying feedback.',
        })
        continue
      }
      const { chain, supplied } = producers(step.id, artifactId)
      // The resolver orders modifiers transitively. Include earlier modifiers
      // even when the graph has no direct artifact edge from them to this reader.
      const ordered = [...chain].reverse()
      const pending = checked
        ? ordered.find((id) => {
            const producer = definitions.get(id)
            return (
              producer &&
              selected.has(id) &&
              evaluate(producer).action === 'run'
            )
          })
        : undefined
      const version = pending
        ? undefined
        : (inspect(
            artifactId,
            ordered.filter((id) => !affected.has(id)),
            supplied,
          ) ??
          (!affected.has(step.id) && step.modifies.includes(artifactId)
            ? inspect(artifactId, [step.id], false)
            : undefined))
      const omitted = !required && !version && !pending ? true : undefined
      bindings.push({ artifactId, version, pending, omitted })
      const producer = pending ?? version?.producer ?? ordered[0]
      details.push({
        artifactId,
        direction: 'input',
        required,
        status: pending
          ? 'pending'
          : version
            ? version.stale
              ? 'stale'
              : 'available'
            : 'missing',
        producer,
        reason: pending
          ? `Wait for ${pending} to publish ${artifactId}.`
          : version?.stale
            ? `${version.producer} produced ${artifactId} with older inputs; select it to refresh the artifact.`
            : !version
              ? producer
                ? `No usable ${artifactId}. Select ${producer} or restore an approved version.`
                : `Supply a usable ${artifactId} before running ${step.id}.`
              : undefined,
      })
    }
    const missing = details.find(
      ({ required, status }) => required && status === 'missing',
    )
    const action = !checked
      ? 'skipped'
      : missing || controller
        ? 'blocked'
        : !force &&
            !affected.has(step.id) &&
            !details.some(
              ({ status }) => status === 'pending' || status === 'stale',
            ) &&
            reusable(step.id)
          ? 'reuse'
          : 'run'
    for (const artifactId of new Set([...step.outputs, ...step.modifies])) {
      const version = affected.has(step.id)
        ? undefined
        : inspect(artifactId, [step.id], false)
      if (version && action !== 'run') outputEvidence.push(version)
      details.push({
        artifactId,
        direction: 'output',
        required: true,
        status:
          action === 'run'
            ? 'pending'
            : version
              ? version.stale
                ? 'stale'
                : 'available'
              : 'missing',
        producer: step.id,
        reason:
          action !== 'run' && !version
            ? `No usable ${artifactId} from ${step.id}.`
            : undefined,
      })
    }
    const row: SelectiveStepPlan = {
      stepId: step.id,
      action,
      artifacts: details,
    }
    if (checked && controller) {
      const action = selected.has(controller)
        ? `Resolve the blockers on ${controller}`
        : `Select ${controller}`
      row.reason = `${step.id}: ${action} to evaluate the controlling branch.`
    } else if (checked && missing) row.reason = `${step.id}: ${missing.reason}`
    rows.set(step.id, row)
    evidence[step.id] = bindings
    visiting.delete(step.id)
    return row
  }

  // Artifact inspection can rule out selected controllers too. Repeat until
  // no newly blocked controller removes another potential route.
  let selection: SelectiveStepPlan[]
  for (;;) {
    selection = steps.map(evaluate)
    let changed = false
    for (const { action, stepId } of selection)
      if (
        action === 'blocked' &&
        definitions.get(stepId)?.next !== undefined &&
        available.delete(stepId)
      )
        changed = true
    if (!changed) break
    missingControllers = missingBranchControllers(flow, steps, available)
    rows.clear()
    outputEvidence.length = 0
  }
  const preview: ExecutionPreview = {
    id: crypto.randomUUID(),
    flow: flow.key,
    mode,
    scope,
    force,
    blockers: [],
    selection,
    steps: selection.flatMap(({ stepId, action }) =>
      action === 'run' || action === 'reuse'
        ? [
            delegation(
              stepId,
              mode === 'default'
                ? (definitions.get(stepId)?.gate ?? 'manual')
                : mode,
              action,
            ),
          ]
        : [],
    ),
  }
  if (!preview.steps.length) {
    const blocked = selection.find(
      ({ action, stepId }) =>
        action === 'blocked' && missingControllers.has(stepId),
    )
    if (blocked?.reason)
      preview.blockers.push({
        severity: 'error',
        code: 'BRANCH_CONTROLLER_REQUIRED',
        message: blocked.reason,
      })
  }
  return { preview, evidence, outputEvidence }
}

// The target is a commit, not the possibly dirty primary checkout. Read blobs
// without checking out a tree, applying filters, or allowing remote fetches.
async function targetVersions(
  root: string,
  commit: string,
  flow: ResolvedFlow,
) {
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
    ),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
  }
  const git = (...args: string[]) =>
    Bun.spawn(['git', ...args], {
      cwd: root,
      env,
      stdout: 'pipe',
      stderr: 'ignore',
    })
  const tree = git('ls-tree', '-rz', commit)
  const entries = (await new Response(tree.stdout).text()).split('\0')
  if (await tree.exited)
    throw new ApiError('CONFLICT', 'Cannot inspect execution target artifacts.')
  const files = entries.flatMap((entry) => {
    const [, mode, blob, path] =
      /^([0-7]+) (?:blob|commit) ([a-f0-9]+)\t([\s\S]+)$/.exec(entry) ?? []
    if (!mode || !blob || !path) return []
    if (
      path
        .split('/')
        .some((name) =>
          /^(?:\.git|\.q3studio|\.ssh|\.aws|\.env(?:\..*)?|\.netrc|\.npmrc|credentials(?:\.json)?|id_(?:rsa|ed25519|ecdsa)|.*\.(?:pem|p12|pfx|key))$/i.test(
            name,
          ),
        )
    )
      return []
    return [{ blob, path, regular: mode === '100644' || mode === '100755' }]
  })
  const hashes = new Map<string, string>()
  const versions = new Map<ArtifactId, string>()
  for (const artifact of flow.artifacts) {
    const matches = matchesArtifact(artifact)
    const selected = files
      .filter(({ path }) => matches(path))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    if (!selected.length || selected.some(({ regular }) => !regular)) continue
    const pairs: [string, string][] = []
    for (const { blob, path } of selected) {
      let hash = hashes.get(blob)
      if (!hash) {
        const read = git('cat-file', 'blob', blob)
        const digest = createHash('sha256')
        const reader = read.stdout.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          digest.update(value)
        }
        if (await read.exited)
          throw new ApiError(
            'CONFLICT',
            'Cannot read execution target evidence.',
          )
        hash = digest.digest('hex')
        hashes.set(blob, hash)
      }
      pairs.push([path, hash])
    }
    versions.set(
      artifact.id,
      createHash('sha256').update(JSON.stringify(pairs)).digest('hex'),
    )
  }
  return versions
}

function approved(data: StoredResult) {
  return (
    data.commit &&
    data.result.approval &&
    data.approvable &&
    !data.result.repairStarted &&
    !data.result.blockingTickets.length &&
    data.checks.every(
      ({ status }) => status === 'passed' || status === 'warning',
    )
  )
}

export async function inspectSelection(
  root: string,
  commit: string | undefined,
  flow: ResolvedFlow,
  documents: DefinitionDocument[],
  config: SettingsView,
  request: ExecuteRequest,
  toolResources: ToolResources,
  state?: ProjectState,
  previous?: ReadonlyMap<string, string>,
) {
  const versions = commit
    ? await targetVersions(root, commit, flow)
    : new Map<ArtifactId, string>()
  const history = state?.results.all(flow.key) ?? []
  const steps = new Map(
    flow.stages.flatMap(({ steps }) =>
      steps.map((step) => [step.id, step] as const),
    ),
  )
  const latestRuns = new Set<string>()
  const byArtifact = new Map<ArtifactId, Version[]>()
  const reusable = new Map<string, StoredResult>()
  const selected = new Set(
    request.scope?.type === 'selected' ? request.scope.stepIds : [],
  )
  const empty = createHash('sha256').update('[]').digest('hex')
  const { producers } = inputSources(flow)
  const approvedRuns: {
    data: StoredResult
    step: ResolvedStep
    outputs: Version[]
  }[] = []
  for (const data of history) {
    const { stepId, ref } = data.result
    if (latestRuns.has(ref.stepRunId)) continue
    latestRuns.add(ref.stepRunId)
    const step = steps.get(stepId)
    if (!state || !step || !approved(data)) continue
    const record = state.executions.get(data.executionId)
    if (
      !record.runs.some(
        (run) =>
          run.id === ref.stepRunId &&
          run.stepId === stepId &&
          run.status === 'completed',
      ) ||
      signature(
        record.flow,
        record.documents ?? [],
        record.toolFields ?? [],
        stepId,
      ) !== signature(flow, documents, config.fields, stepId) ||
      !resourcesFresh(
        root,
        record,
        ref.stepRunId,
        stepId,
        toolResources[stepId],
      )
    )
      continue
    const gate =
      selected.has(stepId) && request.mode && request.mode !== 'default'
        ? request.mode
        : step.gate
    if (
      gate === 'manual' &&
      (data.result.review.remaining || data.result.approval?.actor !== 'user')
    )
      continue
    const outputs: Version[] = []
    for (const { artifactId, revision } of data.result.outputs) {
      if (revision !== versions.get(artifactId)) continue
      const list = byArtifact.get(artifactId) ?? []
      const version = {
        revision,
        producer: stepId,
        runId: ref.stepRunId,
        resultRevision: ref.revision,
      }
      list.push(version)
      outputs.push(version)
      byArtifact.set(artifactId, list)
    }
    approvedRuns.push({ data, step, outputs })
  }

  function inspect(
    id: ArtifactId,
    producers: readonly StepInstanceId[],
    supplied: boolean,
  ): Version | undefined {
    const revision = versions.get(id)
    if (!revision) return
    const known = byArtifact.get(id) ?? []
    for (const producer of producers) {
      const version = known.find((item) => item.producer === producer)
      if (version) return version
    }
    if (supplied) return { revision }
  }

  // First collect all approved target versions; freshness never makes an
  // already approved version unusable. Compare usable optional evidence in
  // both directions, treating an omitted key and an empty snapshot alike.
  for (const { data, step, outputs } of approvedRuns) {
    const stale = step.inputs.some(({ id, required, invalidateOnChange }) => {
      if (!invalidateOnChange || step.modifies.includes(id)) return false
      const recorded = Object.hasOwn(data.inputs, id)
      if (!required) {
        const { chain, supplied } = producers(step.id, id)
        return (
          (recorded ? data.inputs[id] : empty) !==
          (inspect(id, chain, supplied)?.revision ?? empty)
        )
      }
      return recorded && data.inputs[id] !== (versions.get(id) ?? empty)
    })
    if (stale) for (const version of outputs) version.stale = true
    else if (previous?.get(step.id) === data.result.ref.stepRunId)
      reusable.set(step.id, data)
  }
  return {
    inspect,
    reusable(step: StepInstanceId) {
      const data = reusable.get(step)
      if (!data) return false
      return data.result.outputs.every(({ artifactId, revision }) => {
        if (revision === versions.get(artifactId)) return true
        const modifiers =
          flow.artifacts.find(({ id }) => id === artifactId)?.modifiers ?? []
        const position = modifiers.indexOf(step)
        return modifiers
          .slice(position + 1)
          .some((modifier) =>
            byArtifact
              .get(artifactId)
              ?.some((item) => item.producer === modifier),
          )
      })
    },
  }
}

export function admittedStep(record: ExecutionRecord, id: string) {
  if (record.preview.scope.type !== 'selected') return true
  return (
    record.preview.scope.stepIds.some((stepId) => stepId === id) &&
    record.preview.selection?.some(
      (row) =>
        row.stepId === id && (row.action === 'run' || row.action === 'reuse'),
    ) === true
  )
}

export function outsideSelection(id: string) {
  return `${id} is outside the accepted selection. Start another execution to run it.`
}

export function requireAdmittedStep(record: ExecutionRecord, id: string) {
  if (!admittedStep(record, id))
    throw new ApiError('BLOCKED', outsideSelection(id))
}

export function verifySelectedInputs(
  state: ProjectState,
  record: ExecutionRecord,
  run: ExecutionRecord['runs'][number],
) {
  if (record.preview.scope.type !== 'selected') return
  const inputs = record.selectiveEvidence?.[run.stepId]
  if (!inputs)
    throw new ApiError(
      'BLOCKED',
      'Selection evidence is unavailable. Start a new execution.',
    )
  const resumed = record.inputs?.[run.id]
  const projected = projectSelectiveInputs(record, run.stepId).flow
  const step = record.flow.stages
    .flatMap(({ steps }) => steps)
    .find(({ id }) => id === run.stepId)
  for (const { artifactId, version, pending, omitted } of inputs) {
    // An explicitly omitted optional input is projected to an empty file set
    // at the managed artifact boundaries, not accepted as unchecked bytes.
    const declaration = projectedArtifact(projected, artifactId)
    if (omitted || (declaration && isOmittedInput(declaration))) continue
    const stop = () => {
      throw new ApiError(
        'BLOCKED',
        `${run.stepId}: ${artifactId} no longer matches the execution plan. Refresh the preview or restore approved inputs.`,
      )
    }
    // A resumed modifier is allowed to retain its own in-place changes.
    if (resumed && step?.modifies.includes(artifactId)) continue
    const artifact = record.flow.artifacts.find(({ id }) => id === artifactId)
    let expected = version?.revision
    if (pending) {
      const producer = record.state.steps[pending]
      if (producer?.status !== 'completed' || !producer.currentRunId)
        return stop()
      const data = state.results.get(producer.currentRunId)
      if (!approved(data) || data.result.stepId !== pending) return stop()
      expected = data.result.outputs.find(
        (output) => output.artifactId === artifactId,
      )?.revision
      if (!expected) return stop()
    } else if (version?.runId) {
      const data = state.results.get(version.runId)
      if (
        !approved(data) ||
        data.result.ref.revision !== version.resultRevision
      )
        return stop()
    }
    const actual =
      artifact && matchingPaths(run.worktree, artifact).length
        ? fingerprint(run.worktree, artifact)
        : undefined
    if (actual !== expected) stop()
  }
}
