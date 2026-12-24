import { lstatSync } from 'node:fs'

// Only explicit, repository-relative regular files. Check every component so
// an apparently local filename cannot traverse a symlinked parent directory.
function localFile(input: string) {
  const path = input.startsWith('./') ? input.slice(2) : input
  const parts = path.split('/')
  if (
    parts.some(
      (part) =>
        !/^[\w.][\w.-]*$/.test(part) ||
        ['.', '..', '.git', '.runtime', 'node_modules'].includes(part),
    )
  )
    throw new Error(`Unsafe file path ${JSON.stringify(input)}`)
  for (const [index] of parts.entries()) {
    const stat = lstatSync(parts.slice(0, index + 1).join('/'), {
      throwIfNoEntry: false,
    })
    if (stat?.isSymbolicLink()) throw new Error(`Symlink not allowed: ${path}`)
    if (index === parts.length - 1 ? !stat?.isFile() : !stat?.isDirectory())
      throw new Error(`Expected an existing file: ${path}`)
  }
  return path
}

export function preflight(paths: string[]) {
  if (!paths.length) throw new Error('Expected at least one source file')
  const files = paths.map((path) => {
    const file = localFile(path)
    if (!/\.(?:[cm]?[jt]s|[jt]sx|jsonc?)$/.test(file))
      throw new Error(`Expected a source file: ${file}`)
    return `./${file}`
  })
  return [
    ['./node_modules/.bin/biome', 'check', ...new Set(files)],
    [
      './node_modules/.bin/tsc',
      '--project',
      'tsconfig.json',
      '--noEmit',
      '--incremental',
      'false',
    ],
  ]
}

export function diagnostic(args: string[], suites: ReadonlySet<string>) {
  const [input, name] = args
  if (!input || args.length > 2)
    throw new Error('Expected a test file and optional literal test name')
  const file = localFile(input)
  if (!suites.has(file))
    throw new Error(`Test file is not in the matrix: ${file}`)
  if (
    name !== undefined &&
    (!name.trim() || name.startsWith('-') || /\p{Cc}/u.test(name))
  )
    throw new Error('Expected a nonempty literal test name')
  return [
    process.execPath,
    'test',
    `./${file}`,
    ...(name === undefined
      ? []
      : ['-t', name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')]),
  ]
}
