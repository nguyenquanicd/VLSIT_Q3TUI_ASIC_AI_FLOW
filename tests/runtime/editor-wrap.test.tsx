import { afterEach, expect, mock, test } from 'bun:test'
import { TextareaRenderable } from '@opentui/core'
import { act } from 'react'
import type { ProjectClient, ProjectLauncher } from '../../src/api/client'
import { createProjectSwitch } from '../../src/tui/features/project/lib/project-switch'
import {
  openUartAuthoringProject,
  uartFlow,
} from '../fixtures/flows/uart/authoring'
import {
  disposeShell,
  fixtureLauncher,
  projectManifest,
  renderProjectSwitch,
  renderShell,
} from './shell-fixture'

afterEach(disposeShell)

const key = { ...uartFlow, kind: 'flow' } as const
const path = 'notes/wrap.txt'
const longLine = `WRAP_START ${'segment '.repeat(35)}WRAP_END`

type Screen = Awaited<ReturnType<typeof renderShell>>
async function flowManager(s: Screen) {
  await s.click('View')
  await s.click('Flow Manager', 0)
  await s.waitFor('Files')
  return s
}

function editor(s: Screen, id = 'definition-source') {
  const node = s.ui.renderer.root.findDescendantById(id)
  if (!(node instanceof TextareaRenderable))
    throw Error(`Missing source editor ${id}`)
  return node
}

async function wrapKey(s: Screen) {
  await act(async () => s.ui.mockInput.pressKey('w', { meta: true }))
  await s.frame()
}

async function openWithPreference(
  client: ProjectClient,
  editorWrap: NonNullable<ProjectLauncher['editorWrap']>,
) {
  return flowManager(
    await renderProjectSwitch(
      createProjectSwitch(client, fixtureLauncher({ editorWrap })),
      105,
    ),
  )
}

test('visual rows and gutter reflow at narrow widths without changing a selected draft', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const save = mock(client.workflow.saveDefinition)
  client.workflow.saveDefinition = save
  const s = await flowManager(
    await renderShell(projectManifest(client), 132, 32),
  )
  try {
    await s.waitFor('Wrap: off')
    const node = editor(s)
    const original = node.plainText
    const row = original.split('\n').length
    await act(async () => {
      node.focus()
      node.cursorOffset = original.length
      node.insertText(`\n${longLine}\nAFTER_WRAP`)
      node.setCursor(row, 8)
      node.setSelection(node.cursorOffset - 5, node.cursorOffset)
    })
    await s.frame()
    expect(node.virtualLineCount).toBe(node.lineCount)
    const draft = node.plainText
    const cursor = node.logicalCursor
    const selection = node.getSelection()
    expect(selection).not.toBeNull()
    await wrapKey(s)
    await s.waitFor('Wrap: on')
    expect(node.wrapMode).toBe('char')
    expect(node.virtualLineCount).toBeGreaterThan(node.lineCount)
    expect(node.logicalCursor).toEqual(cursor)
    expect(node.getSelection()).toEqual(selection)
    expect(s.ui.renderer.currentFocusedEditor).toBe(node)

    function gutter(marker: string) {
      const line = s
        .screen()
        .split('\n')
        .find((text) => text.includes(marker))
      if (!line) throw Error(`Missing rendered marker: ${marker}`)
      return line.slice(
        node.screenX - String(node.lineCount).length - 1,
        node.screenX,
      )
    }
    await s.waitFor('AFTER_WRAP')
    expect(gutter('WRAP_START').trim()).toBe(String(row + 1))
    expect(gutter('WRAP_END').trim()).toBe('')
    expect(gutter('AFTER_WRAP').trim()).toBe(String(row + 2))
    const wideCount = node.editorView.getTotalVirtualLineCount()
    const wideWidth = node.width
    await act(() => s.ui.resize(54, 32))
    await s.frame()
    await s.waitFor('Wrap: on')
    expect(node.width).toBeLessThan(wideWidth)
    expect(node.editorView.getTotalVirtualLineCount()).toBeGreaterThan(
      wideCount,
    )
    expect(node.logicalCursor).toEqual(cursor)
    expect(node.getSelection()).toEqual(selection)
    await s.click('Wrap: on')
    await s.waitFor('Wrap: off')
    expect(editor(s)).toBe(node)
    expect(node.logicalCursor).toEqual(cursor)
    expect(node.getSelection()).toEqual(selection)
    expect(s.ui.renderer.currentFocusedEditor).toBe(node)
    expect(node.plainText).toBe(draft)
    expect(save).not.toHaveBeenCalled()
    expect((await client.workflow.getDefinition(key)).content).toBe(original)
  } finally {
    await s.close()
  }
})

test('wrapped YAML keeps highlighting and completion on their logical rows', async () => {
  await using project = await openUartAuthoringProject()
  const s = await flowManager(
    await renderShell(projectManifest(project.client), 132, 32),
  )
  try {
    const node = editor(s)
    await s.click('Wrap: off')
    await act(async () => {
      node.setCursor(0, 3)
      node.insertText(`\n# ${longLine}`)
    })
    const row = node.plainText
      .split('\n')
      .findIndex((line) => line.startsWith('stages:'))
    expect(row).toBeGreaterThan(1)
    await s.waitFor(() => node.getLineHighlights(row).length > 0)
    await act(async () => {
      node.deleteRange(row, 0, row + 1, 0)
      node.setCursor(row, 0)
      node.insertText('stages: [rt]\n')
      node.setCursor(row, 'stages: [rt'.length)
    })
    await s.frame()
    expect(node.visualCursor.visualRow + node.scrollY).toBeGreaterThan(row)
    await s.key(' ', true)
    await s.waitFor('Flow Manager › Definition source › Completion')
    await s.key('TAB')
    expect(node.plainText.split('\n')[row]).toBe('stages: [rtl]')
    expect(node.plainText.split('\n')[1]).toBe(`# ${longLine}`)
    expect(s.ui.renderer.currentFocusedEditor).toBe(node)
  } finally {
    await s.close()
  }
})

test('explicitly saves the original logical line in a wrapped definition', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const original = await client.workflow.getDefinition(key)
  const save = mock(client.workflow.saveDefinition)
  client.workflow.saveDefinition = save
  const s = await flowManager(
    await renderShell(projectManifest(client), 132, 32),
  )
  try {
    await s.click('Wrap: off')
    const node = editor(s)
    const additions = `\n${longLine}\n`
    const content = original.content + additions
    await act(async () => {
      node.cursorOffset = original.content.length
      s.ui.mockInput.pasteBracketedText(additions)
    })
    await s.waitFor('* uart/FLOW.md')
    expect(node.wrapMode).toBe('char')
    expect(node.editorView.getTotalVirtualLineCount()).toBeGreaterThan(
      node.lineCount,
    )
    expect(save).not.toHaveBeenCalled()
    await s.key('s', true)
    await s.waitFor('* uart/FLOW.md', false)
    expect(save.mock.calls).toEqual([
      [{ key, revision: original.revision, content }],
    ])
    await act(async () => {
      expect((await client.workflow.getDefinition(key)).content).toBe(content)
    })
    expect(node.wrapMode).toBe('char')
  } finally {
    await s.close()
  }
})

test('explicitly saves the original logical line in a wrapped editable companion', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const original = await client.workflow.saveCompanion({
    key,
    path,
    content: 'Initial note\n',
    revision: null,
  })
  const save = mock(client.workflow.saveCompanion)
  client.workflow.saveCompanion = save
  const s = await flowManager(
    await renderShell(projectManifest(client), 105, 32),
  )
  try {
    await s.click('Wrap: off')
    await s.click('Files')
    await s.click(path)
    await s.waitFor('Initial note')
    const node = editor(s, 'companion-content')
    const additions = `${longLine}\n`
    const content = original.content + additions
    await act(async () => {
      node.cursorOffset = original.content.length
      s.ui.mockInput.pasteBracketedText(additions)
    })
    await s.waitFor(`* ${path}`)
    expect(node.wrapMode).toBe('char')
    expect(node.editorView.getTotalVirtualLineCount()).toBeGreaterThan(
      node.lineCount,
    )
    expect(save).not.toHaveBeenCalled()
    await s.key('s', true)
    await s.waitFor(`* ${path}`, false)
    expect(save.mock.calls).toEqual([
      [{ key, path, revision: original.revision, content }],
    ])
    await act(async () => {
      expect((await client.workflow.getCompanion({ key, path })).content).toBe(
        content,
      )
    })
    expect(node.wrapMode).toBe('char')
  } finally {
    await s.close()
  }
})

test('a diagnostic after offscreen wrapped rows reveals its logical source location', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const target = 'stages: [] # diagnostic target'
  const content = [
    '---',
    'display_name: Broken',
    `# ${'padding '.repeat(300)}`,
    target,
    'schema_version: 1',
    'version: 1.0.0',
    'description: Example',
    '---',
    '',
  ].join('\n')
  const validation = await client.workflow.validateDefinition({ key, content })
  const diagnostic = validation.diagnostics.find(({ message }) =>
    message.includes('stages must NOT have fewer'),
  )
  const { line, column } = diagnostic?.location ?? {}
  if (!line || !column)
    throw Error('Expected the stages diagnostic to have source coordinates.')
  const s = await flowManager(
    await renderShell(projectManifest(client), 160, 40),
  )
  try {
    await s.click('Wrap: off')
    const node = editor(s)
    await act(async () => {
      node.setText(content)
      node.setCursor(0, 0)
    })
    await s.waitFor('* uart/FLOW.md')
    expect(node.wrapMode).toBe('char')
    expect(node.editorView.getTotalVirtualLineCount()).toBeGreaterThan(
      node.height + node.lineCount,
    )
    await s.waitFor(target, false)
    await s.key('s', true)
    await s.waitFor('stages must NOT have fewer')
    await s.click(`uart/FLOW.md:${line}`)
    expect(s.ui.renderer.currentFocusedEditor).toBe(node)
    expect(node.logicalCursor).toMatchObject({
      row: line - 1,
      col: column - 1,
    })
    expect(node.scrollY).toBeGreaterThan(0)
    const { lineSources, lineWraps } = node.editorView.getLineInfo()
    expect(lineSources[node.visualCursor.visualRow]).toBe(line - 1)
    expect(lineWraps[0]).toBeGreaterThan(0)
    await s.waitFor(target)
    expect(s.screen()).toContain(`${line} ${target}`)
    const firstRow = s.screen().split('\n')[node.screenY]
    const gutterWidth = String(node.lineCount).length + 1
    expect(firstRow?.slice(node.screenX - gutterWidth, node.screenX)).toBe(
      ' '.repeat(gutterWidth),
    )
    await s.waitFor(() => node.getLineHighlights(line - 1).length > 0)
    const width = node.width
    await act(() => s.ui.resize(132, 40))
    await s.frame()
    expect(node.width).toBeLessThan(width)
    await s.waitFor(`${line} ${target}`)
    expect(node.logicalCursor).toMatchObject({
      row: line - 1,
      col: column - 1,
    })
  } finally {
    await s.close()
  }
})

test('shares the display preference with the companion editor and retains it on reload', async () => {
  await using project = await openUartAuthoringProject()
  await project.client.workflow.saveCompanion({
    key,
    path,
    content: longLine,
    revision: null,
  })
  let stored = true
  const storage = {
    get: mock(async () => stored),
    set: mock(async (value: boolean) => {
      stored = value
    }),
  }
  const observer = await project.connect()
  const save = mock(observer.workflow.saveCompanion)
  observer.workflow.saveCompanion = save
  const s = await openWithPreference(observer, storage)
  try {
    await s.waitFor('Wrap: on')
    expect(editor(s).wrapMode).toBe('char')
    await s.click('Files')
    await s.click(path)
    await s.waitFor('Read-only')
    const companion = editor(s, 'companion-content')
    expect(companion.wrapMode).toBe('char')
    expect(companion.virtualLineCount).toBeGreaterThan(1)
    await s.key('END')
    const cursor = companion.logicalCursor
    await wrapKey(s)
    expect(storage.set.mock.calls).toEqual([[false]])
    expect(companion.wrapMode).toBe('none')
    expect(companion.logicalCursor).toEqual(cursor)
    await s.key('x')
    await s.key('s', true)
    expect(companion.plainText).toBe(longLine)
    expect(save).not.toHaveBeenCalled()
    await s.key('ESCAPE')
    await s.key('ESCAPE')
    await s.waitFor('Wrap: off')
    expect(editor(s).wrapMode).toBe('none')
  } finally {
    await s.close()
  }
  const fresh = await openWithPreference(await project.connect(), storage)
  try {
    await fresh.waitFor('Wrap: off')
    expect(storage.get).toHaveBeenCalledTimes(2)
    expect(editor(fresh).wrapMode).toBe('none')
  } finally {
    await fresh.close()
  }
})

test('guards loading and saving, then retries failures without changing document content', async () => {
  await using project = await openUartAuthoringProject()
  const initial = Promise.withResolvers<boolean>()
  const write = Promise.withResolvers<void>()
  const storage = {
    get: mock(async () => false).mockImplementationOnce(() => initial.promise),
    set: mock(async (_value: boolean) => {}).mockImplementationOnce(
      () => write.promise,
    ),
  }
  const s = await openWithPreference(project.client, storage)
  try {
    const node = editor(s)
    const original = node.plainText
    await s.click('Wrap: off')
    expect(storage.set).not.toHaveBeenCalled()
    await act(async () => initial.reject(Error('read failed')))
    await s.waitFor('Wrap not loaded.')
    await s.click('Retry wrap: off')
    await s.waitFor('Wrap not loaded.', false)
    expect(storage.get).toHaveBeenCalledTimes(2)
    await s.click('Wrap: off')
    await s.waitFor('Wrap: on')
    await s.click('Wrap: on')
    expect(storage.set.mock.calls).toEqual([[true]])
    await act(async () => write.reject(Error('write failed')))
    await s.waitFor('Wrap not saved.')
    expect(node.wrapMode).toBe('char')
    await s.click('Retry wrap: on')
    await s.waitFor('Wrap not saved.', false)
    expect(storage.set.mock.calls).toEqual([[true], [true]])
    expect(node.plainText).toBe(original)
    expect(s.screen()).not.toContain('* uart/FLOW.md')
  } finally {
    initial.resolve(false)
    write.resolve()
    await s.close()
  }
})
