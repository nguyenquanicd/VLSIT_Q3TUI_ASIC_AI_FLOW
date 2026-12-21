# Command-Line Interface

The initial release uses the [TUI](tui.md) to operate Q3 Studio projects. The initial
CLI covers project initialization and TUI launch. Workflow and automation commands
are deferred to a later release.

## Executable and project entry

The executable is `q3studio`. Invoking it without arguments shows a short help summary.

| Invocation | Behavior |
| --- | --- |
| `q3studio --open-tui` | Discover the project from the current directory using the [workspace discovery rules](workspace.md#discovery-and-initialization) and open its [terminal interface](tui.md). Report a missing project when discovery finds none. |
| `q3studio init [path]` | Initialize the specified directory, or the current directory when `path` is omitted. Apply the [workspace initialization rules](workspace.md#discovery-and-initialization) at that directory. Create the project-local `.q3studio/` and add missing entries to `.gitignore` while preserving existing contents. |

## Acceptance

- In an initialized project's `rtl/` subdirectory, `q3studio --open-tui` opens the
  enclosing project. `q3studio init .` targets `rtl/` itself.
- Running `q3studio` without arguments shows help. Running `q3studio --open-tui` outside
  a discoverable project reports the missing project.
