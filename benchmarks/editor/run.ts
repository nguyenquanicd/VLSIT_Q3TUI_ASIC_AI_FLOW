import { join } from 'node:path'

const quantile = (a: number[], q: number) =>
  a.toSorted((x, y) => x - y)[Math.ceil(a.length * q) - 1]!
const compare = process.argv[3] === 'compare'
for (const n of compare ? [10000, 50000] : [100, 1000, 10000, 50000]) {
  const modes = compare
    ? ['view-both', 'view-compact', 'view-color']
    : process.argv[3] === 'decorated'
      ? ['view-plain', 'view-lines', 'view-color', 'view-both']
      : ['tcn', 'copy', 'native', 'window']
  const rounds = Number(process.argv[2] ?? 3)
  const results = new Map<string, Record<string, number | number[]>[]>()
  for (let i = 0; i < rounds; i++) {
    for (const mode of modes) {
      const trials = results.get(mode) ?? []
      results.set(mode, trials)
      const child = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, 'case.tsx'), mode, String(n)],
        { timeout: 90000 },
      )
      if (child.exitCode !== 0)
        throw Error(mode + ' ' + n + ' ' + child.stderr.toString().slice(-1200))
      trials.push(
        JSON.parse(child.stdout.toString().trim().split('\n').at(-1)!),
      )
    }
    modes.push(modes.shift()!)
  }
  for (const [mode, trials] of results) {
    const stats = (key: string, q: number) =>
      quantile(
        trials.flatMap((t) => t[key]!),
        q,
      ).toFixed(3)
    console.log(
      [
        mode,
        n,
        stats('open', 0.5),
        stats('type', 0.5),
        stats('type', 0.95),
        stats('scroll', 0.95),
        stats('snapshot', 0.5),
      ].join(' '),
    )
  }
}
