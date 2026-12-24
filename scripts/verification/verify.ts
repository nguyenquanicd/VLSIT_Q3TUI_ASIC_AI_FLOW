import { existsSync, readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'yaml'
import {
  git,
  manifest,
  type Result,
  record,
  same,
  save,
  snapshot,
} from './evidence'
import { diagnostic, preflight } from './preflight'

type Feature = { paths: string[]; suites: string[] }
type Matrix = Map<string, Feature>
export function matrix(source: string): Matrix {
  const value = parse(source)
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected feature mapping')
  const features = new Map<string, Feature>()
  for (const [key, entry] of Object.entries(value)) {
    const { paths, suites } = entry as Feature
    if (
      !/^[a-z][a-z0-9-]*$/.test(key) ||
      !Array.isArray(paths) ||
      !paths.length ||
      !paths.every((p) => typeof p === 'string' && p.length > 0) ||
      !Array.isArray(suites) ||
      (!suites.length && key !== 'docs') ||
      !suites.every(
        (s) =>
          typeof s === 'string' && /^(?:[\w-]+\/)+[\w-]+\.test\.tsx?$/.test(s),
      )
    )
      throw new Error(`Invalid feature ${key}`)
    features.set(key, { paths, suites })
  }
  return features
}

export function affected(features: Matrix, paths: string[]) {
  const selected = new Set<string>()
  for (const path of paths) {
    let found = false
    for (const [key, feature] of features) {
      if (
        feature.suites.includes(path) ||
        feature.paths.some((pattern) => new Bun.Glob(pattern).match(path))
      ) {
        selected.add(key)
        found = true
      }
    }
    if (!found)
      throw new Error(
        `Unmapped path ${path} — select explicit features with LEAD`,
      )
  }
  return [...selected].sort()
}
export function commands(features: Matrix, names: string[]) {
  if (!names.length) throw new Error('Select at least one feature')
  const tests = new Set<string>()
  for (const name of names) {
    const feature = features.get(name)
    if (!feature) throw new Error(`Unknown feature ${name}`)
    for (const file of feature.suites) tests.add(`./${file}`)
  }
  const cmds: string[][] = []
  if (names.includes('docs')) cmds.push(['bun', 'run', 'check:docs'])
  if (tests.size === 1 && names.includes('automation'))
    cmds.push(['bun', 'test', ...tests])
  else if (tests.size) cmds.push(['bun', 'run', 'test', ...[...tests].sort()])
  return cmds
}

function run(command: string[]): Result {
  const start = performance.now()
  const result = Bun.spawnSync(command, {
    env: { ...process.env, NO_COLOR: '1' },
  })
  const elapsedMs = Math.round(performance.now() - start)
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  const exitCode = result.exitCode ?? 1
  if (!command.includes('test')) return { command, exitCode, elapsedMs }
  const output = `${result.stdout.toString()}\n${result.stderr.toString()}`
  function count(word: string) {
    const lines = output.trim().split(/\r?\n/).reverse()
    for (const line of lines) {
      const match = /^(\d+) (pass|fail|skip|todo)$/.exec(line.trim())
      if (match?.[2] === word) return Number(match[1])
    }
    return 0
  }
  return {
    command,
    exitCode,
    elapsedMs,
    passed: count('pass'),
    failed: count('fail'),
    skipped: count('skip') + count('todo'),
  }
}

function main(args: string[]) {
  if (args[0] === '--manifest') {
    if (args.length !== 1)
      throw new Error('--manifest does not accept arguments')
    console.log(JSON.stringify(manifest(), null, 2))
    return
  }
  if (args[0] === '--preflight') {
    const results = preflight(args.slice(1)).map(run)
    if (results.some((result) => result.exitCode !== 0)) process.exitCode = 1
    return
  }
  const features = matrix(
    readFileSync('scripts/verification/features.yaml', 'utf8'),
  )
  if (args[0] === '--diagnose') {
    const suites = new Set([...features.values()].flatMap((f) => f.suites))
    const result = run(diagnostic(args.slice(1), suites))
    if (result.exitCode !== 0 || !result.passed || result.failed !== 0)
      throw new Error('Diagnostic failed or selected no passing tests')
    console.log('Diagnostic only; no verification evidence written')
    return
  }
  if (args[0] === '--check') {
    const id = args[1]
    if (!id || !/^[a-f0-9-]{36}$/.test(id) || args.length !== 2)
      throw new Error('Expected report UUID')
    const report = JSON.parse(
      readFileSync(`.runtime/reports/${id}.json`, 'utf8'),
    ) as ReturnType<typeof record>
    const expected = commands(features, report.features)
    if (
      !same(report.candidate, snapshot()) ||
      !report.stable ||
      !report.passed ||
      !isDeepStrictEqual(
        expected,
        report.results.map((r) => r.command),
      ) ||
      !record(
        report.features,
        report.candidate,
        report.results,
        report.candidate,
      ).passed
    )
      throw new Error('Stale, incomplete or failed evidence')
    const total = (key: 'passed' | 'failed' | 'skipped') =>
      report.results.reduce((count, result) => count + (result[key] ?? 0), 0)
    console.log(`PASS ${id} — current candidate and commands match`)
    console.log(
      `Features: ${report.features.join(', ')}; tests: ${total('passed')} passed, ${total('failed')} failed, ${total('skipped')} skipped/todo`,
    )
    console.log(
      `Limits: selected features on ${report.platform}/${report.arch}, Bun ${report.bun}; skipped tests and live or cross-platform behavior are not verified by this report.`,
    )
    return
  }
  const dry = args[0] === '--plan'
  if (dry) args.shift()
  const names =
    args.length === 1 && args[0] === '--affected'
      ? affected(
          features,
          [
            ...git('diff', '--name-only', '--no-renames', '-z', 'HEAD').split(
              '\0',
            ),
            ...git('ls-files', '--others', '--exclude-standard', '-z').split(
              '\0',
            ),
          ].filter(Boolean),
        )
      : [...new Set(args)].sort()
  const plan = commands(features, names)
  for (const cmd of plan)
    for (const file of cmd.slice(cmd.indexOf('test') === 1 ? 2 : 3))
      if (!existsSync(file)) throw new Error(`Missing suite ${file}`)
  if (dry) {
    console.log(JSON.stringify({ features: names, commands: plan }, null, 2))
    return
  }
  const candidate = snapshot()
  const results = plan.map(run)
  const report = record(names, candidate, results, snapshot())
  const id = save(report)
  console.log(
    report.passed ? 'PASS' : 'FAIL',
    report.stable ? '' : 'workspace changed',
    `.runtime/reports/${id}.json`,
  )
  if (!report.passed) process.exitCode = 1
}
if (import.meta.main) {
  try {
    main(Bun.argv.slice(2))
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Verification failed',
    )
    process.exitCode = 1
  }
}
