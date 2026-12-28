/** One tool per read of the shared application operations. */

import type { FileContent } from '../../api/artifacts'
import {
  array,
  choice,
  type Definition,
  definitionKey,
  definitionKind,
  flag,
  flowKey,
  type Input,
  object,
  paging,
  type Schema,
  text,
} from './operation-tools-base'

type Read = {
  name: string
  label: string
  route: string
  description: string
  properties?: Record<string, Schema>
  required?: string[]
  /** The wire input, when it is not the tool input itself. */
  wire?: (input: Input) => unknown
  /** Replaces parts of the result that must not reach the model. */
  result?: (value: unknown) => unknown
}

const nothing = () => undefined
const only = (field: string) => (input: Input) => input[field]

const stepId = text('Step instance ID, such as rtl.generate.')
const executionId = text('Execution ID from q3_list_executions.')
const stepRunId = text('Step run ID from q3_list_step_runs.')
const ticketId = text('Ticket ID from q3_list_tickets.')
const revision = text('Revision exactly as reported by an earlier read.')
const artifact = {
  flow: flowKey,
  artifactId: text('Artifact ID declared by the flow.'),
}
const context = object(
  { kind: choice(['target', 'worktree']), workId: text() },
  ['kind'],
  '{"kind":"target"} for the project checkout, or {"kind":"worktree","workId":"<from a step run>"}.',
)
const content = text('Complete Markdown including YAML frontmatter.')
const drafts = array(
  object({ key: definitionKey(), content }, ['key', 'content']),
  'Unsaved definitions to use instead of the saved ones.',
)
const scope = choice(['session', 'project'], 'Usage scope.')
const layer = choice(['user', 'project', 'session'], 'Settings layer.')

export const settingEdits = array(
  object(
    {
      path: {
        type: 'array',
        items: text(),
        minItems: 2,
        maxItems: 4,
        description:
          'Setting path, such as ["execution","max_flow_loops"] or ["execution","branch_return_policy"].',
      },
      op: choice(['set', 'remove']),
      value: {
        type: ['string', 'number', 'array', 'null'],
        items: { type: 'number' },
        description:
          'Required for set. Flow loop limits are positive safe integers; branch return policies are stop, keep_running, wait, or ask.',
      },
    },
    ['path', 'op'],
  ),
  'Edits, such as [{"path":["execution","max_step_loops"],"op":"set","value":3}].',
)

export const executeProperties: Record<string, Schema> = {
  flow: flowKey,
  scope: object(
    {
      type: choice(['all', 'from', 'to', 'from-to']),
      from: stepId,
      to: stepId,
    },
    ['type'],
    '{"type":"all"}, {"type":"to","to":"dv.lint"}, {"type":"from","from":...} or {"type":"from-to","from":...,"to":...}.',
  ),
  mode: choice(
    ['default', 'manual', 'auto', 'unattended'],
    'Gate mode. default keeps each step gate. Use another only when the user asks.',
  ),
  force: flag('Run fresh steps again. The user must confirm this.'),
}

const reads: Read[] = [
  {
    name: 'q3_list_sites',
    label: 'List sites',
    route: 'GET /workflow/listSites',
    description:
      'List installed definition sites with scope, source, pinned commit and links.',
    wire: nothing,
  },
  {
    name: 'q3_list_flows',
    label: 'List flows',
    route: 'GET /workflow/listFlows',
    description: 'List the available flows and their keys.',
    wire: nothing,
  },
  {
    name: 'q3_list_definitions',
    label: 'List definitions',
    route: 'GET /workflow/listDefinitions',
    description: 'List flow, stage or step definitions and their keys.',
    properties: { kind: definitionKind },
    required: ['kind'],
    wire: only('kind'),
  },
  {
    name: 'q3_get_definition',
    label: 'Read definition',
    route: 'GET /workflow/getDefinition',
    description:
      'Read one definition with its content and revision. Do this before saving or deleting it. Example: {"key":{"kind":"step","source":{"kind":"project"},"id":"spec"}}.',
    properties: { key: definitionKey() },
    required: ['key'],
    wire: only('key'),
  },
  {
    name: 'q3_get_definition_template',
    label: 'Read definition template',
    route: 'GET /workflow/getDefinitionTemplate',
    description: 'Get starter content before creating a definition.',
    properties: { kind: definitionKind },
    required: ['kind'],
    wire: only('kind'),
  },
  {
    name: 'q3_get_definition_dependents',
    label: 'Check definition references',
    route: 'GET /workflow/getDefinitionDependents',
    description: 'List definitions that reference one definition.',
    properties: { key: definitionKey() },
    required: ['key'],
    wire: only('key'),
  },
  {
    name: 'q3_resolve_flow',
    label: 'Resolve flow',
    route: 'GET /workflow/resolveFlow',
    description:
      'Resolve a saved flow into stages, steps, artifacts and dependencies.',
    properties: { flow: flowKey },
    required: ['flow'],
    wire: only('flow'),
  },
  {
    name: 'q3_preview_flow',
    label: 'Preview flow',
    route: 'POST /workflow/previewFlow',
    description:
      'Resolve a flow with optional unsaved drafts and report diagnostics. Changes nothing.',
    properties: { flow: flowKey, drafts },
    required: ['flow'],
  },
  {
    name: 'q3_preview_stage',
    label: 'Preview stage',
    route: 'POST /workflow/previewStage',
    description:
      'Resolve a stage with optional unsaved drafts and report diagnostics.',
    properties: { stage: definitionKey(), drafts },
    required: ['stage'],
  },
  {
    name: 'q3_preview_step',
    label: 'Preview step',
    route: 'POST /workflow/previewStep',
    description:
      'Resolve a step with optional unsaved drafts and report diagnostics.',
    properties: { step: definitionKey(), drafts },
    required: ['step'],
  },
  {
    name: 'q3_validate_definition',
    label: 'Validate definition',
    route: 'POST /workflow/validateDefinition',
    description:
      'Check proposed definition content and report diagnostics with path and line. Saves nothing. Use it before creating or saving.',
    properties: { key: definitionKey(), content },
    required: ['key', 'content'],
  },
  {
    name: 'q3_preview_execution',
    label: 'Preview execution',
    route: 'POST /execution/preview',
    description:
      'Show which steps a run would execute or reuse, their gates and blockers. Starts nothing.',
    properties: executeProperties,
    required: ['flow'],
  },
  {
    name: 'q3_get_execution',
    label: 'Check execution',
    route: 'GET /execution/getState',
    description:
      'Get an execution status, progress and the state of every step.',
    properties: { executionId },
    required: ['executionId'],
    wire: only('executionId'),
  },
  {
    name: 'q3_list_executions',
    label: 'List executions',
    route: 'GET /execution/listExecutions',
    description: 'List the executions of a flow, newest first.',
    properties: { flow: flowKey, ...paging },
    required: ['flow'],
  },
  {
    name: 'q3_get_execution_flow',
    label: 'Read execution flow',
    route: 'GET /execution/getResolvedFlow',
    description: 'Get the flow definition recorded for one execution.',
    properties: { executionId },
    required: ['executionId'],
    wire: only('executionId'),
  },
  {
    name: 'q3_list_step_runs',
    label: 'List step runs',
    route: 'GET /execution/listStepRuns',
    description: 'List step runs of an execution, newest first.',
    properties: { executionId, stepId, ...paging },
    required: ['executionId'],
  },
  {
    name: 'q3_get_step_run',
    label: 'Read step run',
    route: 'GET /execution/getStepRun',
    description: 'Get a step run with its status, revision and worktree.',
    properties: { stepRunId },
    required: ['stepRunId'],
    wire: only('stepRunId'),
  },
  {
    name: 'q3_list_invocations',
    label: 'List invocations',
    route: 'GET /execution/listInvocations',
    description:
      'List the task invocations of a step run with status and tool call IDs.',
    properties: { stepRunId, ...paging },
    required: ['stepRunId'],
  },
  {
    name: 'q3_list_activities',
    label: 'List activities',
    route: 'GET /execution/listActivities',
    description: 'List recorded events of an execution.',
    properties: { executionId, ...paging },
    required: ['executionId'],
  },
  {
    name: 'q3_get_definition_update',
    label: 'Check definition update',
    route: 'GET /execution/getDefinitionUpdate',
    description:
      'Report whether changed definitions of the selected flow await a rerun decision.',
    properties: { flow: flowKey },
    required: ['flow'],
    wire: only('flow'),
  },
  {
    name: 'q3_get_result',
    label: 'Read result',
    route: 'GET /review/getResult',
    description:
      'Get a step result with outputs, gate, review progress, blockers and whether it can be approved. Omit revision for the latest.',
    properties: { stepRunId, revision },
    required: ['stepRunId'],
  },
  {
    name: 'q3_get_checks',
    label: 'Check evidence',
    route: 'GET /review/getChecks',
    description: 'Get the pass conditions and their evidence for a result.',
    properties: { stepRunId, revision },
    required: ['stepRunId', 'revision'],
  },
  {
    name: 'q3_list_review_items',
    label: 'List review items',
    route: 'GET /review/getReviewItems',
    description:
      'List the items the user reviews in a result and their confirmation state. Only the user confirms them.',
    properties: {
      stepRunId,
      revision,
      artifactId: artifact.artifactId,
      pendingOnly: flag('Only unconfirmed items.'),
      ...paging,
    },
    required: ['stepRunId', 'revision'],
    wire: ({ stepRunId, revision, ...rest }) => ({
      result: { stepRunId, revision },
      ...rest,
    }),
  },
  {
    name: 'q3_preview_repair',
    label: 'Preview repair',
    route: 'GET /review/previewRepair',
    description:
      'Show what a repair for a ticket would run and which running steps it affects.',
    properties: { ticketId },
    required: ['ticketId'],
    wire: only('ticketId'),
  },
  {
    name: 'q3_list_manual_edits',
    label: 'List manual edits',
    route: 'GET /artifacts/listManualEdits',
    description:
      'List manual file edits with their diffs and affected steps. Only the user applies them.',
    properties: paging,
  },
  {
    name: 'q3_list_revisions',
    label: 'List revisions',
    route: 'GET /artifacts/listRevisions',
    description: 'List the recorded revisions of an artifact.',
    properties: { ...artifact, context, ...paging },
    required: ['flow', 'artifactId', 'context'],
  },
  {
    name: 'q3_get_revision',
    label: 'Read revision',
    route: 'GET /artifacts/getRevision',
    description: 'Get the files and origin of one artifact revision.',
    properties: { ...artifact, context, revision },
    required: ['flow', 'artifactId', 'context', 'revision'],
  },
  {
    name: 'q3_get_artifact_file',
    label: 'Read artifact file',
    route: 'GET /artifacts/getFileContent',
    description:
      'Read one file of an artifact revision. Continue with the returned nextCursor.',
    properties: { ...artifact, revision, path: text(), ...paging },
    required: ['flow', 'artifactId', 'revision', 'path'],
    result(value) {
      const file = value as FileContent
      return file.encoding === 'base64'
        ? { ...file, content: '[binary content omitted]' }
        : file
    },
  },
  {
    name: 'q3_get_artifact_diff',
    label: 'Compare revisions',
    route: 'GET /artifacts/getDiff',
    description: 'Get the file differences between two artifact revisions.',
    properties: { ...artifact, from: revision, to: revision, ...paging },
    required: ['flow', 'artifactId', 'from', 'to'],
  },
  {
    name: 'q3_get_output_view',
    label: 'Inspect output',
    route: 'GET /artifacts/getOutputView',
    description:
      'Get an output as the user reviews it: document, files, sections or table.',
    properties: {
      ...artifact,
      revision,
      stepRunId,
      path: text(),
      ...paging,
    },
    required: ['flow', 'artifactId', 'revision', 'stepRunId'],
  },
  {
    name: 'q3_list_tickets',
    label: 'List tickets',
    route: 'GET /tickets/listTickets',
    description: 'List the tickets of a flow.',
    properties: {
      flow: flowKey,
      status: choice(['open', 'in-progress', 'resolved', 're-open', 'done']),
      needsUserReply: flag('Only tickets waiting for the user.'),
      ...paging,
    },
    required: ['flow'],
  },
  {
    name: 'q3_get_ticket',
    label: 'Read ticket',
    route: 'GET /tickets/getTicket',
    description:
      'Get a ticket with its context, evidence, open questions and escalation.',
    properties: { ticketId },
    required: ['ticketId'],
    wire: only('ticketId'),
  },
  {
    name: 'q3_list_ticket_messages',
    label: 'List messages',
    route: 'GET /tickets/listMessages',
    description:
      'List the messages of one ticket (ticketId) or of a whole flow (flow). Give exactly one.',
    properties: { ticketId, flow: flowKey, ...paging },
  },
  {
    name: 'q3_list_ticket_participants',
    label: 'List participants',
    route: 'GET /tickets/listParticipants',
    description: 'List who can be addressed or mentioned in a ticket.',
    properties: { ticketId },
    required: ['ticketId'],
    wire: only('ticketId'),
  },
  {
    name: 'q3_get_question',
    label: 'Read question',
    route: 'GET /tickets/getQuestion',
    description: 'Get a question with its options, context and answer.',
    properties: { questionId: text('Question ID from a ticket.') },
    required: ['questionId'],
    wire: only('questionId'),
  },
  {
    name: 'q3_get_ticket_resolution',
    label: 'Read resolution',
    route: 'GET /tickets/getResolution',
    description: 'Get the latest resolution and verification of a ticket.',
    properties: { ticketId },
    required: ['ticketId'],
    wire: only('ticketId'),
  },
  {
    name: 'q3_list_tool_calls',
    label: 'List tool calls',
    route: 'GET /tools/listCalls',
    description: 'List tool calls of the active execution and their resources.',
    wire: nothing,
  },
  {
    name: 'q3_list_tool_history',
    label: 'List tool history',
    route: 'GET /tools/listHistory',
    description: 'List finished tool calls.',
    properties: paging,
  },
  {
    name: 'q3_get_tool_call',
    label: 'Read tool call',
    route: 'GET /tools/getCall',
    description:
      'Get a tool call with exit code, diagnostics and input revisions.',
    properties: { toolCallId: text('Tool call ID.') },
    required: ['toolCallId'],
    wire: only('toolCallId'),
  },
  {
    name: 'q3_read_tool_log',
    label: 'Read log',
    route: 'GET /tools/readLog',
    description:
      'Read a tool log. Give at most one of tail, before (the returned previous) or after (the returned next).',
    properties: {
      toolCallId: text('Tool call ID.'),
      tail: { type: 'integer', minimum: 1, maximum: 2000 },
      before: text('previous from an earlier read, for older output.'),
      after: text('next from an earlier read, for newer output.'),
    },
    required: ['toolCallId'],
    wire: ({ toolCallId, ...read }) => ({
      id: toolCallId,
      ...(Object.keys(read).length && { read }),
    }),
  },
  {
    name: 'q3_list_problems',
    label: 'List problems',
    route: 'GET /problems/list',
    description: 'List project and environment diagnostics.',
    properties: {
      flow: flowKey,
      executionId,
      severity: choice(['error', 'warning', 'info']),
      ...paging,
    },
  },
  {
    name: 'q3_get_problem',
    label: 'Read problem',
    route: 'GET /problems/get',
    description: 'Get one problem and the actions the user has for it.',
    properties: { problemId: text() },
    required: ['problemId'],
    wire: only('problemId'),
  },
  {
    name: 'q3_get_usage_summary',
    label: 'Check usage',
    route: 'GET /usage/getSummary',
    description: 'Get model cost totals for the session and project.',
    wire: nothing,
  },
  {
    name: 'q3_get_usage_breakdown',
    label: 'Break down usage',
    route: 'GET /usage/getBreakdown',
    description: 'Get model cost per step, Assistant and model.',
    properties: { scope },
    required: ['scope'],
    wire: only('scope'),
  },
  {
    name: 'q3_list_usage_calls',
    label: 'List model calls',
    route: 'GET /usage/listCalls',
    description: 'List metered model calls with tokens and cost.',
    properties: {
      scope,
      executionId,
      connectionId: text(),
      modelId: text(),
      group: object(
        { owner: choice(['assistant', 'step']), flow: flowKey, stepId },
        ['owner'],
        '{"owner":"assistant"} or {"owner":"step","flow":...,"stepId":...}.',
      ),
      ...paging,
    },
    required: ['scope'],
  },
  {
    name: 'q3_get_budget',
    label: 'Check budget',
    route: 'GET /usage/getBudget',
    description:
      'Get the Assistant or an execution model budget. Only the user increases it.',
    properties: {
      owner: choice(['assistant', 'execution']),
      executionId,
    },
    required: ['owner'],
  },
  {
    name: 'q3_get_quota',
    label: 'Check quota',
    route: 'GET /usage/getQuota',
    description: 'Get the provider quota state of a connection.',
    properties: { connectionId: text() },
    required: ['connectionId'],
    wire: only('connectionId'),
  },
  {
    name: 'q3_get_settings',
    label: 'Read settings',
    route: 'GET /settings/get',
    description:
      'Get one settings layer with its revision, values and effective sources. Read it before applying settings.',
    properties: { layer },
    required: ['layer'],
    wire: only('layer'),
  },
  {
    name: 'q3_validate_settings',
    label: 'Validate settings',
    route: 'POST /settings/validate',
    description:
      'Report diagnostics and executions made stale by proposed settings. Saves nothing.',
    properties: { layer, revision, edits: settingEdits },
    required: ['layer', 'revision', 'edits'],
  },
  {
    name: 'q3_list_connections',
    label: 'List connections',
    route: 'GET /connections/list',
    description:
      'List model connections and their status. Credentials are never returned.',
    wire: nothing,
  },
  {
    name: 'q3_list_models',
    label: 'List models',
    route: 'GET /connections/listModels',
    description: 'List the model references of one connection.',
    properties: { connectionId: text() },
    required: ['connectionId'],
    wire: only('connectionId'),
  },
  {
    name: 'q3_check_tools',
    label: 'Check tools',
    route: 'POST /tools/check',
    description:
      'Check tool availability of the selected flow. Only the user trusts external code.',
    wire: () => ({}),
  },
]

export function readDefinitions(): Definition[] {
  return reads.map(
    ({ route, wire, result, properties, required, ...rest }): Definition => ({
      ...rest,
      paged: true,
      ...(properties && { properties }),
      ...(required && { required }),
      async run(input, { call }) {
        const value = await call(route, wire ? wire(input) : input)
        return { value: result ? result(value) : value }
      },
    }),
  )
}
