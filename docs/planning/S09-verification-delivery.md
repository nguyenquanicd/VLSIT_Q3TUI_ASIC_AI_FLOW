# S09 · Scoped verification and delivery

Start from `245eacf`. The [review](../verification/reviews/S09.md) separates
local evidence from hosted rollout. No product behavior changes.

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S09-M | - | DEV_BE | Verification planner | Select edited tests directly, map source consumers and verify evidence and ranges. | Delivered locally at `9254401` |
| S09-T | - | DEV_UI | Assistant test boundaries | Extract lightweight rendering cases without dropping integrated coverage. Diagnose expensive repair setup without weakening checks. | Delivered locally at `9254401` |
| S09-C | - | DEV_BE | Linux CI and delivery | Cover scoped pushes, integration gates, tested artifacts and offline draft policy. | Delivered locally at `9254401` |
| S09-D | - | LEAD | Delivery rules | Document selection, review, transition gates, branch ownership and rollout limits. | Delivered locally at `9254401` |
| S09-N | S09-M | DEV_BE | Release notes | Extract one nonempty dated section for a stable version. Reject absent or ambiguous content. | Delivered locally at `8e1927d` |
| S09-V | S09-C | DEV_BE | Tag workflow | Verify the tagged main revision and successful push run; rebuild, verify and draft only on a new version tag. | Delivered locally at `8e1927d` |
| S09-G | S09-D | LEAD | Contributor policy | Align contributor and agent instructions, version preparation, QC and publication authority. | Delivered locally at `8e1927d` |
| S09-R | S09-N, S09-V, S09-G, S09-T | LEAD | Hosted rollout | Confirm hosted permissions, actual branch runs and artifact integrity. Coordinate the shared branch with maintainers. | [Scoped push passed](../verification/reviews/S09.md#pipeline); integration and artifacts pending |

## Assignment and handoff

M owns the planner, feature matrix and verifier tests under `scripts/verification/`.
T owns the Assistant activity, controls and Markdown tests in `tests/runtime/`.
C owns the workflow, packaging and policy tests (`ci.test.ts`).
D owns the delivery decision, guidelines, contributor instructions, plan,
state and review links. M maps the new suites. Review M/T/C/D together on
one frozen candidate; QC is independent of all writers.

For the follow-up, N owns the notes extractor, its tests and mapping;
V owns the workflow, tag checks, scope and CI tests. G owns the checklist,
changelog and progress records. Freeze and review N/V/G together.

Do not rename `develop`, change remote settings, push or publish as part of
local preparation. Coordinate `dev/candidate` separately. The transition
itself must pass the existing staged regression.

## Activation checklist

- [x] Owner approved affected verification and independent QC for local
  commits, with full regression reserved for integration after activation.
- [x] Owner confirmed team agreement following the successful
  [hosted development check](../verification/reviews/S09.md#pipeline).
- Migration gate: independently review the governing instructions and run
  the full staged hook on this migration. Its commit activates scoped local
  delivery for subsequent commits. Record the commit and verdict in the
  next tracked review, not in the candidate under review.

Push, merge and release remain separate decisions.
