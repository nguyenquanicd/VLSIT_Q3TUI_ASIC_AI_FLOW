import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { manifest, type Result, record, same, save, snapshot } from './evidence'
import { diagnostic, preflight } from './preflight'
import {
  commands,
  matrix,
  ownedSuites,
  select,
  validateSuites,
} from './selection'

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
    const result = run(diagnostic(args.slice(1), ownedSuites(features)))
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
  const names = select(features, dry ? args.slice(1) : args)
  const plan = commands(features, names)
  validateSuites(plan)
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
