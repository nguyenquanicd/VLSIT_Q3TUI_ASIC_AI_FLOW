// The SDK resolves an optional PTY through a platform package at runtime.
// Q3 never exposes SDK shells. Tool processes belong to the Q3 supervisor.
const build = await Bun.build({
  root: '.',
  entrypoints: [
    'src/cli/main.ts',
    'src/tui/features/workflow/utils/highlight.worker.ts',
  ],
  // Keep lazy SDK imports separate. Flattening them breaks Effect's ws re-export.
  external: [`@opentui/core-linux-${process.arch}-musl`],
  splitting: true,
  compile: { outfile: 'dist/q3studio' },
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
