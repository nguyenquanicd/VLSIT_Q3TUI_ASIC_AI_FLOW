# Q3 Studio

Q3 Studio is a local terminal application for authoring and running integrated
circuit design workflows. The [v2.0.0 specification](SPEC.md) describes the target
product. The development build connects the terminal interface to a local
project server on Linux and WSL 2. See [backend verification](docs/implementation/backend.md)
for known gaps.

## Try Q3 Studio

Use Git, util-linux (flock), Bun and Node.js on a glibc Linux installation.
On WSL 2, build and run inside the Linux filesystem. Use a Nerd Font for icons.

```sh
bun install --frozen-lockfile
bun run dev
```

The dev session uses `.q3studio-dev/home/` as `Q3STUDIO_HOME` and
`.q3studio-dev/project/` as the working directory. It initializes that project
and preserves its data between runs. Git ignores both directories.

`dev` watches only `src/tui/`. Saving a TUI file reloads the interface without
restarting the project server. Saving backend or shared source does not reload
the backend. To load backend changes, press Ctrl+C, wait for `dev` to exit, then
start it again. Ctrl+C ends the watcher, TUI and this dev session's server.

## Run a project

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

See the [documentation index](docs/README.md) for design decisions and reference
material, or the [contributor guide](CONTRIBUTING.md) to work on Q3 Studio.

For an offline check of the packaged application, run `bun run check:release`
on Linux or WSL 2.
The [chip fixture](tests/fixtures/flows/chip/README.md) exercises the project
server, two local tasks, output review and Git publication in a disposable project.
