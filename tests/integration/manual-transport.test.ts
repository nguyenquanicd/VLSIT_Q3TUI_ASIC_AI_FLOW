import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ConfirmManualEditRequest,
  ManualEdit,
} from '../../src/api/artifacts'
import { connectProject } from '../../src/api/transport/project-client'
import { resultRequest } from '../../src/server/application/result-requests'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'

const list = 'GET /artifacts/listManualEdits'
const confirm = 'POST /artifacts/confirmManualEdit'
const ref = { id: 'edit', revision: 'revision' }

function unexpected(): never {
  throw Error('Unexpected service call')
}

function service() {
  const decisions: ConfirmManualEditRequest[] = []
  const edit: ManualEdit = {
    ...ref,
    source: { kind: 'target' },
    artifacts: [
      {
        flow: { id: 'design', source: { kind: 'project' } },
        artifactId: 'report',
      },
    ],
    changes: [{ path: 'reports/result.md', change: 'modified', patch: null }],
    affectedSteps: ['rtl.lint'],
  }
  return {
    edit,
    decisions,
    review: {
      getResult: unexpected,
      getChecks: unexpected,
      getReviewItems: unexpected,
      confirmAll: unexpected,
      confirmItem: unexpected,
      approve: unexpected,
    },
    artifacts: {
      getRevision: unexpected,
      listRevisions: unexpected,
      getDiff: unexpected,
      getOutputView: unexpected,
      getFileContent: unexpected,
      async listManualEdits() {
        return {
          items: [
            {
              ...edit,
              internal: 'hidden',
              changes: edit.changes.map((change) => ({
                ...change,
                editorPath: 'hidden',
              })),
            },
          ],
        }
      },
      async confirmManualEdit(input: ConfirmManualEditRequest) {
        decisions.push(input)
        return []
      },
    },
  }
}

test('manual edit routes project public data and preserve the exact selection', async () => {
  const target = service()
  expect(await resultRequest(list, undefined, target)).toEqual({
    items: [target.edit],
  })
  const selection: ConfirmManualEditRequest = {
    ...ref,
    action: 'import',
    paths: ['reports/result.md', 'rtl/top module.sv'],
  }
  expect(await resultRequest(confirm, selection, target)).toEqual([])
  expect(target.decisions).toEqual([selection])
})

test('invalid manual edit inputs never reach the decision service', async () => {
  const target = service()
  const invalid = { code: 'VALIDATION_ERROR' }
  for (const input of [null, { limit: 0 }, { cursor: 3 }, { path: 'hidden' }])
    await expect(resultRequest(list, input, target)).rejects.toMatchObject(
      invalid,
    )
  for (const paths of [
    [],
    ['a', 'a'],
    ['../x'],
    ['/abs'],
    ['.git/config'],
    ['dir/.env'],
    ['a\\b'],
    [1],
  ])
    await expect(
      resultRequest(confirm, { ...ref, action: 'move', paths }, target),
    ).rejects.toMatchObject(invalid)
  for (const input of [
    { ...ref, action: 'commit' },
    { ...ref, action: 'use_committed', paths: ['a'] },
    { ...ref, action: 'leave_pending', revision: '' },
    { ...ref, action: 'move', paths: ['a'], source: 'target' },
  ])
    await expect(resultRequest(confirm, input, target)).rejects.toMatchObject(
      invalid,
    )
  expect(target.decisions).toEqual([])
})

test.skipIf(process.platform !== 'linux')(
  'observers cannot read private drafts or confirm manual edits',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'q3-manual-ipc-'))
    const previous = process.env.Q3STUDIO_HOME
    process.env.Q3STUDIO_HOME = join(root, 'home')
    try {
      const project = await initializeProject(root)
      const state = ProjectState.open(root)
      const socket = join(root, 'server.sock')
      const server = serveProject(socket, project, state, () => {})
      const clients: Awaited<ReturnType<typeof connectProject>>[] = []
      try {
        clients.push(await connectProject(socket))
        const observer = await connectProject(socket)
        clients.push(observer)
        const denied = { code: 'PERMISSION_DENIED' }
        await expect(
          observer.artifacts.listManualEdits(),
        ).rejects.toMatchObject(denied)
        await expect(
          observer.artifacts.confirmManualEdit({
            ...ref,
            action: 'leave_pending',
          }),
        ).rejects.toMatchObject(denied)
      } finally {
        await Promise.allSettled(clients.map((client) => client.close()))
        await server.stop(true)
        state.close()
      }
    } finally {
      if (previous === undefined) delete process.env.Q3STUDIO_HOME
      else process.env.Q3STUDIO_HOME = previous
      await rm(root, { recursive: true, force: true })
    }
  },
)
