import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

export function git(...args: string[]) {
  const result = Bun.spawnSync(['git', ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  })
  if (result.exitCode !== 0) throw new Error('Cannot inspect Git workspace')
  return result.stdout.toString()
}

export function snapshot() {
  const base = git('rev-parse', 'HEAD').trim()
  const paths = new Set(
    git('ls-files', '-co', '--exclude-standard', '-z')
      .split('\0')
      .filter(Boolean),
  )
  const hash = createHash('sha256')
  for (const path of [...paths].sort()) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isSymbolicLink() && !stat.isFile())
      throw new Error('Unsupported workspace entry')
    const bytes = stat.isSymbolicLink()
      ? readlinkSync(path)
      : readFileSync(path)
    hash.update(
      JSON.stringify([
        path,
        stat.mode,
        createHash('sha256').update(bytes).digest('hex'),
      ]),
    )
  }
  return { base, digest: hash.digest('hex') }
}
export type Candidate = ReturnType<typeof snapshot>
export type Result = {
  command: string[]
  exitCode: number
  elapsedMs?: number
  passed?: number
  failed?: number
  skipped?: number
}
export function manifest() {
  const names = (...args: string[]) =>
    git(...args)
      .split('\0')
      .filter(Boolean)
  return {
    candidate: snapshot(),
    paths: [
      ...new Set([
        ...names(
          'diff',
          '--name-only',
          '--no-renames',
          '-z',
          '--cached',
          'HEAD',
        ),
        ...names('diff', '--name-only', '--no-renames', '-z'),
        ...names('ls-files', '--others', '--exclude-standard', '-z'),
      ]),
    ].sort(),
  }
}
export function same(a: Candidate, b: Candidate) {
  return a.base === b.base && a.digest === b.digest
}
export function record(
  features: string[],
  candidate: Candidate,
  results: Result[],
  after: Candidate,
) {
  const stable = same(candidate, after)
  const passed =
    stable &&
    results.length > 0 &&
    results.every(
      (r) =>
        r.exitCode === 0 &&
        (!r.command.includes('test') ||
          (r.failed === 0 &&
            Number.isSafeInteger(r.passed) &&
            (r.passed ?? 0) > 0 &&
            Number.isSafeInteger(r.skipped) &&
            (r.skipped ?? 0) >= 0)),
    )
  return {
    candidate,
    features,
    results,
    stable,
    passed,
    at: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    bun: Bun.version,
  }
}
export function save(report: ReturnType<typeof record>) {
  const dir = '.runtime/reports'
  mkdirSync(dir, { recursive: true })
  const id = randomUUID()
  writeFileSync(
    join(dir, `${id}.json`),
    `${JSON.stringify(report, null, 2)}\n`,
    { flag: 'wx', mode: 0o600 },
  )
  return id
}
