import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

// The SDK resolves an optional PTY through a platform package at runtime.
// Q3 never exposes SDK shells. Tool processes belong to the Q3 supervisor.
const release = process.argv.includes('--release')
const build = await Bun.build({
  root: '.',
  entrypoints: release
    ? ['src/cli/main.ts', 'src/tui/features/workflow/utils/highlight.worker.ts']
    : ['src/server/main.ts'],
  // Keep lazy SDK imports separate. Flattening them breaks Effect's ws re-export.
  external: [`@opentui/core-linux-${process.arch}-musl`],
  splitting: true,
  compile: { outfile: release ? 'dist/q3studio' : 'dist/q3studio-server' },
  plugins: [
    {
      name: 'disable-opencode-pty',
      setup(build) {
        build.onLoad(
          { filter: /[\\/]@opencode[\\/]pty[\\/]index\.js$/ },
          () => ({
            loader: 'js',
            contents: 'export const binaryPath = undefined',
          }),
        )
      },
    },
  ],
})
if (!build.success)
  throw new AggregateError(build.logs, 'Standalone build failed.')

// Keep external editor types in sync with the same SDK the host provides.
execFileSync(
  process.execPath,
  [
    'node_modules/typescript/bin/tsc',
    '--emitDeclarationOnly',
    '--declaration',
    '--skipLibCheck',
    '--target',
    'esnext',
    '--moduleResolution',
    'bundler',
    '--outDir',
    'dist/sdk',
    'src/sdk/index.ts',
  ],
  { stdio: 'inherit' },
)
const types = readFileSync('dist/sdk/index.d.ts', 'utf8').replaceAll(
  'export declare ',
  'export ',
)
if (
  !types.includes('export function defineAddon') ||
  types.includes('declare module ')
)
  throw Error('Expected a fresh SDK declaration before packaging editor types.')
writeFileSync(
  'dist/sdk/index.d.ts',
  `declare module '@q3studio/sdk' {\n${types}\n}\n`,
)
