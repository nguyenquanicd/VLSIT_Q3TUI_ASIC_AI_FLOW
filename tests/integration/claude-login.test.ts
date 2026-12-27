import { expect, test } from 'bun:test'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { connectionKey } from '../../src/server/runtime/opencode/hosts'

const linux = test.skipIf(process.platform !== 'linux')
const launcher = new URL('../../src/cli/launcher.ts', import.meta.url).pathname
const login = new URL('../../src/cli/claude-login.ts', import.meta.url).pathname
const id = 'isolated;$(literal)'

async function trial(
  mode:
    | 'success'
    | 'failure'
    | 'cancel'
    | 'timeout'
    | 'pre-aborted'
    | 'non-tty'
    | 'relative-path'
    | 'unsafe-directory'
    | 'symlink-profile'
    | 'unsafe-profile'
    | 'unlaunchable',
) {
  const root = await mkdtemp(join(tmpdir(), 'q3-claude-login-'))
  const home = join(root, 'user')
  const directory = join(
    home,
    'credentials',
    'opencode',
    connectionKey(id, { provider: 'claude-agent' }),
  )
  const bin = join(root, 'bin')
  const probe = join(root, 'probe.json')
  const result = join(root, 'result.json')
  const profile = join(directory, '.claude')
  const local = join(root, 'local-home')
  const sharedProfile = join(local, '.claude')
  try {
    await mkdir(bin)
    if (mode === 'unsafe-directory')
      await mkdir(join(home, 'credentials'), { recursive: true, mode: 0o755 })
    if (mode === 'symlink-profile' || mode === 'unsafe-profile') {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      if (mode === 'symlink-profile') {
        await mkdir(sharedProfile, { recursive: true, mode: 0o700 })
        await Bun.write(join(sharedProfile, 'sentinel'), 'untouched')
        await symlink(sharedProfile, profile)
      } else {
        await mkdir(profile)
        await chmod(profile, 0o755)
      }
    }
    // No real provider CLI, network, credential data or subprocess shell.
    await writeFile(
      join(bin, 'claude'),
      mode === 'unlaunchable'
        ? '#!/q3-test/no-such-interpreter\n'
        : `#!${process.execPath}
import { renameSync, writeFileSync } from 'node:fs'
const block = ${mode === 'cancel' || mode === 'timeout'}
if (block) process.on('SIGTERM', () => {})
const probe = ${JSON.stringify(probe)}
writeFileSync(probe + '.tmp', JSON.stringify({
  pid: process.pid,
  args: process.argv.slice(2),
  cwd: process.cwd(),
  tty: [process.stdin.isTTY, process.stdout.isTTY, process.stderr.isTTY],
  env: process.env,
}))
renameSync(probe + '.tmp', probe)
if (block) setInterval(() => {}, 1000)
else process.exit(${mode === 'failure' ? 9 : 0})
`,
      { mode: 0o700 },
    )
    const entry = join(root, 'entry.ts')
    await Bun.write(
      entry,
      `import { launcher } from ${JSON.stringify(launcher)}
import { signInClaude } from ${JSON.stringify(login)}
const signal = new AbortController()
const probe = ${JSON.stringify(probe)}
if (${mode === 'pre-aborted'}) signal.abort('synthetic private reason')
let output = { ok: true }
const cancel = ${mode === 'cancel'} ? (async () => {
  for (let i = 0; i < 200 && !(await Bun.file(probe).exists()); i++) await Bun.sleep(10)
  signal.abort('synthetic private reason')
})() : undefined
try {
  if (${mode === 'timeout'}) await signInClaude(${JSON.stringify(id)}, signal.signal, 1000)
  else await launcher.signInClaude(${JSON.stringify(id)}, signal.signal)
} catch (error) {
  output = { name: error.name, code: error.code, message: error.message }
}
await cancel
let reaped = null
if (await Bun.file(probe).exists()) {
  const { pid } = await Bun.file(probe).json()
  try {
    process.kill(pid, 0)
    reaped = false
  } catch (error) {
    reaped = error.code === 'ESRCH'
  }
}
await Bun.write(${JSON.stringify(result)}, JSON.stringify({ output, reaped }))
`,
    )
    let diagnostics = ''
    const runner = Bun.spawn([process.execPath, '--no-install', entry], {
      cwd: root,
      env: {
        PATH: mode === 'relative-path' ? ':bin:.' : `${bin}::relative`,
        HOME: local,
        Q3STUDIO_HOME: home,
        CLAUDE_CONFIG_DIR: join(root, 'inherited'),
        ANTHROPIC_API_KEY: 'synthetic-never-forward',
        XDG_CONFIG_HOME: join(root, 'xdg'),
        TERM: 'xterm',
        LANG: 'C',
      },
      ...(mode === 'non-tty'
        ? { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }
        : {
            terminal: {
              data(_terminal, bytes) {
                diagnostics += new TextDecoder().decode(bytes)
              },
            },
          }),
      timeout: 6500,
      killSignal: 'SIGKILL',
    })
    try {
      expect(await runner.exited, diagnostics).toBe(0)
    } finally {
      runner.terminal?.close()
    }
    const { output, reaped } = await Bun.file(result).json()
    const observed = (await Bun.file(probe).exists())
      ? await Bun.file(probe).json()
      : undefined
    if (mode === 'symlink-profile') {
      expect(await readlink(profile)).toBe(sharedProfile)
      expect(await readdir(sharedProfile)).toEqual(['sentinel'])
      expect(await Bun.file(join(sharedProfile, 'sentinel')).text()).toBe(
        'untouched',
      )
    }
    if (mode === 'unsafe-profile')
      expect((await lstat(profile)).mode & 0o777).toBe(0o755)
    return {
      output,
      reaped,
      observed,
      directory,
      bin,
      mode: observed ? (await stat(directory)).mode & 0o777 : undefined,
      profileMode: observed ? (await lstat(profile)).mode & 0o777 : undefined,
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

linux('runs the CLI on a PTY with a private profile', async () => {
  const result = await trial('success')
  expect(result.output).toEqual({ ok: true })
  expect(result.reaped).toBe(true)
  expect(result.mode).toBe(0o700)
  expect(result.profileMode).toBe(0o700)
  expect(result.observed).toMatchObject({
    args: ['auth', 'login'],
    cwd: result.directory,
    tty: [true, true, true],
    env: {
      HOME: result.directory,
      CLAUDE_CONFIG_DIR: join(result.directory, '.claude'),
      PATH: [result.bin, '/usr/bin', '/bin'].join(delimiter),
      TERM: 'xterm',
      LANG: 'C',
    },
  })
  for (const key of ['ANTHROPIC_API_KEY', 'Q3STUDIO_HOME', 'XDG_CONFIG_HOME'])
    expect(result.observed.env).not.toHaveProperty(key)
})

linux('rejects non-interactive login without starting the CLI', async () => {
  const result = await trial('non-tty')
  expect(result.output).toMatchObject({
    code: 'UNAVAILABLE',
    message: 'Open an interactive terminal to sign in with Claude Code.',
  })
  expect(result.observed).toBeUndefined()
})

linux('ignores relative or empty PATH entries', async () => {
  const result = await trial('relative-path')
  expect(result.output).toMatchObject({
    code: 'UNAVAILABLE',
    message: 'Install Claude Code and try again.',
  })
  expect(result.observed).toBeUndefined()
})

linux('rejects an unsafe directory or an unlaunchable CLI', async () => {
  for (const [mode, code, message] of [
    [
      'unsafe-directory',
      'PERMISSION_DENIED',
      'Private connection directory required.',
    ],
    ['unlaunchable', 'UNAVAILABLE', 'Unable to start Claude Code sign-in.'],
  ] as const) {
    const result = await trial(mode)
    expect(result.output).toMatchObject({ code, message })
    expect(result.observed).toBeUndefined()
  }
})

linux('does not launch or modify symlinked or unsafe profiles', async () => {
  for (const mode of ['symlink-profile', 'unsafe-profile'] as const) {
    const result = await trial(mode)
    expect(result.output).toMatchObject({
      code: 'PERMISSION_DENIED',
      message: 'Private Claude profile directory required.',
    })
    expect(result.observed).toBeUndefined()
  }
})

linux('reports a failed CLI exit only after reaping it', async () => {
  const result = await trial('failure')
  expect(result.output).toMatchObject({
    code: 'UNAVAILABLE',
    message: 'Claude Code sign-in failed.',
  })
  expect(result.reaped).toBe(true)
})

linux('avoids pre-aborted spawn and reaps on cancellation', async () => {
  for (const mode of ['pre-aborted', 'cancel'] as const) {
    const result = await trial(mode)
    expect(result.output).toEqual({
      name: 'AbortError',
      message: 'Claude Code sign-in was cancelled.',
      code: 20,
    })
    if (mode === 'cancel') expect(result.reaped).toBe(true)
    else expect(result.observed).toBeUndefined()
  }
})

linux('times out and reaps a CLI that ignores SIGTERM', async () => {
  const result = await trial('timeout')
  expect(result.output).toMatchObject({
    code: 'UNAVAILABLE',
    message: 'Claude Code sign-in timed out.',
  })
  expect(result.reaped).toBe(true)
})

linux('the sign-in helper refuses a shared Claude profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q3-claude-helper-'))
  try {
    const home = join(root, 'user')
    const local = join(root, 'local')
    const bin = join(root, 'bin')
    await Promise.all([home, local, bin].map((path) => mkdir(path)))
    const config = join(home, 'config.yaml')
    const shared =
      'llm:\n  connections:\n    shared:\n      provider: claude-agent\n      claude_profile: local\n'
    await Bun.write(config, shared)
    const marker = join(root, 'cli-started')
    await writeFile(
      join(bin, 'claude'),
      `#!${process.execPath}\nawait Bun.write(${JSON.stringify(marker)}, 'started')\nprocess.exit(9)\n`,
      { mode: 0o700 },
    )
    let output = ''
    const script = new URL('../../scripts/sign-in.ts', import.meta.url).pathname
    const runner = Bun.spawn(
      [process.execPath, '--no-install', script, 'claude', 'shared'],
      {
        cwd: root,
        env: { HOME: local, Q3STUDIO_HOME: home, PATH: bin },
        terminal: {
          data(_terminal, bytes) {
            output += new TextDecoder().decode(bytes)
          },
        },
        timeout: 4500,
        killSignal: 'SIGKILL',
      },
    )
    try {
      expect(await runner.exited, output).toBe(1)
    } finally {
      runner.terminal?.close()
    }
    expect(output).toContain('uses a shared local Claude Code profile')
    expect(await Bun.file(marker).exists()).toBe(false)
    expect(await Bun.file(config).text()).toBe(shared)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
