# Development conventions

## Code

Write identifiers, comments, tests, documentation and commit messages in English.
Preserve required localization and external contracts. Use strict TypeScript,
validate untrusted inputs at boundaries and avoid `any`.

| Item | Convention |
| --- | --- |
| Files | Kebab case, such as `flow-selector.tsx` and `use-flow-selection.ts`. |
| Symbols | PascalCase components and types, camelCase functions and variables. |
| Imports | Configured aliases across modules and relative paths for nearby code. |
| Exports | Named exports by default. Follow framework conventions for routes. |
| Formatting | Biome, two spaces and single quotes. |

Keep business rules with their owning module. Follow [feature ownership](../architecture/tui.md#feature-ownership).
Prefer existing components and direct calls. Introduce new dependencies or abstractions
only for an identified need. Discuss new product features and changes to the spec
before implementing them. Keep TCN-managed source intact and raise missing general
capabilities upstream. Preserve generated files through their generators.

## Project commands

Reuse existing tools for deterministic work. Add a command only for a distinct,
recurring purpose. Document its scope in the [command list](../../CONTRIBUTING.md#verification-and-review).
Keep one-time migration steps out of package scripts.

## Delivery and review

Always keep the spec and implementation consistent. Check observable behavior
against the relevant spec and schemas during development and review. Update
the spec, implementation and tests together for approved behavior changes.
Resolve discrepancies before marking the work ready for review.

Define one independently verifiable outcome per delivery unit. Related tasks
can share one candidate, review and commit. Include the relevant spec
sections, dependencies, allowed scope, acceptance criteria and verification steps.
Keep implementation, tests and necessary documentation together. Avoid unrelated
refactors and preserve existing changes.

| Status | Meaning |
| --- | --- |
| Planned | Scope and expected behavior are recorded. |
| In Progress | The developer is implementing or correcting the task. |
| Ready for Review | The developer has submitted changes and verification evidence. |
| Review | The reviewer is independently checking the work. |
| Changes Requested | The reviewer has identified specific gaps to address. |
| Accepted | The reviewer verified the criteria and recorded the outcome. |
| Blocked | A concrete dependency prevents progress. Record what would unblock it. |
| Delivered | The accepted candidate passed the applicable staged gate and was committed. |

READY is a coordination message to stop writes, not a review status.
The developer cannot self-accept. Return corrections to In Progress and resubmit
for review. Start dependent tasks only after prerequisites are accepted.

Use Conventional Commits in the form `type(scope): description`. Follow the
[delivery gates](workflow.md#review-and-delivery). LEAD may commit only the
QC-accepted candidate after the staged gate passes. Push and release each
require separate owner approval.
