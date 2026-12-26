import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { act } from 'react'
import type { ProjectClient } from '../../src/api/client'
import type { FlowKey } from '../../src/api/common'
import type { ToolCall } from '../../src/api/tools'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { openLiveToolProject } from '../fixtures/flows/uart/live-tool'
import { openTestProject } from '../fixtures/project'
import { openSettingsProject } from '../fixtures/settings'
import { definition } from '../fixtures/workflow'
import { setup } from '../integration/runtime-fixture'
import { disposeShell, projectManifest, renderShell } from './shell-fixture'

afterEach(disposeShell)

test('Tools removes only local settings on Apply and keeps inherited values', async () => {
  await using project = await openSettingsProject(true)
  const c = project.client
  const s = await renderShell(projectManifest(c), 115, 54)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click(`${cod.chevron_down} User`)
    await s.click('Project')
    await s.click('Tools')
    await s.click('sim')
    expect(s.screen()).toContain('SIM_MODE')
    expect(s.screen()).toContain('fast')
    expect(s.screen()).not.toContain('Setup script')
    await s.click('Advanced')
    expect(s.screen()).toContain('Setup script')
    expect(s.screen()).toContain('Cleared')
    await s.click('Delete')
    expect(s.screen()).toContain('Delete "sim" from Project?')
    await s.key('RETURN')
    expect(s.screen()).not.toContain('Delete tool')
    await s.key('RETURN')
    await s.key('ESCAPE')
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    const script = async () =>
      (await c.settings.get('project')).fields.find(
        (f) => f.path[1] === 'sim' && f.path[2] === 'setup_script',
      )
    expect((await script())?.value).toBeNull()
    expect(s.screen()).toContain('scripts/sim.sh')
    await s.click('Discard')
    expect(s.screen()).toContain('Cleared')
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    await s.click('  Apply  ', 3)
    await s.waitFor('Applied')
    expect((await script())?.value).toBeUndefined()
    expect((await script())?.inherited?.value).toBe('scripts/sim.sh')
    expect(s.screen()).not.toContain('Delete')
  } finally {
    await s.close()
  }
})

test('Check tools shows all outcomes from Flow and the palette without starting execution', async () => {
  await using project = await openUartAuthoringProject()
  const c = project.client
  let calls = 0
  c.tools.check = async () => {
    calls++
    return [
      { tool: 'lint', status: 'ready', stepIds: ['rtl.lint', 'rtl.build'] },
      { tool: 'verify', status: 'pending_worktree', stepIds: ['rtl.test'] },
      {
        tool: 'sim',
        status: 'blocked',
        reason: 'Missing simulator',
        stepIds: ['rtl.sim'],
      },
      {
        tool: 'syn',
        status: 'untrusted',
        source: 'setup.sh',
        revision: 'abc',
        stepIds: ['rtl.synth'],
      },
    ]
  }
  const execute = mock(c.execution.execute)
  c.execution.execute = execute
  const s = await renderShell(projectManifest(c), 115, 38)
  try {
    await s.key('F6')
    await s.frame()
    expect(s.screen().indexOf('Check tools')).toBeLessThan(
      s.screen().indexOf('Manage Flows'),
    )
    await s.click('Check tools')
    await s.frame()
    expect(calls).toBe(1)
    for (const label of [
      'Affected steps',
      'Ready',
      'rtl.lint, rtl.build',
      'Pending worktree',
      'Blocked',
      'Untrusted',
      'Missing simulator',
      'setup.sh',
    ])
      expect(s.screen()).toContain(label)
    await s.key('ESCAPE')
    expect(s.screen()).not.toContain('Affected steps')
    await s.key('p', true)
    for (const k of 'check') await s.key(k)
    await s.key('RETURN')
    await s.frame()
    expect(calls).toBe(2)
    expect(s.screen()).toContain('Affected steps')
    await s.click('Close')
    expect(s.screen()).not.toContain('Affected steps')
    expect(execute).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})
test('Fresh Shell shows unresolved parameters only for active STEP declarations', async () => {
  await using project = await openTestProject()
  const { client } = project
  const source = { kind: 'project' } as const
  const active = { source, id: 'active' }
  const excluded = { source, id: 'excluded' }
  const parameter = '{{report_path}}'
  for (const [flow, name] of [
    [active, 'Active'],
    [excluded, 'Excluded'],
  ] as const) {
    await client.workflow.createDefinition({
      key: { ...flow, kind: 'step' },
      content: definition(`params:
  enabled: {type: boolean, default: false}
  report_path: {type: string}
outputs:
  report:
    paths: ['${parameter}']
    when: 'enabled == true'`),
    })
    await client.workflow.createDefinition({
      key: { ...flow, kind: 'stage' },
      content: definition(`steps: [${flow.id}]`),
    })
    await client.workflow.createDefinition({
      key: { ...flow, kind: 'flow' },
      content: definition(`display_name: ${name}\nstages: [${flow.id}]`),
    })
  }
  const step = { ...active, kind: 'step' } as const
  const { path, content } = await client.workflow.getDefinition(step)
  // The disposable project intentionally has no Git working tree.
  const codes = async (flow: FlowKey) =>
    (await client.problems.list({ flow })).items.map(({ code }) => code)
  const initial = await renderShell(projectManifest(client), 160, 46)
  try {
    await initial.key('F6')
    await initial.click('Active')
    await initial.waitFor(/^.*Active/)
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual({
      ...active,
      kind: 'flow',
    })
    expect(await codes(active)).toEqual(['GIT_REPOSITORY_MISSING'])
  } finally {
    initial.close()
  }

  // Edit the disposable project while unmounted; verify discovery on a fresh
  // mount, not UI authoring or automatic refresh of an already-open Shell.
  await Bun.write(path, content.replace('default: false', 'default: true'))
  const s = await renderShell(projectManifest(client), 160, 46)
  try {
    await s.waitFor(/^.*Active/)
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual({
      ...active,
      kind: 'flow',
    })
    const message = `artifact parameter ${parameter} in active.active`
    const { items } = await client.problems.list({ flow: active })
    const problem = items.find(({ message: text }) => text.includes(message))
    if (!problem) throw Error('Missing active STEP artifact diagnostic')
    const detail = await client.problems.get(problem.id)
    expect(detail).toMatchObject({
      severity: 'error',
      scope: { flow: active },
      target: { kind: 'definition', definition: step },
      location: { path },
      actions: ['open_definition'],
    })
    await s.waitFor(`${cod.error} 2`)
    await s.click(cod.error)
    await s.waitFor(message)
    await s.click(message)
    await s.waitFor(path)
    await s.key('ESCAPE')

    await s.key('F6')
    await s.click('Excluded')
    await s.waitFor(/^.*Excluded/)
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual({
      ...excluded,
      kind: 'flow',
    })
    await s.waitFor(`${cod.error} 1`)
    await s.waitFor(message, false)
    expect(await codes(excluded)).toEqual(['GIT_REPOSITORY_MISSING'])
    const resolved = await client.workflow.resolveFlow(excluded)
    expect(resolved.stages[0]?.steps[0]).toMatchObject({
      id: 'excluded.excluded',
      outputs: [],
    })
  } finally {
    s.close()
  }
})

test('Selecting a flow exposes tool readiness before real Check tools without launching tasks', async () => {
  await using project = await openTestProject()
  const { client, home } = project
  const source = { kind: 'project' } as const
  const flow = { source, id: 'check' }
  const name = 'Preflight'
  const setupMarker = join(home, 'simulate-setup-ran')
  const failureMarker = join(home, 'sibling-setup-ran')
  const taskMarker = join(home, 'simulate-task-ran')
  const siblingTask = join(home, 'sibling-task-ran')
  const simulator = join(home, 'q3-fixture-simulator')
  const readyScript = join(home, 'simulate-setup.sh')
  const failingScript = join(home, 'sibling-setup.sh')
  // Provision only the disposable definitions, scripts and trust through
  // fixture setup and public APIs. Flow selection and checking use the TUI.
  await Bun.write(
    readyScript,
    `: > ${JSON.stringify(setupMarker)}\nexport PATH=${JSON.stringify(home)}:$PATH\n`,
  )
  await Bun.write(
    failingScript,
    `: > ${JSON.stringify(failureMarker)}\nexit 7\n`,
  )
  await symlink('/bin/touch', simulator)
  for (const [kind, id, body] of [
    ['step', 'simulate', 'tasks:\n  - run: {type: tool, tool: simulate}'],
    ['step', 'check', 'tasks:\n  - run: {type: tool, tool: sibling}'],
    ['stage', 'dv', 'steps: [simulate, check]'],
    ['flow', flow.id, `display_name: ${name}\nstages: [dv]`],
  ] as const)
    await client.workflow.createDefinition({
      key: { source, kind, id },
      content: definition(body),
    })
  const s = await renderShell(projectManifest(client), 150, 44)
  try {
    await s.key('F6')
    await s.click(name)
    await s.waitFor(new RegExp(`${cod.error} [1-9]`))
    await s.click(cod.error)
    await s.waitFor('No command configured for tool simulate')
    const problems = async () => (await client.problems.list({ flow })).items
    expect(await problems()).toContainEqual(
      expect.objectContaining({
        code: 'TOOL_BLOCKED',
        target: { kind: 'tool', tool: 'simulate' },
        scope: { flow, stepIds: ['dv.simulate'] },
      }),
    )
    expect((await client.execution.listExecutions({ flow })).items).toEqual([])

    const configure = async (
      edits: Parameters<typeof client.settings.apply>[0]['edits'],
    ) =>
      client.settings.apply({
        layer: 'user',
        revision: (await client.settings.get('user')).revision,
        edits,
      })
    async function trust(path: string) {
      const problem = (await problems()).find(
        ({ target }) => target.kind === 'source' && target.source === path,
      )
      if (problem?.target.kind !== 'source')
        throw Error(`Missing fixture trust diagnostic for ${path}`)
      await client.workspace.trustExternalSource(path, problem.target.revision)
    }
    await act(async () => {
      // Pre-authorize the simulator by absolute path without running it.
      // The final binding resolves the same executable by name via setup PATH.
      await configure([
        {
          op: 'set',
          path: ['tools', 'simulate', 'cmd'],
          value: `${JSON.stringify(simulator)} ${JSON.stringify(taskMarker)}`,
        },
      ])
      await trust(simulator)
      await configure([
        {
          op: 'set',
          path: ['tools', 'simulate', 'cmd'],
          value: `q3-fixture-simulator ${JSON.stringify(taskMarker)}`,
        },
        {
          op: 'set',
          path: ['tools', 'simulate', 'setup_script'],
          value: 'simulate-setup.sh',
        },
        {
          op: 'set',
          path: ['tools', 'sibling', 'cmd'],
          value: `/bin/touch ${JSON.stringify(siblingTask)}`,
        },
        {
          op: 'set',
          path: ['tools', 'sibling', 'setup_script'],
          value: 'sibling-setup.sh',
        },
      ])
      await trust(readyScript)
      await trust(failingScript)
    })
    await s.waitFor(/simulate.*Executable check requires/)
    expect(await problems()).toContainEqual(
      expect.objectContaining({
        code: 'TOOL_UNCHECKED',
        target: { kind: 'tool', tool: 'simulate' },
        scope: { flow, stepIds: ['dv.simulate'] },
      }),
    )
    for (const path of [setupMarker, failureMarker, taskMarker, siblingTask])
      expect(await Bun.file(path).exists()).toBe(false)

    await s.key('F6')
    await s.click('Check tools')
    await s.waitFor(/simulate[^\n]*Ready[^\n]*dv\.simulate/)
    await s.waitFor(/sibling[^\n]*Blocked[^\n]*dv\.check/)
    await s.waitFor(/setup.*(?:failed|exited)/i)
    for (const path of [setupMarker, failureMarker])
      expect(await Bun.file(path).exists()).toBe(true)
    for (const path of [taskMarker, siblingTask])
      expect(await Bun.file(path).exists()).toBe(false)
    expect((await client.execution.listExecutions({ flow })).items).toEqual([])
    expect((await client.tools.listHistory()).items).toEqual([])
  } finally {
    s.close()
  }
}, 15000)

test('Tools discards an unsaved tool without losing a separate draft', async () => {
  await using project = await openTestProject()
  const c = project.client
  const s = await renderShell(projectManifest(c), 90, 40)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('  2  ', 2)
    await s.key('3')
    await s.click('Tools')
    await s.click('New tool')
    await s.click('Tool ID')
    await s.key('t')
    await s.click('Add tool')
    await s.click('Delete')
    await s.key('TAB')
    await s.key('RETURN')
    expect(s.screen()).toContain('Tool ID')
    await s.click('Apply')
    await s.waitFor('Applied')
    const fields = (await c.settings.get('user')).fields
    expect(fields.some((f) => f.path[0] === 'tools' && f.path[1] === 't')).toBe(
      false,
    )
    expect(
      fields.find((f) => f.path[1] === 'max_parallel_worktrees')?.value,
    ).toBe(3)
  } finally {
    await s.close()
  }
})

test('Tool environment edits are scoped to one variable and reversible before Apply', async () => {
  await using project = await openSettingsProject(true)
  const c = project.client
  const s = await renderShell(projectManifest(c), 96, 40)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.frame()
    await s.click('Tools')
    await s.click('sim')
    await s.click('Variable name')
    await s.key('x')
    await s.click(' Add')
    expect(s.screen()).toContain('x *')
    const rows = s.screen().split('\n')
    const row = rows.findIndex(
      (line) => line.includes('x *') && line.includes('Unset'),
    )
    expect(row).toBeGreaterThan(0)
    await s.click('Unset', 2, row)
    await s.key('a')
    await s.click('Apply')
    await s.waitFor('Applied')
    const local = async () =>
      (await c.settings.get('user')).fields.filter(
        (f) =>
          f.path[1] === 'sim' && f.path[2] === 'env' && f.value !== undefined,
      )
    expect((await local()).map((f) => f.value)).toContain('a')
    await s.click(cod.close, 0, row)
    await s.click('Discard')
    expect((await local()).length).toBe(2)
    await s.click(cod.close, 0, row)
    await s.click('Apply')
    await s.waitFor('Applied')
    expect((await local()).map((f) => f.value)).toEqual(['fast'])
  } finally {
    await s.close()
  }
})

test('Task Manager keeps call identity when sorting and loads history on demand', async () => {
  await using project = await openLiveToolProject()
  const client = project.c
  const [first] = await client.tools.listCalls()
  if (!first) throw Error('Expected an active tool')
  const other = {
    ...first,
    id: 'other',
    worktree: '/work/second',
    cpuCores: 0,
    ramBytes: null,
  }
  const history = mock(client.tools.listHistory)
  const log = mock(client.tools.readLog)
  const send = mock(client.assistant.send)
  const c: ProjectClient = {
    ...client,
    tools: {
      ...client.tools,
      listCalls: async () => [
        other,
        { ...first, worktree: '/work/first', cpuCores: 2 },
      ],
      listHistory: history,
      readLog: (id, ...args) =>
        id === 'other'
          ? Promise.resolve({
              text: 'Second worktree output',
              previous: null,
              next: '1',
            })
          : log(id, ...args),
      getCall: async (id) =>
        id === 'other'
          ? {
              ...(await client.tools.getCall(first.id)),
              ...other,
              diagnostics: [
                {
                  severity: 'warning',
                  file: 'alu.sv',
                  line: 5,
                  message: 'Unused input',
                },
              ],
            }
          : client.tools.getCall(id),
    },
    assistant: {
      ...client.assistant,
      send,
    },
  }
  const s = await renderShell(projectManifest(c), 146, 40)
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.waitFor('second')
    expect(history).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
    expect(s.screen()).toContain('N/A')
    expect(s.screen()).toContain('0.00')
    await s.click('second')
    await s.waitFor('Second worktree output')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.waitFor(first.id)
    await s.key('ARROW_UP')
    await s.key('RETURN')
    await s.waitFor('Second worktree output')
    await s.click('CPU')
    const table = s.screen().split('CPU')[1] ?? ''
    expect(table).toContain('first')
    expect(table.indexOf('first')).toBeLessThan(table.indexOf('second'))
    expect(s.screen()).toContain('Second worktree output')
    await s.click('Details')
    await s.waitFor('/work/second')
    expect(s.screen()).toContain('warning: alu.sv: 5: Unused input')
    await act(async () => client.assistant.saveDraft('Inspect call'))
    await s.key('F7')
    await s.waitFor('Log time')
    await s.waitFor('Inspect call')
    const editor = () => s.ui.renderer.currentFocusedEditor
    expect(editor()?.id).toBe('assistant-prompt')
    expect(editor()?.plainText).toBe('Inspect call')
    await s.key('END')
    await s.key('x')
    expect(editor()?.plainText).toBe('Inspect callx')
    await s.key('RETURN')
    // The fixture-only call is visible in the TUI but absent from the server.
    await s.waitFor('Tool call not found.')
    expect(send).toHaveBeenCalledTimes(1)
    const request = send.mock.calls[0]?.[0]
    expect(request?.message).toBe('Inspect callx')
    expect(request?.context).toEqual({
      workbench: 'task_manager',
      toolCallId: 'other',
    })
    await s.click('History')
    await s.frame()
    expect(history).toHaveBeenCalledTimes(1)
    expect(s.screen()).not.toContain('/work/second')
  } finally {
    s.close()
    await client.close()
  }
})

test('Task Manager shows license wait time and distinguishes unavailable from zero I/O', async () => {
  await using project = await openLiveToolProject()
  const client = project.c
  const [running] = await client.tools.listCalls()
  if (!running) throw Error('Expected a running simulation')
  const base = await client.tools.getCall(running.id)
  // Inject reported values via the client contract, not the host sampler.
  const waiting = {
    ...base,
    id: 'license-wait-call',
    worktree: '/work/waiting',
    waitReason: 'License wait',
    statusAt: '2026-12-25T10:11:12.000Z',
    lastLogAt: '2026-12-25T09:08:07.000Z',
    readBytesPerSecond: null,
    writeBytesPerSecond: 0,
  }
  const c: ProjectClient = {
    ...client,
    tools: {
      ...client.tools,
      listCalls: async () => [running, waiting],
      getCall: async (id) =>
        id === waiting.id ? waiting : client.tools.getCall(id),
      readLog: async (id, ...args) =>
        id === waiting.id
          ? { text: '', previous: null, next: '0' }
          : client.tools.readLog(id, ...args),
    },
  }
  const s = await renderShell(projectManifest(c), 146, 56)
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.waitFor('License wait')
    const table = s.screen().split('\n')
    expect(table.find((row) => row.includes('Log time'))).toMatch(
      /\bRead\s+Write\s+Status\s+Updated\s+Log time\s*$/,
    )
    expect(table.find((row) => row.includes('waiting'))).toMatch(
      /\bwaiting\b.*\sN\/A\s+0B\/s\s+License wait\s+10:11:12\s+09:08:07\s*$/,
    )
    await s.click('waiting')
    await s.click('Details')
    await s.waitFor('Wait reason')
    const details = s.screen()
    expect(details).toMatch(/^\s*Call +license-wait-call *$/m)
    expect(details).toMatch(/^\s*Wait reason +License wait *$/m)
    expect(details).toMatch(/^ *Status at +2026-12-25T10:11:12\.000Z *$/m)
    expect(details).toMatch(/^ *Last log +2026-12-25T09:08:07\.000Z *$/m)
    expect(details).toMatch(/^ *Read +N\/A *$/m)
    expect(details).toMatch(/^ *Write +0B\/s *$/m)
  } finally {
    s.close()
    await client.close()
  }
})

test('Task Manager confirms an interrupt and opens the new call after Retry', async () => {
  const step = definition('tasks:\n  - verify: {type: tool, tool: lint}')
  const project = await setup(
    `/bin/sh -c 'checkout=$(basename "$PWD"); if test -e started; then echo "Retry log: $checkout"; else touch started; echo "Initial log: $checkout"; fi; exec /bin/sleep 60'`,
    '    cwd: .\nexecution:\n  max_parallel_worktrees: 2\n',
    step,
    step,
  )
  await using _cleanup = { [Symbol.asyncDispose]: project.close }
  const client = project.c
  await project.trust()
  const executionId = await project.start()
  const worktree = (call: ToolCall) => call.worktree.split('/').at(-1) ?? ''
  const log = (call: ToolCall, attempt: 'Initial' | 'Retry') =>
    `${attempt} log: ${worktree(call)}`
  async function live(retryOf?: string) {
    const signal = AbortSignal.timeout(8000)
    while (true) {
      const calls = await client.tools.listCalls({ signal }).catch((error) => {
        if (!signal.aborted) throw error
        return null
      })
      if (!calls || signal.aborted) break
      const ready = calls.filter(
        (call) =>
          call.executionId === executionId &&
          call.status === 'running' &&
          call.lastLogAt,
      )
      if (
        retryOf ? ready.some((c) => c.retryOf === retryOf) : ready.length === 2
      )
        return ready
      await Bun.sleep(25)
    }
    const state = await client.execution
      .getState(executionId, { signal: AbortSignal.timeout(1000) })
      .catch(() => undefined)
    const statuses = Object.entries(state?.steps ?? {}).map(
      ([step, { status, reason }]) => ({ step, status, reason }),
    )
    throw Error(
      `Timed out waiting for live calls and logs: ${state ? JSON.stringify(statuses) : 'execution state unavailable'}`,
    )
  }
  const calls = await live()
  const call = calls.find((c) => c.stepId === 'chip.chip')
  const peer = calls.find((c) => c.stepId === 'verify.verify')
  if (!call || !peer) throw Error('Missing the two independent lint calls')
  expect(peer.tool).toBe(call.tool)
  expect(peer.id).not.toBe(call.id)
  expect(worktree(peer)).not.toBe(worktree(call))
  const before = await client.tools.readLog(call.id)
  expect(before.text).toBe(`${log(call, 'Initial')}\n`)
  expect((await client.tools.readLog(peer.id)).text).toBe(
    `${log(peer, 'Initial')}\n`,
  )
  const interrupt = spyOn(client.tools, 'interrupt')
  const retry = spyOn(client.tools, 'retry')
  const s = await renderShell(projectManifest(client), 170, 40)
  const row = (call: ToolCall, status: string) =>
    new RegExp(
      `^ *${call.stepId.replace('.', '\\.')} +${call.tool} +${worktree(call).slice(0, 8)}[^\\n]*\\b${status}\\b`,
      'm',
    )
  async function open(call: ToolCall, status: string, text: string) {
    await s.waitFor(row(call, status))
    await s.click(worktree(call).slice(0, 8))
    await s.waitFor(call.id)
    await s.waitFor(text)
  }
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.waitFor(row(call, 'running'))
    await open(peer, 'running', log(peer, 'Initial'))
    expect(s.screen()).not.toContain(log(call, 'Initial'))
    await open(call, 'running', log(call, 'Initial'))
    expect(s.screen()).not.toContain(log(peer, 'Initial'))
    await s.click('Interrupt')
    expect(s.screen()).toContain('Cancel')
    await s.key('RETURN')
    expect(interrupt).not.toHaveBeenCalled()
    expect((await client.tools.getCall(call.id)).status).toBe('running')
    await s.click('Interrupt')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('Retry')
    expect(interrupt.mock.calls).toEqual([[call.id]])
    expect((await client.tools.getCall(call.id)).status).toBe('interrupted')
    expect(retry).not.toHaveBeenCalled()
    expect(['running', 'waiting', 'blocked']).toContain(
      (await client.execution.getState(executionId)).execution.status,
    )
    const expectPeerRunning = async () =>
      expect(await client.tools.getCall(peer.id)).toMatchObject({
        id: peer.id,
        status: 'running',
        retryOf: null,
        taskInvocationId: peer.taskInvocationId,
        worktree: peer.worktree,
      })
    await expectPeerRunning()
    expect((await client.tools.listCalls()).map(({ id }) => id).sort()).toEqual(
      [call.id, peer.id].sort(),
    )
    await s.click('Retry')
    const next = (await live(call.id)).find((c) => c.retryOf === call.id)
    if (!next) throw Error('Missing retry')
    await s.waitFor(next.id)
    await s.waitFor('Tool calls')
    expect(retry.mock.calls).toEqual([[call.id]])
    expect(next.id).not.toBe(call.id)
    expect(next).toMatchObject({
      retryOf: call.id,
      executionId: call.executionId,
      taskInvocationId: call.taskInvocationId,
      tool: call.tool,
      worktree: call.worktree,
    })
    await s.waitFor(row(next, 'running'))
    await s.waitFor(row(peer, 'running'))
    await s.waitFor(row(call, 'interrupted'), false)
    await s.waitFor(log(next, 'Retry'))
    expect(s.screen()).not.toContain(log(call, 'Initial'))
    expect(s.screen()).not.toContain(log(peer, 'Initial'))
    expect((await client.tools.readLog(next.id)).text).toBe(
      `${log(next, 'Retry')}\n`,
    )
    await expectPeerRunning()
    await s.click('History')
    await open(call, 'interrupted', log(call, 'Initial'))
    expect((await client.tools.readLog(call.id)).text).toBe(before.text)
    expect(s.screen()).not.toContain(log(next, 'Retry'))
    await s.click('Active')
    await open(next, 'running', log(next, 'Retry'))
    await s.waitFor(row(peer, 'running'))
    expect(s.screen()).not.toContain(log(call, 'Initial'))
    await expectPeerRunning()
  } finally {
    s.close()
    await client.close()
  }
}, 20000)

test('Task Manager revokes History Retry after an external retry without changing the selected log', async () => {
  await using project = await openLiveToolProject()
  const client = project.c
  const [running] = await client.tools.listCalls()
  if (!running) throw Error('Expected a running simulation')
  const original = await client.tools.interrupt(running.id)
  const peer: typeof original = {
    ...original,
    id: 'history-peer',
    stepId: 'history.peer',
    worktree: '/work/history-peer',
    actions: [],
  }
  const history = mock(
    async (...args: Parameters<typeof client.tools.listHistory>) => {
      const page = await client.tools.listHistory(...args)
      return { ...page, items: [...page.items, peer] }
    },
  )
  const log = mock(client.tools.readLog)
  const uiRetry = mock(client.tools.retry)
  const staleSuccess = Promise.withResolvers<typeof original>()
  const staleFailure = Promise.withResolvers<typeof original>()
  let hold: Promise<typeof original> | undefined
  let held = 0
  let failCurrent = false
  const observed: (typeof original)[] = []
  const snapshot = await client.getSnapshot()
  const validation = Promise.withResolvers<typeof snapshot>()
  let holdValidation = false
  let validationHeld = false
  let detailReads = 0
  let validationReads = 0
  const listeners = new Set<Parameters<ProjectClient['subscribe']>[0]>()
  const uiClient: ProjectClient = {
    ...client,
    subscribe(listener) {
      listeners.add(listener)
      const stop = client.subscribe(listener)
      return () => {
        listeners.delete(listener)
        stop()
      }
    },
    getSnapshot(options) {
      if (options?.signal) {
        validationReads++
        if (holdValidation) {
          holdValidation = false
          validationHeld = true
          return validation.promise
        }
      }
      return client.getSnapshot(options)
    },
    tools: {
      ...client.tools,
      listHistory: history,
      retry: uiRetry,
      getCall: async (id, options) => {
        if (id === peer.id) return peer
        if (id === original.id) detailReads++
        if (id === original.id && hold) {
          const reply = hold
          hold = undefined
          held++
          return reply
        }
        if (id === original.id && failCurrent)
          throw Error('Current read failed')
        const call = await client.tools.getCall(id, options)
        observed.push(call)
        return call
      },
      readLog: (id, ...args) =>
        id === peer.id
          ? Promise.resolve({
              text: 'Peer worktree history',
              previous: null,
              next: '1',
            })
          : log(id, ...args),
    },
  }
  const s = await renderShell(projectManifest(uiClient), 170, 40)
  try {
    await s.click('View')
    await s.click('Task Manager')
    await s.waitFor(original.stepId)
    expect(history).not.toHaveBeenCalled()
    await s.click('History')
    await s.waitFor('history.peer')
    expect(history).toHaveBeenCalledTimes(1)

    hold = staleSuccess.promise
    await s.click(original.stepId)
    expect(held, s.screen()).toBe(1)
    await s.click('history.peer')
    await s.waitFor('Peer worktree history')
    await act(async () => staleSuccess.resolve(original))
    await s.frame()
    expect(s.screen()).not.toContain('Retry')
    expect(s.screen()).toContain('Peer worktree history')

    hold = staleFailure.promise
    await s.click(original.stepId)
    expect(held, s.screen()).toBe(2)
    await s.click('history.peer')
    await s.waitFor('Peer worktree history')
    await act(async () => staleFailure.reject(Error('Superseded read')))
    await s.frame()
    expect(s.screen()).not.toContain('Unable to inspect this call.')
    failCurrent = true
    await s.click(original.stepId)
    await s.waitFor('Unable to inspect this call.')
    await s.waitFor('UART loopback frame 640')
    expect(s.screen()).not.toContain('Retry')
    failCurrent = false
    await s.click(original.stepId)
    await s.waitFor('Retry')
    expect(s.screen()).toContain(original.id)
    expect(history).toHaveBeenCalledTimes(1)
    const tailReads = () =>
      log.mock.calls.filter(
        ([id, request]) => id === original.id && request?.tail,
      ).length
    const tailsBeforeRetry = tailReads()
    const focused = s.ui.renderer.currentFocusedRenderable
    const beforeDetails = detailReads
    const beforeValidation = validationReads
    const sample = () => {
      for (const listener of listeners)
        listener({
          type: 'project.changed',
          revision: snapshot.revision,
          areas: ['tools', 'execution', 'usage'],
        })
    }
    holdValidation = true
    await act(async () => sample())
    await s.waitFor(() => validationHeld)
    for (let i = 0; i < 16; i++) {
      await act(async () => sample())
      await s.frame()
      expect(s.screen()).toContain('Retry')
      expect(s.ui.renderer.currentFocusedRenderable).toBe(focused)
    }
    expect(detailReads - beforeDetails).toBe(1)
    expect(validationReads - beforeValidation).toBe(1)
    await act(async () => validation.resolve(snapshot))
    await s.waitFor(() => validationReads >= beforeValidation + 2)
    expect(detailReads - beforeDetails).toBeLessThanOrEqual(3)
    expect(validationReads - beforeValidation).toBeLessThanOrEqual(3)
    expect(s.screen()).toContain('Retry')
    let retry!: Awaited<ReturnType<typeof client.tools.retry>>
    await act(async () => {
      retry = await client.tools.retry(original.id)
    })
    expect(retry.id).not.toBe(original.id)
    expect(retry.retryOf).toBe(original.id)
    expect(retry.worktree).toBe(original.worktree)
    expect(retry.taskInvocationId).toBe(original.taskInvocationId)
    await s.waitFor(() =>
      observed.some((call) => call.id === original.id && !call.actions.length),
    )
    await s.waitFor('Retry', false)
    expect(s.screen()).toContain(original.id)
    expect(s.screen()).toContain('UART loopback frame 640')
    expect(s.screen()).not.toContain(retry.id)
    expect(s.ui.renderer.currentFocusedRenderable).toBe(focused)
    expect(tailReads()).toBe(tailsBeforeRetry)
    expect(history).toHaveBeenCalledTimes(1)
    expect(uiRetry).not.toHaveBeenCalled()
    expect((await client.tools.listCalls()).map(({ id }) => id)).toContain(
      retry.id,
    )
  } finally {
    s.close()
  }
}, 20000)
