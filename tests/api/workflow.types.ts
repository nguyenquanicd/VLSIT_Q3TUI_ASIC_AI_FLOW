import type { ProjectClient } from '../../src/api/client'
import type { FlowKey } from '../../src/api/common'
import type {
  DefinitionDraft,
  ResolvedStage,
  StepDependency,
  TaskFlow,
  WritableDefinitionKey,
} from '../../src/api/workflow'

// Compile-only examples of the data consumed by Flow Manager.
export async function previewEdits(
  client: ProjectClient,
  flow: FlowKey,
  drafts: DefinitionDraft[],
) {
  const preview = await client.workflow.previewFlow({ flow, drafts })
  if (!preview.resolved) return preview.diagnostics
  return preview.resolved.stages.flatMap((stage) => stage.steps)
}

export async function copySiteStep(client: ProjectClient) {
  const source = {
    kind: 'step',
    source: { kind: 'site', siteId: 'verification' },
    id: 'lint',
  } as const
  const destination = {
    kind: 'step',
    source: { kind: 'project' },
    id: 'custom_lint',
  } as const satisfies WritableDefinitionKey
  const copy = await client.workflow.duplicateDefinition({
    source,
    destination,
  })
  return client.workflow.saveDefinition({
    key: destination,
    content: copy.content,
    revision: copy.revision,
  })
}

export const repeatedStage: ResolvedStage[] = ['plain', 'uvm'].map(
  (testbench) => ({
    id: `dv_${testbench}`,
    definition: { kind: 'stage', id: 'dv', source: { kind: 'user' } },
    displayName: 'Verification',
    parameters: { testbench },
    steps: [
      {
        id: `dv_${testbench}.simulation`,
        definition: {
          kind: 'step',
          id: 'simulation',
          source: { kind: 'user' },
        },
        path: '/home/example/.q3studio/steps/simulation/STEP.md',
        description: 'Run the selected testbench against the RTL.',
        displayName: 'Simulation',
        parameters: { testbench },
        inputs: [{ id: 'rtl', required: true, invalidateOnChange: true }],
        outputs: [`report_${testbench}`],
        modifies: [],
        gate: 'manual',
        model: null,
        tasks: [],
        taskFlow: { runner: 'extension' },
        checks: [
          { kind: 'exists', artifact: `report_${testbench}`, onFail: 'fail' },
        ],
      },
    ],
  }),
)

export const repairLoop: TaskFlow = {
  runner: 'builtin',
  invocations: [
    {
      id: 'assess',
      taskId: 'assess',
      arguments: {},
      next: ['repair', 'finish'],
    },
    { id: 'repair', taskId: 'fix', arguments: {}, next: 'assess' },
    { id: 'finish', taskId: 'summarize', arguments: {}, next: null },
  ],
}

export async function invalidWrites(client: ProjectClient) {
  const site = { kind: 'site', siteId: 'verification' } as const
  const key = { kind: 'stage', source: { kind: 'user' }, id: 'dv' } as const
  // @ts-expect-error Site definitions cannot be deleted.
  await client.workflow.deleteDefinition({ ...key, source: site })
  // @ts-expect-error Saving an existing definition requires its revision.
  await client.workflow.saveDefinition({ key, content: '' })
  // @ts-expect-error Duplication cannot turn a step into a stage.
  await client.workflow.duplicateDefinition({
    source: { ...key, kind: 'step' },
    destination: key,
  })
}

// @ts-expect-error Artifact edges must identify the artifact.
export const missingArtifact: StepDependency = {
  from: 'dv_plain.simulation',
  to: 'dv_uvm.simulation',
  reason: 'artifact',
}
