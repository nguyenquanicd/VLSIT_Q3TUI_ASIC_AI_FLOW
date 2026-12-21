# Chip flow

Run `bun test tests/integration/fixture-flow.test.ts` on Linux. After building
the standalone CLI, run `bun scripts/check-server.ts dist/q3studio` for the
same assertions through the compiled server. The separate PTY check in
`bash scripts/check-release.sh` verifies that reinitialization preserves the
definitions and that two clients can open the project.

The harness copies the definitions into a disposable Git project and commits
`chip.sv` and the project tool bindings. Both tasks use local shell commands
and manual gates. No model, network service or EDA installation is required.

1. Lint checks the module declaration and terminator with grep. Approval
   publishes `lint.txt` containing `chip PASS` and a newline.
2. Report reads the approved lint file into the `Lint` section of `report.md`.
   Approval must fail before section review. Confirmation alone must leave
   the report unpublished. Step approval publishes the report.

Both invocations must exit successfully and pass their exit-code and file
presence checks. Completion requires both expected files in Git and the
checkout, two commits after the seed, and reuse of both steps on the next preview.
