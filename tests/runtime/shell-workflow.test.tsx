import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { RGBA } from '@opentui/core'
import { act } from 'react'
import { routeManifest } from '../../.tcn-router/routes.generated'
import type { ProjectClient } from '../../src/api/client'
import { dependencyDiagram } from '../../src/tui/features/workflow/utils/dependency-diagram'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import {
  openUartAuthoringProject,
  uartFlow,
} from '../fixtures/flows/uart/authoring'
import { openTestProject } from '../fixtures/project'
import { definition } from '../fixtures/workflow'
import { disposeShell, projectManifest, renderShell } from './shell-fixture'

afterEach(disposeShell)

test('F6 can wrap from Manage Flows to the first flow after delayed discovery', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  await client.workflow.selectFlow({ source: { kind: 'user' }, id: 'quick' })
  const list = client.workflow.listFlows
  const late = Promise.withResolvers<void>()
  client.workflow.listFlows = async () => {
    await late.promise
    return list()
  }
  const s = await renderShell(projectManifest(client), 132, 32)
  try {
    await s.waitFor(/^.*Quick Check/)
    await s.key('F6')
    expect(s.screen()).toContain('Loading flows')
    expect(s.screen()).toContain('Manage Flows')
    await act(async () => late.resolve())
    await s.waitFor('project/uart')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.waitFor(/^.*ASIC Signoff/)
    expect((await client.getSnapshot()).selectedFlow?.flow.key.id).toBe(
      'signoff',
    )
  } finally {
    late.resolve()
    s.close()
  }
})

test('F6 refreshes flows and pauses only after confirming a switch', async () => {
  await using project = await openUartAuthoringProject('unstarted')
  const { client } = project
  const quick = { source: { kind: 'user' }, id: 'quick' } as const
  const stage = { kind: 'stage', source: quick.source, id: 'checks' } as const
  const seed = 'checks.seed'
  const consumer = 'checks.consume'
  const marker = 'Quick Check input only'
  for (const [id, content] of [
    [
      'seed',
      `display_name: Seed Quick Check
gate: manual
outputs: {seed: {paths: [seed.txt]}}
tasks:
  - seed: {type: tool, tool: quick-seed, write: [seed]}`,
    ],
    [
      'consume',
      `display_name: Read Quick Check
gate: manual
inputs: [seed]
outputs: {checked: {paths: [checked.txt]}}
tasks:
  - consume: {type: tool, tool: quick-consume, read: [seed], write: [checked]}
pass:
  - {kind: exists, artifact: checked}`,
    ],
  ] as const) {
    await client.workflow.createDefinition({
      key: { kind: 'step', source: quick.source, id },
      content: definition(content),
    })
  }
  const checks = await client.workflow.getDefinition(stage)
  await client.workflow.saveDefinition({
    key: stage,
    revision: checks.revision,
    content: checks.content.replace(
      'steps: [syntax]',
      'steps: [seed, consume]',
    ),
  })
  await client.settings.apply({
    layer: 'project',
    revision: (await client.settings.get('project')).revision,
    edits: [
      {
        op: 'set',
        path: ['tools', 'spec', 'cmd'],
        value: `/bin/sh -c 'echo UART running; exec /bin/sleep 60'`,
      },
    ],
  })
  await client.settings.apply({
    layer: 'user',
    revision: (await client.settings.get('user')).revision,
    edits: [
      {
        op: 'set',
        path: ['tools', 'quick-seed', 'cmd'],
        value: `/bin/sh -c 'echo "${marker}" > seed.txt'`,
      },
      { op: 'set', path: ['tools', 'quick-seed', 'cwd'], value: '.' },
      {
        op: 'set',
        path: ['tools', 'quick-consume', 'cmd'],
        value: `/bin/sh -c 'grep -Fx "${marker}" seed.txt && cp seed.txt checked.txt'`,
      },
      { op: 'set', path: ['tools', 'quick-consume', 'cwd'], value: '.' },
    ],
  })
  for (const check of await client.tools.check()) {
    if (check.status === 'untrusted')
      await client.workspace.trustExternalSource(check.source, check.revision)
  }
  async function observe<T>(
    label: string,
    read: (signal: AbortSignal) => Promise<T | undefined>,
  ) {
    const signal = AbortSignal.timeout(5000)
    while (!signal.aborted) {
      const value = await read(signal)
      if (value !== undefined) return value
      await Bun.sleep(25)
    }
    throw Error(`Timed out waiting for ${label}`)
  }
  const planA = await client.execution.preview({ flow: uartFlow })
  const started = await client.execution.execute({ previewId: planA.id })
  expect(started.outcome).toBe('started')
  const a = started.executionId
  const activeCall = await observe(
    'running UART Specification tool',
    async (signal) =>
      (await client.tools.listCalls({ signal })).find(
        (call) =>
          call.executionId === a &&
          call.stepId === 'rtl.spec' &&
          call.status === 'running' &&
          call.lastLogAt,
      ),
  )
  const list = mock(client.workflow.listFlows)
  const pause = mock(client.execution.pause)
  const select = mock(client.workflow.selectFlow)
  client.workflow.listFlows = list
  client.execution.pause = pause
  client.workflow.selectFlow = select
  const preview = spyOn(client.execution, 'preview')
  const execute = spyOn(client.execution, 'execute')
  async function expectNoQuickRun() {
    expect(execute).not.toHaveBeenCalled()
    expect(
      (await client.execution.listExecutions({ flow: quick })).items,
    ).toEqual([])
  }
  const s = await renderShell(projectManifest(client), 132, 32)
  try {
    await s.waitFor(/^.*UART Design Flow/)
    await s.key('F6')
    await s.waitFor('Quick Check')
    expect(s.screen().indexOf('Manage Flows')).toBeGreaterThan(
      s.screen().indexOf('ASIC Signoff'),
    )
    await s.click('Quick Check')
    await s.click('Cancel')
    expect(pause).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    const stillA = await client.getSnapshot()
    expect(stillA.selectedFlow?.flow.key).toMatchObject(uartFlow)
    expect(stillA.execution?.execution).toMatchObject({
      id: a,
      status: 'running',
    })
    expect((await client.tools.getCall(activeCall.id)).status).toBe('running')
    await expectNoQuickRun()
    await s.click('UART Design Flow')
    expect(list).toHaveBeenCalledTimes(2)
    await s.click('Quick Check')
    await s.click('Pause and switch')
    await s.waitFor(/^.*Quick Check/)
    expect(pause.mock.calls).toEqual([[a]])
    expect(select.mock.calls).toEqual([[quick]])
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toMatchObject(
      quick,
    )
    expect((await client.execution.getState(a)).execution.status).toBe('paused')
    expect(preview).not.toHaveBeenCalled()
    await expectNoQuickRun()

    await s.key('p', true)
    await s.click('Execute')
    await s.waitFor('Execute — Quick Check')
    await s.waitFor(/Seed Quick Check +.*Run +.*Manual/)
    await s.waitFor(/Read Quick Check +.*Run +.*Manual/)
    const confirm = () =>
      s.ui.renderer.root.findDescendantById('execute-confirm')
    await s.waitFor(() => confirm()?.focusable === true)
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({ flow: expect.objectContaining(quick) }),
      expect.anything(),
    )
    expect((await client.execution.getState(a)).execution.status).toBe('paused')
    await expectNoQuickRun()
    const button = confirm()
    if (!button) throw Error('Missing Quick Check Execute confirmation')
    await act(async () => {
      await s.ui.mockMouse.click(button.screenX + 1, button.screenY)
    })
    const b = await observe(
      'new Quick Check execution',
      async (signal) =>
        (await client.execution.listExecutions({ flow: quick }, { signal }))
          .items[0],
    )
    expect(execute).toHaveBeenCalledTimes(1)
    expect(b.id).not.toBe(a)
    expect(b.flow).toMatchObject(quick)
    const graph = await client.execution.getResolvedFlow(b.id)
    expect(
      graph.stages.flatMap(({ steps }) => steps.map(({ id }) => id)),
    ).toEqual([seed, consumer])
    expect(graph.dependencies).toContainEqual({
      from: seed,
      to: consumer,
      reason: 'artifact',
      artifactId: 'seed',
    })
    async function waitingRun(stepId: typeof seed | typeof consumer) {
      return observe(`Quick Check gate for ${stepId}`, async (signal) => {
        const { steps } = await client.execution.getState(b.id, { signal })
        const step = steps[stepId]
        return step?.status === 'waiting'
          ? (step.currentRunId ?? undefined)
          : undefined
      })
    }
    const seedRun = await waitingRun(seed)
    expect(
      (await client.execution.getState(b.id)).steps[consumer]?.currentRunId,
    ).toBeNull()
    await act(async () => {
      const result = await client.review.getResult({ stepRunId: seedRun })
      await client.review.approve(result.ref)
    })
    const consumerRun = await waitingRun(consumer)
    const result = await client.review.getResult({ stepRunId: consumerRun })
    expect(await client.review.getChecks(result.ref)).toContainEqual(
      expect.objectContaining({
        check: { kind: 'exists', artifact: 'checked', onFail: 'fail' },
        status: 'passed',
      }),
    )
    const call = (await client.tools.listHistory()).items.find(
      (item) => item.executionId === b.id && item.stepId === consumer,
    )
    if (!call) throw Error('Missing Quick Check consumer call')
    expect((await client.tools.readLog(call.id)).text).toBe(`${marker}\n`)
    const prior = { id: a, flow: uartFlow, status: 'superseded' }
    expect((await client.execution.getState(a)).execution).toMatchObject(prior)
    expect(
      (await client.execution.listExecutions({ flow: uartFlow })).items,
    ).toContainEqual(expect.objectContaining(prior))
    expect((await client.tools.readLog(activeCall.id)).text).toBe(
      'UART running\n',
    )
  } finally {
    s.close()
  }
}, 25000)

test('Invalid flow remains selected after reopening and cannot execute', async () => {
  await using project = await openTestProject()
  const flow = { source: { kind: 'project' }, id: 'bad' } as const
  const dir = join(project.root, '.q3studio', 'flows', flow.id)
  await mkdir(dir, { recursive: true })
  await Bun.write(
    join(dir, 'FLOW.md'),
    definition('display_name: Bad\nstages: [missing-stage]'),
  )
  async function verify(client: ProjectClient, select: boolean) {
    const preview = spyOn(client.execution, 'preview')
    const execute = spyOn(client.execution, 'execute')
    const s = await renderShell(projectManifest(client), 132, 32)
    try {
      if (select) {
        await s.key('F6')
        await s.waitFor('Bad · project/bad')
        await s.click('Bad · project/bad')
        await s.waitFor('Flow selection')
        await s.waitFor('missing-stage')
        await s.click('Close')
      }
      await s.waitFor(
        (frame) =>
          frame.split('\n')[0]?.includes(`${cod.type_hierarchy} Bad `) ?? false,
      )
      const snapshot = await client.getSnapshot()
      expect(snapshot.selectedFlow?.flow.key).toMatchObject(flow)
      const validation = snapshot.selectedFlow?.validation
      expect(validation?.valid).toBe(false)
      expect(validation?.diagnostics[0]?.message).toContain('missing-stage')
      await s.key('p', true)
      await s.waitFor('Search commands')
      await act(async () => {
        s.ui.renderer.currentFocusedEditor?.insertText('Execute')
      })
      await s.waitFor('No matching commands')
      await s.key('RETURN')
      expect(preview).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect((await client.execution.listExecutions({ flow })).items).toEqual(
        [],
      )
      if (select) {
        await expect(client.execution.preview({ flow })).rejects.toMatchObject({
          code: 'VALIDATION_ERROR',
          message: validation?.diagnostics[0]?.message,
        })
        expect(execute).not.toHaveBeenCalled()
        expect((await client.execution.listExecutions({ flow })).items).toEqual(
          [],
        )
      }
    } finally {
      s.close()
    }
  }
  await verify(project.client, true)
  await verify(await project.reopen(), false)
}, 12000)

test('a pause conflict leaves the original flow selected and never attempts the switch', async () => {
  await using project = await openUartAuthoringProject(true)
  const { client } = project
  const select = mock(client.workflow.selectFlow)
  client.workflow.selectFlow = select
  client.execution.pause = async () => {
    throw Error('Execution changed before pause')
  }
  const s = await renderShell(projectManifest(client), 132, 32)
  try {
    await s.key('F6')
    await s.click('Quick Check')
    await s.click('Pause and switch')
    await s.waitFor('Execution changed before pause')
    await s.key('ESCAPE')
    expect(s.screen().split('\n')[0]).toContain('UART Design Flow')
    expect(select).not.toHaveBeenCalled()
  } finally {
    s.close()
  }
})

test('read-only Flow selector keeps Manage Flows available without switching', async () => {
  await using project = await openUartAuthoringProject()
  const client = await project.connect()
  const select = mock(client.workflow.selectFlow)
  const pause = mock(client.execution.pause)
  client.workflow.selectFlow = select
  client.execution.pause = pause
  const s = await renderShell(projectManifest(client), 122, 32)
  try {
    await s.key('F6')
    await s.waitFor('Read-only')
    const check = mock(client.tools.check)
    client.tools.check = check
    await s.click('Check tools')
    expect(check).not.toHaveBeenCalled()
    await s.click('Quick Check')
    await s.click('Manage Flows')
    await s.waitFor('uart/FLOW.md')
    expect(select).not.toHaveBeenCalled()
    expect(pause).not.toHaveBeenCalled()
  } finally {
    s.close()
  }
})

test('Flow Manager browses definitions without selecting another execution flow', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const before = (await client.getSnapshot()).selectedFlow
  const s = await renderShell(projectManifest(client), 150, 36)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('uart/FLOW.md')
    await s.click(`${cod.chevron_down} Project`)
    expect(s.screen().split('\n').slice(1).join('\n')).not.toContain(
      `${cod.type_hierarchy} UART Design Flow`,
    )
    await s.click('Quick Check')
    await s.waitFor('quick/FLOW.md')
    await s.key('ARROW_LEFT')
    await s.key('RETURN')
    expect(s.screen()).not.toContain(`${cod.type_hierarchy} Quick Check`)
    await s.key('RETURN')
    await s.click('Quick Check')
    expect(s.screen()).toContain('quick/FLOW.md')
    await s.click('ASIC Signoff')
    await s.waitFor('read-only')
    await s.click('Flows')
    await s.click('Steps')
    await s.frame()
    await s.click('Static Timing')
    await s.waitFor('sta/STEP.md')
    expect(s.screen()).not.toContain('Dependencies')
    await s.click(cod.close)
    expect(s.screen()).not.toContain('Sites / silicon')
    await s.click('View')
    await s.click('Explorer')
    expect(s.screen()).toContain('Sites / Project / silicon')
    expect((await client.getSnapshot()).selectedFlow).toEqual(before)
  } finally {
    s.close()
  }
})

test('Flow Manager opens from the title bar with an empty project', async () => {
  const s = await renderShell(routeManifest, 90, 24)
  try {
    await s.click('Flow')
    await s.waitFor('No flows found.')
    await s.click('Manage Flows')
    await s.waitFor('Select a definition.')
    expect(s.screen()).toContain('No flows found.')
    expect(s.screen()).not.toContain('Overview')
    expect(s.screen()).toContain('Select a definition.')
    await s.click('Problems')
    expect(s.screen()).toContain('No problems to display.')
    await s.click('Details')
    await s.click('Flows')
    await s.key('ARROW_DOWN')
    await s.key('RETURN')
    await s.frame()
    expect(s.screen()).toContain('No stages found.')
  } finally {
    s.close()
  }
})

test('Definition editor colors YAML, retains unsaved edits and protects site files', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('name: UART')
    expect(s.screen()).toMatch(/1 +---/)
    await s.click('name: UART')
    const editor = () => s.ui.renderer.currentFocusedEditor
    const initial = editor()?.plainText
    expect(initial).toContain('name: UART')
    for (let i = 0; i < 80 && !editor()?.getLineHighlights(1).length; i++) {
      await act(async () => {
        await Bun.sleep(50)
      })
    }
    expect(editor()?.getLineHighlights(1).length).toBeGreaterThan(0)
    await s.frame()
    const spans = s.ui.captureSpans().lines.flatMap((line) => line.spans)
    expect(
      spans.some(
        (span) =>
          span.text.includes('display_name') &&
          span.fg.equals(RGBA.fromHex('#7aa2f7')),
      ),
    ).toBe(true)
    expect(
      spans.some(
        (span) =>
          span.text.includes('UART') && span.fg.equals(RGBA.fromHex('#9ece6a')),
      ),
    ).toBe(true)
    await s.key('x')
    const edited = editor()?.plainText
    expect(edited).not.toBe(initial)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.click('Quick Check')
    await s.waitFor('quick/FLOW.md')
    expect(s.screen()).not.toContain('* quick/FLOW.md')
    await s.click('UART Design Flow', 1, 1)
    await s.waitFor('* uart/FLOW.md')
    await s.click('stages:')
    expect(editor()?.plainText).toBe(edited)
    await s.click('ASIC Signoff')
    await s.click('name: ASIC')
    const locked = editor()?.plainText
    expect(locked).toContain('ASIC Signoff')
    await s.key('x')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText('blocked')
    })
    await s.frame()
    expect(editor()?.plainText).toBe(locked)
  } finally {
    s.close()
  }
}, 20000)

test('Definition editor previews unsaved content, saves explicitly and jumps to invalid YAML', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 160, 40)
  const key = { kind: 'flow', id: 'uart', source: { kind: 'project' } } as const
  const saved = () => client.workflow.getDefinition(key)
  const original = await saved()
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Expected focused editor')
    const content =
      '---\ndisplay_name: Logic only\nstages: [rtl]\nschema_version: 1\nversion: 1.0.0\ndescription: Example\n---\n'
    await act(async () => {
      editor.setText(content)
      await Bun.sleep(280)
    })
    await s.waitFor(/Stages\s+\S*1 item/)
    expect(s.screen()).not.toContain('dv.lint')
    expect((await saved()).content).toBe(original.content)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.key('s', true)
    await s.waitFor(/│ uart\/FLOW\.md/)
    expect((await saved()).content).toBe(content)
    expect(s.screen()).not.toContain('* uart/FLOW.md')
    await act(async () => {
      editor.setText(
        '---\ndisplay_name: Broken\nstages: []\nschema_version: 1\nversion: 1.0.0\ndescription: Example\n---\n',
      )
    })
    await s.frame()
    await s.click('Save')
    await s.waitFor('Invalid')
    expect(s.screen()).toContain('stages must NOT have fewer')
    expect((await saved()).content).toBe(content)
    await s.click('uart/FLOW.md:3')
    expect(s.ui.renderer.currentFocusedEditor?.logicalCursor.row).toBe(2)
    expect(editor.plainText).toContain('Broken')
  } finally {
    s.close()
  }
}, 20000)

test('Inline flow diagnostics open the exact dirty step source and ignore superseded lookups', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const stepKey = {
    kind: 'step',
    id: 'generate',
    source: { kind: 'project' },
  } as const
  const flowKey = {
    kind: 'flow',
    id: 'uart',
    source: { kind: 'project' },
  } as const
  const step = await client.workflow.getDefinition(stepKey)
  const flow = await client.workflow.getDefinition(flowKey)
  const sibling = await client.workflow.createDefinition({
    key: { ...stepKey, source: { kind: 'user' } },
    content: definition('display_name: User Generator'),
  })
  const originalSelection = (await client.getSnapshot()).selectedFlow?.flow.key
  const stepDraft = step.content.replace('model: demo/uart', 'model: @invalid')
  const flowDraft = `${flow.content}\nDraft flow notes.\n`
  const editedFlowDraft = `${flowDraft}More unsaved notes.\n`
  const result = await client.workflow.previewFlow({
    flow: flowKey,
    drafts: [{ key: stepKey, content: stepDraft }],
  })
  const location = result.diagnostics.find(
    (diagnostic) => diagnostic.location?.path === step.path,
  )?.location
  if (!location?.line || !location.column)
    throw Error('Expected a referenced step diagnostic with coordinates')
  const expectedOffset =
    stepDraft
      .split('\n')
      .slice(0, location.line - 1)
      .join('\n').length +
    (location.line > 1 ? 1 : 0) +
    location.column -
    1
  const lateSuccess = Promise.withResolvers<typeof step>()
  const lateFailure = Promise.withResolvers<typeof step>()
  const get = client.workflow.getDefinition
  const reads: string[] = []
  let held: Promise<typeof step> | undefined
  client.workflow.getDefinition = (key) => {
    if (key.kind === stepKey.kind && key.id === stepKey.id && held) {
      expect(key).toEqual(stepKey)
      const pending = held
      held = undefined
      reads.push(key.source.kind)
      return pending
    }
    return get(key)
  }
  const saveDefinition = spyOn(client.workflow, 'saveDefinition')
  const createDefinition = spyOn(client.workflow, 'createDefinition')
  const selectFlow = spyOn(client.workflow, 'selectFlow')
  const s = await renderShell(projectManifest(client), 180, 50)
  const editor = () => s.ui.renderer.currentFocusedEditor
  async function edit(label: string, content: string) {
    await s.click(label)
    const node = editor()
    if (!node) throw Error(s.screen())
    await act(async () => node.setText(content))
  }
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('name: UART')
    await edit('name: UART', flowDraft)
    await s.waitFor('* uart/FLOW.md')
    await s.click('Flows')
    await s.click('Steps')
    await s.click('RTL Generation')
    await s.waitFor('model: demo/uart')
    await edit('model: demo/uart', stepDraft)
    await s.waitFor('* generate/STEP.md')
    await s.click('Problems')
    await s.click(`generate/STEP.md:${location.line}`)
    expect(editor()?.plainText).toBe(stepDraft)
    expect(editor()?.cursorOffset).toBe(expectedOffset)
    await s.click('Steps')
    await s.click('Flows')
    await s.waitFor('* uart/FLOW.md')
    const affected = `Project / generate/STEP.md:${location.line}`
    await s.waitFor(affected)

    await s.click('name: UART')
    const flowEditor = editor()
    if (!flowEditor) throw Error(s.screen())
    const rows = s.screen().split('\n')
    const y = rows.findIndex((row) => row.includes(affected))
    const row = rows[y]
    if (!row) throw Error(s.screen())
    const x = Bun.stringWidth(row.slice(0, row.indexOf(affected))) + 1
    await act(async () => {
      flowEditor.setText(editedFlowDraft)
      await s.ui.mockMouse.click(x, y)
    })
    await s.waitFor('The diagnostic source has changed.')
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.waitFor('The diagnostic source has changed.', false)
    await s.waitFor(affected)

    held = lateSuccess.promise
    await s.click(affected)
    expect(reads).toEqual(['project'])
    held = lateFailure.promise
    await s.click(affected)
    expect(reads).toEqual(['project', 'project'])
    await s.click(affected)
    await s.waitFor('* generate/STEP.md')
    expect(editor()?.plainText).toBe(stepDraft)
    expect(editor()?.cursorOffset).toBe(expectedOffset)
    expect(s.screen()).toContain('Flow Manager › Definition source')
    await act(async () => {
      lateSuccess.resolve(step)
      lateFailure.reject(Error('Superseded source lookup'))
    })
    await s.frame()
    expect(s.screen()).not.toContain('Unable to open the diagnostic source.')
    expect(editor()?.plainText).toBe(stepDraft)
    expect(editor()?.cursorOffset).toBe(expectedOffset)

    await s.click('User Generator')
    await s.waitFor('display_name: User Generator')
    await s.click('display_name: User Generator')
    expect(editor()?.plainText).toBe(sibling.content)
    await s.click('Steps')
    await s.click('Flows')
    await s.waitFor('* uart/FLOW.md')
    await s.click('name: UART')
    expect(editor()?.plainText).toBe(editedFlowDraft)
    expect(await client.workflow.getDefinition(stepKey)).toEqual(step)
    expect(await client.workflow.getDefinition(flowKey)).toEqual(flow)
    expect(await client.workflow.getDefinition(sibling.key)).toEqual(sibling)
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual(
      originalSelection,
    )
    expect(saveDefinition).not.toHaveBeenCalled()
    expect(createDefinition).not.toHaveBeenCalled()
    expect(selectFlow).not.toHaveBeenCalled()
  } finally {
    s.close()
  }
}, 20000)

test('Inline diagnostics route to a new unsaved source before its first save', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const key = {
    kind: 'step',
    id: 'draft_target',
    source: { kind: 'project' },
  } as const
  const sibling = await client.workflow.createDefinition({
    key: { ...key, source: { kind: 'user' } },
    content: definition('display_name: Saved User Target'),
  })
  await client.workflow.createDefinition({
    key: { kind: 'stage', id: 'draft_stage', source: { kind: 'project' } },
    content: definition('steps: [draft_target]'),
  })
  await client.workflow.createDefinition({
    key: { kind: 'flow', id: 'draft_flow', source: { kind: 'project' } },
    content: definition(
      'display_name: Draft Routing Flow\nstages: [draft_stage]',
    ),
  })
  const content = '---\ndisplay_name: @invalid\n---\n'
  const exists = async () =>
    (await client.workflow.listDefinitions('step')).some(
      (item) => item.key.id === key.id && item.key.source.kind === 'project',
    )
  const s = await renderShell(projectManifest(client), 180, 50)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Steps')
    await s.click('New')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText(key.id)
    })
    await s.click('Open draft')
    await s.waitFor('* draft_target/STEP.md')
    await s.click('schema_version')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error(s.screen())
    await act(async () => editor.setText(content))
    await s.click('Problems')
    await s.click('draft_target/STEP.md:2')
    expect(s.ui.renderer.currentFocusedEditor?.cursorOffset).toBe(
      content.indexOf('@'),
    )
    await s.click('Steps')
    await s.click('Flows')
    await s.click('Draft Routing Flow')
    await s.click('Project / draft_target/STEP.md:2')
    await s.waitFor('* draft_target/STEP.md')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(content)
    expect(s.ui.renderer.currentFocusedEditor?.cursorOffset).toBe(
      content.indexOf('@'),
    )
    expect(await exists()).toBe(false)
    await s.click(cod.ellipsis)
    await s.click('Discard draft')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('* draft_target/STEP.md', false)
    await s.click('Saved User Target')
    await s.waitFor('display_name: Saved User Target')
    expect(await client.workflow.getDefinition(sibling.key)).toEqual(sibling)
    expect(await exists()).toBe(false)

    const persisted = await client.workflow.createDefinition({
      key,
      content: definition('display_name: Saved Project Target'),
    })
    await Bun.write(persisted.path, content)
    await s.click('Steps')
    await s.click('Flows')
    await s.click('Draft Routing Flow')
    await s.click('Project / draft_target/STEP.md:2')
    await s.waitFor('display_name: @invalid')
    expect(s.ui.renderer.currentFocusedEditor?.cursorOffset).toBe(
      content.indexOf('@'),
    )
    const stageKey = {
      kind: 'stage',
      id: 'draft_stage',
      source: { kind: 'project' },
    } as const
    const stage = await client.workflow.getDefinition(stageKey)
    await client.workflow.saveDefinition({
      key: stageKey,
      revision: stage.revision,
      content: definition('steps: [spec]'),
    })
    await s.click(cod.ellipsis)
    await s.click('Delete')
    await s.waitFor('Delete this definition')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('display_name: @invalid', false)
    expect(await exists()).toBe(false)
    await s.click('Saved User Target')
    await s.waitFor('display_name: Saved User Target')
  } finally {
    s.close()
  }
}, 20000)

test('Inline diagnostics reject stale saved coordinates and validation against a different draft', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const key = {
    kind: 'step',
    id: 'generate',
    source: { kind: 'project' },
  } as const
  const step = await client.workflow.getDefinition(key)
  const invalid = step.content.replace('model: demo/uart', 'model: @invalid')
  await Bun.write(step.path, invalid)
  const s = await renderShell(projectManifest(client), 180, 50)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Problems')
    await s.waitFor('Project / generate/STEP.md:')
    await Bun.write(step.path, invalid.replace('@invalid', '@different'))
    await s.click('Project / generate/STEP.md:')
    await s.waitFor('The diagnostic source has changed.')
    expect(s.screen()).toContain('uart/FLOW.md')

    await s.click('Flows')
    await s.click('Steps')
    await s.click(`${cod.symbol_method} generate`)
    await s.click('model: @different')
    const stepEditor = s.ui.renderer.currentFocusedEditor
    if (!stepEditor) throw Error(s.screen())
    const repaired = `${step.content}\nUnsaved step repair.\n`
    await act(async () => stepEditor.setText(repaired))
    await s.waitFor('* generate/STEP.md')
    await s.click('Steps')
    await s.click('Flows')
    await s.waitFor('rtl.generate')
    await s.click('name: UART')
    const flowEditor = s.ui.renderer.currentFocusedEditor
    if (!flowEditor) throw Error(s.screen())
    await act(async () =>
      flowEditor.setText(`${flowEditor.plainText}\nDraft notes.\n`),
    )
    await s.waitFor('* uart/FLOW.md')
    await s.click('Save')
    await s.click('Project / generate/STEP.md:')
    await s.waitFor('The diagnostic source has changed.')
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.click('Flows')
    await s.click('Steps')
    await s.click(`${cod.symbol_method} generate`)
    await s.click('model: demo/uart')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(repaired)
    expect((await client.workflow.getDefinition(key)).content).toContain(
      'model: @different',
    )
  } finally {
    s.close()
  }
}, 20000)

test('Flow Manager refreshes the same site key and re-previews an open Project parent', async () => {
  await using project = await openUartAuthoringProject()
  const { client, root, home } = project
  const upstream = join(root, 'upstream')
  async function updateSite() {
    const site = (await client.workflow.listSites()).find(
      (item) => item.id === 'silicon' && item.scope === 'project',
    )
    if (!site) throw Error('Missing site fixture')
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-qam',
        'Update site fixture',
      ],
      {
        cwd: upstream,
        env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
      },
    )
    await act(async () =>
      client.workflow.changeSite({
        action: 'update',
        scope: site.scope,
        id: site.id,
        commit: site.commit,
        version: 'main',
      }),
    )
  }
  const parent = await client.workflow.createDefinition({
    key: { kind: 'flow', id: 'site_parent', source: { kind: 'project' } },
    content: definition('display_name: Project Site Parent\nstages: [closure]'),
  })
  const selectedFlow = (await client.getSnapshot()).selectedFlow?.flow.key
  const key = {
    kind: 'step',
    id: 'sta',
    source: { kind: 'site', siteId: 'project:silicon' },
  } as const
  const original = await client.workflow.getDefinition(key)
  const s = await renderShell(projectManifest(client), 160, 42)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error(s.screen())
    const draft = `${editor.plainText}\nKeep unrelated draft.\n`
    await act(async () => editor.setText(draft))
    await s.waitFor('* uart/FLOW.md')
    await s.click('Flows')
    await s.click('Steps')
    await s.click('Static Timing')
    await s.waitFor('display_name: Static Timing')
    const replacement = original.content.replace(
      'Static Timing',
      'Timing Reloaded',
    )
    await Bun.write(join(upstream, 'steps/sta/STEP.md'), replacement)
    await updateSite()
    await s.waitFor('display_name: Timing Reloaded')
    expect(s.screen()).toContain('sta/STEP.md')
    await s.click('display_name: Timing Reloaded')
    await s.key('x')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(replacement)
    await s.click('Steps')
    await s.click('Flows')
    await s.waitFor('* uart/FLOW.md')
    await s.click('name: UART')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(draft)

    await s.click('Project Site Parent')
    await s.waitFor('closure.sta')
    await s.click('display_name: Project Site Parent')
    const parentEditor = s.ui.renderer.currentFocusedEditor
    if (!parentEditor) throw Error(s.screen())
    const parentDraft = `${parent.content}\nKeep the Project parent open.\n`
    await act(async () => parentEditor.setText(parentDraft))
    await s.waitFor('* site_parent/FLOW.md')
    const stagePath = join(upstream, 'stages/closure/STAGE.md')
    await Bun.write(
      stagePath,
      definition('display_name: Timing Closure\nsteps: [{sta: {as: retimed}}]'),
    )
    await updateSite()
    await s.waitFor('closure.retimed')
    expect(s.screen()).not.toContain('closure.sta')
    expect(s.ui.renderer.currentFocusedEditor).toBe(parentEditor)
    expect(parentEditor.plainText).toBe(parentDraft)

    const brokenStage = definition(
      'display_name: Timing Closure\nsteps: [missing_entry]',
    )
    await Bun.write(stagePath, brokenStage)
    await updateSite()
    await s.waitFor('Missing step: missing_entry.')
    expect(s.screen()).not.toContain('closure.retimed')
    expect(s.ui.renderer.currentFocusedEditor).toBe(parentEditor)
    await s.click('Problems')
    const location = 'Project / silicon / closure/STAGE.md:6'
    await s.waitFor((frame) =>
      frame
        .split('\n')
        .some(
          (row) =>
            row.includes(location) &&
            row.includes('Missing step: missing_entry.'),
        ),
    )
    expect(parentEditor.plainText).toBe(parentDraft)
    expect(await client.workflow.getDefinition(parent.key)).toEqual(parent)
    await s.click(location)
    await s.waitFor(
      () =>
        s.ui.renderer.currentFocusedEditor?.plainText === brokenStage &&
        s.ui.renderer.currentFocusedEditor.cursorOffset ===
          brokenStage.indexOf('steps:'),
    )
    await s.key('x')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(brokenStage)
    await s.click('Stages')
    await s.click('Flows')
    await s.click('Project Site Parent')
    await s.waitFor('* site_parent/FLOW.md')
    await s.click('display_name: Project Site Parent')
    expect(s.ui.renderer.currentFocusedEditor?.plainText).toBe(parentDraft)
    const currentFlow = (await client.getSnapshot()).selectedFlow?.flow.key
    expect(currentFlow).toEqual(selectedFlow)
  } finally {
    s.close()
  }
}, 20000)

test('Mounted Flow Manager follows saved flow, stage and step changes and keeps a valid diagram selection', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const selectedFlow = (await client.getSnapshot()).selectedFlow?.flow.key
  const stage = { ...uartFlow, kind: 'stage', id: 'rtl' } as const
  const step = { ...uartFlow, kind: 'step', id: 'generate' } as const
  async function rename(
    key: Parameters<typeof client.workflow.saveDefinition>[0]['key'],
    from: string,
    to: string,
  ) {
    const { revision, content } = await client.workflow.getDefinition(key)
    await act(async () => {
      await client.workflow.saveDefinition({
        key,
        revision,
        content: content.replace(
          `display_name: ${from}`,
          `display_name: ${to}`,
        ),
      })
    })
  }
  const s = await renderShell(projectManifest(client), 180, 50)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('display_name: UART Design Flow')
    const editor = s.ui.renderer.currentFocusedEditor
    expect(editor).toBeDefined()
    await rename(
      { ...uartFlow, kind: 'flow' },
      'UART Design Flow',
      'UART Updated',
    )
    await s.waitFor('display_name: UART Updated')
    expect(s.ui.renderer.currentFocusedEditor).toBe(editor)
    await s.waitFor(/Name +UART Updated/)
    await s.click('rtl.generate')
    await s.waitFor(/Name +RTL Generation/)
    const diagram = s.ui.renderer.currentFocusedRenderable
    expect(diagram).toBeDefined()
    await rename(step, 'RTL Generation', 'RTL Revised')
    await s.waitFor(/Name +RTL Revised/)
    expect(s.ui.renderer.currentFocusedRenderable).toBe(diagram)
    expect(s.screen()).toContain('uart/FLOW.md')
    await s.click('Flows')
    await s.click('Stages')
    await s.click('RTL Design')
    await s.waitFor('display_name: RTL Design')
    await rename(stage, 'RTL Design', 'RTL Updated')
    await s.waitFor('display_name: RTL Updated')
    await s.waitFor(/Name +RTL Updated/)
    await s.click('Local Checks')
    await s.waitFor('display_name: Local Checks')
    await rename(
      { kind: 'stage', id: 'checks', source: { kind: 'user' } },
      'Local Checks',
      'User Checks Updated',
    )
    await s.waitFor('display_name: User Checks Updated')
    await s.click('Stages')
    await s.click('Steps')
    await s.click('RTL Revised')
    await s.waitFor('display_name: RTL Revised')
    await rename(step, 'RTL Revised', 'RTL Current')
    await s.waitFor('display_name: RTL Current')
    await s.waitFor(/Name +RTL Current/)
    expect(s.screen()).not.toContain('RTL Revised')
    expect((await client.getSnapshot()).selectedFlow?.flow.key).toEqual(
      selectedFlow,
    )
  } finally {
    await s.close()
  }
})

test.each(['clean', 'dirty'] as const)(
  'Reverting before idle to %s source supersedes an overlay picked up by workflow refresh',
  async (state) => {
    await using project = await openUartAuthoringProject()
    const { client } = project
    const key = { ...uartFlow, kind: 'flow' } as const
    const get = client.workflow.getDefinition
    const a = await get(key)
    const settled = state === 'dirty'
    const b = a.content.replace('description: Example', 'description: Settled')
    const x = a.content.replace('stages: [rtl, dv, impl]', 'stages: [missing]')
    expect(b).not.toBe(a.content)
    expect(x).not.toBe(a.content)
    const preview = client.workflow.previewFlow
    const good = await preview({
      flow: key,
      drafts: settled ? [{ key, content: b }] : [],
    })
    const bad = await preview({ flow: key, drafts: [{ key, content: x }] })
    expect(good.resolved).not.toBeNull()
    expect(bad.resolved).toBeNull()
    const diagnostic = bad.diagnostics[0]?.message
    if (!diagnostic) throw Error('Expected a diagnostic for the draft.')
    const gate = Promise.withResolvers<typeof a>()
    let hold = false
    client.workflow.getDefinition = (requested, options) => {
      if (hold && requested.kind === 'flow' && requested.id === key.id) {
        hold = false
        return gate.promise
      }
      return get(requested, options)
    }
    const overlays: (string | undefined)[] = []
    client.workflow.previewFlow = async (request) => {
      if (request.flow.id !== key.id) return preview(request)
      const content = request.drafts?.find(
        (draft) => draft.key.id === key.id,
      )?.content
      overlays.push(content)
      return content === x ? bad : good
    }
    const s = await renderShell(projectManifest(client), 180, 50)
    try {
      await s.click('View')
      await s.click('Flow Manager')
      await s.waitFor('rtl.generate')
      await s.click('display_name: UART Design Flow')
      const node = s.ui.renderer.currentFocusedEditor
      if (!node) throw Error('Expected a focused source editor.')
      if (settled) {
        await act(async () => node.setText(b))
        await s.waitFor(() => overlays.at(-1) === b)
        expect(s.screen()).toContain('* uart/FLOW.md')
      }
      const quick = await get({
        kind: 'flow',
        id: 'quick',
        source: { kind: 'user' },
      })
      hold = true
      await act(async () => {
        await client.workflow.saveDefinition({
          key: { kind: 'flow', id: 'quick', source: { kind: 'user' } },
          revision: quick.revision,
          content: `${quick.content}\nUnrelated workflow update.\n`,
        })
      })
      await s.waitFor(() => !hold)
      // The refresh is already pending. Release A while X is in the buffer,
      // then revert without a timed wait or IPC round trip between edits.
      await act(async () => {
        node.setText(x)
        gate.resolve(a)
      })
      expect(overlays.at(-1)).toBe(x)
      await act(() => s.ui.renderOnce())
      expect(s.screen()).toContain('Invalid')
      expect(s.screen()).toContain(diagnostic)
      await act(async () => node.setText(settled ? b : a.content))
      await s.waitFor('rtl.generate')
      expect(overlays.at(-1)).toBe(settled ? b : undefined)
      expect(s.screen()).not.toContain(diagnostic)
      expect(s.screen().includes('* uart/FLOW.md')).toBe(settled)
      expect(node.plainText).toBe(settled ? b : a.content)
      expect(s.ui.renderer.currentFocusedEditor).toBe(node)
    } finally {
      gate.resolve(a)
      await s.close()
    }
  },
  20_000,
)

test('Mounted Explorer reflects an external addition and deletion without following a stale document read', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const key = { ...uartFlow, kind: 'step', id: 'added_step' } as const
  const get = client.workflow.getDefinition
  const late = Promise.withResolvers<Awaited<ReturnType<typeof get>>>()
  let hold = false
  let reading = false
  client.workflow.getDefinition = (selected, options) => {
    if (hold && selected.id === key.id) {
      hold = false
      reading = true
      return late.promise
    }
    return get(selected, options)
  }
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Steps')
    await s.click('RTL Generation')
    await s.waitFor('generate/STEP.md')
    await act(async () => {
      await client.workflow.createDefinition({
        key,
        content: definition('display_name: New External Step'),
      })
    })
    const added = await get(key)
    await s.waitFor('New External Step')
    expect(s.screen()).toContain('generate/STEP.md')
    await s.click('New External Step')
    await s.waitFor('added_step/STEP.md')
    hold = true
    await act(async () => {
      await client.workflow.saveDefinition({
        key,
        revision: added.revision,
        content: definition('display_name: Updated External Step'),
      })
    })
    await s.waitFor(() => reading)
    await s.click('RTL Generation')
    await s.waitFor('generate/STEP.md')
    await s.click('Updated External Step')
    await s.waitFor('display_name: Updated External Step')
    await act(async () => late.resolve(added))
    await s.frame()
    expect(s.screen()).toContain('display_name: Updated External Step')
    expect(s.screen()).not.toContain('New External Step')
    await act(async () => client.workflow.deleteDefinition(key))
    await s.waitFor('added_step/STEP.md', false)
    await s.waitFor('Updated External Step', false)
    await s.click('RTL Generation')
    await s.waitFor('generate/STEP.md')
  } finally {
    if (reading) late.reject(Error('Released by test cleanup'))
    await s.close()
  }
})

test('An observer drops a clean deleted definition without a recovery row', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const key = { ...uartFlow, kind: 'flow', id: 'clean_delete' } as const
  const original = await client.workflow.getDefinition({
    ...uartFlow,
    kind: 'flow',
  })
  await client.workflow.createDefinition({
    key,
    content: original.content.replace('UART Design Flow', 'Clean Delete'),
  })
  const observer = await project.connect()
  const s = await renderShell(projectManifest(observer), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Clean Delete')
    await s.waitFor(`${cod.lock} clean_delete/FLOW.md`)
    await act(async () => client.workflow.deleteDefinition(key))
    await s.waitFor('Clean Delete', false)
    expect(s.screen()).not.toContain('clean_delete/FLOW.md')
    expect(s.screen()).not.toContain('Deleted on disk')
    expect(s.screen()).not.toContain('Discard draft')
    await s.click('Quick Check')
    await s.waitFor(`${cod.lock} quick/FLOW.md`)
  } finally {
    await s.close()
  }
}, 20_000)

test('Definition editor keeps edits made while Save is pending and uses the returned revision', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const write = client.workflow.saveDefinition
  const pending = Promise.withResolvers<void>()
  const writes: string[] = []
  client.workflow.saveDefinition = async (req) => {
    writes.push(req.content)
    await pending.promise
    return write(req)
  }
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const node = s.ui.renderer.currentFocusedEditor
    if (!node) throw Error('Missing editor')
    node.setCursor(1, 15)
    await s.key('x')
    const first = node.plainText
    await s.key('s', true)
    await s.waitFor('Saving...')
    expect(writes).toEqual([first])
    await s.key('y')
    const second = node.plainText
    await act(async () => {
      pending.resolve()
      await Bun.sleep(5)
    })
    await s.waitFor(/│ \* uart\/FLOW\.md .* Save /)
    expect(node.plainText).toBe(second)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.key('s', true)
    await s.waitFor(/│ uart\/FLOW\.md/)
    expect(writes).toEqual([first, second])
    expect(s.screen()).not.toContain('* uart/FLOW.md')
  } finally {
    pending.resolve()
    s.close()
  }
}, 20000)

test('Definition editor completes a stage ID without losing focus or saving', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 140, 36)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const node = s.ui.renderer.currentFocusedEditor
    if (!node) throw Error('Missing editor')
    await act(async () => {
      node.setText('---\nstages:\n  - rt\n---')
      node.setCursor(2, 6)
    })
    await s.key(' ', true)
    await s.waitFor('rtl')
    expect(s.ui.renderer.currentFocusedEditor === node).toBe(true)
    await s.key('TAB')
    await s.frame()
    expect(node.plainText).toBe('---\nstages:\n  - rtl\n---')
    await act(async () => {
      node.setText('---\n\n---')
      node.setCursor(1, 0)
    })
    for (const key of ['d', 's', 'c']) await s.key(key)
    await s.frame()
    expect(s.screen()).toContain('description:')
    await s.key('RETURN')
    expect(node.plainText).toBe('---\ndsc\n\n---')
    expect(s.ui.renderer.currentFocusedEditor === node).toBe(true)
    await s.frame()
    expect(s.screen()).not.toContain('description:')
    await s.key('TAB')
    expect(node.plainText).toBe('---\ndsc\n  \n---')
    expect(s.ui.renderer.currentFocusedEditor === node).toBe(true)
    await act(async () => {
      node.setText('---\ndsc\n---')
      node.setCursor(1, 3)
    })
    await s.key(' ', true)
    await s.key('TAB')
    expect(node.plainText).toBe('---\ndescription: \n---')
    await act(async () => {
      node.setText(
        '---\nstages:\n  - rtl:\n      overrides:\n        lint:\n          gate:\n---',
      )
      node.setCursor(5, 15)
    })
    await s.key(' ')
    await s.frame()
    expect(s.screen()).toContain('unattended')
    await s.key('ARROW_DOWN')
    await s.key('ESCAPE')
    await s.frame()
    expect(s.screen()).not.toContain('unattended')
    expect(node.plainText).toContain('gate: \n')
    await s.key(' ', true)
    await s.key('ARROW_DOWN')
    await s.key('TAB')
    expect(node.plainText).toContain('gate: auto\n')
    const terminal = '          next: $e'
    await act(async () => {
      node.setText(
        `---\nstages:\n  - rtl:\n      overrides:\n        generate:\n${terminal}OLD\n---`,
      )
      node.setCursor(5, terminal.length)
    })
    await s.key(' ', true)
    await s.waitFor('$end')
    await s.key('TAB')
    expect(node.plainText).toContain('next: $end\n')
    expect(s.ui.renderer.currentFocusedEditor).toBe(node)
    await act(async () => {
      node.setText(
        '---\nstages:\n  - dv:\n      drop: [formal]\n      overrides:\n        sim: {gate: auto}\n---',
      )
      node.setCursor(4, 16)
    })
    await s.key('RETURN')
    await s.frame()
    expect(node.logicalCursor.col).toBe(8)
    expect(s.screen()).toContain('lint:')
    await s.key('TAB')
    expect(node.plainText).toContain('overrides:\n        lint: \n        sim:')
    await s.key('RETURN')
    await s.frame()
    expect(node.logicalCursor.col).toBe(10)
    expect(s.screen()).toContain('run_after:')
    await s.key('ESCAPE')
    const padding = `# ${'x'.repeat(100)}\n`
    await act(async () => {
      node.setText(
        `---\nstages:\n  - dv:\n      overrides:\n        sim: {gate: manual}\n${padding.repeat(90)}      drop: [formal]\n---`,
      )
      node.setCursor(3, 16)
      await Bun.sleep(300)
    })
    await s.key('RETURN')
    for (let i = 0; i < 30 && !s.screen().includes('lint:'); i++) {
      await act(async () => {
        await Bun.sleep(20)
      })
      await s.frame()
    }
    expect(s.screen()).toContain('lint:')
    await s.key('ARROW_DOWN')
    await s.key('TAB')
    expect(node.plainText).toContain('overrides:\n        lint: \n        sim:')
    expect(s.ui.renderer.currentFocusedEditor).toBe(node)
  } finally {
    s.close()
  }
}, 20000)
test('Explorer New remains a draft until Save and supports confirmed deletion', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 160, 40)
  const exists = async () =>
    (await client.workflow.listDefinitions('flow')).some(
      (d) => d.key.id === 'sample',
    )
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('New')
    expect(s.screen()).toContain('New flow')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText('sample')
    })
    await s.frame()
    await s.click('Open draft')
    await s.frame()
    expect(s.screen()).toContain('* sample/FLOW.md')
    expect(await exists()).toBe(false)
    await s.click('Quick Check')
    await s.click('sample')
    await s.frame()
    expect(s.screen()).toContain('schema_version')
    await s.click('Save')
    await s.frame()
    expect(await exists()).toBe(true)
    expect(s.screen()).not.toContain('* sample/FLOW.md')
    await s.click(cod.ellipsis)
    await s.click('Delete')
    await s.frame()
    expect(s.screen()).toContain('Delete this definition')
    expect(await exists()).toBe(true)
    await s.key('TAB')
    await s.key('RETURN')
    await s.frame()
    expect(await exists()).toBe(false)
  } finally {
    s.close()
  }
}, 20000)
test('Explorer duplicates site steps to User and reports dependents on Delete', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Steps')
    await s.frame()
    await s.click('Static Timing')
    await s.click(cod.ellipsis)
    expect(s.screen()).not.toContain('Delete')
    await s.click('Duplicate')
    await s.frame()
    expect(s.screen()).toContain('Duplicate step')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText('my_sta')
    })
    await s.frame()
    await s.key('TAB')
    await s.key('ARROW_RIGHT')
    await s.frame()
    await s.click('my_sta')
    await s.key('RETURN')
    await s.waitFor('my_sta/STEP.md')
    expect(
      (await client.workflow.listDefinitions('step')).some(
        (d) => d.key.id === 'my_sta' && d.key.source.kind === 'user',
      ),
    ).toBe(true)
    await s.click('RTL Generation')
    await s.click(cod.ellipsis)
    await s.click('Delete')
    await s.frame()
    expect(s.screen()).toContain('Referenced by')
    expect(s.screen()).toContain('project / stage / rtl')
    await s.key('ESCAPE')
    expect(s.screen()).toContain('generate/STEP.md')
  } finally {
    s.close()
  }
}, 20000)
test('Definition editor leaves project files read-only for observers', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const observer = await project.connect()
  const s = await renderShell(projectManifest(observer), 130, 32)
  try {
    expect(observer.info.access).toBe('read_only')
    await s.click('View')
    await s.click('Flow Manager')
    await s.frame()
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    const original = editor?.plainText
    expect(original).toContain('name: UART')
    await s.key('BACKSPACE')
    await s.key('x')
    expect(editor?.plainText).toBe(original)
    expect(s.screen()).toContain(`${cod.lock} uart/FLOW.md`)
    const key = { ...uartFlow, kind: 'flow' } as const
    const file = await client.workflow.getDefinition(key)
    const content = file.content.replace(
      'UART Design Flow',
      'Updated UART Flow',
    )
    await act(async () => {
      await client.workflow.saveDefinition({
        key,
        revision: file.revision,
        content,
      })
    })
    await s.waitFor('display_name: Updated UART Flow')
    expect(s.ui.renderer.currentFocusedEditor).toBe(editor)
    await s.key('x')
    expect(editor?.plainText).toBe(content)
  } finally {
    s.close()
  }
})
test('Explorer scrolls to the active step and opens its source', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 110, 16)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Steps')
    await s.frame()
    await s.click(`${cod.chevron_down} Project`)
    await s.key('ARROW_RIGHT')
    await s.key('END')
    await s.frame()
    expect(s.screen()).toContain(`${cod.symbol_method} Static Timing`)
    await s.click('Static Timing')
    await s.waitFor('sta/STEP.md')
    expect(s.screen()).toContain('sta/STEP.md')
    await s.key('RETURN')
    expect(s.screen().split('\n')[15]).toContain('Definition source')
  } finally {
    s.close()
  }
})

test('Flow Manager opens Assistant with the unsaved definition and restores Explorer', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  let context: unknown
  const c: ProjectClient = {
    ...client,
    assistant: {
      ...client.assistant,
      send(req) {
        context = req.context
        return client.assistant.send(req)
      },
    },
  }
  const s = await renderShell(projectManifest(c), 160, 40)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('Dependencies')
    await s.click('name: UART')
    const editor = s.ui.renderer.currentFocusedEditor
    if (!editor) throw Error('Expected editor')
    const content = '---\ndisplay_name: Draft\nstages: []\n---\n'
    await act(async () => {
      editor.setText(content)
      await Bun.sleep(280)
    })
    await s.frame()
    await s.key('F7')
    expect(s.screen()).toContain('Ask Assistant')
    await act(async () => {
      await client.assistant.getSession()
    })
    await s.key('x')
    await s.key('RETURN')
    await act(async () => {
      for (let attempt = 0; !context && attempt < 50; attempt++)
        await Bun.sleep(10)
    })
    const key = { kind: 'flow', id: 'uart', source: { kind: 'project' } }
    expect(context).toMatchObject({
      workbench: 'flow_manager',
      definition: key,
      draft: { key, content },
    })
    await s.click('Explorer')
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.click('View')
    await s.click(' Assistant', 2, 5)
    expect(s.screen()).toContain('Ask Assistant')
  } finally {
    s.close()
  }
})

test('Flow Manager selects diagram nodes independently of the open definition', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const stepKey = {
    kind: 'step',
    id: 'generate',
    source: { kind: 'project' },
  } as const
  const stageKey = { ...stepKey, kind: 'stage', id: 'rtl' } as const
  const stage = await client.workflow.getDefinition(stageKey)
  await client.workflow.saveDefinition({
    key: stageKey,
    revision: stage.revision,
    content: `${stage.content.trimEnd()}\n\n<!-- SYSTEM PROMPT -->\nReview the UART design.\n<!-- /SYSTEM PROMPT -->\n`,
  })
  const step = await client.workflow.getDefinition(stepKey)
  const taskFlow = step.content.replace(
    '\npass:',
    `
  - route: {type: llm, output_format: text}
  - verify: {type: tool, tool: generate, with: {default_mode: verify}}
run:
  - generate
  - route: {next: [revise, finish]}
  - verify: {as: revise, next: generate, with: {mode: generate}}
  - verify: {as: finish}
pass:`,
  )
  await client.workflow.saveDefinition({
    key: stepKey,
    revision: step.revision,
    content: `${taskFlow}\n<!-- route -->\nChoose whether to revise or finish.\n<!-- /route -->\n`,
  })
  const { resolved } = await client.workflow.previewStep({ step: stepKey })
  expect(resolved?.taskFlow).toMatchObject({
    runner: 'builtin',
    invocations: [
      { id: 'generate', next: 'route' },
      { id: 'route', next: ['revise', 'finish'] },
      { id: 'revise', next: 'generate' },
      { id: 'finish', next: null },
    ],
  })
  const flow = await client.workflow.previewFlow({
    flow: { id: 'uart', source: stepKey.source },
  })
  expect(
    flow.diagnostics.filter(({ severity }) => severity === 'error'),
  ).toEqual([])
  expect(flow.resolved?.stages[0]?.steps.map(({ id }) => id)).toEqual([
    'rtl.spec',
    'rtl.generate',
  ])
  const extensionKey = { ...stepKey, id: 'addon-check' } as const
  await client.workflow.createDefinition({
    key: extensionKey,
    content: definition(`display_name: Addon Check
runner: extension
tasks:
  - inspect-addon: {type: tool, tool: inspect-addon}`),
  })
  const s = await renderShell(projectManifest(client), 160, 50)
  function details() {
    const panel = s.ui.renderer.root.findDescendantById('BottomPanel')
    if (!panel) throw Error('Missing Task Details panel')
    return s
      .screen()
      .split('\n')
      .slice(panel.screenY, panel.screenY + panel.height)
      .map((row) =>
        Bun.sliceAnsi(row, panel.screenX, panel.screenX + panel.width),
      )
      .join('\n')
  }
  function taskDetails(name: string, task?: string) {
    const rows = details()
    expect(rows).toMatch(/Type +Task\b/)
    expect([...rows.matchAll(/^ +Name +(\S+)/gm)].map((m) => m[1])).toEqual([
      name,
    ])
    expect([...rows.matchAll(/^ +Task +(\S+)/gm)].map((m) => m[1])).toEqual(
      task ? [task] : [],
    )
    expect(rows).not.toMatch(/^ +(?:Invocation|id) +\S/m)
    expect(rows).toMatch(/Declaration +.+\d+ propert(?:y|ies)/)
    return rows
  }
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor('Dependencies')
    expect(s.screen()).not.toContain('Overview')
    expect(s.screen()).toContain('Dependencies')
    expect(s.screen()).not.toContain(`Dependencies ${cod.chevron_down}`)
    expect(s.screen()).toContain('Verification')
    expect(s.screen()).toMatch(/Type +Flow.*\n.*Name +UART Design Flow/)
    await s.click('rtl.generate')
    expect(s.screen()).toMatch(/Gate +Manual/)
    expect(s.screen()).toContain('uart/FLOW.md')
    await s.click('Quick Check')
    await s.waitFor('Local Checks')
    expect(s.screen()).not.toContain('RTL Design')
    await s.click('ASIC Signoff')
    await s.click('closure.sta')
    expect(s.screen()).toContain('closure.sta')
    await s.click('Runner')
    await s.key('ARROW_DOWN')
    await s.click('Parameters')
    await s.key('ARROW_RIGHT')
    await s.key('ARROW_RIGHT')
    expect(s.screen()).toMatch(/corner +slow/)
    expect(s.screen()).toContain('signoff/FLOW.md')
    await s.click('Flows')
    await s.click('Stages')
    await s.waitFor('Sequence')
    await s.click('RTL Design')
    await s.waitFor('rtl/STAGE.md')
    await s.waitFor(/Type +Stage.*\n.*Name +RTL Design/)
    expect(s.screen()).toMatch(/Type +Stage.*\n.*Name +RTL Design/)
    await s.click(' generate ')
    expect(s.screen()).toMatch(/Instance +generate/)
    expect(s.screen()).toMatch(/Type +Step.*\n.*Name +generate/)
    await s.key('e')
    expect(s.screen()).toMatch(/Reason +Sequence/)
    expect(s.screen()).toMatch(
      /Type +Dependency.*\n.*Name +spec \u2192 generate/,
    )
    await s.click('Stages')
    await s.click('Steps')
    await s.frame()
    await s.click('RTL Generation')
    await s.waitFor('generate/STEP.md')
    await s.waitFor(/Type +Step.*\n.*Name +RTL Generation/)
    await s.waitFor('Task Flow')
    await s.click(' generate ')
    const sameId = taskDetails('generate')
    expect(sameId).toMatch(/tool +generate\b/)
    expect(sameId).toMatch(/Next +route\b/)
    expect(s.screen()).not.toContain('revise (verify)')
    await s.click(' revise ')
    const alias = taskDetails('revise', 'verify')
    expect(alias).toMatch(/Next +generate\b/)
    expect(alias).toMatch(/tool +generate\b/)
    expect(alias).toMatch(/Arguments +.+1 property/)
    expect(alias).toMatch(/mode +generate\b/)
    expect(alias).toMatch(/arguments +.+1 property/)
    const returnEdge = /Name +revise → generate/
    for (let edge = 0; edge < 2 && !returnEdge.test(s.screen()); edge++)
      await s.key('e')
    await s.waitFor(returnEdge)
    expect(s.screen()).toMatch(/Type +Transition/)
    expect(s.screen()).toMatch(/From +revise\b/)
    expect(s.screen()).toMatch(/To +generate\b/)
    expect(s.screen()).toMatch(/Reason +Next\b/)
    expect(s.screen()).toContain('generate/STEP.md')

    await s.click('Addon Check')
    await s.waitFor('addon-check/STEP.md')
    await s.click(' inspect-addon ')
    const extension = taskDetails('inspect-addon')
    expect(extension).toMatch(/Runner +Extension\b/)
    expect(extension).toMatch(/tool +inspect-addon\b/)
    expect(extension).not.toMatch(/^ +Next +\S/m)
  } finally {
    s.close()
  }
})

test('Task diagram keeps an aliased invocation without a declaration to display', () => {
  const diagram = dependencyDiagram({
    tasks: [],
    taskFlow: {
      runner: 'builtin',
      invocations: [
        { id: 'skipped', taskId: 'missing', arguments: {}, next: null },
      ],
    },
  })
  expect(diagram.error).toBeUndefined()
  expect(diagram.rows?.join('\n')).toContain(' skipped ')
  expect(diagram.rows?.join('\n')).not.toContain('missing')
  expect(diagram.targets?.map(({ node }) => node)).toEqual([
    {
      id: 'skipped',
      label: 'skipped',
      fields: {
        Task: 'missing',
        Arguments: {},
        Next: 'End',
        Declaration: undefined,
      },
    },
  ])
})

test('Invalid flow keeps its source and ignores a late preview', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const original = client.workflow.previewFlow
  const late = Promise.withResolvers<void>()
  client.workflow.previewFlow = async (request) => {
    if (request.flow.id === 'quick') await late.promise
    if (request.flow.id === 'signoff')
      return {
        resolved: null,
        diagnostics: [
          {
            severity: 'error',
            code: 'UNKNOWN_STAGE',
            message: 'Missing stage',
          },
        ],
      }
    return original(request)
  }
  const s = await renderShell(projectManifest(client), 150, 36)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Quick Check')
    await s.click('ASIC Signoff')
    await act(async () => late.resolve())
    await s.frame()
    expect(s.screen()).toContain('Invalid')
    expect(s.screen()).toContain('Missing stage')
    expect(s.screen()).toContain('signoff/FLOW.md')
    expect(s.screen()).not.toContain('Local Checks')
  } finally {
    late.resolve()
    s.close()
  }
})

test('Dependencies preserves the step and inspects separate constraints on one pair', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const flow = {
    kind: 'flow',
    id: 'uart',
    source: { kind: 'project' },
  } as const
  const original = await client.workflow.getDefinition(flow)
  await client.workflow.saveDefinition({
    key: flow,
    revision: original.revision,
    content: original.content.replace(
      'stages: [rtl, dv, impl]',
      'stages: [rtl, {dv: {overrides: {sim: {run_after: [lint]}}}}, impl]',
    ),
  })
  const { resolved } = await client.workflow.previewFlow({ flow })
  const pair = { from: 'dv.lint', to: 'dv.sim' }
  expect(resolved?.dependencies).toEqual(
    expect.arrayContaining([
      { ...pair, reason: 'run_after' },
      { ...pair, reason: 'artifact', artifactId: 'lint' },
    ]),
  )
  const s = await renderShell(projectManifest(client), 170, 74)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('rtl.generate')
    expect(s.screen()).toMatch(/Gate +Manual/)
    expect(s.screen()).toContain('dv.formal')
    const preview = s.screen().split('\n')
    const border = preview.findIndex((line) =>
      line.includes('\u256d\u2500 Verification'),
    )
    const rail = preview[border] ?? ''
    const crossing = rail.indexOf('\u2502', rail.indexOf('Verification'))
    expect(crossing).toBeGreaterThan(0)
    const xWire = Bun.stringWidth(rail.slice(0, crossing))
    await act(async () => {
      await s.ui.mockMouse.click(xWire, border)
    })
    await s.frame()
    expect(s.screen()).toContain('Artifact: generate')
    expect(s.screen()).toContain('RTL Generation (rtl.generate)')
    await s.click('Verification')
    expect(s.screen()).toMatch(/Definition +dv/)
    expect(s.screen()).toMatch(/Type +Stage.*\n.*Name +Verification/)
    expect(s.screen()).toContain('3 items')
    await s.key('s')
    expect(s.screen()).toMatch(/Instance +dv.lint/)
    await s.key('s')
    expect(s.screen()).toMatch(/Definition +dv/)
    await s.click(' rtl.generate ')
    const rows = s.screen().split('\n')
    const center = rows.findIndex((l) => l.includes('rtl.generate \u251c'))
    const line = rows[center] ?? ''
    const left = Bun.stringWidth(line.slice(0, line.indexOf('│ rtl.generate ')))
    function cellsAt(y: number) {
      return (
        s.ui
          .captureSpans()
          .lines[y]?.spans.flatMap((span) =>
            Array(Bun.stringWidth(span.text)).fill(span),
          ) ?? []
      )
    }
    const active = cellsAt(center)[left + 2]
    const background = cellsAt(center)[left - 1]?.bg
    expect(active?.fg).toBeDefined()
    expect(center).toBeGreaterThan(0)
    for (let y = center - 2; y <= center + 2; y++) {
      const cells = cellsAt(y)
      for (let col = left; col < left + 16; col++) {
        expect(cells[col]?.bg).toEqual(background)
        if (!'├┬┤┴▶▼◀▲'.includes(Bun.sliceAnsi(rows[y] ?? '', col, col + 1)))
          expect(cells[col]?.fg).toEqual(active.fg)
      }
    }
    const y = rows.findIndex((line) => line.includes('rtl.spec'))
    const row = rows[y] ?? ''
    const x = Bun.stringWidth(row.slice(0, row.indexOf('rtl.spec'))) + 4
    const wireY = y + 3
    const idle = cellsAt(wireY)[x]
    await act(async () => {
      await s.ui.mockMouse.moveTo(x, wireY)
    })
    await s.frame()
    const hovered = cellsAt(wireY)[x]
    expect(hovered.fg).toEqual(idle.fg)
    expect(hovered.fg).not.toEqual(active.fg)
    expect(hovered.bg).toEqual(background)
    await act(async () => {
      await s.ui.mockMouse.click(x, wireY)
    })
    await s.frame()
    expect(s.screen()).toContain('Stage order')
    expect(cellsAt(wireY)[x].fg).toEqual(active.fg)
    expect(cellsAt(wireY)[x].bg).toEqual(background)
    expect(cellsAt(center)[left + 2].fg).toEqual(idle.fg)
    await s.click('dv.sim')
    expect(s.screen()).toContain('dv.sim')
    await s.key('ARROW_UP')
    expect(s.screen()).toMatch(/Gate +Manual/)
    await s.click('rtl.spec')
    await s.key('e')
    expect(s.screen()).toContain('Artifact: spec')
    expect(s.screen()).toContain('Stage order')
    await s.click('dv.sim')
    for (let i = 0; i < 4 && !s.screen().includes('Artifact: lint'); i++)
      await s.key('e')
    expect(s.screen()).toContain('Lint (dv.lint)')
    expect(s.screen()).toContain('Artifact: lint')
    expect(s.screen()).toContain('Reasons')
    const detailsPanel = s.ui.renderer.root.findDescendantById('BottomPanel')
    if (!detailsPanel) throw Error('Missing dependency Details panel')
    const details = s
      .screen()
      .split('\n')
      .slice(detailsPanel.screenY)
      .join('\n')
    expect(details).toMatch(/Name +dv\.lint → dv\.sim/)
    expect(details).toMatch(/From +Lint \(dv\.lint\)/)
    expect(details).toMatch(/To +Simulation \(dv\.sim\)/)
    expect(details).toContain('run_after')
    expect(s.screen()).toContain('uart/FLOW.md')
    await s.click(cod.screen_full)
    expect(
      s
        .screen()
        .split('\n')
        .filter((row) => row.includes('Artifact: lint')),
    ).toHaveLength(0)
    await s.key('RETURN')
    expect(s.screen()).toContain('Artifact: lint')
    await s.click(cod.screen_full)
    await s.key('ESCAPE')
    expect(s.screen()).toContain('uart/FLOW.md')
    await s.click('dv.lint')
    expect(s.screen()).not.toContain('Artifact: lint')
    await s.click('Quick Check')
    await s.waitFor('No dependencies.')
    expect(s.screen()).toContain('checks.syntax')
    expect(s.screen()).not.toContain('impl.synth')
  } finally {
    s.close()
  }
})

test('A short dependency viewport reveals the selected instance during navigation', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const s = await renderShell(projectManifest(client), 116, 18)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('rtl.spec')
    for (let i = 0; i < 7 && !s.screen().includes(' impl.timing '); i++)
      await s.key('ARROW_DOWN')
    await s.frame()
    expect(s.screen()).toContain(' impl.timing ')
  } finally {
    s.close()
  }
})

test('Flow Manager distinguishes conditional, return, feedback and terminal links', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const preview = client.workflow.previewFlow
  client.workflow.previewFlow = async (request) => {
    const result = await preview(request)
    const flow = result.resolved
    const stage = flow?.stages[0]
    const [spec, build] = stage?.steps ?? []
    if (!flow || !stage || !spec || !build || request.flow.id !== 'uart')
      return result
    return {
      ...result,
      resolved: {
        ...flow,
        stages: [
          {
            ...stage,
            steps: [
              {
                ...spec,
                inputs: [
                  ...spec.inputs,
                  {
                    id: 'repair',
                    required: false,
                    invalidateOnChange: false,
                    feedbackFrom: build.id,
                  },
                ],
                next: [
                  {
                    target: build.id,
                    when: 'invocation.exit_code == 0',
                    reason: 'Build the design',
                  },
                  { target: '$fail', reason: 'Invalid specification' },
                ],
              },
              {
                ...build,
                next: [
                  {
                    target: spec.id,
                    when: 'invocation.exit_code != 0',
                    returning: true,
                    reason: 'Revise the specification',
                  },
                  { target: '$end', reason: 'Design complete' },
                ],
              },
            ],
          },
        ],
        dependencies: flow.dependencies.filter(
          (edge) => edge.from === spec.id && edge.to === build.id,
        ),
      },
    }
  }
  const { resolved } = await client.workflow.previewFlow({ flow: uartFlow })
  if (!resolved) throw Error('Missing routing fixture')
  const diagram = dependencyDiagram(resolved)
  if (!diagram.targets) throw Error(diagram.error)
  const spec = diagram.targets.find((t) => !t.edge && t.node.id === 'rtl.spec')
  const build = diagram.targets.find(
    (t) => !t.edge && t.node.id === 'rtl.generate',
  )
  expect((build?.y ?? 0) - (spec?.y ?? 0)).toBeGreaterThan(5)
  expect(spec?.y).toBeGreaterThan(3)
  const routeCell = (type: string, glyph: RegExp) => {
    for (const [pos, choices] of diagram.cells) {
      const edge = choices[0]?.edge
      if (!edge || !('kind' in edge) || choices.length !== 1) continue
      const meaning =
        edge.kind === 'feedback'
          ? 'Feedback'
          : edge.rule.returning
            ? 'Loop return'
            : edge.to === '$fail'
              ? 'Fail'
              : edge.to === '$end'
                ? 'End'
                : 'Conditional'
      if (type !== meaning) continue
      const x = pos % diagram.width
      const y = Math.floor(pos / diagram.width)
      const char = Bun.sliceAnsi(diagram.rows[y] ?? '', x, x + 1)
      if (glyph.test(char)) return { x, y, char }
    }
    throw Error(`Missing unique ${type} path cell`)
  }
  for (const width of [160, 84]) {
    const s = await renderShell(projectManifest(client), width, 56)
    try {
      await s.click('View')
      await s.click('Flow Manager')
      await s.waitFor(' rtl.spec ')
      expect(s.screen()).not.toMatch(/Conditional:|Feedback:|Loop return:/)
      expect(s.screen()).not.toContain('Build the design')
      await s.click('Problems')
      await s.click(' rtl.spec ')
      await s.waitFor(/Type +Step/)
      // The dependency and conditional rule share endpoints, as do the
      // reverse feedback and return links. Each keeps its own selection.
      const selections = [
        /Type +Dependency/,
        /Type +Conditional/,
        /Type +Fail/,
        /Type +Feedback/,
        /Type +Loop return/,
      ]
      for (const type of selections) {
        await s.key('e')
        await s.waitFor(type)
        if (type === selections[1]) {
          expect(s.screen()).toContain('invocation.exit_code == 0')
          expect(s.screen()).toContain('Build the design')
        }
        if (type === selections[2]) {
          expect(s.screen()).toMatch(/Criterion +Otherwise/)
          expect(s.screen()).toContain('Invalid specification')
        }
        if (type === selections[3])
          expect(s.screen()).toMatch(/Artifacts +repair/)
      }
      expect(s.screen()).toContain('Revise the specification')
      const canvas = s.ui.renderer.currentFocusedRenderable
      const main = s.ui.renderer.root.findDescendantById('MainPanel')
      if (!canvas || !main) throw Error('Missing dependency canvas')
      const surface = { canvas, main }
      async function clickPath(type: string, glyph: RegExp) {
        const { canvas, main } = surface
        const cell = routeCell(type, glyph)
        const visible = () =>
          Bun.sliceAnsi(
            s.screen().split('\n')[canvas.screenY + cell.y] ?? '',
            canvas.screenX + cell.x,
            canvas.screenX + cell.x + 1,
          )
        for (let i = 0; i < 16 && visible() !== cell.char; i++) {
          const direction =
            canvas.screenX + cell.x < main.screenX + 2 ? 'left' : 'right'
          await act(async () => {
            await s.ui.mockMouse.scroll(
              main.screenX + 5,
              main.screenY + 6,
              direction,
            )
          })
          await s.frame()
        }
        expect(visible()).toBe(cell.char)
        await act(async () => {
          await s.ui.mockMouse.click(
            canvas.screenX + cell.x,
            canvas.screenY + cell.y,
          )
        })
        await s.frame()
        await s.waitFor(new RegExp(`Type +${type}`))
      }
      await clickPath('Feedback', /[┄┆]/)
      await clickPath('Loop return', /[─│]/)
      await clickPath('Conditional', /[─│]/)
      await clickPath('Fail', /▶/)
      const bottom = s.ui.renderer.root.findDescendantById('BottomPanel')
      if (!bottom) throw Error('Missing Details panel')
      const header = s.screen().split('\n')[bottom.screenY] ?? ''
      const close = Bun.stringWidth(
        header.slice(0, header.lastIndexOf(cod.close)),
      )
      await act(async () => {
        await s.ui.mockMouse.click(close, bottom.screenY)
      })
      await s.frame()
      expect(
        s.ui.renderer.root.findDescendantById('BottomPanel'),
      ).toBeUndefined()
      await clickPath('End', /▶/)
      expect(s.screen()).toContain('Design complete')
      expect(s.screen()).toContain('uart/FLOW.md')
      await s.click(cod.screen_full)
      await s.click(' rtl.spec ')
      await s.key('ARROW_DOWN')
      await s.click('Details')
      await s.waitFor(/Name +RTL Generation/)
    } finally {
      s.close()
    }
  }
})

test('Dependencies separates return and feedback tracks around a parallel join', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const preview = client.workflow.previewFlow
  client.workflow.previewFlow = async (request, options) => {
    const result = await preview(request, options)
    const flow = result.resolved
    const stage = flow?.stages[0]
    const step = stage?.steps[0]
    if (!flow || !stage || !step || request.flow.id !== 'uart') return result
    const ids = [
      'rtl.spec',
      'rtl.build',
      'rtl.sim',
      'rtl.lint',
      'rtl.check',
    ] as const
    const [spec, build, sim, lint, check] = ids
    return {
      ...result,
      resolved: {
        ...flow,
        stages: [
          {
            ...stage,
            steps: ids.map((id) => ({
              ...step,
              id,
              inputs:
                id === build
                  ? [
                      {
                        id: 'fix',
                        feedbackFrom: check,
                        required: false,
                        invalidateOnChange: false,
                      },
                    ]
                  : [],
              next:
                id === check
                  ? [
                      {
                        target: build,
                        returning: true,
                        reason: 'Run the checks again',
                      },
                      { target: '$end', reason: 'Checks complete' },
                    ]
                  : [],
            })),
          },
        ],
        dependencies: [
          { from: spec, to: build, reason: 'run_after' },
          { from: build, to: sim, reason: 'run_after' },
          { from: build, to: lint, reason: 'run_after' },
          { from: sim, to: check, reason: 'run_after' },
          { from: lint, to: check, reason: 'run_after' },
        ],
      },
    }
  }
  const { resolved } = await client.workflow.previewFlow({ flow: uartFlow })
  if (!resolved) throw Error('Missing parallel join fixture')
  const diagram = dependencyDiagram(resolved)
  if (!diagram.targets) throw Error(diagram.error)
  const y = diagram.targets.find(
    ({ node, edge }) => !edge && node.id === 'rtl.sim',
  )?.y
  if (y === undefined) throw Error('Missing parallel row')
  const row = diagram.rows[y] ?? ''
  const simLeft = row.indexOf(' rtl.sim ') - 1
  const simRight = simLeft + '│ rtl.sim '.length
  const lintLeft = row.indexOf(' rtl.lint ') - 1
  expect(lintLeft - simRight - 1).toBeGreaterThanOrEqual(14)
  expect(diagram.source.match(/-->/g)).toHaveLength(7)
  expect(diagram.rows.join('\n')).not.toContain('╪')
  const dashed = row.indexOf('┆')
  const solid = row.lastIndexOf('│', dashed)
  expect(solid).toBeGreaterThan(0)
  expect(row.slice(solid + 1, dashed)).toMatch(/^ +$/)
  expect(row.slice(dashed + 1, simLeft)).toMatch(/^ +$/)
  for (const [x, kind] of [
    [dashed, 'feedback'],
    [solid, 'branch'],
  ] as const) {
    expect(diagram.cells.get(y * diagram.width + x)).toEqual([
      expect.objectContaining({
        edge: expect.objectContaining({
          from: 'rtl.check',
          to: 'rtl.build',
          kind,
        }),
      }),
    ])
  }

  const s = await renderShell(projectManifest(client), 80, 56)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor(' rtl.sim ')
    await s.click(' rtl.sim ')
    await s.waitFor(/Type +Step/)
    expect(s.screen()).not.toContain(' rtl.lint ')
    await s.key('ARROW_RIGHT')
    await s.waitFor(' rtl.lint ')
    await s.key('ARROW_LEFT')
    await s.waitFor(' rtl.sim ')
    const canvas = s.ui.renderer.currentFocusedRenderable
    if (!canvas) throw Error('Missing Dependencies canvas focus')
    for (const [x, glyph, name] of [
      [solid, '│', 'Loop return'],
      [dashed, '┆', 'Feedback'],
    ] as const) {
      const col = canvas.screenX + x
      const line = canvas.screenY + y
      expect(
        Bun.sliceAnsi(s.screen().split('\n')[line] ?? '', col, col + 1),
      ).toBe(glyph)
      await act(async () => {
        await s.ui.mockMouse.click(col, line)
      })
      await s.waitFor(new RegExp(`Type +${name}`))
      expect(s.screen()).toMatch(/Name +rtl\.check → rtl\.build/)
    }
    expect(s.screen()).toMatch(/Artifacts +fix/)
    await s.key('e')
    await s.waitFor(/Type +Loop return/)
    await s.key('e')
    await s.waitFor(/Type +End/)
    expect(s.screen()).toContain('uart/FLOW.md')
  } finally {
    s.close()
  }
})

test('Stage diagram keeps authored links that cannot be wired to local steps', () => {
  const diagram = dependencyDiagram({
    steps: [
      {
        id: 'build',
        step: 'build',
        next: [
          { when: 'invocation.exit_code != 0', step: 'build' },
          { otherwise: 'review.signoff', reason: 'Send to review' },
        ],
      },
      { id: 'lint', step: 'lint' },
    ],
  })
  expect(diagram.error).toBeUndefined()
  expect(diagram.rows?.find((row) => row.includes('│ build '))).toMatch(
    /──▶ build .*──▶ review\.signoff/,
  )
  expect(diagram.rows?.join('\n')).not.toMatch(
    /exit_code|Send to review|Otherwise/,
  )
  if (!diagram.targets) throw Error(diagram.error)
  expect(diagram.source).not.toContain('-->')
  const edges = diagram.targets.filter((target) => target.edge)
  expect(edges).toHaveLength(2)
  for (const target of edges)
    expect(diagram.cells.get(target.y * diagram.width + target.x)).toEqual([
      target,
    ])
})

function denseStage() {
  const ids = Array.from({ length: 24 }, (_, i) => `step${i}`)
  return {
    steps: ids.map((id) => ({
      id,
      step: id,
      next: ids
        .filter((target) => target !== id)
        .map((target, i, choices) =>
          i === choices.length - 1
            ? { otherwise: target }
            : { when: `invocation.exit_code == ${i}`, step: target },
        ),
    })),
  }
}

test('Stage diagram keeps choices when the wire layout rejects a dense graph', () => {
  const diagram = dependencyDiagram(denseStage())
  expect(diagram.error).toBeUndefined()
  expect(diagram.source).not.toContain('-->')
  if (!diagram.targets) throw Error(diagram.error)
  const targets = diagram.targets.filter((target) => target.edge)
  expect(targets).toHaveLength(552)
  expect(diagram.rows?.filter((row) => row.includes('──▶ …'))).toHaveLength(24)
  expect(diagram.rows?.length).toBeLessThan(200)
  for (const target of targets)
    expect(diagram.cells.get(target.y * diagram.width + target.x)).toContain(
      target,
    )
})

test('A compact Stage connector cycles its hidden routes by mouse and keyboard', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const preview = client.workflow.previewStage
  client.workflow.previewStage = async (request, options) => {
    const result = await preview(request, options)
    return request.stage.id === 'rtl'
      ? { ...result, resolved: denseStage() }
      : result
  }
  const s = await renderShell(projectManifest(client), 136, 52)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click('Flows')
    await s.click('Stages')
    await s.click('RTL Design')
    await s.waitFor(' step0 ')
    const findFirstStub = /step0 +├──▶ …/
    expect(s.screen()).toMatch(findFirstStub)
    async function clickStub() {
      const rows = s.screen().split('\n')
      const y = rows.findIndex((row) => findFirstStub.test(row))
      const row = rows[y] ?? ''
      const x = Bun.stringWidth(row.slice(0, row.indexOf('▶')))
      await act(async () => {
        await s.ui.mockMouse.click(x, y)
      })
      await s.frame()
    }
    await clickStub()
    await s.waitFor(/Name +step0 → step1/)
    await clickStub()
    await s.waitFor(/Name +step0 → step2/)
    await s.key('e')
    await s.waitFor(/Name +step0 → step3/)
    expect(s.screen()).toMatch(/Criterion +invocation\.exit_code == 2/)
    expect(s.screen()).toContain('rtl/STAGE.md')
  } finally {
    s.close()
  }
})

test('A stage beyond the roomy grid limit keeps every node and a clickable terminal', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const ids = Array.from(
    { length: 128 },
    (_, i) => `rtl.parallel-step${String(i).padStart(3, '0')}` as const,
  )
  const preview = client.workflow.previewFlow
  client.workflow.previewFlow = async (request, options) => {
    const result = await preview(request, options)
    const flow = result.resolved
    const stage = flow?.stages[0]
    const step = stage?.steps[0]
    if (!flow || !stage || !step || request.flow.id !== 'uart') return result
    return {
      ...result,
      resolved: {
        ...flow,
        stages: [
          {
            ...stage,
            steps: ids.map((id, i) => ({
              ...step,
              id,
              inputs: [],
              next:
                i === 0
                  ? [
                      { target: '$end', reason: 'Done' },
                      { target: 'rtl.parallel-step001', reason: 'Next' },
                    ]
                  : [],
            })),
          },
        ],
        dependencies: [],
      },
    }
  }
  const { resolved } = await client.workflow.previewFlow({ flow: uartFlow })
  if (!resolved) throw Error('Missing wide-stage fixture')
  const diagram = dependencyDiagram(resolved)
  expect(diagram.error).toBeUndefined()
  expect(diagram.source).toContain('n0 --> n1')
  expect(
    diagram.targets
      ?.filter(({ node, edge }) => !edge && !('steps' in node))
      .map(({ node }) => node.id),
  ).toEqual(ids)
  const s = await renderShell(projectManifest(client), 192, 52)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.click(' rtl.parallel-step000 ')
    await s.waitFor(/Type +Step/)
    await s.key('e')
    await s.waitFor('──▶ $end')
    expect(s.screen()).toContain(' rtl.parallel-step127 ')
    await s.click('Problems')
    await s.click('──▶ $end')
    await s.waitFor(/Type +End/)
    expect(s.screen()).toMatch(/Name +rtl\.parallel-step000 → \$end/)
    expect(s.screen()).toContain('uart/FLOW.md')
  } finally {
    s.close()
  }
})

test('Dependencies scrolls to reveal parallel nodes on narrow terminals', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const { resolved } = await client.workflow.previewFlow({ flow: uartFlow })
  if (!resolved) throw Error('Missing parallel-node fixture')
  const stage = resolved.stages.find(({ id }) => id === 'dv')
  if (!stage) throw Error('Missing DV stage')
  const diagram = dependencyDiagram({
    ...resolved,
    stages: [{ ...stage, displayName: '検証' }],
    dependencies: [],
  })
  if (!diagram.targets) throw Error(diagram.error)
  const frame = diagram.targets.find(({ node }) => 'steps' in node)
  if (!frame) throw Error('Missing stage frame')
  const title = diagram.rows[frame.y] ?? ''
  const x = Bun.stringWidth(title.split('検')[0] ?? '')
  expect(title).toContain('検証')
  expect(diagram.cells.get(frame.y * diagram.width + x)).toEqual([frame])
  expect(diagram.cells.get(frame.y * diagram.width + x + 1)).toEqual([frame])
  const branches = diagram.targets.filter(
    ({ edge, node }) =>
      !edge && (node.id === 'dv.sim' || node.id === 'dv.formal'),
  )
  const [sim, formal] = branches
  expect(branches).toHaveLength(2)
  if (!sim || !formal) throw Error('Missing branches')
  expect(sim.y).toBe(formal.y)
  expect(Math.abs(sim.x - formal.x)).toBeGreaterThan(18)
  const s = await renderShell(projectManifest(client), 80, 30)
  try {
    await s.click('View')
    await s.click('Flow Manager')
    await s.waitFor(' rtl.spec ')
    expect(s.screen()).toContain(' rtl.spec ')
    await act(async () => {
      for (let i = 0; i < 30; i++) await s.ui.mockMouse.scroll(37, 8, 'right')
    })
    for (let i = 0; i < 12 && !s.screen().includes('dv.formal'); i++) {
      await act(async () => {
        for (let j = 0; j < 4; j++) await s.ui.mockMouse.scroll(37, 8, 'down')
      })
      await s.frame()
    }
    expect(s.screen()).toContain('dv.formal')
  } finally {
    s.close()
  }
})

test('Details aligns wrapped fields and navigates nested groups', async () => {
  for (const width of [160, 84]) {
    await using project = await openUartAuthoringProject()
    const { client } = project
    const s = await renderShell(projectManifest(client), width, 52)
    try {
      await s.click('View')
      await s.click('Flow Manager')
      await s.frame()
      await s.click('rtl.generate')
      await s.frame()
      const details = () => s.screen().split('\n').slice(37, -2).join('\n')
      expect(details()).toMatch(/Type +Step.*\n.*Name +RTL Generation/)
      expect(details()).toMatch(/Instance +rtl.generate/)
      expect(details()).toMatch(/Model +demo\/uart/)
      expect(details()).toContain('Source')
      const lines = s.screen().split('\n')
      const header = lines.findIndex(
        (l) => l.includes('Source') && l.includes('Project'),
      )
      const line = lines[header] ?? ''
      const x = Bun.stringWidth(line.slice(0, line.lastIndexOf('Project')))
      await act(async () => {
        await s.ui.mockMouse.moveTo(x + 1, header)
      })
      await act(async () => {
        await Bun.sleep(400)
      })
      await s.frame()
      await s.frame()
      expect(s.screen().replace(/[\s│█]/g, '')).toContain(
        `${project.root}/.q3studio/steps/generate/STEP.md`,
      )
      await s.click('Runner')
      await s.key('END')
      await s.frame()
      expect(details()).toContain('Checks')
      expect(details()).not.toContain('onFail')
      await s.key('ARROW_RIGHT')
      await s.key('ARROW_RIGHT')
      await s.frame()
      expect(details()).toContain('kind')
      await s.key('ARROW_LEFT')
      await s.key('ARROW_LEFT')
      expect(details()).not.toContain('kind')
      await s.key('ARROW_LEFT')
      await s.key('RETURN')
      expect(details()).not.toContain('[1]')
      await s.key('HOME')
      expect(details()).toContain('RTL Generation')
    } finally {
      s.close()
    }
  }
})
