import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { ClaudeProfile } from '../../../api/settings'
import { ModelFailure } from '../models/types'

/** Resolve on the server, before the child receives its isolated HOME. */
export function claudeConfigDir(profile: ClaudeProfile, privateHome: string) {
  return resolve(profile === 'local' ? homedir() : privateHome, '.claude')
}

const exec = promisify(execFile)
const subscription = new Set(['pro', 'max', 'team', 'enterprise'])
const envKeys = [
  'HOME',
  'USERPROFILE',
  'CLAUDE_CONFIG_DIR',
  'PATH',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'TMPDIR',
  'TMP',
  'TEMP',
] as const

let workerAccount: string | undefined

/** Verify both provenance and identity; never put CLI output in IPC or logs. */
export async function verifiedClaudeAccount(signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    const directory = process.env.CLAUDE_CONFIG_DIR
    const home = process.env.HOME
    const cli = Bun.which('claude')
    if (
      !directory ||
      !isAbsolute(directory) ||
      !home ||
      !isAbsolute(home) ||
      !cli
    )
      throw new Error()
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.uid !== process.getuid?.())
      throw new Error()
    const env = Object.fromEntries(
      envKeys.map((key) => [key, process.env[key]]),
    )
    const { stdout } = await exec(cli, ['auth', 'status', '--json'], {
      cwd: home,
      env,
      encoding: 'utf8',
      signal,
      timeout: 5000,
      maxBuffer: 16_384,
      killSignal: 'SIGKILL',
    })
    signal.throwIfAborted()
    const status = JSON.parse(stdout)
    if (
      status?.loggedIn !== true ||
      status.authMethod !== 'claude.ai' ||
      status.apiProvider !== 'firstParty' ||
      (status.apiKeySource !== undefined && status.apiKeySource !== 'none') ||
      !subscription.has(status.subscriptionType) ||
      typeof status.email !== 'string' ||
      !/^[^@\s]+@[^@\s]+$/.test(status.email) ||
      typeof status.orgId !== 'string' ||
      !/^[a-zA-Z0-9_-]+$/.test(status.orgId)
    )
      throw new Error()
    const account = createHash('sha256')
      .update(
        JSON.stringify([directory, status.email.toLowerCase(), status.orgId]),
      )
      .digest('hex')
    // A live SDK host must not inherit another login. Returning auth causes
    // the parent to replace the worker; the new account cannot resume old state.
    if (workerAccount && workerAccount !== account) throw new Error()
    workerAccount = account
    return account
  } catch {
    signal.throwIfAborted()
    throw new ModelFailure('auth')
  }
}

export async function verifyClaudeProfile(signal: AbortSignal): Promise<void> {
  await verifiedClaudeAccount(signal)
}
