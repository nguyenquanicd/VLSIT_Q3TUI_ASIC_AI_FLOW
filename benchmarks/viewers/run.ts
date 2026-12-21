import { readFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
const cases: [string, string[], number[]][] = [
  [
    'code',
    ['tcn', 'plain', 'color', 'window', 'window-color', 'window-buffer-color'],
    [100, 1000, 10000, 100000],
  ],
  ['md', ['plain', 'marked', 'page'], [10000, 100000, 1000000]],
  ['sections', ['plain', 'page'], [10, 100, 1000]],
  ['table', ['plain', 'window', 'window-flat'], [100, 1000, 10000]],
  ['long', ['plain', 'window'], [10000, 100000, 1000000]],
]
const pattern = new RegExp(process.argv[2] ?? '.')
const out = process.argv[3] ?? 'results.jsonl'
const repeats = Number(process.env.REPEATS ?? 3)
const stop = new Set<string>()
for (let trial = 1; trial <= repeats; trial++)
  for (const [kind, variants, sizes] of cases)
    for (const n of sizes)
      for (const variant of variants) {
        const label = [kind, variant, n].join(':')
        if (!pattern.test(label) || stop.has(label)) continue
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, 'case.tsx'),
            kind,
            variant,
            String(n),
          ],
          { stdout: 'pipe', stderr: 'pipe' },
        )
        const start = Date.now()
        let error = '',
          peakSample = 0
        const watch = setInterval(() => {
          try {
            const rss =
              Number(
                readFileSync('/proc/' + child.pid + '/status', 'utf8').match(
                  /VmRSS:\s+(\d+)/,
                )?.[1],
              ) / 1024
            if (rss > peakSample) peakSample = rss
            if (!error && (rss > 768 || Date.now() - start > 12000)) {
              error = rss > 768 ? 'rss-limit' : 'timeout'
              child.kill(9)
            }
          } catch {}
        }, 40)
        const [, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ])
        clearInterval(watch)
        const line = stdout.split('\n').find((x) => x.startsWith('{"kind":'))
        const result = line
          ? JSON.parse(line)
          : {
              kind,
              variant,
              n,
              error:
                error ||
                stderr.match(/^error: .+$/m)?.[0] ||
                stderr.slice(-150) ||
                'exit',
              peakSample,
            }
        if (error) stop.add(label)
        appendFileSync(out, JSON.stringify({ trial, ...result }) + '\n')
        console.log(trial, label, result.error ?? result.first)
      }
