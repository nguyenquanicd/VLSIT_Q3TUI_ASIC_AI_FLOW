import { cpSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

export const searchChildDirectory = process.env.Q3_OFFLINE_SEARCH

/** Installed 2.5.1 indexes the eligible list with Math.random. Child only. */
export async function withSearchRandom<T>(
  value: number,
  run: () => Promise<T>,
): Promise<T> {
  const random = Math.random
  Math.random = () => value
  try {
    return await run()
  } finally {
    Math.random = random
  }
}

export function requireSearchIsolation(directory: string) {
  if (
    process.platform !== 'linux' ||
    directory !== process.cwd() ||
    directory !== import.meta.dir ||
    directory !== process.env.HOME
  )
    throw new Error('OpenCode search requires a private Linux test directory.')
  // SDK 2.5.1 can still discover system config with project discovery disabled.
  // Check only the path's existence; never read managed settings.
  if (lstatSync('/etc/opencode', { throwIfNoEntry: false }))
    throw new Error(
      'OpenCode search requires no system OpenCode configuration.',
    )
}

export async function runSearchChild(file: string, directory: string) {
  const env = {
    Q3_OFFLINE_SEARCH: directory,
    HOME: directory,
    XDG_CONFIG_HOME: join(directory, 'config'),
    XDG_DATA_HOME: join(directory, 'data'),
    XDG_STATE_HOME: join(directory, 'state'),
    XDG_CACHE_HOME: join(directory, 'cache'),
    TMPDIR: directory,
    PATH: directory,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  // Match the native STEP harness: no repository test preload, package
  // discovery or project configuration in the process that imports the SDK.
  const options = {
    cwd: directory,
    env,
    stdout: 'inherit',
    stderr: 'inherit',
  } as const
  const build = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      '--no-install',
      'build',
      file,
      '--target=bun',
      '--splitting',
      '--outdir',
      directory,
    ],
    { ...options, stdout: 'ignore', timeout: 25_000 },
  )
  if ((await build.exited) !== 0)
    throw new Error('Search fixture build failed.')
  const packages = join(import.meta.dir, '../../node_modules/@opencode')
  for (const name of readdirSync(packages)) {
    if (!name.startsWith(`pty-${process.platform}-${process.arch}`)) continue
    cpSync(
      join(packages, name),
      join(directory, 'node_modules/@opencode', name),
      { recursive: true, dereference: true },
    )
  }
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      '--no-install',
      'test',
      join(directory, 'opencode-search.test.js'),
    ],
    { ...options, timeout: 90_000 },
  )
  return child.exited
}
