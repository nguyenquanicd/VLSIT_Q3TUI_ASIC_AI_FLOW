# Q3 Studio

Q3 Studio is a local terminal application for authoring and running integrated
circuit design workflows. The [v2.0.0 specification](SPEC.md) describes the target
product. The development build connects the terminal interface to a local
project server on Linux and WSL 2. See [backend verification](docs/implementation/backend.md)
for known gaps.

## Run a project

Use Git, util-linux (flock), Bun and Node.js on a glibc Linux installation.
On WSL 2, build and run inside the Linux filesystem. Use a Nerd Font for icons.

```sh
bun install --frozen-lockfile
bun run build
exe="$PWD/dist/q3studio"
cd /path/to/your/project
"$exe" init .
"$exe" --open-tui
```

Initialize once. This creates project state and updates the local
`.gitignore`. Launch from the project or any subdirectory. Ctrl+C closes the
client. A second client opens read-only while the first manages the project.
Running the executable without arguments prints help.

## Development

From an initialized checkout, `bun run dev` opens that checkout as a real
project. Use `bun run dev:demo` for a Home preview or `bun run dev:flow` for
an execution preview with fixture data. Neither preview requires initialization.

See the [documentation index](docs/README.md) for design decisions and reference
material, or the [contributor guide](CONTRIBUTING.md) to work on Q3 Studio.

For an offline end-to-end check, run
`bun test tests/integration/fixture-flow.test.ts` on Linux or WSL 2.
The [chip fixture](tests/fixtures/flows/chip/README.md) exercises the project
server, two local tasks, output review and Git publication in a disposable project.
