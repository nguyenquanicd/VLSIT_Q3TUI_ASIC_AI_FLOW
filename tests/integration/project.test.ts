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
import { join, relative, sep } from 'node:path'
import { ApiError } from '../../src/api/error'
import { launcher } from '../../src/cli/launcher'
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

test('File New refuses an existing root or alias without touching its files', async () => {
  const project = await initializeProject(root)
  const alias = join(root, 'alias')
  const ignore = join(root, '.gitignore')
  await writeFile(ignore, '# Preserve exactly')
  await writeFile(join(root, '.q3studio', 'keep'), 'project data')
  await symlink(root, alias, 'junction')
  const before = (await readdir(root)).sort()

  for (const path of [root, alias]) {
    await expect(launcher.createProject(path)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'A project already exists at this directory.',
    })
    expect(await launcher.discoverProject(path)).toEqual(project)
    expect(await readFile(ignore, 'utf8')).toBe('# Preserve exactly')
    expect(await readFile(join(root, '.q3studio', 'keep'), 'utf8')).toBe(
      'project data',
    )
    expect((await readdir(root)).sort()).toEqual(before)
  }
})

test('File New creates the exact nested directory through a canonical parent', async () => {
  const outer = await initializeProject(root)
  const directory = join(root, 'designs')
  const alias = join(root, 'alias')
  await mkdir(directory)
  await symlink(directory, alias, 'junction')
  const nested = join(directory, 'asic', 'chip')
  expect(await launcher.discoverProject(alias)).toEqual(outer)
  const created = await launcher.createProject(join(alias, 'asic', 'chip'))

  expect(created.path).toBe(nested)
  expect(created.id).not.toBe(outer.id)
  expect(await launcher.discoverProject(nested)).toEqual(created)
  expect(await launcher.initializeProject(nested)).toEqual(created)
  expect((await readdir(nested)).sort()).toEqual(['.gitignore', '.q3studio'])
})

test('File New resolves symlink parents before traversing raw dot-dot paths', async () => {
  const lexical = join(root, 'lexical')
  const physical = join(root, 'physical')
  const sub = join(physical, 'sub')
  const alias = join(lexical, 'alias')
  await mkdir(lexical)
  await mkdir(sub, { recursive: true })
  await symlink(sub, alias, 'junction')
  const other = await initializeProject(join(physical, 'existing'))
  const ignore = join(other.path, '.gitignore')
  await writeFile(ignore, '# Keep existing ignores')

  for (const prefix of [alias, relative(process.cwd(), alias)]) {
    const raw = `${prefix}${sep}..${sep}existing`
    await expect(launcher.createProject(raw)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'A project already exists at this directory.',
    })
  }
  for (const [prefix, name] of [
    [alias, 'absolute'],
    [relative(process.cwd(), alias), 'relative'],
  ] as const) {
    const raw = `${prefix}${sep}..${sep}${name}${sep}child`
    const created = await launcher.createProject(raw)
    expect(created.path).toBe(join(physical, name, 'child'))
    expect(await launcher.discoverProject(created.path)).toEqual(created)
  }

  const ambiguous = `${alias}${sep}missing${sep}..${sep}ambiguous`
  await expect(launcher.createProject(ambiguous)).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
  })
  expect(await readdir(lexical)).toEqual(['alias'])
  expect(await readdir(sub)).toEqual([])
  expect((await readdir(physical)).sort()).toEqual([
    'absolute',
    'existing',
    'relative',
    'sub',
  ])
  expect(await readFile(ignore, 'utf8')).toBe('# Keep existing ignores')
})

test('concurrent File New requests for the same canonical directory admit only one', async () => {
  const directory = join(root, 'designs')
  const alias = join(root, 'alias')
  await mkdir(directory)
  await symlink(directory, alias, 'junction')
  const target = join(directory, 'chip')
  const requests = await Promise.allSettled(
    [target, join(alias, 'chip'), target].map((path) =>
      launcher.createProject(path),
    ),
  )
  const created = await launcher.discoverProject(target)

  expect(requests.filter((result) => result.status === 'fulfilled')).toEqual([
    { status: 'fulfilled', value: created },
  ])
  for (const result of requests) {
    if (result.status === 'rejected')
      expect(result.reason).toMatchObject({ code: 'CONFLICT' })
  }
  expect((await readdir(target)).sort()).toEqual(['.gitignore', '.q3studio'])
  expect(await readFile(join(target, '.gitignore'), 'utf8')).toBe(
    '.q3studio/state/\n.q3studio/sites/\n',
  )
})

test('File New retries a concurrent directory creation', async () => {
  const directory = join(root, 'designs')
  const alias = join(root, 'alias')
  await mkdir(directory)
  await symlink(directory, alias, 'junction')
  const target = join(directory, 'chip')
  const childTest = join(root, 'creation-race.test.ts')
  const launcherUrl = new URL('../../src/cli/launcher.ts', import.meta.url).href
  // Isolate the single filesystem interception from the parent test process.
  await writeFile(
    childTest,
    `
import { expect, mock, test } from 'bun:test'
import * as fs from 'node:fs/promises'

test('other creator publishes between realpath and lstat', async () => {
  const original = { ...fs }
  const target = ${JSON.stringify(target)}
  const viaAlias = ${JSON.stringify(join(alias, 'chip'))}
  let missed = false
  let winner
  mock.module('node:fs/promises', () => ({
    ...original,
    async realpath(path, ...options) {
      try {
        return await original.realpath(path, ...options)
      } catch (error) {
        if (path === target && !missed && error.code === 'ENOENT') {
          missed = true
          winner = await launcher.createProject(target)
        }
        throw error
      }
    },
  }))
  const { launcher } = await import(${JSON.stringify(launcherUrl)})
  await expect(launcher.createProject(viaAlias)).rejects.toMatchObject({
    code: 'CONFLICT',
    message: 'A project already exists at this directory.',
  })
  expect(missed).toBe(true)
  expect(winner?.path).toBe(target)
  expect(await launcher.discoverProject(target)).toEqual(winner)
})
`,
  )
  const child = Bun.spawn(
    [process.execPath, 'test', './creation-race.test.ts'],
    { cwd: root, stdout: 'pipe', stderr: 'pipe' },
  )
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (exitCode !== 0) throw Error(`Race fixture failed:\n${stdout}\n${stderr}`)
  expect((await readdir(target)).sort()).toEqual(['.gitignore', '.q3studio'])
  expect(await readdir(join(target, '.q3studio'))).toEqual([])
  expect(await readFile(join(target, '.gitignore'), 'utf8')).toBe(
    '.q3studio/state/\n.q3studio/sites/\n',
  )
})

test('File New leaves no marker on ignore failure and can be retried', async () => {
  const ignore = join(root, '.gitignore')
  const other = join(root, 'other')
  await writeFile(other, 'keep')
  await symlink(other, ignore, 'file')

  await expect(launcher.createProject(root)).rejects.toMatchObject({
    code: 'CONFLICT',
  })
  expect((await readdir(root)).sort()).toEqual(['.gitignore', 'other'])
  expect(await readFile(other, 'utf8')).toBe('keep')
  await expect(launcher.discoverProject(root)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  })
  await rm(ignore)
  expect((await launcher.createProject(root)).path).toBe(root)
  expect(await readFile(other, 'utf8')).toBe('keep')
})

test('File New refuses the user-wide home and unsafe marker and path links', async () => {
  const home = join(root, 'user')
  const homeAlias = join(root, 'user-alias')
  const local = join(root, '.q3studio')
  await mkdir(home)
  await symlink(home, homeAlias, 'junction')
  await symlink(home, local, 'junction')
  const dangling = join(root, 'dangling')
  await symlink(join(root, 'missing'), dangling, 'junction')

  for (const path of [root, homeAlias, join(homeAlias, 'chip')])
    await expect(launcher.createProject(path)).rejects.toMatchObject({
      code: 'CONFLICT',
    })
  await expect(
    launcher.createProject(join(dangling, 'chip')),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(await readdir(home)).toEqual([])
  expect((await readdir(root)).sort()).toEqual([
    '.q3studio',
    'dangling',
    'user',
    'user-alias',
  ])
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
  for (const operation of [
    discoverProject,
    initializeProject,
    launcher.createProject,
  ]) {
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
  const alias = join(root, 'checkout-alias')
  await symlink(src, alias, 'junction')
  await writeFile(join(checkout, '.gitignore'), '# Keep checkout ignores')
  const before = (await readdir(checkout)).sort()
  const rootBefore = (await readdir(root)).sort()
  const ownerIgnore = await readFile(join(root, '.gitignore'), 'utf8')
  const rawTarget = `${sep}..${sep}missing${sep}project`
  for (const path of [
    checkout,
    src,
    join(alias, 'missing', 'project'),
    alias + rawTarget,
    relative(process.cwd(), alias) + rawTarget,
  ]) {
    await expect(launcher.createProject(path)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining(
        'Choose a directory outside the worktree',
      ),
    })
  }
  expect((await readdir(root)).sort()).toEqual(rootBefore)
  expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe(ownerIgnore)
  expect((await readdir(checkout)).sort()).toEqual(before)
  expect(await readdir(src)).toEqual([])
  expect(await readFile(join(checkout, '.gitignore'), 'utf8')).toBe(
    '# Keep checkout ignores',
  )
  const other = await launcher.createProject(join(base, 'independent'))
  expect(await discoverProject(other.path)).toEqual(other)
  git('check-ignore', '.q3studio/state/example', '.q3studio/sites/example')
}, 60000)
