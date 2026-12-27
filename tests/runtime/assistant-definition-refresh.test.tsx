import { afterEach, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { act } from 'react'
import type { ClientEvent } from '../../src/api/sync'
import { q3 } from '../fixtures/agent'
import { openUartAuthoringProject } from '../fixtures/flows/uart/authoring'
import { disposeShell, projectManifest, renderShell } from './shell-fixture'

afterEach(disposeShell)

test.skipIf(process.platform !== 'linux')(
  'a structured Assistant STEP save refreshes the open Flow Manager over IPC',
  async () => {
    const replies: string[] = []
    await using project = await openUartAuthoringProject(false, async () => {
      const text = replies.shift()
      if (text === undefined) throw Error('Unexpected model call.')
      return { text, tokens: {} }
    })
    const { client } = project
    const key = {
      kind: 'step',
      id: 'generate',
      source: { kind: 'project' },
    } as const
    const original = await client.workflow.getDefinition(key)
    const content = original.content.replace('RTL Generation', 'RTL Refresh')
    expect(content).not.toBe(original.content)
    replies.push(
      q3('q3_save_definition', { key, content, revision: original.revision }),
      'Saved the STEP definition.',
    )
    await client.assistant.setModel('demo/uart')
    const { id: sessionId } = await client.assistant.getSession()
    const s = await renderShell(projectManifest(client), 180, 50)
    const events: ClientEvent[] = []
    const stop = client.subscribe((event) => events.push(event))
    try {
      await s.click('View')
      await s.click('Flow Manager')
      await s.waitFor('Dependencies')
      await s.click('Flows')
      await s.click('Steps')
      await s.click('RTL Generation')
      await s.waitFor(/Type +Step.*\n.*Name +RTL Generation/)
      await s.click('display_name: RTL Generation')
      const editor = s.ui.renderer.currentFocusedEditor
      expect(editor?.plainText).toBe(original.content)
      const route = s.store.getState().pathname
      events.length = 0
      let turnId: string | undefined
      await act(async () => {
        const submission = await client.assistant.send({
          sessionId,
          message: 'Rename RTL Generation to RTL Refresh.',
          context: { workbench: 'flow_manager', definition: key },
        })
        turnId = submission.turnId
      })
      if (!turnId) throw Error('Missing Assistant turn.')
      function latest() {
        const event = events.findLast(
          (event) =>
            event.type === 'assistant.updated' && event.turn.turnId === turnId,
        )
        return event?.type === 'assistant.updated'
          ? event.turn.state
          : undefined
      }
      await s.waitFor(
        () =>
          ['confirmation', 'completed', 'failed'].includes(
            latest()?.status ?? '',
          ),
        true,
        5000,
      )
      const state = latest()
      if (state?.status === 'confirmation')
        await act(async () => {
          await client.assistant.confirm(state.confirmationId, 'once')
        })
      await s.waitFor(() => latest()?.status === 'completed', true, 5000)
      expect(replies).toEqual([])
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'project.changed',
          areas: expect.arrayContaining(['workflow']),
        }),
      )
      const fresh = await client.workflow.getDefinition(key)
      expect(fresh.path).toBe(original.path)
      expect(fresh.revision).not.toBe(original.revision)
      expect(fresh.content).toBe(content)
      expect(await readFile(original.path, 'utf8')).toBe(content)
      await s.waitFor(/Type +Step.*\n.*Name +RTL Refresh/)
      await s.waitFor('display_name: RTL Refresh')
      expect(
        s
          .screen()
          .split('\n')
          .some(
            (row) =>
              row.slice(0, 32).includes('RTL Refresh') &&
              !/Name +RTL Refresh/.test(row) &&
              !row.includes('display_name:'),
          ),
      ).toBe(true)
      expect(s.ui.renderer.currentFocusedEditor).toBe(editor)
      expect(editor?.plainText).toBe(content)
      expect(s.store.getState().pathname).toBe(route)
      expect(s.screen()).toContain('generate/STEP.md')
      expect(s.screen()).not.toContain('RTL Generation')
    } finally {
      stop()
      await s.close()
    }
  },
  20000,
)
