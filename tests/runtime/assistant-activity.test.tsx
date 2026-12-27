import { expect, mock, setDefaultTimeout, test } from 'bun:test'
import { TextAttributes } from '@opentui/core'
import type { PropsWithChildren } from 'react'
import { act } from 'react'
import { createNavigationStore, RouterView } from 'tcn-router'
import { routeManifest } from '../../.tcn-router/routes.generated'
import {
  type AssistantMessage,
  type AssistantOperation,
  type AssistantState,
  assistantMessageLimit,
  assistantOutputLimit,
} from '../../src/api/assistant'
import type { ProjectClient } from '../../src/api/client'
import { ApiError } from '../../src/api/error'
import { AssistantMessage as Message } from '../../src/tui/features/assistant/components/assistant-message'
import { replyParts } from '../../src/tui/features/assistant/lib/activity'
import { stepStatus } from '../../src/tui/features/execution/lib/step-status'
import { AppShell } from '../../src/tui/features/shell/components/app-shell'
import { ThemeProvider } from '../../src/tui/lib/ui/theme/provider'
import { projectRoutes } from '../../src/tui/start'
import { openTestProject } from '../fixtures/project'
import { renderTui } from './render-tui'

type Project = Awaited<ReturnType<typeof openTestProject>>

// Each case drives a whole shell over a local project server.
setDefaultTimeout(30000)

async function renderReply(text: string, width: number) {
  const message = {
    role: 'assistant',
    text,
    state: { status: 'completed' },
  } as const
  const ui = await renderTui(
    <ThemeProvider theme="dark">
      <Message {...message} />
    </ThemeProvider>,
    { width, height: 32 },
  )
  async function frame() {
    // A resize may first update the measured width and then the table layout.
    for (let pass = 0; pass < 3; pass++) await act(() => ui.renderOnce())
    return ui.captureCharFrame()
  }
  return { ui, frame, close: () => act(() => ui.dispose()) }
}

test('Assistant compact tables align cells, resize and retain styled Unicode text', async () => {
  const content = [
    '| Name | State | Value |',
    '| :--- | :---: | ---: |',
    '| **Alpha** | ready | `4` |',
    '| 表界 | in progress | 120 |',
    '| e\u0301 | 👩‍💻 | 9000 |',
    '| Wide | preservethislongword | 2 |',
  ].join('\n')
  const s = await renderReply(content, 62)
  try {
    const wide = await s.frame()
    const lines = wide.split('\n').map((line) => line.trimEnd())
    expect(lines[0]).toMatch(/^Name {2,}State {2,}Value$/)
    expect(lines[1]).toMatch(/^─+ {2}─+ {2}─+$/)
    expect(lines.filter((line) => line.includes('─'))).toHaveLength(1)
    expect(lines[2]).toMatch(/^Alpha {2,}ready {2,}4$/)
    expect(lines[2]?.length).toBe(lines[0]?.length)
    expect(Bun.stringWidth(lines[3] ?? '')).toBe(lines[0]?.length ?? 0)
    expect(Bun.stringWidth(lines[4] ?? '')).toBe(lines[0]?.length ?? 0)
    const spans = s.ui.captureSpans().lines.flatMap((line) => line.spans)
    expect(
      spans.some(
        ({ text, attributes }) =>
          text.includes('Alpha') && Boolean(attributes & TextAttributes.BOLD),
      ),
    ).toBe(true)
    await act(() => s.ui.resize(24, 32))
    const narrow = await s.frame()
    expect(narrow).toContain('表界')
    expect(narrow).toContain('e\u0301')
    expect(narrow).toContain('👩‍💻')
    expect(narrow).toContain('9000')
    expect(narrow.replace(/\s|\d/g, '')).toContain('Widepreservethislongword')
    expect(narrow).not.toContain('│')
    await act(() => s.ui.resize(8, 32))
    const stacked = await s.frame()
    expect(stacked).toContain('State:')
    expect(stacked).toContain('120')
    await act(() => s.ui.resize(62, 32))
    expect(await s.frame()).toBe(wide)
  } finally {
    await s.close()
  }
})

test('Assistant rich replies distinguish headings, quotes, tasks, rules and literal HTML', async () => {
  const s = await renderReply(
    [
      '# Main heading',
      '### Deep heading',
      '> First quote\n> Next line\n>\n>> Nested quote',
      '- [ ] Pending task\n- [x] Done task\n  - Child item',
      '---',
      'Escaped \\*asterisk\\*, &amp; &#169; &mdash; [Reference][destination] and ~~gone~~.',
      '[destination]: https://example.invalid/ref',
      '<b>literal HTML</b>',
      '```markdown\n| Literal | Example |\n| --- | --- |\n| A | B |\n```',
    ].join('\n\n'),
    72,
  )
  try {
    const frame = await s.frame()
    expect(frame).toMatch(/^Main heading/m)
    expect(frame).toMatch(/^ {4}Deep heading/m)
    expect(frame).toContain('│ First quote')
    expect(frame).toContain('│ Next line')
    expect(frame).toContain('│ │ Nested quote')
    expect(frame).toContain('☐ Pending task')
    expect(frame).toContain('☑ Done task')
    expect(frame).toMatch(/^ {2}• Child item/m)
    expect(frame).toMatch(/^─{60,}/m)
    expect(frame).toContain('*asterisk*, & © —')
    expect(frame).toContain('Reference (https://example.invalid/ref)')
    expect(frame).not.toContain('[destination]:')
    expect(frame).toContain('<b>literal HTML</b>')
    expect(frame).toContain('| Literal | Example |')
    expect(frame).toContain('| --- | --- |')
    const spans = s.ui.captureSpans().lines.flatMap((line) => line.spans)
    expect(
      spans.some(
        ({ text, attributes }) =>
          text.includes('gone') &&
          Boolean(attributes & TextAttributes.STRIKETHROUGH),
      ),
    ).toBe(true)
  } finally {
    await s.close()
  }
})

function operation(
  id: string,
  overrides: Partial<AssistantOperation> = {},
): AssistantOperation {
  return {
    id,
    label: id,
    status: 'completed',
    kind: 'operation',
    textOffset: 0,
    hasOutput: false,
    hasDiff: false,
    ...overrides,
  }
}

function seed(
  project: Project,
  reply: {
    text?: string
    operations?: AssistantOperation[]
    state?: AssistantState
  },
) {
  const store = project.state.assistant
  const sessionId = store.session().id
  const turn = {
    sessionId,
    turnId: 'turn',
    createdAt: new Date().toISOString(),
  }
  store.put({
    ...turn,
    id: 'request',
    role: 'user',
    text: 'Tidy the build',
    state: { status: 'completed' },
    context: { workbench: 'home' },
    delivery: 'steer',
  })
  const message: AssistantMessage = {
    ...turn,
    id: 'reply',
    role: 'assistant',
    text: reply.text ?? '',
    state: reply.state ?? { status: 'completed' },
    operations: reply.operations,
  }
  store.put(message)
  return message
}

const request = (
  overrides: Partial<Extract<AssistantState, { status: 'confirmation' }>> = {},
): AssistantState => ({
  status: 'confirmation',
  confirmationId: 'confirmation-1',
  operationId: 'delete',
  title: 'Delete build output',
  reason: 'Deletes data that cannot be recovered.',
  detail: 'rm -r build/old',
  destructive: true,
  hasDiff: false,
  ...overrides,
})

async function open(client: ProjectClient, width = 130, height = 40) {
  const manifest = {
    ...routeManifest,
    root: {
      ...projectRoutes(client).root,
      layout: ({ children }: PropsWithChildren) => (
        <ThemeProvider theme="dark">
          <AppShell client={client}>{children}</AppShell>
        </ThemeProvider>
      ),
    },
  }
  const ui = await renderTui(
    <RouterView store={createNavigationStore('/')} manifest={manifest} />,
    { width, height, kittyKeyboard: true },
  )
  const frame = async () => {
    await act(async () => {
      await Bun.sleep(15)
      await ui.renderOnce()
    })
  }
  const screen = () => ui.captureCharFrame()
  async function waitFor(
    wanted: string | (() => boolean),
    present = true,
    timeout = 3000,
  ) {
    const deadline = performance.now() + timeout
    while (performance.now() < deadline) {
      const found =
        typeof wanted === 'string' ? screen().includes(wanted) : wanted()
      if (found === present) return
      await frame()
    }
    throw Error(
      `Expected ${wanted} to be ${present ? 'visible' : 'absent'} in ${screen()}`,
    )
  }
  async function click(label: string, after = '') {
    await waitFor(label)
    const rows = screen().split('\n')
    const first = after ? rows.findIndex((row) => row.includes(after)) : 0
    const y = rows.findIndex((row, i) => i >= first && row.includes(label))
    const row = rows[y] ?? ''
    const x = Bun.stringWidth(row.slice(0, row.indexOf(label)))
    await act(async () => {
      await ui.mockMouse.click(x + 1, y)
    })
    await frame()
  }
  async function key(name: string, shift = false) {
    await act(async () => {
      ui.mockInput.pressKey(name, { shift })
    })
    await frame()
  }
  const focused = () => ui.renderer.currentFocusedRenderable?.id
  async function focusedLine() {
    await frame()
    const node = ui.renderer.currentFocusedRenderable
    if (!node) return ''
    return screen().split('\n')[node.screenY] ?? ''
  }
  /** Tabs until the focused control itself shows the label. */
  async function tabTo(label: string) {
    for (let step = 0; step < 40; step++) {
      await key('TAB')
      const line = await focusedLine()
      const node = ui.renderer.currentFocusedRenderable
      if (!node) continue
      if (line.slice(node.screenX, node.screenX + node.width).includes(label))
        return
    }
    throw Error(`Could not focus ${label} in ${screen()}`)
  }
  await frame()
  await click('View')
  await click('Task Manager')
  await key('F7')
  // A waiting deletion may already have moved focus from the prompt to Reject.
  await waitFor('SidePanel › Assistant')
  return {
    ui,
    screen,
    waitFor,
    click,
    key,
    frame,
    focused,
    focusedLine,
    tabTo,
    close: () => act(() => ui.renderer.destroy()),
  }
}

test('reply parts interleave activity and group only consecutive reads and searches', () => {
  const read = (id: string, textOffset: number) =>
    operation(id, { kind: 'read', textOffset })
  const parts = replyParts('Look.\nDone.', [
    read('a', 6),
    operation('search', { kind: 'search', textOffset: 6 }),
    operation('edit', { kind: 'edit', textOffset: 6 }),
    read('b', 6),
    // Past the text that has arrived so far.
    read('c', 500),
  ])
  expect(
    parts.map((part) =>
      part.kind === 'text'
        ? part.text
        : part.rows.map((row) => row.map((op) => op.id)),
    ),
  ).toEqual(['Look.\n', [['a', 'search'], ['edit'], ['b']], 'Done.', [['c']]])
  const fenced = 'A\n```sh\nls\n```\nB'
  expect(
    replyParts(fenced, [read('a', 9)]).map((part) =>
      part.kind === 'text' ? part.text : 'activity',
    ),
  ).toEqual(['A\n```sh\nls\n```\n', 'activity', 'B'])
  expect(replyParts('', [])).toEqual([])
})

for (const [width, height] of [
  [130, 40],
  [80, 30],
] as const) {
  test(`Assistant activity groups reads and expands rows with output at ${width} columns`, async () => {
    await using project = await openTestProject()
    seed(project, {
      text: 'Checking.\n\nAll done.',
      operations: [
        operation('one', {
          label: 'Read flow',
          kind: 'read',
          detail: 'flows/chip/FLOW.md',
          textOffset: 11,
        }),
        operation('two', {
          label: 'Search steps',
          kind: 'search',
          status: 'failed',
          reason: 'No matches.',
          textOffset: 11,
        }),
        operation('run', {
          label: 'Run tests',
          kind: 'shell',
          detail: 'bun test',
          hasOutput: true,
          textOffset: 11,
        }),
        operation('gone', {
          label: 'Fetch page',
          kind: 'web',
          hasOutput: true,
          textOffset: 11,
        }),
      ],
    })
    const read = mock<ProjectClient['assistant']['getOperationOutput']>(
      async (id, range) => {
        if (id === 'gone')
          throw new ApiError('NOT_FOUND', 'Operation output not found.')
        return range?.offset
          ? { text: 'second page', truncated: true }
          : { text: 'first page\n', nextOffset: 11, truncated: true }
      },
    )
    const s = await open(
      {
        ...project.client,
        assistant: { ...project.client.assistant, getOperationOutput: read },
      },
      width,
      height,
    )
    try {
      await s.waitFor('1 read, 1 search')
      const rows = s.screen().split('\n')
      const at = (text: string) => rows.findIndex((row) => row.includes(text))
      expect(at('Checking.')).toBeLessThan(at('1 read, 1 search'))
      expect(at('1 read, 1 search')).toBeLessThan(at('Run tests'))
      expect(at('Fetch page')).toBeLessThan(at('All done.'))
      expect(s.screen()).toContain('No matches.')
      expect(s.screen()).not.toContain('Read flow')
      expect(read).not.toHaveBeenCalled()

      await s.tabTo('1 read, 1 search')
      await s.key('RETURN')
      await s.waitFor('Read flow')
      await s.click('Read flow')
      await s.waitFor('flows/chip/')
      // The keyboard closes and reopens the focused row.
      await s.key('RETURN')
      await s.waitFor('flows/chip/', false)
      await s.key('RETURN')
      await s.waitFor('flows/chip/')
      await s.click('1 read, 1 search')
      await s.waitFor('Read flow', false)

      await s.click('Run tests')
      await s.waitFor('first page')
      expect(s.screen()).toContain('bun test')
      expect(s.screen()).not.toContain('Output was cut')
      await s.click('Load more')
      await s.waitFor('second page')
      expect(s.screen()).toContain('first page')
      expect(s.screen()).toContain('Output was cut')
      expect(s.screen()).not.toContain('Load more')
      expect(read.mock.calls.map(([, range]) => range?.offset)).toEqual([0, 11])
      await s.click('Run tests')
      await s.waitFor('first page', false)

      await s.click('Fetch page')
      await s.waitFor('No output')
      expect(s.screen()).not.toContain('not found')
      expect(s.screen()).not.toContain('Retry')
    } finally {
      await s.close()
    }
  })
}

test('Assistant shows applied and missing diffs without an error', async () => {
  await using project = await openTestProject()
  seed(project, {
    operations: [
      operation('edit', { label: 'Edit flow', kind: 'edit', hasDiff: true }),
      operation('lost', { label: 'Edit notes', kind: 'edit', hasDiff: true }),
    ],
  })
  project.state.assistant.saveDiff('edit', {
    path: 'flows/chip/FLOW.md',
    patch: '-gate: manual\n+gate: auto\n',
  })
  const s = await open(project.client)
  try {
    await s.waitFor('View diff')
    await s.click('View diff')
    await s.waitFor('+gate: auto')
    expect(s.screen()).toContain('flows/chip/FLOW.md')
    await s.key('ESCAPE')
    await s.waitFor('+gate: auto', false)
    expect(await s.focusedLine()).toContain('View diff')

    await s.tabTo('View diff')
    await s.key('RETURN')
    await s.waitFor('No diff recorded.')
    await s.key('ESCAPE')
    await s.waitFor('No diff recorded.', false)
  } finally {
    await s.close()
  }
})

test('a waiting deletion request shows the whole command and focuses Reject', async () => {
  await using project = await openTestProject()
  const detail = `rm -r ${'very-long-directory/'.repeat(8)}end-marker`
  seed(project, {
    state: request({ detail, rule: 'rm -r build/*' }),
    operations: [operation('delete', { status: 'confirmation' })],
  })
  const s = await open(project.client, 80, 40)
  try {
    await s.waitFor('rm -r build/*')
    // Nothing is cut: the reason, the end of the command and the rule wrap.
    expect(s.screen()).toContain('Always allow saves:')
    expect(s.screen()).toContain('recovered.')
    expect(s.screen()).toContain('marker')
    expect(s.screen()).toContain('Allow once')
    await s.waitFor('SidePanel › Assistant › Permission › Reject')
    expect(await s.focusedLine()).toContain('Reject')
  } finally {
    await s.close()
  }
})

test('the narrowest SidePanel keeps every decision reachable and Enter never allows', async () => {
  await using project = await openTestProject()
  const lines = Array.from({ length: 30 }, (_, i) => `echo step-${i}`)
  seed(project, {
    state: request({ detail: lines.join('\n'), rule: 'echo *' }),
  })
  const confirm = mock<ProjectClient['assistant']['confirm']>(
    async (_, decision) => {
      // Keep the request open after a rejection to try the other controls.
      if (decision === 'reject') throw Error('Server refused.')
    },
  )
  const s = await open(
    {
      ...project.client,
      assistant: { ...project.client.assistant, confirm },
    },
    80,
    30,
  )
  try {
    await s.waitFor('Allow once')
    const handle = () => s.screen().split('\n')[6]?.indexOf('│', 10) ?? -1
    const before = handle()
    await act(async () => {
      await s.ui.mockMouse.drag(before, 6, 1, 6)
    })
    await s.frame()
    await s.waitFor(() => handle() < before)
    // At this width every decision has its own row and its full label.
    const rowOf = (label: RegExp) =>
      s
        .screen()
        .split('\n')
        .findIndex((line) => label.test(line))
    // Only the scrollbar may share a label's side of the SidePanel.
    await s.waitFor(() => rowOf(/^\s*Reject[^A-Za-z│]*│/) >= 0)
    const top = rowOf(/^\s*Reject[^A-Za-z│]*│/)
    const rows = s.screen().split('\n')
    expect(rows[top + 1]).toMatch(/^\s*Always allow[^A-Za-z│]*│/)
    expect(rows[top + 2]).toMatch(/^\s*Allow once[^A-Za-z│]*│/)
    // The tab keeps its whole label and its waiting mark at this width.
    expect(
      rows.find((line) => line.includes('Active'))?.split('│')[0],
    ).toContain(`Assistant${stepStatus.waiting.icon}`)

    // Enter in the message field rejects and can never allow.
    await s.click('Optional')
    for (const char of 'no') await s.key(char)
    await s.key('RETURN')
    await s.waitFor(() => confirm.mock.calls.length === 1)
    expect(confirm.mock.calls).toEqual([['confirmation-1', 'reject', 'no']])
    await s.frame()

    // The keyboard reaches each control.
    for (const action of ['Reject', 'Always allow', 'Allow once']) {
      const crumb = `Permission › ${action}`
      for (let step = 0; step < 30 && !s.screen().includes(crumb); step++)
        await s.key('TAB')
      expect(s.screen()).toContain(crumb)
    }
    expect(confirm).toHaveBeenCalledTimes(1)
    await s.key('RETURN')
    expect(confirm.mock.calls[1]).toEqual(['confirmation-1', 'once'])
  } finally {
    await s.close()
  }
})

const statusLine = (screen: string) => screen.trimEnd().split('\n').at(-1) ?? ''

test('a request scrolled out of view is announced and Reject scrolls back into view', async () => {
  await using project = await openTestProject()
  const lines = Array.from({ length: 40 }, (_, i) => `echo step-${i}`)
  seed(project, {
    state: request({ detail: lines.join('\n'), destructive: false }),
  })
  const s = await open(project.client, 94, 25)
  try {
    await s.waitFor('Allow once')
    await s.waitFor(() => !statusLine(s.screen()).includes('Permission needed'))
    for (let i = 0; i < 30 && s.screen().includes('Allow once'); i++) {
      await act(async () => {
        await s.ui.mockMouse.scroll(8, 8, 'up')
      })
      await s.frame()
    }
    await s.waitFor('Allow once', false)
    await s.waitFor(() => statusLine(s.screen()).includes('Permission needed'))
    expect(s.screen()).toContain(`Assistant${stepStatus.waiting.icon}`)
    expect(statusLine(s.screen())).toContain(
      `${stepStatus.waiting.icon} Permission needed`,
    )

    for (let step = 0; step < 40; step++) {
      await s.key('TAB')
      if (s.screen().includes('Permission › Reject')) break
    }
    await s.waitFor('Permission › Reject')
    expect(await s.focusedLine()).toContain('Reject')
    await s.waitFor(() => !statusLine(s.screen()).includes('Permission needed'))
  } finally {
    await s.close()
  }
})

test('a request behind a closed panel or another tab is opened from the status bar', async () => {
  await using project = await openTestProject()
  seed(project, { state: request({ destructive: false }) })
  const { client } = project
  let resolved = false
  let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
  const s = await open({
    ...client,
    subscribe(listener) {
      const previous = emit
      emit = (event) => {
        previous(event)
        listener(event)
      }
      return client.subscribe(listener)
    },
    assistant: {
      ...client.assistant,
      listMessages: async (id, page) => {
        const result = await client.assistant.listMessages(id, page)
        if (resolved)
          for (const item of result.items) item.state = { status: 'completed' }
        return result
      },
    },
  })
  const needed = () => statusLine(s.screen()).includes('Permission needed')
  const openFromStatus = async () => {
    await s.waitFor(needed)
    await s.click('Permission needed')
    await s.waitFor('Permission › Reject')
    expect(await s.focusedLine()).toContain('Reject')
    await s.waitFor(() => !needed())
  }
  try {
    await s.waitFor('Allow once')
    // Closed SidePanel.
    await s.click('\uea76')
    await s.waitFor('Allow once', false)
    await openFromStatus()

    // SidePanel showing Tickets.
    await s.click('View')
    await s.click('Group Chat')
    await s.waitFor(`Assistant${stepStatus.waiting.icon}`)
    await openFromStatus()

    // Home has no conversation of its own.
    await act(async () => {
      s.ui.mockInput.pressKey('p', { ctrl: true })
    })
    await s.frame()
    await s.click('Home')
    await s.waitFor('Allow once', false)
    await openFromStatus()

    // Once the request is resolved there is nothing left to announce.
    await s.click('View')
    await s.click('Task Manager')
    await s.click('\uea76')
    await s.waitFor(needed)
    resolved = true
    const { revision } = await client.getSnapshot()
    await act(async () =>
      emit({
        revision,
        type: 'assistant.updated',
        turn: {
          sessionId: project.state.assistant.session().id,
          turnId: 'turn',
          state: { status: 'completed' },
        },
      }),
    )
    await s.waitFor(() => !needed())
  } finally {
    await s.close()
  }
})

/** A shell over a held, rewritable history, with events sent by the test. */
async function openWatched(project: Project, width?: number) {
  const { client } = project
  const server: { state?: AssistantState; held?: Promise<void> } = {}
  let listeners: Parameters<ProjectClient['subscribe']>[0] = () => {}
  const listMessages = mock<ProjectClient['assistant']['listMessages']>(
    async (id, page) => {
      await server.held
      const result = await client.assistant.listMessages(id, page)
      if (server.state)
        for (const item of result.items)
          if (item.role === 'assistant') item.state = server.state
      return result
    },
  )
  const s = await open(
    {
      ...client,
      subscribe(listener) {
        const previous = listeners
        listeners = (event) => {
          previous(event)
          listener(event)
        }
        return client.subscribe(listener)
      },
      assistant: { ...client.assistant, listMessages },
    },
    width,
  )
  const { revision } = await client.getSnapshot()
  const needed = () => statusLine(s.screen()).includes('Permission needed')
  return {
    ...s,
    server,
    listMessages,
    needed,
    async emit(event: Parameters<typeof listeners>[0]) {
      await act(async () => listeners(event))
      await s.frame()
    },
    update: (turnId: string, state: AssistantState) => ({
      revision,
      type: 'assistant.updated' as const,
      turn: {
        sessionId: project.state.assistant.session().id,
        turnId,
        state,
      },
    }),
    draftSaved: {
      revision,
      type: 'project.changed' as const,
      areas: ['assistant' as const],
    },
    reconnected: {
      revision,
      type: 'connection.changed' as const,
      state: 'connected' as const,
    },
    async settle() {
      for (let i = 0; i < 10; i++) await s.frame()
    },
  }
}

test('Assistant references resolve across activity while streaming and after settling', async () => {
  await using project = await openTestProject()
  const before = [
    '[back]: https://example.invalid/board',
    '',
    'Before [UART][ref].',
    '',
    '[Unresolved][fake].',
    '',
    '',
  ].join('\n')
  const after = [
    '[ref]: https://example.invalid/uart',
    '[ref]: https://example.invalid/wrong',
    '[back]: https://example.invalid/wrong-back',
    '',
    'After [Board][back].',
    '',
    '```markdown',
    '[fake]: https://example.invalid/example',
    '```',
  ].join('\n')
  const reply = seed(project, {
    text: before,
    state: { status: 'running' },
    operations: [
      operation('Read fixture', { kind: 'read', textOffset: before.length }),
    ],
  })
  const s = await openWatched(project, 200)
  try {
    await s.waitFor('Before [UART][ref]')
    await s.waitFor('Read fixture')
    await s.waitFor('Stop')
    const turn = s.update('turn', { status: 'completed' })
    await s.emit({
      type: 'assistant.delta',
      revision: turn.revision,
      sessionId: turn.turn.sessionId,
      turnId: turn.turn.turnId,
      messageId: 'reply',
      offset: before.length,
      text: after,
    })
    const uart = 'UART (https://example.invalid/uart)'
    const board = 'Board (https://example.invalid/board)'
    const verify = async () => {
      await s.waitFor(uart)
      await s.waitFor(board)
      const frame = s.screen()
      expect(frame.split(uart)).toHaveLength(2)
      expect(frame.split(board)).toHaveLength(2)
      expect(frame).not.toContain('[ref]:')
      expect(frame).not.toContain('[back]:')
      expect(frame).not.toContain('example.invalid/wrong')
      expect(frame).toContain('[Unresolved][fake]')
      expect(frame).toContain('[fake]: https://example.invalid/example')
      expect(frame.indexOf('Read fixture')).toBeGreaterThan(frame.indexOf(uart))
      expect(frame.indexOf(board)).toBeGreaterThan(
        frame.indexOf('Read fixture'),
      )
    }
    await verify()
    s.server.state = { status: 'completed' }
    project.state.assistant.put({
      ...reply,
      text: before + after,
      state: { status: 'completed' },
    })
    await s.emit(turn)
    await s.waitFor('Stop', false)
    await verify()
  } finally {
    await s.close()
  }
})

test('a draft save during a read does not lose the waiting request', async () => {
  await using project = await openTestProject()
  seed(project, { state: { status: 'running' } })
  const s = await openWatched(project)
  try {
    await s.waitFor('Working...')
    await s.click('\uea76')
    await s.waitFor('Working...', false)
    const gate = Promise.withResolvers<void>()
    s.server.held = gate.promise
    s.server.state = request()
    // A request announced by its update, then typing saves the draft.
    await s.emit(s.update('turn', request()))
    await s.emit(s.draftSaved)
    gate.resolve()
    await s.waitFor(s.needed)

    // The same while the history is read again after a reconnect.
    await s.emit(s.update('turn', { status: 'completed' }))
    await s.waitFor(s.needed, false)
    const again = Promise.withResolvers<void>()
    s.server.held = again.promise
    await s.emit(s.reconnected)
    await s.emit(s.draftSaved)
    again.resolve()
    await s.waitFor(s.needed)
  } finally {
    await s.close()
  }
})

test('turn updates change only their own request without reading history', async () => {
  await using project = await openTestProject()
  seed(project, { state: request() })
  const s = await openWatched(project)
  try {
    await s.waitFor('Allow once')
    await s.click('\uea76')
    await s.waitFor(s.needed)
    await s.settle()
    const reads = s.listMessages.mock.calls.length

    await s.emit(s.update('later', { status: 'queued' }))
    await s.settle()
    expect(s.needed()).toBe(true)

    await s.emit(s.update('turn', { status: 'running' }))
    await s.waitFor(s.needed, false)
    expect(s.listMessages).toHaveBeenCalledTimes(reads)

    // An answer arriving during a read wins over the older page.
    s.server.state = request()
    const gate = Promise.withResolvers<void>()
    s.server.held = gate.promise
    await s.emit(s.reconnected)
    await s.emit(s.update('turn', { status: 'completed' }))
    gate.resolve()
    await s.settle()
    expect(s.needed()).toBe(false)
  } finally {
    await s.close()
  }
})

test('stored operation output is read from the server a page at a time', async () => {
  await using project = await openTestProject()
  seed(project, {
    operations: [
      operation('run', { label: 'Run tests', kind: 'shell', hasOutput: true }),
    ],
  })
  project.state.assistant.saveOutput(
    'run',
    `head-marker\n${'a'.repeat(assistantOutputLimit)}\ntail-marker`,
    true,
  )
  const s = await open(project.client)
  try {
    await s.click('Run tests')
    await s.waitFor('Load more')
    expect(s.screen()).not.toContain('tail-marker')
    await s.click('Load more')
    await s.waitFor('Load more', false)
    // The second page extends the output box, which scrolls on its own.
    await s.key('END')
    await s.waitFor('tail-marker')
    expect(s.screen()).toContain('Output was cut')
    expect(s.screen()).not.toContain('Load more')
  } finally {
    await s.close()
  }
})

for (const typing of [false, true]) {
  test(`an arriving deletion request ${typing ? 'leaves typed text alone' : 'focuses Reject'}`, async () => {
    await using project = await openTestProject()
    seed(project, { state: { status: 'running' } })
    let emit: Parameters<ProjectClient['subscribe']>[0] = () => {}
    let arrived = false
    const client = project.client
    const s = await open({
      ...client,
      subscribe(listener) {
        const previous = emit
        emit = (event) => {
          previous(event)
          listener(event)
        }
        return client.subscribe(listener)
      },
      assistant: {
        ...client.assistant,
        listMessages: async (id, page) => {
          const result = await client.assistant.listMessages(id, page)
          if (arrived)
            for (const item of result.items)
              if (item.role === 'assistant') item.state = request()
          return result
        },
      },
    })
    try {
      await s.waitFor('Working...')
      if (typing) for (const char of 'wait') await s.key(char)
      arrived = true
      const { revision } = await client.getSnapshot()
      await act(async () =>
        emit({
          revision,
          type: 'assistant.updated',
          turn: {
            sessionId: project.state.assistant.session().id,
            turnId: 'turn',
            state: request(),
          },
        }),
      )
      await s.waitFor('Allow once')
      if (typing) expect(s.focused()).toBe('assistant-prompt')
      else expect(await s.focusedLine()).toContain('Reject')
      // Without a rule the request can only be allowed once.
      expect(s.screen()).not.toContain('Always allow')
    } finally {
      await s.close()
    }
  })
}

test('decisions send once, with an optional rejection message, and failures stay visible', async () => {
  await using project = await openTestProject()
  seed(project, { state: request({ rule: 'rm -r build/*' }) })
  let failure: Error | undefined = new ApiError(
    'CONFLICT',
    'Confirmation is no longer available.',
  )
  const confirm = mock<ProjectClient['assistant']['confirm']>(async () => {
    if (failure) throw failure
  })
  const client = {
    ...project.client,
    assistant: { ...project.client.assistant, confirm },
  }
  const s = await open(client)
  try {
    await s.click('Always allow', 'Optional message')
    await s.waitFor('Confirmation is no longer')
    expect(s.screen()).toContain('rm -r build/old')
    expect(confirm.mock.calls).toEqual([['confirmation-1', 'always']])

    failure = undefined
    await s.click('Optional message')
    for (const char of 'keep') await s.key(char)
    await act(async () => {
      s.ui.mockInput.pressKey('RETURN', { ctrl: true })
    })
    await s.frame()
    expect(confirm.mock.calls[1]).toEqual(['confirmation-1', 'reject', 'keep'])
    expect(s.focused()).toBe('assistant-prompt')
    // An accepted request cannot be decided again while history catches up.
    await s.click('Allow once')
    expect(confirm).toHaveBeenCalledTimes(2)
  } finally {
    await s.close()
  }
})

test('rejecting without a message sends none and long messages stop at the limit', async () => {
  await using project = await openTestProject()
  seed(project, { state: request({ destructive: false }) })
  const confirm = mock<ProjectClient['assistant']['confirm']>(async () => {
    throw Error('Server refused.')
  })
  const s = await open({
    ...project.client,
    assistant: { ...project.client.assistant, confirm },
  })
  try {
    await s.click('Reject')
    await s.waitFor('Server refused.')
    expect(confirm.mock.calls).toEqual([['confirmation-1', 'reject']])
    await s.click('Optional message')
    await act(async () => {
      await s.ui.mockInput.pasteBracketedText(
        'x'.repeat(assistantMessageLimit + 10),
      )
    })
    await s.waitFor(`Limited to ${assistantMessageLimit} characters.`)
    await s.click('Reject')
    expect(confirm.mock.calls[1]?.[2]).toHaveLength(assistantMessageLimit)
  } finally {
    await s.close()
  }
})

test('observers read the request and its diff without decision controls', async () => {
  await using project = await openTestProject()
  seed(project, {
    state: request({ rule: 'rm -r build/*', hasDiff: true }),
  })
  const observer = await project.connect()
  expect(observer.info.access).toBe('read_only')
  const s = await open({
    ...observer,
    assistant: {
      ...observer.assistant,
      getConfirmationDiff: async () => ({ path: 'a.md', patch: '+preview' }),
    },
  })
  try {
    await s.waitFor('rm -r build/old')
    await s.waitFor(`Assistant${stepStatus.waiting.icon}`)
    // The rule line also says "Always allow"; match the controls' own text.
    expect(s.screen()).not.toMatch(
      /Reject|Allow once|Always allow(?! saves)|Optional message/,
    )
    await s.click('View diff')
    await s.waitFor('+preview')
    await s.key('ESCAPE')
    await s.waitFor('rm -r build/old')
  } finally {
    await s.close()
  }
})

test('the panel and Settings follow the effective permission mode and saved rules', async () => {
  await using project = await openTestProject()
  const { client, state } = project
  state.assistant.addRule('shell', 'git push *')
  state.assistant.addRule('delete', 'build/*')
  const s = await open(client, 130, 44)
  try {
    expect(s.screen()).not.toContain('Full permissions')
    const apply = async (value: 'ask' | 'full') => {
      const view = await client.settings.get('user')
      await client.settings.apply({
        layer: 'user',
        revision: view.revision,
        edits: [{ op: 'set', path: ['assistant', 'permissions'], value }],
      })
    }
    await act(() => apply('full'))
    await s.waitFor('Full permissions')
    await act(() => apply('ask'))
    await s.waitFor('Full permissions', false)

    await s.click('Edit')
    await s.click('Settings')
    await s.click('Assistant', 'Models')
    await s.waitFor('shell: git push *')
    expect(s.screen()).toContain('User / Assistant')
    expect(s.screen()).toContain('delete: build/*')
    expect(s.screen().replace(/\s+/g, ' ')).toContain('raise budgets.')
    await s.click(' Full')
    await s.waitFor('Permissions *')
    await s.click('Apply')
    await s.waitFor('Applied')
    const effective = async () =>
      (await client.settings.get('user')).fields.find(
        (field) => field.path.join('.') === 'assistant.permissions',
      )?.value
    expect(await effective()).toBe('full')

    const remove = async () => {
      // The remove button is the last control on its rule's row.
      for (let step = 0; step < 40; step++) {
        await s.key('TAB')
        if ((await s.focusedLine()).includes('git push *')) return
      }
      throw Error(`Missing remove control in ${s.screen()}`)
    }
    await remove()
    await s.key('RETURN')
    await s.waitFor('shell: git push *', false)
    expect(state.assistant.rules().map((rule) => rule.action)).toEqual([
      'delete',
    ])
    // Focus moves to the neighboring rule, then the list reports it is empty.
    expect(await s.focusedLine()).toContain('build/*')
    await s.key('RETURN')
    await s.waitFor('No saved rules.')
    expect(state.assistant.rules()).toEqual([])

    await s.click('This session')
    await s.click('Assistant', 'This session')
    await s.waitFor('This session / Assistant')
    await s.waitFor('Permissions')
    expect(s.screen()).toContain('Inherited from User')
  } finally {
    await s.close()
  }
})

test('observers see saved rules read-only and Project offers no permission choice', async () => {
  await using project = await openTestProject()
  project.state.assistant.addRule('shell', 'git push *')
  const observer = await project.connect()
  const s = await open(observer, 130, 44)
  try {
    await s.click('Edit')
    await s.click('Settings')
    await s.click('Assistant', 'Models')
    await s.waitFor('shell: git push *')
    expect(s.screen()).toContain('Read-only')
    const row = s
      .screen()
      .split('\n')
      .find((line) => line.includes('git push *'))
    expect(row).not.toContain('\uea76')
    await s.click('Ask')
    expect(s.screen()).not.toContain('Permissions *')
  } finally {
    await s.close()
  }
})
