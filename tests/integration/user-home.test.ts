import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import type { ProjectClient } from '../../src/api/client'
import {
  assertTestHome,
  protectedHomes,
  restoreUserHome,
  testUserHome,
} from '../fixtures/home'
import { openTestProject } from '../fixtures/project'

async function writeUserSetting(client: ProjectClient, loops: number) {
  const { revision } = await client.settings.get('user')
  await client.settings.apply({
    layer: 'user',
    revision,
    edits: [{ path: ['execution', 'max_step_loops'], op: 'set', value: loops }],
  })
}

test('the preload gives the test process a private user home', () => {
  expect(process.env.Q3_TEST_PRELOAD).toBe(testUserHome)
  expect(process.env.Q3STUDIO_HOME).toBe(testUserHome)
  expect(() => assertTestHome(testUserHome)).not.toThrow()
})

test('child processes without their own environment inherit it', () => {
  const args = ['-e', 'process.stdout.write(process.env.Q3STUDIO_HOME ?? "")']
  const cmd = [process.execPath, ...args]
  expect(Bun.spawnSync(cmd).stdout.toString()).toBe(testUserHome)
  expect(Bun.spawnSync({ cmd }).stdout.toString()).toBe(testUserHome)
  // The launcher starts project servers with node:child_process.
  expect(spawnSync(process.execPath, args).stdout.toString()).toBe(testUserHome)
})

test('an asynchronous child inherits it too', async () => {
  const child = Bun.spawn(
    [process.execPath, '-e', 'process.stdout.write(Bun.env.Q3STUDIO_HOME!)'],
    { stdout: 'pipe' },
  )
  expect(await new Response(child.stdout).text()).toBe(testUserHome)
})

test('a write after an abandoned body closed its project stays private', async () => {
  const abandoned = await openTestProject()
  await using project = await openTestProject()
  // Its late disposal restores the variable while the next project is in use.
  await abandoned[Symbol.asyncDispose]()
  expect(process.env.Q3STUDIO_HOME).toBe(testUserHome)

  await writeUserSetting(await project.reopen(), 7)
  expect(readFileSync(join(project.home, 'config.yaml'), 'utf8')).toContain('7')
  expect(existsSync(join(testUserHome, 'config.yaml'))).toBe(false)
})

test('restoring an unset value keeps the private home', () => {
  restoreUserHome(undefined)
  expect(process.env.Q3STUDIO_HOME).toBe(testUserHome)
})

test('the real user home and paths inside it are refused', () => {
  const real = join(userInfo().homedir, '.q3studio')
  for (const path of [real, `${real}/`, join(real, 'nested', 'deeper')])
    expect(() => assertTestHome(path)).toThrow('real user home')
  for (const path of [`${real}-test`, join(userInfo().homedir, 'other')])
    expect(() => assertTestHome(path)).not.toThrow()
})

test('openTestProject refuses a protected home', async () => {
  // A temporary stand-in: a broken guard must not reach the real directory.
  const dir = mkdtempSync(join(tmpdir(), 'q3-protected-'))
  protectedHomes.push(dir)
  try {
    await expect(
      openTestProject({ home: join(dir, 'inside') }),
    ).rejects.toThrow('real user home')
    expect(existsSync(join(dir, 'inside'))).toBe(false)
    expect(process.env.Q3STUDIO_HOME).toBe(testUserHome)
  } finally {
    protectedHomes.pop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('no test deletes the user home variable', () => {
  const root = join(import.meta.dir, '..')
  const deletes = /delete\s+process\.env(\.|\[['"])Q3STUDIO_HOME/
  const files = [...new Bun.Glob('**/*.{ts,tsx}').scanSync(root)]
  expect(files.length).toBeGreaterThan(20)
  expect(
    files.filter((file) =>
      deletes.test(readFileSync(join(root, file), 'utf8')),
    ),
  ).toEqual([])
})
