import { createHash } from 'node:crypto'
import type { MarkdownSection } from '../../artifacts'
import type {
  DefinitionDocument,
  ResolvedFlow,
  ResolvedStep,
  StageDeclaration,
  StepDeclaration,
  StepInstanceId,
} from '../../workflow'

export function markdownSection(
  section: Omit<MarkdownSection, 'revision'>,
): MarkdownSection {
  const revision = createHash('sha256')
    .update(JSON.stringify([section.title, section.content]))
    .digest('hex')
  return { ...section, revision }
}

export const sections = [
  {
    id: 'frame-format',
    title: 'Frame format',
    level: 1,
    content:
      '**8 data bits**, no parity, 1 stop bit (`8N1`).\n\nSend the least significant bit first. A frame starts with TX low and ends with TX high. With two bytes queued, the next start bit may follow the stop bit immediately.\n\n```wavedrom\n{signal: [\n  {name: "baud_clk", wave: "p........."},\n  {name: "TX", wave: "0101001011"},\n  {name: "frame", wave: "==========", data: "ST D0 D1 D2 D3 D4 D5 D6 D7 SP"},\n  {name: "data", wave: "z=.......x", data: ["0xA5"]}\n]}\n```',
  },
  {
    id: 'baud-rate',
    title: 'Baud rate',
    level: 2,
    content:
      'Transmit and receive at **115200 baud** with a 100 MHz input clock.\n\n- Use 868 clock cycles per bit.\n- Sample the first data bit 1.5 bit periods after the falling edge.\n- Check both ends of the allowed clock tolerance in simulation.\n\n```wavedrom\n{signal:[{name:"sample_clk",wave:"p...",period:2}]}\n```',
  },
  {
    id: 'group-control-signals',
    title: 'Control signals',
    level: 1,
    content: '',
  },
  {
    id: 'reset',
    title: 'Reset',
    level: 2,
    content:
      'Hold TX high while reset is asserted. Discard a partially received frame and clear `rx_valid`.\n\nIf reset interrupts transmission, wait for a new handshake after reset. Do not replay the interrupted byte.\n\n```mermaid\nblock\ncolumns 2\nrst["Reset"] tx["TX"]\nrst --> tx\n```',
  },
  {
    id: 'transmit-handshake',
    title: 'Transmit handshake',
    level: 2,
    content:
      'Capture `tx_data` only when both handshake signals are high on a rising edge. The sender must hold its byte stable while waiting.\n\n```systemverilog\nassign tx_accept = tx_valid && tx_ready;\n```\n\nA sustained valid signal must not transmit the same byte twice without a second handshake.\n\n```mermaid\nsequenceDiagram\n  Host->>UART: Send\n  UART-->>Host: Ack\n```',
  },
  {
    id: 'group-receiver-checks',
    title: 'Receiver checks',
    level: 1,
    content: '',
  },
  {
    id: 'receive-errors',
    title: 'Receive errors',
    level: 2,
    content:
      '| Condition | Required response |\n| --- | --- |\n| Invalid stop bit | Drop byte and flag framing error |\n| Unread byte | Keep old byte and flag overrun |\n\nThe host clears each error by writing a one to its status bit. A simultaneous new error takes priority over the clear.',
  },
  {
    id: 'verification-criteria',
    title: 'Verification criteria',
    level: 2,
    content:
      'Loop back all **256 byte values** at nominal speed. Repeat with back-to-back frames and a reset during bit four.\n\n- Compare each accepted byte against the receive queue.\n- Check that the idle line stays high.\n- Inject an invalid stop bit and verify recovery on the next frame.\n\n```mermaid\nblock\ncolumns 6\nA B C D E F G H I J K L\nA --> L\nB --> K\nC --> J\nD --> I\nE --> H\nF --> G\n```',
  },
].map(markdownSection)

export const generationReport = [
  '# UART report',
  '8N1, 115200 baud. The generated design separates the transmit and receive paths under `uart`.',
  '## Generated modules',
  '| Module | Responsibility |\n| --- | --- |\n| uart | Port wiring and reset |\n| uart_tx | Frame serialization |\n| uart_rx | Start detection and sampling |',
  '## Interface checks',
  '- Top-level port names match the specification.\n- A reset during a frame must abort the transfer.\n- Baud tolerance still needs simulation evidence.',
  '## Open question',
  'Should a framing error suppress the received byte or mark it invalid for the host? Compare the implementation with the Receive errors section before sign-off.',
].join('\n\n')

export const modules = [
  { module: 'uart', inputs: 2, outputs: 1 },
  { module: 'uart_tx', inputs: 1, outputs: 1 },
  { module: 'uart_rx', inputs: 1, outputs: 1 },
]

export const synthesisSections = [
  {
    id: 'area-budget',
    title: 'Area budget',
    level: 1,
    content:
      '**1,284 cells** used of 1,500 allowed. Review the register count.',
  },
  {
    id: 'clock-constraints',
    title: 'Clock constraints',
    level: 1,
    content:
      'Clock `clk` targets **100 MHz**. Check the generated clock divider.',
  },
  {
    id: 'reset-fanout',
    title: 'Reset fanout',
    level: 1,
    content: 'Reset drives **46 registers**. Confirm buffer insertion.',
  },
].map(markdownSection)
export const utilization = Array.from({ length: 32 }, (_, i) => ({
  module: `uart_bank_${String(i).padStart(2, '0')}`,
  cells: 24 + i,
  registers: 8 + i,
}))
export const now = '2026-12-13T08:00:00Z'
export const flow = { id: 'uart', source: { kind: 'project' } } as const
const stages = [
  [
    'rtl',
    'RTL Design',
    [
      ['spec', 'Specification'],
      ['generate', 'RTL Generation'],
    ],
  ],
  [
    'dv',
    'Verification',
    [
      ['lint', 'Lint'],
      ['sim', 'Simulation'],
      ['formal', 'Formal Verification'],
    ],
  ],
  [
    'impl',
    'Implementation',
    [
      ['synth', 'Synthesis'],
      ['timing', 'Timing Analysis'],
    ],
  ],
] as const

export function uart(root: string, includeReport = false) {
  const descriptions: Record<string, string> = {
    spec: 'Define the UART frame format, baud rate and reset behavior.',
    generate:
      'Generate synthesizable UART RTL from the approved interface specification.',
    lint: 'Check the UART sources for coding errors and width mismatches.',
    sim: 'Verify transmit and receive behavior with loopback tests.',
    formal: 'Prove that frames preserve the transmitted byte.',
    synth: 'Synthesize the verified RTL and report resource usage.',
    timing: 'Check setup and hold timing on the synthesized design.',
  }
  const definitions: DefinitionDocument[] = []
  const stageDeclarations = new Map<string, StageDeclaration>()
  const stepDeclarations = new Map<string, StepDeclaration>()
  function define(
    kind: 'flow' | 'stage' | 'step',
    id: string,
    name: string,
    body: string,
    source: DefinitionDocument['key']['source'] = flow.source,
  ) {
    const base =
      source.kind === 'user'
        ? '/home/demo/.q3studio'
        : source.kind === 'site'
          ? `${root}/.q3studio/sites/${source.siteId}`
          : `${root}/.q3studio`
    const path = `${base}/${kind}s/${id}/${kind.toUpperCase()}.md`
    definitions.push({
      key: { kind, id, source },
      displayName: name,
      readOnly: source.kind === 'site',
      path,
      revision: 'r1',
      content: `---\ndisplay_name: ${name}\nschema_version: 1\nversion: "1.0.0"\n${kind === 'step' ? '' : `description: ${JSON.stringify(name)}\n`}${body}\n---\n`,
    })
    return path
  }
  const resolved: ResolvedFlow = {
    key: flow,
    displayName: 'UART Design Flow',
    stages: [],
    dependencies: [],
    artifacts: [],
  }
  define(
    'flow',
    'uart',
    resolved.displayName,
    `stages:
  - rtl
  - dv
  - impl:
      overrides:
        synth:
          run_after: [dv.lint]`,
  )
  for (const [stage, name, items] of stages) {
    const stagePath = define(
      'stage',
      stage,
      name,
      `steps: [${items.map(([id]) => id).join(', ')}]`,
    )
    stageDeclarations.set(stagePath, {
      steps: items.map(([id]) => ({ id, step: id })),
    })
    const steps: ResolvedStep[] = []
    for (const [id, title] of items) {
      const stepId: StepInstanceId = `${stage}.${id}` as StepInstanceId
      const description = descriptions[id] ?? title
      const path = define(
        'step',
        id,
        title,
        `description: ${description}
tasks:
  - ${id}:
      type: ${stage === 'rtl' ? 'llm' : 'tool'}
      ${stage === 'rtl' ? 'output_format: markdown' : `tool: ${id}`}`,
      )
      const tool = stage !== 'rtl'
      const parents: StepInstanceId[] =
        id === 'spec'
          ? []
          : id === 'generate'
            ? ['rtl.spec']
            : stage === 'dv'
              ? ['rtl.generate']
              : id === 'synth'
                ? ['dv.lint', 'dv.sim', 'dv.formal']
                : ['impl.synth']
      const read = parents.map((p) => p.split('.')[1] ?? '')
      for (const from of parents) {
        resolved.dependencies.push({
          from,
          to: stepId,
          reason: 'artifact',
          artifactId: from.split('.')[1] ?? '',
        })
        if (from === 'rtl.spec' || from === 'impl.synth')
          resolved.dependencies.push({
            from,
            to: stepId,
            reason: 'stage_order',
          })
        if (from === 'dv.lint')
          resolved.dependencies.push({ from, to: stepId, reason: 'run_after' })
        resolved.artifacts
          .find((a) => a.id === from.split('.')[1])
          ?.consumers.push(stepId)
      }
      const outputs =
        includeReport && id === 'generate'
          ? [id, 'report', 'metrics']
          : includeReport && id === 'synth'
            ? [id, 'utilization', 'netlist']
            : [id]
      const task = {
        id,
        read,
        arguments: {},
        write: outputs.map((artifactId) => ({
          artifactId,
          from: 'direct' as const,
        })),
      }
      steps.push({
        id: stepId,
        path,
        description,
        definition: { kind: 'step', id, source: flow.source },
        displayName: title,
        parameters: {},
        inputs: read.map((id) => ({
          id,
          required: true,
          invalidateOnChange: true,
        })),
        outputs,
        modifies: [],
        gate: 'manual',
        model: tool ? null : 'demo/uart',
        tasks: [
          tool
            ? { ...task, type: 'tool', tool: id }
            : {
                ...task,
                type: 'llm',
                outputFormat: 'markdown',
                assets: [],
                skills: [],
              },
        ],
        taskFlow: {
          runner: 'builtin',
          invocations: [{ id, taskId: id, arguments: {}, next: null }],
        },
        checks: [{ kind: 'exists', artifact: id, onFail: 'fail' }],
      })
      const declared = steps.at(-1)
      if (declared)
        stepDeclarations.set(path, {
          tasks: declared.tasks,
          taskFlow: declared.taskFlow,
        })
      for (const id of outputs)
        resolved.artifacts.push({
          id,
          source: { kind: 'output', stepId, mode: 'create' },
          paths:
            id === 'netlist'
              ? ['netlist/uart.v', 'netlist/empty.txt', 'netlist/uart.bin']
              : id === 'utilization'
                ? ['reports/utilization.json']
                : id === 'generate'
                  ? includeReport
                    ? ['rtl/uart.sv', 'rtl/uart_tx.sv', 'rtl/uart_rx.sv']
                    : ['rtl/uart.sv']
                  : id === 'metrics'
                    ? ['reports/metrics.json']
                    : [`reports/${id}.md`],
          excludes: [],
          view:
            id === 'netlist'
              ? undefined
              : id === 'utilization'
                ? {
                    kind: 'table',
                    title: 'Utilization',
                    review: true,
                    rows: '$.modules',
                    id: 'module',
                    columns: ['module', 'cells', 'registers'],
                  }
                : includeReport && id === 'synth'
                  ? {
                      kind: 'sections',
                      title: 'Synthesis report',
                      review: true,
                    }
                  : id === 'metrics'
                    ? {
                        kind: 'table',
                        title: 'RTL Metrics',
                        review: true,
                        rows: '$.modules',
                        id: 'module',
                        columns: ['module', 'inputs', 'outputs'],
                      }
                    : includeReport && id === 'spec'
                      ? { kind: 'sections', review: true }
                      : {
                          kind:
                            includeReport && id === 'generate'
                              ? 'files'
                              : 'document',
                          title:
                            id === 'generate'
                              ? 'RTL Source'
                              : id === 'report'
                                ? 'Generation Report'
                                : undefined,
                        },
          modifiers: [],
          consumers: [],
        })
    }
    resolved.stages.push({
      id: stage,
      displayName: name,
      definition: { kind: 'stage', id: stage, source: flow.source },
      parameters: {},
      steps,
    })
  }
  const examples: ResolvedFlow[] = []
  function example(
    source: DefinitionDocument['key']['source'],
    id: string,
    name: string,
    stage: string,
    stageName: string,
    step: string,
    stepName: string,
    description: string,
  ) {
    define('flow', id, name, `stages: [${stage}]`, source)
    stageDeclarations.set(
      define('stage', stage, stageName, `steps: [${step}]`, source),
      { steps: [{ id: step, step }] },
    )
    const path = define(
      'step',
      step,
      stepName,
      `description: ${description}
tasks:
  - ${step}:
      type: tool
      tool: ${step}`,
      source,
    )
    stepDeclarations.set(path, {
      tasks: [
        {
          id: step,
          type: 'tool',
          tool: step,
          arguments: {},
          read: [],
          write: [],
        },
      ],
      taskFlow: {
        runner: 'builtin',
        invocations: [{ id: step, taskId: step, arguments: {}, next: null }],
      },
    })
    examples.push({
      key: { id, source },
      displayName: name,
      dependencies: [],
      artifacts: [],
      stages: [
        {
          id: stage,
          definition: { kind: 'stage', id: stage, source },
          displayName: stageName,
          parameters: {},
          steps: [
            {
              id: `${stage}.${step}`,
              definition: { kind: 'step', id: step, source },
              displayName: stepName,
              description,
              path,
              parameters: step === 'sta' ? { corner: 'slow' } : {},
              gate: step === 'sta' ? 'manual' : 'auto',
              model: null,
              inputs: [],
              outputs: [],
              modifies: [],
              checks: [],
              tasks: [
                {
                  id: step,
                  type: 'tool',
                  tool: step,
                  arguments: {},
                  read: [],
                  write: [],
                },
              ],
              taskFlow: {
                runner: 'builtin',
                invocations: [
                  { id: step, taskId: step, arguments: {}, next: null },
                ],
              },
            },
          ],
        },
      ],
    })
  }
  if (includeReport) {
    example(
      { kind: 'user' },
      'quick',
      'Quick Check',
      'checks',
      'Local Checks',
      'syntax',
      'Syntax Check',
      'Check the input RTL before synthesis.',
    )
    example(
      { kind: 'site', siteId: 'silicon' },
      'signoff',
      'ASIC Signoff',
      'closure',
      'Timing Closure',
      'sta',
      'Static Timing',
      'Verify all timing constraints.',
    )
  }
  return {
    definitions,
    resolved,
    examples,
    stageDeclarations,
    stepDeclarations,
  }
}
