// Run from the repository root with bun benchmarks/artifacts/run.ts [MiB] [pages] [rounds].
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FileContentRequest } from '../../src/api/artifacts'
import { capture, readPage } from '../../src/server/artifacts/evidence'

const mib = Number(process.argv[2] ?? 32)
const pages = Number(process.argv[3] ?? 12)
const rounds = Number(process.argv[4] ?? 3)
const pageSize = 65536
if (
  ![mib, pages, rounds].every((n) => Number.isSafeInteger(n) && n > 0) ||
  pages >= 16 * mib
)
  throw new Error(
    'Expected positive integers and enough data for the first and subsequent pages.',
  )

// Linux rchar counts bytes returned by reads even on a warm filesystem cache.
// It includes a small overhead for reading the counter itself.
function counter() {
  if (process.platform !== 'linux') return undefined
  return Number(
    /^rchar:\s+(\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))?.[1],
  )
}

function measure<T>(run: () => T, count = 1) {
  const before = counter()
  const start = performance.now()
  const value = run()
  const ms = (performance.now() - start) / count
  const after = counter()
  const bytes =
    before === undefined || after === undefined
      ? undefined
      : Math.round((after - before) / count)
  return { value, metrics: { ms: Number(ms.toFixed(3)), bytes } }
}

function trial() {
  const root = mkdtempSync(join(tmpdir(), 'q3-artifact-bench-'))
  try {
    const path = 'report.txt'
    const block = Buffer.alloc(1024 * 1024, 97)
    for (let i = 0; i < mib; i++) appendFileSync(join(root, path), block)
    const captured = measure(() =>
      capture(root, root, {
        id: 'report',
        paths: [path],
        excludes: [],
        source: { kind: 'supplied', writable: false },
        modifiers: [],
        consumers: [],
      }),
    )
    const hash = captured.value.hashes[path]
    if (!hash) throw new Error('Missing benchmark blob.')
    const request: FileContentRequest = {
      artifactId: 'report',
      flow: { id: 'bench', source: { kind: 'project' } },
      revision: captured.value.revision,
      path,
      limit: pageSize,
    }
    const next = () => {
      const result = readPage(root, hash, request)
      if (result.encoding !== 'utf8' || result.content.length !== pageSize)
        throw new Error('Unexpected page.')
      request.cursor = result.nextCursor
    }
    const first = measure(next)
    const subsequent = measure(() => {
      for (let i = 0; i < pages; i++) next()
    }, pages)
    return {
      capture: captured.metrics,
      first: first.metrics,
      subsequent: subsequent.metrics,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
console.log(
  JSON.stringify({
    bun: Bun.version,
    mib,
    pages,
    pageSize,
    rounds: Array.from({ length: rounds }, trial),
  }),
)
