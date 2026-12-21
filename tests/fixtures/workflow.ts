import type { WorkflowApi } from '../../src/api/workflow'

export function definition(body: string) {
  return `---\nschema_version: 1\nversion: 1.0.0\ndescription: Example\n${body}\n---\n`
}

export async function seedAuthoringFlow(workflow: WorkflowApi) {
  for (const [kind, id, body] of [
    ['step', 'spec', 'outputs:\n  requirements: {paths: [spec.md]}'],
    [
      'step',
      'generate',
      'inputs: [requirements]\noutputs:\n  rtl: {paths: [rtl.sv]}',
    ],
    ['step', 'lint', 'inputs: [rtl]'],
    ['step', 'sim', 'inputs: [rtl]'],
    ['step', 'formal', 'inputs: [rtl]'],
    ['stage', 'rtl', 'steps: [spec, generate]'],
    ['stage', 'dv', 'steps: [lint, sim, formal]'],
    ['flow', 'uart', 'stages: [rtl, dv]'],
  ] as const) {
    await workflow.createDefinition({
      key: { kind, id, source: { kind: 'project' } },
      content: definition(body),
    })
  }
}
