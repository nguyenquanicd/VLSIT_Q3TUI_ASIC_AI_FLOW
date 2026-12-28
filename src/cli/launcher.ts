import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProjectLauncher } from '../api/client'
import { ApiError } from '../api/error'
import { connectProject } from '../api/transport/project-client'
import {
  createProject,
  discoverProject,
  initializeProject,
} from '../server/workspace/project'
import { signInClaude } from './claude-login'
import { editorWrap } from './editor-wrap'

export async function projectEndpoint(root: string) {
  const uid = process.getuid?.()
  if (process.platform !== 'linux' || uid === undefined)
    throw new ApiError(
      'UNAVAILABLE',
      'The local server requires Linux or WSL 2.',
    )
  const dir = join('/tmp', `q3studio-${uid}`)
  await mkdir(dir, { mode: 0o700, recursive: true })
  const entry = await lstat(dir)
  if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o077) !== 0)
    throw new ApiError(
      'PERMISSION_DENIED',
      'Private socket directory required.',
    )
  const base = join(
    dir,
    createHash('sha256').update(root).digest('hex').slice(0, 32),
  )
  return { socket: `${base}.sock`, lock: `${base}.lock` }
}

async function openProject(path: string) {
  const project = await discoverProject(path)
  const { socket, lock } = await projectEndpoint(project.path)
  async function attach() {
    const client = await connectProject(socket)
    if (client.project.info.path !== project.path) {
      await client.close()
      throw new ApiError('CONFLICT', 'Unexpected project server.')
    }
    return client
  }
  try {
    return await attach()
  } catch (error) {
    if (error instanceof ApiError && error.code !== 'UNAVAILABLE') throw error
  }
  const main = Bun.main.includes('$bunfs')
    ? '--internal-server'
    : fileURLToPath(new URL('../server/main.ts', import.meta.url))
  // The child retains the advisory lock until process exit, including cleanup.
  const child = spawn(
    'flock',
    [
      '--nonblock',
      '--no-fork',
      '--conflict-exit-code',
      '75',
      lock,
      process.execPath,
      main,
      project.path,
    ],
    { detached: true, stdio: 'ignore' },
  )
  let failed = false
  child.once('error', () => {
    failed = true
  })
  child.unref()
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    await Bun.sleep(50)
    if (failed || (child.exitCode !== null && child.exitCode !== 75)) break
    try {
      return await attach()
    } catch (error) {
      if (error instanceof ApiError && error.code !== 'UNAVAILABLE') throw error
    }
  }
  throw new ApiError(
    'UNAVAILABLE',
    'Unable to start project server. Check flock and project state permissions.',
  )
}
export const launcher: ProjectLauncher = {
  editorWrap,
  signInClaude: (id, signal) => signInClaude(id, signal),
  createProject,
  initializeProject,
  discoverProject,
  openProject,
}
