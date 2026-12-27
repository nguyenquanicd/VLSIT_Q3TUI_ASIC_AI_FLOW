# S09 · Scoped verification and delivery

Start from `245eacf`. The [review](../verification/reviews/S09.md) separates
local evidence from hosted rollout. No product behavior changes.

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S09-M | - | DEV_BE | Verification planner | A test edit selects its own suite. Map source changes to direct consumers, deduplicate and reject unsafe or unknown scope. Verify freshness and committed comparison ranges. | In Progress |
| S09-T | - | DEV_UI | Assistant test boundaries | Extract lightweight rendering cases without dropping integrated coverage. Diagnose expensive repair setup without weakening checks. | In Progress |
| S09-C | - | DEV_BE | Linux CI and delivery | Cover scoped development pushes, full integration gates, tested artifacts and draft-only release handling with offline policy checks. | In Progress |
| S09-D | - | LEAD | Delivery rules | Document selection, review, transition gates, branch ownership and rollout limits. | In Progress |
| S09-R | S09-M, S09-T, S09-C, S09-D | LEAD | Hosted rollout | After authorization, confirm hosted permissions, actual branch runs and artifact integrity. Coordinate the shared branch with maintainers. | Pending |

## Assignment and handoff

M owns the planner, feature matrix and verifier tests under `scripts/verification/`.
T owns the Assistant activity, controls and Markdown tests in `tests/runtime/`.
C owns the workflow, packaging and policy tests (`ci.test.ts`).
D owns the delivery decision, guidelines, contributor instructions, plan,
state and review links. M maps the new suites. Review M/T/C/D together on
one frozen candidate; QC is independent of all writers.

Do not rename `develop`, change remote settings, push or publish as part of
local preparation. Coordinate `dev/candidate` separately. The transition
itself must pass the existing staged regression.
