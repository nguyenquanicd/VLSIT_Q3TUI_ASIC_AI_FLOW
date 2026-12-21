import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path'
import { ApiError } from '../../../api/error'
import type { ResolvedStep } from '../../../api/workflow'
import { defineAddon } from '../../../sdk'
import type { ToolStore } from '../../persistence/tool-store'

export type AddonSource = { source: string; revision: string; code: string }

export function needsAddon(
  step: ResolvedStep,
  configs: Record<string, { parser: string | null }>,
): boolean {
  return (
    step.taskFlow.runner === 'extension' ||
    step.checks.some((check) => check.kind === 'extension') ||
    step.tasks.some(
      (task) => task.type === 'tool' && !!configs[task.tool]?.parser,
    )
  )
}

const alias = '@q3studio/sdk'
// The SDK's sole runtime export is self-contained, including in a compiled server.
const sdk = `export const defineAddon = ${defineAddon.toString()}`
const scanner = new Bun.Transpiler({ loader: 'ts' })
function blocked(reason: string): never {
  throw new ApiError('BLOCKED', reason)
}

// Freeze the import graph before building. Resolution during the build must
// never fall back to the filesystem, installed packages or project plugins.
function snapshot(step: ResolvedStep) {
  const dir = dirname(resolve(step.path))
  const source = join(dir, 'addons.ts')
  const parent = dirname(dir)
  const root = basename(parent) === 'steps' ? dirname(parent) : dir
  const modules = new Map<
    string,
    { text: string; imports: Map<string, string> }
  >()
  function visit(file: string): string {
    const name = relative(root, file).split(sep).join('/')
    if (modules.has(name)) return name
    const stat = lstatSync(file)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      relative(file, realpathSync(file))
    )
      blocked('Unsafe addon source file.')
    const text = readFileSync(file, 'utf8')
    // Import attributes can request Bun macros that execute during compilation.
    if (/\b(?:with|assert)\s*(?:\{|\/)/.test(text))
      blocked('Addon import attributes are unsupported.')
    const imports = new Map<string, string>()
    modules.set(name, { text, imports })
    for (const item of scanner.scanImports(text)) {
      if (item.kind !== 'import-statement') blocked('Use static addon imports.')
      const path = item.path
      if (path === alias) {
        imports.set(path, alias)
        continue
      }
      if (!/^\.\.?\//.test(path) || /[\\:\0?#]/.test(path))
        blocked('Only relative addon imports and @q3studio/sdk are supported.')
      const base = resolve(dirname(file), path)
      const local = relative(root, base)
      if (!local || isAbsolute(local) || local.split(sep)[0] === '..')
        blocked('Addon import outside the definition library.')
      const candidates = /\.[cm]?[jt]s$/.test(base)
        ? [base]
        : [
            `${base}.ts`,
            `${base}.js`,
            join(base, 'index.ts'),
            join(base, 'index.js'),
          ]
      const dependency = candidates.find((p) =>
        lstatSync(p, { throwIfNoEntry: false }),
      )
      if (!dependency) blocked('Missing addon dependency.')
      imports.set(path, visit(dependency))
    }
    return name
  }
  try {
    if (!lstatSync(source, { throwIfNoEntry: false })) return
    const entry = visit(source)
    const hash = createHash('sha256').update(sdk)
    for (const [name, { text, imports }] of modules)
      hash.update(JSON.stringify([name, text, [...imports]]))
    return { source, revision: hash.digest('hex'), modules, entry }
  } catch (error) {
    if (error instanceof ApiError) throw error
    return blocked('Cannot read addon sources.')
  }
}

export function addonRevision(step: ResolvedStep): string | undefined {
  return snapshot(step)?.revision
}

export async function addonSource(
  step: ResolvedStep,
): Promise<AddonSource | undefined> {
  const graph = snapshot(step)
  if (!graph) return
  const { source, revision, modules, entry } = graph
  const build = await Bun.build({
    entrypoints: ['./addons.ts'],
    format: 'esm',
    target: 'browser',
    env: 'disable',
    throw: false,
    plugins: [
      {
        name: 'step-addon',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path, importer }) => {
            const id = importer
              ? modules.get(importer)?.imports.get(path)
              : entry
            if (!id) throw Error('Unknown addon import.')
            return { path: id, namespace: 'addon' }
          })
          builder.onLoad({ filter: /.*/, namespace: 'addon' }, ({ path }) => {
            const contents = path === alias ? sdk : modules.get(path)?.text
            if (contents === undefined) throw Error('Unknown addon module.')
            return { contents, loader: 'ts' }
          })
        },
      },
    ],
  })
  const [output] = build.outputs
  if (!build.success || !output || build.outputs.length !== 1)
    blocked('Cannot bundle addons.ts.')
  const code = await output.text()
  if (
    scanner.scanImports(code).length ||
    /\b(?:import|require)\s*\(/.test(code)
  )
    blocked('Addon bundle must be self-contained.')
  return { source, revision, code }
}

export async function trustedAddon(
  store: ToolStore,
  step: ResolvedStep,
  expectedRevision?: string,
): Promise<AddonSource> {
  const addon = await addonSource(step)
  if (!addon) blocked(`Missing addons.ts for ${step.id}`)
  const { source, revision } = addon
  if (expectedRevision !== undefined && revision !== expectedRevision)
    blocked(`Addon revision changed for ${step.id}`)
  if (!store.trusted(source, revision))
    throw new ApiError('PERMISSION_DENIED', `Trust required for ${source}`, {
      target: { kind: 'source', id: source, revision },
    })
  return addon
}
