import { afterEach, expect, mock, test } from 'bun:test'
import { act } from 'react'
import type { ProjectClient } from '../../src/api/client'
import { ApiError } from '../../src/api/error'
import {
  openUartAuthoringProject,
  uartFlow,
} from '../fixtures/flows/uart/authoring'
import { disposeShell, projectManifest, renderShell } from './shell-fixture'

afterEach(disposeShell)

const key = { ...uartFlow, kind: 'flow' } as const
const path = 'notes/review.txt'

async function openFlowManager(
  client: ProjectClient,
  width = 132,
  height = 32,
) {
  const s = await renderShell(projectManifest(client), width, height)
  await s.click('View')
  await s.click('Flow Manager', 0)
  await s.waitFor('Files')
  return {
    ...s,
    focused: () => s.ui.renderer.currentFocusedRenderable?.id,
    text: () => s.ui.renderer.currentFocusedEditor?.plainText,
    paste: async (text: string) => {
      await act(async () => s.ui.mockInput.pasteBracketedText(text))
      await s.frame()
    },
  }
}

test('creates a nested companion explicitly with the keyboard and keeps the main draft', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const save = mock(client.workflow.saveCompanion)
  client.workflow.saveCompanion = save
  const s = await openFlowManager(client)
  try {
    await s.click('name: UART')
    const main = s.ui.renderer.currentFocusedEditor
    if (!main) throw Error('Expected the main definition editor to be focused.')
    const original = main.plainText
    await s.key('END')
    await s.paste(' draft')
    const draft = main.plainText
    expect(draft).not.toBe(original)
    await s.click('Files')
    await s.waitFor('Definition files')
    await s.waitFor('New')
    expect(s.screen()).toContain('Flow Manager › Files')
    expect(s.focused()).toBe('companion-list-close')
    await s.key('TAB')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('New companion file')
    expect(s.focused()).toBe('companion-path')
    await s.paste(path)
    await s.key('TAB')
    expect(s.focused()).toBe('companion-content')
    await s.paste('line one\nline two')
    expect(s.screen()).toContain('Files › File editor')
    expect(save).not.toHaveBeenCalled()
    await s.key('s', true)
    await s.waitFor('New companion file', false)
    expect(save.mock.calls).toEqual([
      [{ key, path, content: 'line one\nline two', revision: null }],
    ])
    await act(async () => {
      expect(await client.workflow.getCompanion({ key, path })).toMatchObject({
        content: 'line one\nline two',
      })
    })
    await s.key('ESCAPE')
    await s.waitFor('Definition files')
    await s.waitFor(path)
    await s.key('ESCAPE')
    await s.waitFor('Definition files', false)
    expect(s.focused()).toBe('definition-files')
    expect(main.plainText).toBe(draft)
    await act(async () => {
      expect((await client.workflow.getDefinition(key)).content).toBe(original)
    })
  } finally {
    await s.close()
  }
})

test('narrow dialog supports mouse editing and requires explicit revisioned deletion', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  await client.workflow.saveCompanion({
    key,
    path,
    content: 'seed',
    revision: null,
  })
  const remove = mock(client.workflow.deleteCompanion)
  client.workflow.deleteCompanion = remove
  const s = await openFlowManager(client, 82, 20)
  try {
    await s.click('Files')
    await s.click(path)
    await s.waitFor('seed')
    await s.click('seed')
    await s.key('END')
    await s.paste(' edited')
    const rows = s.screen().split('\n')
    const footer = rows.findIndex(
      (row) => row.includes('Back') && row.includes('Delete'),
    )
    expect(footer).toBeGreaterThanOrEqual(0)
    await s.click('Save', 1, footer)
    await s.waitFor(
      (frame) => frame.includes(path) && !frame.includes(`* ${path}`),
    )
    let revision = ''
    await act(async () => {
      const current = await client.workflow.getCompanion({ key, path })
      expect(current.content).toBe('seed edited')
      revision = current.revision
    })
    await s.click('Delete', 1, footer)
    await s.waitFor('Delete file')
    expect(s.focused()).toBe('companion-confirm-cancel')
    await s.key('RETURN')
    await s.waitFor('Delete file', false)
    expect(s.focused()).toBe('companion-request-delete')
    expect(remove).not.toHaveBeenCalled()
    await s.key('RETURN')
    await s.waitFor('Delete file')
    await s.key('ESCAPE')
    await s.waitFor('Delete file', false)
    expect(s.focused()).toBe('companion-request-delete')
    expect(remove).not.toHaveBeenCalled()
    await s.key('RETURN')
    await s.waitFor('Delete file')
    const action = s
      .screen()
      .split('\n')
      .findIndex((row) => row.includes('Cancel') && row.includes('Delete'))
    expect(action).toBeGreaterThanOrEqual(0)
    await s.click('Delete', 1, action)
    await s.waitFor('Companion file', false)
    await s.waitFor(path, false)
    expect(s.focused()).toBe('companion-list-close')
    expect(remove.mock.calls).toEqual([[{ key, path, revision }]])
    await act(async () => {
      await expect(
        client.workflow.getCompanion({ key, path }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    })
  } finally {
    await s.close()
  }
})

test('list and open failures recover, and a stale save preserves edits until explicit discard', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const initial = await client.workflow.saveCompanion({
    key,
    path,
    content: 'original',
    revision: null,
  })
  const list = client.workflow.listCompanions
  client.workflow.listCompanions = mock(list).mockRejectedValueOnce(
    new ApiError('UNAVAILABLE', 'list offline'),
  )
  const get = client.workflow.getCompanion
  client.workflow.getCompanion = mock(get).mockRejectedValueOnce(
    new ApiError('UNAVAILABLE', 'open offline'),
  )
  const save = mock(client.workflow.saveCompanion)
  client.workflow.saveCompanion = save
  const s = await openFlowManager(client)
  try {
    await s.click('Files')
    await s.waitFor('list offline')
    await s.click('Retry')
    await s.click(path)
    await s.waitFor('open offline')
    await s.key('ESCAPE')
    const row = s.focused()
    expect(row).toBeDefined()
    await s.click(path)
    await s.waitFor('original')
    expect(s.focused()).toBe('companion-content')
    await s.key('END')
    await s.paste(' draft')
    await act(async () => {
      await save({
        key,
        path,
        revision: initial.revision,
        content: 'external change',
      })
    })
    save.mockClear()
    await s.key('s', true)
    await s.waitFor('Reopen the file')
    expect(save.mock.calls).toEqual([
      [{ key, path, revision: initial.revision, content: 'original draft' }],
    ])
    expect(s.text()).toBe('original draft')
    await act(async () => {
      expect((await get({ key, path })).content).toBe('external change')
    })
    await s.key('ESCAPE')
    await s.waitFor('Discard file')
    expect(s.focused()).toBe('companion-confirm-cancel')
    await s.key('s', true)
    expect(save).toHaveBeenCalledTimes(1)
    await s.key('RETURN')
    await s.waitFor('Discard file', false)
    expect(s.text()).toBe('original draft')
    await s.key('ESCAPE')
    await s.waitFor('Discard file')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('Companion file', false)
    expect(s.focused()).toBe(row)
    await s.click(path)
    await s.waitFor('external change')
    expect(s.text()).toBe('external change')
  } finally {
    await s.close()
  }
})

test('observer can inspect text but has no companion authoring actions', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  await client.workflow.saveCompanion({
    key,
    path,
    content: 'inspect me',
    revision: null,
  })
  const observer = await project.connect()
  const save = mock(observer.workflow.saveCompanion)
  const remove = mock(observer.workflow.deleteCompanion)
  observer.workflow.saveCompanion = save
  observer.workflow.deleteCompanion = remove
  const s = await openFlowManager(observer)
  try {
    expect(observer.info.access).toBe('read_only')
    await s.click('Files')
    await s.waitFor('(read-only)')
    await s.waitFor('Refresh')
    const listFooter = s
      .screen()
      .split('\n')
      .find((row) => row.includes('Refresh'))
    expect(listFooter).toBeDefined()
    expect(listFooter).not.toMatch(/\bNew\b/)
    await s.click(path)
    await s.waitFor('inspect me')
    expect(s.focused()).toBe('companion-content')
    await s.key('END')
    await s.key('x')
    await s.paste('another edit')
    await s.key('s', true)
    expect(s.text()).toBe('inspect me')
    const editorFooter = s
      .screen()
      .split('\n')
      .find((row) => row.includes('Back'))
    expect(editorFooter).toBeDefined()
    expect(editorFooter).not.toMatch(/\b(Save|Delete)\b/)
    expect(save).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

test('new definition drafts have no Files action until saved', async () => {
  await using project = await openUartAuthoringProject()
  const s = await openFlowManager(project.client)
  try {
    await s.click('New', 0)
    await s.paste('new_primary')
    await s.click('Open draft')
    await s.waitFor('* new_primary/FLOW.md')
    expect(
      s.ui.renderer.root.findDescendantById('definition-files'),
    ).toBeUndefined()
  } finally {
    await s.close()
  }
})
