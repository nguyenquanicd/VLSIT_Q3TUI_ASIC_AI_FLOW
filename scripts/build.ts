import { dirname, join } from 'node:path'

// The Assistant's shell runs through the SDK's PTY helper, which the SDK finds
// in a platform package at runtime. Embed it; the SDK unpacks and verifies it.
const sdkPty = dirname(Bun.resolveSync('@opencode/pty', import.meta.dir))
const manifest = Bun.resolveSync(
  `@opencode/pty-linux-${process.arch}-gnu/package.json`,
  sdkPty,
)
const binary = join(dirname(manifest), 'bin/opencode-pty')
const { version } = await Bun.file(manifest).json()
const sha256 = new Bun.CryptoHasher('sha256')
  .update(await Bun.file(binary).arrayBuffer())
  .digest('hex')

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
      name: 'embed-opencode-pty',
      setup(build) {
        build.onLoad(
          { filter: /[\\/]@opencode[\\/]pty[\\/]index\.js$/ },
          () => ({
            loader: 'js',
            contents: `import path from ${JSON.stringify(binary)} with { type: 'file' }
export const binaryPath = ${JSON.stringify({ version, sha256 }).slice(0, -1)},path}`,
          }),
        )
      },
    },
  ],
})
if (!build.success)
  throw new AggregateError(build.logs, 'Standalone build failed.')
