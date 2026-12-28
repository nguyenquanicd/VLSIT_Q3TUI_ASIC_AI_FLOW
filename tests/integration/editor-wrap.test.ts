import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launcher } from '../../src/cli/launcher'
import { enterUserHome } from '../fixtures/home'

const linux = test.skipIf(process.platform !== 'linux')
const launcherUrl = new URL('../../src/cli/launcher.ts', import.meta.url).href

let root: string
let home: string
let state: string
let preference: string
let restore: () => void

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'q3-editor-wrap-')))
  home = join(root, 'user')
  state = join(home, 'state')
  preference = join(state, 'editor-wrap')
  restore = enterUserHome(home)
})

afterEach(async () => {
  restore()
  await rm(root, { recursive: true, force: true })
})

function wrap() {
  if (!launcher.editorWrap) throw Error('The real launcher must provide Wrap.')
  return launcher.editorWrap
}

async function newLauncher(cwd: string, value?: boolean, useDefault = false) {
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { launcher } from ${JSON.stringify(launcherUrl)}
const value = ${JSON.stringify(value) ?? 'undefined'}
if (value !== undefined) await launcher.editorWrap.set(value)
console.log(await launcher.editorWrap.get())`,
    ],
    {
      cwd,
      env: useDefault ? { HOME: root } : { HOME: root, Q3STUDIO_HOME: home },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const [status, output, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(errors).toBe('')
  expect(status).toBe(0)
  return output.trim()
}

async function privateState() {
  await mkdir(home, { mode: 0o700 })
  await mkdir(state, { mode: 0o700 })
}

linux('persists across launchers without project writes', async () => {
  const first = join(root, 'first-project')
  const second = join(root, 'second-project')
  const firstFiles = join(first, '.q3studio', 'flows', 'example')
  const secondFiles = join(second, '.q3studio')
  const definition = join(firstFiles, 'FLOW.md')
  const projectConfig = join(secondFiles, 'config.yaml')
  const userConfig = join(home, 'config.yaml')
  await mkdir(firstFiles, { recursive: true })
  await mkdir(secondFiles, { recursive: true })
  await writeFile(definition, 'synthetic definition\n')
  await writeFile(projectConfig, 'synthetic project config\n')

  expect(await newLauncher(first)).toBe('false')
  await expect(lstat(home)).rejects.toMatchObject({ code: 'ENOENT' })
  await mkdir(home, { mode: 0o755 })
  await writeFile(userConfig, 'synthetic user config\n')
  expect(await newLauncher(first, true)).toBe('true')
  expect(await newLauncher(second)).toBe('true')
  expect(await newLauncher(second, false)).toBe('false')
  expect(await newLauncher(first)).toBe('false')
  expect(await readdir(first)).toEqual(['.q3studio'])
  expect(await readdir(second)).toEqual(['.q3studio'])
  expect(await readdir(join(first, '.q3studio'))).toEqual(['flows'])
  expect(await readdir(firstFiles)).toEqual(['FLOW.md'])
  expect(await readdir(secondFiles)).toEqual(['config.yaml'])
  expect((await readdir(home)).sort()).toEqual(['config.yaml', 'state'])
  expect(await readdir(state)).toEqual(['editor-wrap'])
  expect(await readFile(definition, 'utf8')).toBe('synthetic definition\n')
  expect(await readFile(projectConfig, 'utf8')).toBe(
    'synthetic project config\n',
  )
  expect(await readFile(userConfig, 'utf8')).toBe('synthetic user config\n')
  expect((await lstat(state)).mode & 0o777).toBe(0o700)
  expect((await lstat(preference)).mode & 0o777).toBe(0o600)
})

linux('uses an isolated default when the override is absent', async () => {
  await wrap().set(true)
  expect(await newLauncher(root, undefined, true)).toBe('false')
  expect(await newLauncher(root, false, true)).toBe('false')
  expect(
    await readFile(join(root, '.q3studio/state/editor-wrap'), 'utf8'),
  ).toBe('false\n')
  expect(await wrap().get()).toBe(true)
})

linux('replaces atomically and leaves no temporary entries', async () => {
  await wrap().set(false)
  const previous = await open(preference)
  try {
    await wrap().set(true)
    expect(await previous.readFile('utf8')).toBe('false\n')
    expect(await readFile(preference, 'utf8')).toBe('true\n')
  } finally {
    await previous.close()
  }
  expect(await readdir(state)).toEqual(['editor-wrap'])
})

linux('rejects malformed or oversized content and allows repair', async () => {
  await privateState()
  expect(await wrap().get()).toBe(false)
  for (const content of [
    '',
    'True',
    '"true"',
    'true\0',
    ' false',
    'true\n\n',
    Buffer.from([0xff]),
    `true\n${'x'.repeat(1024 * 1024)}`,
  ]) {
    await writeFile(preference, content, { mode: 0o600 })
    await expect(wrap().get()).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: 'Expected a boolean editor wrap preference.',
    })
  }
  await wrap().set(true)
  expect(await wrap().get()).toBe(true)
})

linux('rejects invalid setter input without creating a home', async () => {
  await expect(
    Reflect.apply(wrap().set, undefined, ['true']),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  await expect(lstat(home)).rejects.toMatchObject({ code: 'ENOENT' })
})

async function expectUnsafe() {
  const error = {
    code: 'PERMISSION_DENIED',
    message: 'Unsafe editor wrap preference storage.',
  }
  await expect(wrap().get()).rejects.toMatchObject(error)
  await expect(wrap().set(true)).rejects.toMatchObject(error)
}

linux('does not follow linked home, state, or ancestors', async () => {
  const outside = join(root, 'outside')
  await mkdir(outside, { mode: 0o700 })
  await symlink(outside, home)
  await expectUnsafe()
  await rm(home)
  await mkdir(home, { mode: 0o700 })
  await symlink(outside, state)
  await expectUnsafe()
  expect(await readdir(outside)).toEqual([])
  await symlink(outside, join(root, 'ancestor'))
  const restoreNested = enterUserHome(join(root, 'ancestor', 'nested'))
  try {
    await expectUnsafe()
    expect(await readdir(outside)).toEqual([])
  } finally {
    restoreNested()
  }
})

linux('rejects linked or non-regular preference files', async () => {
  await privateState()
  const outside = join(root, 'outside')
  await writeFile(outside, 'false\n', { mode: 0o600 })
  for (const target of [outside, join(root, 'absent')]) {
    await symlink(target, preference)
    await expectUnsafe()
    expect((await lstat(preference)).isSymbolicLink()).toBe(true)
    await rm(preference)
  }
  await link(outside, preference)
  await expectUnsafe()
  expect((await lstat(outside)).nlink).toBe(2)
  expect(await readFile(outside, 'utf8')).toBe('false\n')
  await rm(preference)
  await mkdir(preference)
  await expectUnsafe()
  expect(await readdir(state)).toEqual(['editor-wrap'])
})

linux('rejects non-private state or data', async () => {
  await wrap().set(false)
  await chmod(preference, 0o644)
  await expectUnsafe()
  await chmod(preference, 0o600)
  await chmod(state, 0o755)
  await expectUnsafe()
  await chmod(state, 0o700)
  await chmod(home, 0o777)
  await expectUnsafe()
  expect(await readFile(preference, 'utf8')).toBe('false\n')
  expect(await readdir(state)).toEqual(['editor-wrap'])
})

linux('does not expose paths in filesystem errors', async () => {
  const restoreLong = enterUserHome(join(root, 'x'.repeat(1024)))
  try {
    await expect(wrap().get()).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: 'Unable to read the editor wrap preference.',
    })
    await expect(wrap().set(true)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: 'Unable to save the editor wrap preference.',
    })
    expect(await readdir(root)).toEqual([])
  } finally {
    restoreLong()
  }
})
