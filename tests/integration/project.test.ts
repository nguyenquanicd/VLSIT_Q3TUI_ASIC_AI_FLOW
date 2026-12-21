import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiError } from '../../src/api/error'
import {
  discoverProject,
  initializeProject,
} from '../../src/server/workspace/project'

let root: string
let previous: string | undefined
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'q3 project-')))
  previous = process.env.Q3STUDIO_HOME
  process.env.Q3STUDIO_HOME = join(root, 'user')
})

afterEach(async () => {
  if (previous === undefined) delete process.env.Q3STUDIO_HOME
  else process.env.Q3STUDIO_HOME = previous
  await rm(root, { recursive: true, force: true, maxRetries: 5 })
})

test('initializes exact nested roots and discovers the closest canonical identity', async () => {
  const outer = await initializeProject(root)
  const nested = join(root, 'chip')
  const rtl = join(nested, 'rtl')
  await mkdir(rtl, { recursive: true })
  expect(await discoverProject(rtl)).toEqual(outer)
  const inner = await initializeProject(nested)
  expect(inner.id).not.toBe(outer.id)
  expect(inner.path).toBe(nested)
  expect(inner.name).toBe('chip')
  const alias = join(root, 'alias')
  await symlink(nested, alias, 'junction')
  expect(await discoverProject(join(alias, 'rtl'))).toEqual(inner)
  expect(await initializeProject(alias)).toEqual(inner)
})

test('creates missing directories and appends only missing rules once', async () => {
  const target = join(root, 'new', 'chip')
  const project = await initializeProject(target)
  const ignore = join(target, '.gitignore')
  expect(await readFile(ignore, 'utf8')).toBe(
    '.q3studio/state/\n.q3studio/sites/\n',
  )
  const original = '# keep\r\n/.q3studio/sites/\r\nbuild'
  await writeFile(ignore, original)
  for (let i = 0; i < 2; i++)
    expect(await initializeProject(target)).toEqual(project)
  expect(await readFile(ignore, 'utf8')).toBe(
    `${original}\r\n.q3studio/state/\r\n`,
  )
})

test('skips equivalent user home markers and continues upward without writes', async () => {
  const outer = await initializeProject(root)
  const child = join(root, 'child')
  const local = join(child, '.q3studio')
  await mkdir(local, { recursive: true })
  await symlink(local, join(root, 'user'), 'junction')
  expect(await discoverProject(child)).toEqual(outer)
  await expect(initializeProject(child)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(await readdir(child)).toEqual(['.q3studio'])
})

test('rejects missing projects, malformed inputs and files with API errors', async () => {
  await expect(discoverProject(root)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  })
  await expect(discoverProject(join(root, 'missing'))).rejects.toBeInstanceOf(
    ApiError,
  )
  expect(await readdir(root)).toEqual([])
  const file = join(root, 'file')
  await writeFile(file, '')
  for (const operation of [discoverProject, initializeProject]) {
    for (const value of ['', '  ', 'bad\0path', file]) {
      await expect(operation(value)).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      })
    }
  }
})

test('refuses linked ignore files and unsafe markers without modifying targets', async () => {
  const other = join(root, 'other')
  await writeFile(other, 'preserve')
  await link(other, join(root, '.gitignore'))
  await expect(initializeProject(root)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(await readFile(other, 'utf8')).toBe('preserve')
  const child = join(root, 'child')
  await mkdir(child)
  await symlink(root, join(child, '.q3studio'), 'junction')
  await expect(initializeProject(child)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect(await readdir(child)).toEqual(['.q3studio'])
})

test('registered Git worktrees use the owner even with checkout markers', async () => {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: join(root, 'empty-config'),
      },
    })
  git('init', '-q')
  const owner = await initializeProject(root)
  const base = join(root, '.q3studio', 'state', 'worktrees')
  const checkout = join(base, 'lint')
  // Git 2.34 cannot add an orphan worktree. Register an unborn branch
  // directly so the fixture needs no commits or author configuration.
  const admin = join(root, '.git', 'worktrees', 'lint')
  await mkdir(admin, { recursive: true })
  await mkdir(checkout, { recursive: true })
  await writeFile(join(admin, 'HEAD'), 'ref: refs/heads/lint\n')
  await writeFile(join(admin, 'commondir'), '../..\n')
  await writeFile(
    join(admin, 'gitdir'),
    `${checkout.replaceAll('\\', '/')}/.git\n`,
  )
  await writeFile(
    join(checkout, '.git'),
    `gitdir: ${admin.replaceAll('\\', '/')}\n`,
  )
  const src = join(checkout, 'src')
  await mkdir(src)
  await mkdir(join(checkout, '.q3studio'))
  expect(await discoverProject(src)).toEqual(owner)
  const other = await initializeProject(join(base, 'independent'))
  expect(await discoverProject(other.path)).toEqual(other)
  git('check-ignore', '.q3studio/state/example', '.q3studio/sites/example')
}, 60000)
