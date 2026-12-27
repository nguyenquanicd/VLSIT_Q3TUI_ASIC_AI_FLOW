import { lstatSync } from 'node:fs'
import { parse } from 'yaml'
import { git, manifest } from './evidence'

type Feature = { paths: string[]; suites: string[]; exclude?: string[] }
type Matrix = Map<string, Feature>

function testFile(path: string) {
  return (
    /^(?:[\w-]+\/)+[\w-]+\.test\.tsx?(?![\s\S])/.test(path) &&
    !path.split('/').includes('node_modules')
  )
}

export function matrix(source: string): Matrix {
  const value = parse(source)
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected feature mapping')
  const features = new Map<string, Feature>()
  for (const [key, entry] of Object.entries(value)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw new Error(`Invalid feature ${key}`)
    const { paths, suites, exclude } = entry as Feature
    if (
      !/^[a-z][a-z0-9-]*$/.test(key) ||
      !Array.isArray(paths) ||
      !paths.length ||
      !paths.every((p) => typeof p === 'string' && p.length > 0) ||
      (exclude !== undefined &&
        (!Array.isArray(exclude) ||
          !exclude.every((p) => typeof p === 'string' && p.length > 0))) ||
      !Array.isArray(suites) ||
      (!suites.length && key !== 'docs') ||
      !suites.every((s) => typeof s === 'string' && testFile(s))
    )
      throw new Error(`Invalid feature ${key}`)
    features.set(key, { paths, suites, exclude })
  }
  return features
}

export function ownedSuites(features: Matrix) {
  return new Set([...features.values()].flatMap((f) => f.suites))
}

export function affected(features: Matrix, paths: string[]) {
  if (!paths.length) throw new Error('No changed paths to verify')
  const owned = ownedSuites(features)
  const rules = [...features].map(([key, { paths, exclude }]) => ({
    key,
    include: paths.map((pattern) => new Bun.Glob(pattern)),
    exclude: exclude?.map((pattern) => new Bun.Glob(pattern)) ?? [],
  }))
  const selected = new Set<string>()
  for (const path of paths) {
    // A changed test selects itself, even under a broad source/fixture glob.
    // Ownership is mandatory for added and deleted tests as well.
    if (/[._](?:test|spec)\.[cm]?[jt]sx?(?![\s\S])/.test(path)) {
      if (!owned.has(path))
        throw new Error(`Unmapped test file ${JSON.stringify(path)}`)
      selected.add(path)
      continue
    }
    const matches = rules.filter(
      ({ include, exclude }) =>
        include.some((pattern) => pattern.match(path)) &&
        !exclude.some((pattern) => pattern.match(path)),
    )
    if (!matches.length)
      throw new Error(
        `Unmapped path ${JSON.stringify(path)} — select explicit features with LEAD`,
      )
    for (const { key } of matches) selected.add(key)
  }
  return [...selected].sort()
}

function since(base: string) {
  if (base.length !== 40 || !/^[a-fA-F0-9]{40}$/.test(base))
    throw new Error('--since requires a full 40-hex commit ID')
  const id = base.toLowerCase()
  let commit: string
  try {
    commit = git('rev-parse', '--verify', '--end-of-options', `${id}^{commit}`)
  } catch {
    throw new Error(`--since base is not an available commit: ${id}`)
  }
  if (commit.trim() !== id)
    throw new Error(`--since base is not a commit ID: ${id}`)
  return git(
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--name-only',
    '--no-renames',
    '-z',
    id,
    'HEAD',
    '--',
  )
    .split('\0')
    .filter(Boolean)
}

export function select(features: Matrix, args: string[]) {
  if (args[0] === '--affected') {
    if (args.length !== 1)
      throw new Error('--affected does not accept arguments')
    return affected(features, manifest().paths)
  }
  if (args[0] === '--since') {
    const base = args[1]
    if (!base || args.length !== 2)
      throw new Error('--since requires one full 40-hex commit ID')
    return affected(features, since(base))
  }
  return [
    ...new Set(
      args.map((a) =>
        a.startsWith('./') && testFile(a.slice(2)) ? a.slice(2) : a,
      ),
    ),
  ].sort()
}

export function commands(features: Matrix, names: string[]) {
  if (!names.length) throw new Error('Select at least one feature or test file')
  const owned = ownedSuites(features)
  const direct = new Set<string>()
  const automation = new Set<string>()
  const product = new Set<string>()
  for (const name of names) {
    const feature = features.get(name)
    if (feature) {
      const files = name === 'automation' ? automation : product
      for (const file of feature.suites) files.add(file)
    } else {
      if (!owned.has(name))
        throw new Error(
          `Unknown feature or mapped test file ${JSON.stringify(name)}`,
        )
      direct.add(name)
    }
  }
  const cmds: string[][] = []
  if (names.includes('docs')) cmds.push(['bun', 'run', 'check:docs'])
  const paths = (files: Iterable<string>) =>
    [...files].sort().map((f) => `./${f}`)
  const tools = [...automation].filter((file) => !product.has(file))
  if (tools.length) cmds.push(['bun', 'test', ...paths(tools)])
  // Check each standalone file's test count independently. Another suite's
  // passing tests cannot make an empty or all-skipped direct selection pass.
  for (const file of [...direct].sort())
    if (!product.has(file) && !automation.has(file))
      cmds.push(['bun', 'test', `./${file}`])
  if (product.size) cmds.push(['bun', 'run', 'test', ...paths(product)])
  return cmds
}

// Bun may treat a missing filename as a substring filter. Refuse missing
// suites, directories, and symlinks before planning or executing any command.
export function validateSuites(plan: string[][]) {
  for (const command of plan) {
    const index = command.indexOf('test')
    if (index === -1) continue
    for (const file of command.slice(index + 1)) {
      const parts = file.slice(2).split('/')
      for (const [index, part] of parts.entries()) {
        const path = [...parts.slice(0, index), part].join('/')
        const stat = lstatSync(path, { throwIfNoEntry: false })
        if (stat?.isSymbolicLink())
          throw new Error(`Symlink not allowed: ${path}`)
        if (index === parts.length - 1 ? !stat?.isFile() : !stat?.isDirectory())
          throw new Error(`Missing suite ${file}`)
      }
    }
  }
}
