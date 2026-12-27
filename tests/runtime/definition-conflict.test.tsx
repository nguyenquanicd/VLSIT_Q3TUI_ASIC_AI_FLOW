import { expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import type { ProjectClient } from '../../src/api/client'
import type { DefinitionDocument } from '../../src/api/workflow'
import { checkDefinitionDrafts } from '../../src/tui/features/workflow/utils/editor-drafts'
import { cod } from '../../src/tui/lib/ui/nerd-fonts/sets/cod'
import {
  openUartAuthoringProject,
  uartFlow,
} from '../fixtures/flows/uart/authoring'
import { projectManifest, renderShell } from './shell-fixture'

const key = { ...uartFlow, kind: 'flow' } as const
const newKey = { ...key, id: 'draft_collision' } as const
const goneKey = { ...key, id: 'gone' } as const

function version(file: DefinitionDocument, marker: string) {
  return file.content.replace('description: Example', `description: ${marker}`)
}

async function openEditor(client: ProjectClient) {
  const s = await renderShell(projectManifest(client), 145, 38)
  return {
    ...s,
    async open() {
      await s.click('View')
      await s.click('Flow Manager')
      await s.click('name: UART')
    },
    async openNew() {
      await s.click('View')
      await s.click('Flow Manager')
      await s.click('New')
      await act(async () => {
        await s.ui.mockInput.pasteBracketedText(newKey.id)
      })
      await s.click('Open draft')
      await s.waitFor(`* ${newKey.id}/FLOW.md`)
      await s.click('schema_version')
    },
    async openGone() {
      await s.click('View')
      await s.click('Flow Manager')
      await s.click('Test Flow')
      await s.click('display_name: Test Flow')
    },
    editor() {
      const node = s.ui.renderer.currentFocusedEditor
      if (!node) throw Error(`Expected a focused editor:\n${s.screen()}`)
      return node
    },
    async choice(label: 'Overwrite' | 'Reload') {
      const row = s
        .screen()
        .split('\n')
        .findLastIndex(
          (line) => line.includes('Reload') && line.includes('Overwrite'),
        )
      expect(row).toBeGreaterThan(0)
      await s.click(label, 1, row)
    },
  }
}

async function seedGone(client: ProjectClient) {
  const original = await client.workflow.getDefinition(key)
  return client.workflow.createDefinition({
    key: goneKey,
    content: original.content.replace('UART Design Flow', 'Test Flow'),
  })
}

test.each(['manager', 'observer'] as const)(
  'a clean %s editor follows the disk without losing cursor, viewport or focus',
  async (access) => {
    await using project = await openUartAuthoringProject()
    const { client } = project
    const original = await client.workflow.getDefinition(key)
    const content = `${original.content}\n${'A long Markdown body line.\n'.repeat(90)}`
    const a = await client.workflow.saveDefinition({
      key,
      revision: original.revision,
      content,
    })
    const viewing = access === 'observer' ? await project.connect() : client
    const commit = client.workflow.saveDefinition
    const save = spyOn(viewing.workflow, 'saveDefinition')
    const s = await openEditor(viewing)
    try {
      await s.open()
      const node = s.editor()
      await act(async () => node.setCursor(55, 12))
      await s.frame()
      const viewport = node.editorView.getViewport()
      expect(viewport.offsetY).toBeGreaterThan(0)
      const replacement = version(a, 'Persisted C')
      await act(async () => {
        await commit({ key, revision: a.revision, content: replacement })
      })
      await s.waitFor(() => node.plainText === replacement)
      expect(s.editor()).toBe(node)
      expect(node.logicalCursor).toMatchObject({ row: 55, col: 12 })
      expect(node.editorView.getViewport()).toEqual(viewport)
      expect(s.screen()).not.toContain('Changed on disk')
      expect(s.screen()).not.toContain('* uart/FLOW.md')
      if (access === 'observer') {
        await s.key('x')
        await act(async () => s.ui.mockInput.pasteBracketedText('not writable'))
        await s.key('s', true)
        expect(node.plainText).toBe(replacement)
      }
      expect(save).not.toHaveBeenCalled()
    } finally {
      await s.close()
    }
  },
  20_000,
)

test('dirty B survives navigation, Cancel and Escape; explicit Overwrite saves against C', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const a = await client.workflow.getDefinition(key)
  const b = version(a, 'Draft B')
  const write = client.workflow.saveDefinition
  const saves = spyOn(client.workflow, 'saveDefinition')
  const s = await openEditor(client)
  try {
    await s.open()
    const original = s.editor()
    await act(async () => {
      original.setText(b)
      original.setCursor(3, 16)
    })
    const c = await act(async () =>
      write({ key, revision: a.revision, content: version(a, 'Persisted C') }),
    )
    await s.waitFor('Changed on disk')
    expect(s.editor()).toBe(original)
    expect(original.plainText).toBe(b)
    await s.click('Quick Check')
    await s.waitFor('quick/FLOW.md')
    await s.click('UART Design Flow', 1, 4)
    await s.waitFor('Changed on disk')
    await s.click('description: Draft B')
    const node = s.editor()
    expect(node.plainText).toBe(b)

    await s.key('s', true)
    await s.waitFor('Disk revision:')
    await s.key('RETURN') // The default action is Cancel, not either write.
    await s.waitFor('Disk revision:', false)
    expect(s.editor()).toBe(node)
    await s.key('s', true)
    await s.waitFor('Disk revision:')
    await s.key('ESCAPE')
    await s.waitFor('Disk revision:', false)
    expect(s.editor()).toBe(node)
    expect(node.plainText).toBe(b)
    expect(await client.workflow.getDefinition(key)).toEqual(c)
    expect(saves).not.toHaveBeenCalled()

    await s.click('Save')
    await s.waitFor(`Disk revision: ${c.revision.slice(0, 12)}`)
    await s.choice('Overwrite')
    await s.waitFor('Disk revision:', false)
    await s.waitFor('Changed on disk', false)
    expect(saves.mock.calls).toEqual([
      [{ key, revision: c.revision, content: b }],
    ])
    expect((await client.workflow.getDefinition(key)).content).toBe(b)
    expect(node.plainText).toBe(b)
  } finally {
    await s.close()
  }
}, 20_000)

test('a newer D rejects Overwrite of shown C; failed Reload keeps B and a retry reads D', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const a = await client.workflow.getDefinition(key)
  const b = version(a, 'Draft B')
  const write = client.workflow.saveDefinition
  const read = client.workflow.getDefinition
  const saves = spyOn(client.workflow, 'saveDefinition')
  const s = await openEditor(client)
  try {
    await s.open()
    const node = s.editor()
    await act(async () => node.setText(b))
    const c = await act(async () =>
      write({ key, revision: a.revision, content: version(a, 'Persisted C') }),
    )
    await s.waitFor('Changed on disk')
    await s.key('s', true)
    await s.waitFor(`Disk revision: ${c.revision.slice(0, 12)}`)
    const d = await act(async () =>
      write({ key, revision: c.revision, content: version(a, 'Persisted D') }),
    )
    expect(s.screen()).toContain(`Disk revision: ${c.revision.slice(0, 12)}`)
    await s.choice('Overwrite')
    await s.waitFor('The disk changed again.')
    expect(saves.mock.calls).toEqual([
      [{ key, revision: c.revision, content: b }],
    ])
    expect(node.plainText).toBe(b)
    expect(await read(key)).toEqual(d)

    client.workflow.getDefinition = async () => {
      throw Error('Reload unavailable')
    }
    await s.choice('Reload')
    await s.waitFor('Reload unavailable')
    expect(node.plainText).toBe(b)
    expect(await read(key)).toEqual(d)
    client.workflow.getDefinition = read
    await s.choice('Reload')
    await s.waitFor('Disk revision:', false)
    await s.waitFor('Changed on disk', false)
    expect(node.plainText).toBe(d.content)
    await s.click('Quick Check')
    await s.waitFor('quick/FLOW.md')
    await s.click('UART Design Flow', 1, 4)
    await s.waitFor('description: Persisted D')
    expect(s.screen()).not.toContain('* uart/FLOW.md')
    expect(saves).toHaveBeenCalledTimes(1)
  } finally {
    client.workflow.getDefinition = read
    await s.close()
  }
}, 20_000)

test('an own-save echo does not conflict with a later edit while its response is pending', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const a = await client.workflow.getDefinition(key)
  const b = version(a, 'Submitted B')
  const write = client.workflow.saveDefinition
  const get = client.workflow.getDefinition
  const echo = Promise.withResolvers<DefinitionDocument>()
  const release = Promise.withResolvers<void>()
  const readBack = Promise.withResolvers<void>()
  client.workflow.getDefinition = async (requested) => {
    const doc = await get(requested)
    if (doc.path === a.path && doc.content === b) readBack.resolve()
    return doc
  }
  const requests: { revision: string; content: string }[] = []
  client.workflow.saveDefinition = async (request) => {
    requests.push(request)
    const saved = await write(request)
    if (requests.length === 1) {
      echo.resolve(saved)
      await release.promise
    }
    return saved
  }
  const s = await openEditor(client)
  try {
    await s.open()
    const node = s.editor()
    await act(async () => node.setText(b))
    await s.key('s', true)
    await s.waitFor('Saving...')
    // Returning to A during the write is still a later edit relative to B.
    await act(async () => node.setText(a.content))
    await act(async () => {
      await Promise.all([echo.promise, readBack.promise])
    })
    await s.frame()
    expect(s.screen()).not.toContain('Changed on disk')
    expect(s.editor()).toBe(node)
    expect(node.plainText).toBe(a.content)
    await act(async () => release.resolve())
    await s.waitFor('Saving...', false)
    expect(s.screen()).toContain('* uart/FLOW.md')
    await s.key('s', true)
    await s.waitFor('* uart/FLOW.md', false)
    expect(requests).toMatchObject([
      { revision: a.revision, content: b },
      { revision: (await echo.promise).revision, content: a.content },
    ])
    expect((await get(key)).content).toBe(a.content)
  } finally {
    release.resolve()
    await s.close()
  }
}, 20_000)

test.each(['Reload', 'Overwrite'] as const)(
  'a competing create attaches the new draft once and lets the user %s',
  async (choice) => {
    await using project = await openUartAuthoringProject()
    const { client } = project
    const a = await client.workflow.getDefinition(key)
    const b = version(a, 'Local draft B')
    // Use the real Q3 workflow operation, out of band from the editor.
    const create = client.workflow.createDefinition
    const creates = spyOn(client.workflow, 'createDefinition')
    const write = client.workflow.saveDefinition
    const saves = spyOn(client.workflow, 'saveDefinition')
    const s = await openEditor(client)
    try {
      await s.openNew()
      await act(async () => {
        s.editor().setText(b)
        s.editor().setCursor(3, 12)
      })
      const c = await act(async () =>
        create({
          key: newKey,
          content: version(a, 'Persisted C').replace(
            'UART Design Flow',
            'Saved Collision',
          ),
        }),
      )
      await s.waitFor('Changed on disk')
      expect(s.editor().plainText).toBe(b)
      expect(s.editor().logicalCursor).toMatchObject({ row: 3, col: 12 })
      const rows = s
        .screen()
        .split('\n')
        .map((line) => line.slice(0, 29))
      expect(
        rows.filter((line) => line.includes('Saved Collision')),
      ).toHaveLength(1)
      expect(rows.some((line) => line.includes(newKey.id))).toBe(false)
      expect(await client.workflow.getDefinition(newKey)).toEqual(c)
      await s.key('s', true)
      await s.waitFor(`Disk revision: ${c.revision.slice(0, 12)}`)
      await s.key('ESCAPE')
      await s.waitFor('Disk revision:', false)
      expect(s.editor().plainText).toBe(b)
      expect(await client.workflow.getDefinition(newKey)).toEqual(c)
      expect(creates).not.toHaveBeenCalled()
      expect(saves).not.toHaveBeenCalled()

      await s.click('Quick Check')
      await s.waitFor('quick/FLOW.md')
      await s.click('Saved Collision')
      await s.waitFor('Changed on disk')
      await s.click('description: Local draft B')
      await s.key('s', true)
      await s.waitFor(`Disk revision: ${c.revision.slice(0, 12)}`)
      const d = await act(async () =>
        write({
          key: newKey,
          revision: c.revision,
          content: c.content.replace('Persisted C', 'Persisted D'),
        }),
      )
      await s.choice('Overwrite')
      await s.waitFor('The disk changed again.')
      expect(saves.mock.calls).toEqual([
        [{ key: newKey, revision: c.revision, content: b }],
      ])
      expect(await client.workflow.getDefinition(newKey)).toEqual(d)
      if (choice === 'Overwrite') {
        await s.key('ESCAPE')
        await s.waitFor('Disk revision:', false)
        await s.key('s', true)
        await s.waitFor(`Disk revision: ${d.revision.slice(0, 12)}`)
      }
      await s.choice(choice)
      await s.waitFor('Changed on disk', false)
      expect(s.editor().plainText).toBe(choice === 'Reload' ? d.content : b)
      expect((await client.workflow.getDefinition(newKey)).content).toBe(
        choice === 'Reload' ? d.content : b,
      )
      expect(creates).not.toHaveBeenCalled()
      expect(saves).toHaveBeenCalledTimes(choice === 'Reload' ? 1 : 2)
    } finally {
      await s.close()
    }
  },
  20_000,
)

test('an own create echo waits for the first save response and keeps later edits', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const a = await client.workflow.getDefinition(key)
  const b = version(a, 'Submitted B')
  const later = version(a, 'Later local edit')
  const create = client.workflow.createDefinition
  let echoed: DefinitionDocument | undefined
  let listed = false
  const release = Promise.withResolvers<void>()
  const list = client.workflow.listDefinitions
  client.workflow.listDefinitions = async (kind) => {
    const rows = await list(kind)
    if (rows.some((row) => row.key.id === newKey.id)) listed = true
    return rows
  }
  client.workflow.createDefinition = async (request) => {
    const doc = await create(request)
    echoed = doc
    await release.promise
    return doc
  }
  const s = await openEditor(client)
  try {
    await s.openNew()
    const node = s.editor()
    await act(async () => node.setText(b))
    await s.key('s', true)
    await s.waitFor('Saving...')
    await act(async () => node.setText(later))
    await s.waitFor(() => listed && !!echoed)
    const saved = echoed
    if (!saved) throw Error('Expected the first create to succeed.')
    await s.frame()
    expect(s.editor()).toBe(node)
    expect(s.screen()).not.toContain('Changed on disk')
    await act(async () => release.resolve())
    await s.waitFor('Saving...', false)
    await s.waitFor('description: Later local edit')
    expect(s.screen()).toContain(`* ${newKey.id}/FLOW.md`)
    expect(s.screen()).not.toContain('Changed on disk')
    const saves = spyOn(client.workflow, 'saveDefinition')
    await s.click('Save')
    await s.waitFor(`* ${newKey.id}/FLOW.md`, false)
    expect(saves.mock.calls).toEqual([
      [{ key: newKey, revision: saved.revision, content: later }],
    ])
  } finally {
    release.resolve()
    await s.close()
  }
}, 20_000)

test('a selected deleted draft keeps focus and recreates only after explicit valid Save', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const a = await seedGone(client)
  const b = version(a, 'Retained local B')
  const invalid = b.replace('stages: [rtl, dv, impl]', 'stages: [missing]')
  const creates = spyOn(client.workflow, 'createDefinition')
  const saves = spyOn(client.workflow, 'saveDefinition')
  const validates = spyOn(client.workflow, 'validateDefinition')
  const s = await openEditor(client)
  try {
    await s.openGone()
    const node = s.editor()
    await act(async () => {
      node.setText(invalid)
      node.setCursor(3, 12)
      await client.workflow.deleteDefinition(goneKey)
    })
    await s.waitFor((frame) => frame.split('Deleted on disk').length === 3)
    expect(s.editor()).toBe(node)
    expect(node.logicalCursor).toMatchObject({ row: 3, col: 12 })
    expect(node.plainText).toBe(invalid)
    expect(creates).not.toHaveBeenCalled()
    expect(() => checkDefinitionDrafts(client)).toThrow()

    await s.key('s', true)
    await s.waitFor('Saving...', false)
    expect(validates.mock.calls).toEqual([[{ key: goneKey, content: invalid }]])
    expect(creates).not.toHaveBeenCalled()
    await expect(client.workflow.getDefinition(goneKey)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    })

    await act(async () => node.setText(b))
    await s.key('s', true)
    await s.waitFor('Deleted on disk', false)
    expect(creates.mock.calls).toEqual([[{ key: goneKey, content: b }]])
    expect(saves).not.toHaveBeenCalled()
    expect((await client.workflow.getDefinition(goneKey)).content).toBe(b)
    expect(node.plainText).toBe(b)
    expect(s.screen()).not.toContain('Disk revision:')
    expect(s.screen()).not.toContain('* gone/FLOW.md')
    expect(() => checkDefinitionDrafts(client)).not.toThrow()
  } finally {
    await s.close()
  }
}, 20_000)

test('a background deleted draft stays in Explorer and Discard clears it and the switch guard', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const a = await seedGone(client)
  const b = version(a, 'Background B')
  const deleteOnDisk = client.workflow.deleteDefinition
  const deletes = spyOn(client.workflow, 'deleteDefinition')
  const creates = spyOn(client.workflow, 'createDefinition')
  const s = await openEditor(client)
  try {
    await s.openGone()
    await act(async () => s.editor().setText(b))
    await s.click('Quick Check')
    await s.waitFor('quick/FLOW.md')
    await act(async () => deleteOnDisk(goneKey))
    await s.waitFor('Deleted on disk')
    expect(s.screen().split('Deleted on disk')).toHaveLength(2)
    expect(s.screen()).toContain('quick/FLOW.md')
    expect(() => checkDefinitionDrafts(client)).toThrow()

    await s.click('Deleted on disk')
    await s.waitFor('* gone/FLOW.md')
    await s.click('description: Background B')
    expect(s.editor().plainText).toBe(b)
    await s.click(cod.ellipsis)
    await s.click('Discard draft')
    await s.waitFor('Discard this unsaved definition?')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('Deleted on disk', false)
    expect(s.screen()).not.toContain('Test Flow')
    expect(s.screen()).not.toContain('gone/FLOW.md')
    expect(deletes).not.toHaveBeenCalled()
    expect(creates).not.toHaveBeenCalled()
    expect(() => checkDefinitionDrafts(client)).not.toThrow()
  } finally {
    await s.close()
  }
}, 20_000)

test('a deleted draft conflicts when a writer recreates the original saved bytes', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const a = await seedGone(client)
  const b = version(a, 'Retained local B')
  const create = client.workflow.createDefinition
  const creates = spyOn(client.workflow, 'createDefinition')
  const saves = spyOn(client.workflow, 'saveDefinition')
  const s = await openEditor(client)
  try {
    await s.openGone()
    const node = s.editor()
    await act(async () => {
      node.setText(b)
      await client.workflow.deleteDefinition(goneKey)
    })
    await s.waitFor('Deleted on disk')
    const c = await act(async () =>
      create({ key: goneKey, content: a.content }),
    )
    expect(c.revision).toBe(a.revision)
    await s.waitFor('Changed on disk')
    expect(s.screen()).not.toContain('Deleted on disk')
    expect(s.editor()).toBe(node)
    expect(node.plainText).toBe(b)
    await s.key('s', true)
    await s.waitFor(`Disk revision: ${c.revision.slice(0, 12)}`)
    await s.key('ESCAPE')
    await s.waitFor('Disk revision:', false)
    expect(node.plainText).toBe(b)
    expect(await client.workflow.getDefinition(goneKey)).toEqual(c)
    expect(creates).not.toHaveBeenCalled()
    expect(saves).not.toHaveBeenCalled()

    await s.key('s', true)
    await s.waitFor('Disk revision:')
    await s.choice('Reload')
    await s.waitFor('Changed on disk', false)
    expect(node.plainText).toBe(a.content)
    expect(() => checkDefinitionDrafts(client)).not.toThrow()
  } finally {
    await s.close()
  }
}, 20_000)

test('Discard remains draft-only if the file is recreated with the dialog open', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const a = await seedGone(client)
  const b = version(a, 'Retained local B')
  const deleteOnDisk = client.workflow.deleteDefinition
  const deletes = spyOn(client.workflow, 'deleteDefinition')
  const s = await openEditor(client)
  try {
    await s.openGone()
    await act(async () => {
      s.editor().setText(b)
      await deleteOnDisk(goneKey)
    })
    await s.waitFor('Deleted on disk')
    await s.click(cod.ellipsis)
    await s.click('Discard draft')
    await s.waitFor('Discard this unsaved definition?')
    const latest = await act(async () =>
      client.workflow.createDefinition({
        key: goneKey,
        content: version(a, 'Recreated on disk'),
      }),
    )
    await s.waitFor('Changed on disk')
    expect(s.screen()).toContain('Discard this unsaved definition?')
    await s.key('TAB')
    await s.key('RETURN')
    await s.waitFor('Discard this unsaved definition?', false)
    expect(deletes).not.toHaveBeenCalled()
    expect(await client.workflow.getDefinition(goneKey)).toEqual(latest)
    expect(() => checkDefinitionDrafts(client)).not.toThrow()
    await s.click('Test Flow')
    await s.waitFor('description: Recreated on disk')
    expect(s.screen()).not.toContain('* gone/FLOW.md')
  } finally {
    await s.close()
  }
}, 20_000)

test('a writer winning the create race leaves the deleted draft and disk intact until Overwrite', async () => {
  await using project = await openUartAuthoringProject()
  const { client } = project
  const a = await seedGone(client)
  const b = version(a, 'Retained local B')
  const create = client.workflow.createDefinition
  const gate = Promise.withResolvers<void>()
  const requests: Parameters<typeof create>[0][] = []
  client.workflow.createDefinition = async (request) => {
    requests.push(request)
    await gate.promise
    return create(request)
  }
  const saves = spyOn(client.workflow, 'saveDefinition')
  const s = await openEditor(client)
  try {
    await s.openGone()
    const node = s.editor()
    await act(async () => {
      node.setText(b)
      await client.workflow.deleteDefinition(goneKey)
    })
    await s.waitFor('Deleted on disk')
    await s.key('s', true)
    await s.waitFor(() => requests.length === 1)
    const c = await act(async () =>
      create({ key: goneKey, content: version(a, 'Competing C') }),
    )
    await act(async () => gate.resolve())
    await s.waitFor('Changed on disk')
    await s.waitFor(`Disk revision: ${c.revision.slice(0, 12)}`)
    expect(node.plainText).toBe(b)
    expect(await client.workflow.getDefinition(goneKey)).toEqual(c)
    expect(saves).not.toHaveBeenCalled()
    await s.choice('Overwrite')
    await s.waitFor('Changed on disk', false)
    expect(saves.mock.calls).toEqual([
      [{ key: goneKey, revision: c.revision, content: b }],
    ])
    expect((await client.workflow.getDefinition(goneKey)).content).toBe(b)
    expect(requests).toEqual([{ key: goneKey, content: b }])
  } finally {
    gate.resolve()
    await s.close()
  }
}, 20_000)
