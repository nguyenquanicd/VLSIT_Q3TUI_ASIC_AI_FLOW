import { test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectProject } from '../../src/api/transport/project-client'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'
import {
  checkChipFixture,
  prepareChipFixture,
} from '../fixtures/flows/chip/harness'

test.skipIf(process.platform !== 'linux')(
  'chip completes through real tools, manual review and Git publication',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q3-chip-'))
    const old = process.env.Q3STUDIO_HOME
    process.env.Q3STUDIO_HOME = join(dir, 'home')
    try {
      const project = await initializeProject(join(dir, 'project'))
      prepareChipFixture(project.path)
      const state = ProjectState.open(project.path)
      const socket = join(dir, 'chip.sock')
      try {
        const server = serveProject(
          socket,
          project,
          state,
          () => {},
          15000,
          async () => {
            throw Error('The chip fixture must not invoke a model.')
          },
        )
        try {
          const client = await connectProject(socket)
          try {
            await checkChipFixture(project.path, client)
          } finally {
            await client.close()
          }
        } finally {
          await server.stop(true)
        }
      } finally {
        state.close()
      }
    } finally {
      if (old === undefined) delete process.env.Q3STUDIO_HOME
      else process.env.Q3STUDIO_HOME = old
      rmSync(dir, { recursive: true, force: true })
    }
  },
  90000,
)
