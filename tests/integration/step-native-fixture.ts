import { cpSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Bundle into the neutral cwd so neither OpenCode nor Bun discovers the
// repository's configuration, preload or instructions in the SDK process.
export async function offlineStepChild(file: string, directory: string) {
  const build = Bun.spawn(
    [
      process.execPath,
      'build',
      file,
      '--target=bun',
      '--splitting',
      '--outdir',
      directory,
    ],
    { stdout: 'ignore', stderr: 'inherit' },
  )
  if ((await build.exited) !== 0) throw new Error('STEP fixture build failed.')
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
      '--no-install',
      'test',
      join(directory, 'step-native.test.js'),
    ],
    {
      cwd: directory,
      env: {
        Q3_OFFLINE_STEP: directory,
        HOME: directory,
        USERPROFILE: directory,
        XDG_CONFIG_HOME: directory,
        XDG_DATA_HOME: directory,
        XDG_STATE_HOME: directory,
        XDG_CACHE_HOME: directory,
        TEMP: directory,
        TMP: directory,
        APPDATA: directory,
        LOCALAPPDATA: directory,
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
      },
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )
  return child.exited
}

function reply(delta: object, finish: 'stop' | 'tool_calls', count: number) {
  const frames = [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    {
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage: {
        prompt_tokens: 11 * count,
        completion_tokens: 3 * count,
        total_tokens: 14 * count,
        cost: count / 100,
        currency: 'USD',
      },
    },
  ]
  return new Response(
    `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

export function toolReply(path: string, name = 'q3_read_artifact') {
  return reply(
    {
      role: 'assistant',
      content: 'Not a final answer',
      tool_calls: [
        {
          index: 0,
          id: 'call_fixture',
          type: 'function',
          function: { name, arguments: JSON.stringify({ path }) },
        },
      ],
    },
    'tool_calls',
    1,
  )
}

export function finalReply(text = 'Artifact reviewed.') {
  return reply({ role: 'assistant', content: text }, 'stop', 2)
}
