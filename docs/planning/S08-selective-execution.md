# S08 · Selective execution

Implement [selective execution](../../spec/engine.md#selective-execution)
and the [single Execute dialog](../../spec/tui.md#flow-execution-workbench).
Keep legacy requests, flow definitions and existing approval rules intact.

| Task | Depends on | Owner | Scope | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| S08-A | - | LEAD | Spec and execution API | Explicit selection, evidence and submission semantics agree. | Contract set |
| S08-B | S08-A | DEV_BE | Planner and evidence | Distinguish pending, usable, stale and missing inputs across stages. | Both directions of optional input changes passed targeted preflight |
| S08-C | S08-B | DEV_BE | Transport, persistence and runtime | Remember choices, revalidate dispatch and exclude unusable optional inputs from managed tool, model and extension reads. | Source-less reads and downstream freshness passed targeted preflight |
| S08-D | S08-A | DEV_UI | Selection tree | Support keyboard, mouse, tri-state stages, ranges and scrolling. | Preflight complete |
| S08-E | S08-D | DEV_UI | Details and warnings | Ignore stale replies and submit directly with inline warnings. | Warning severity correction passed preflight |
| S08-F | S08-C, S08-E | LEAD | Integrated verification | Verify backend, OpenTUI and real terminal separately. | Both revised shell journeys passed preflight; integrated rerun pending |
| S08-G | S08-F | QC | Independent review | Review frozen diff and fresh evidence against both specifications. | Changes requested on B/C and D/E; repeat F before re-review |
| S08-H | S08-G | LEAD | Local delivery | Pass staged regression on the accepted candidate. | Planned |

Bundle B/C with integration tests and D/E with interaction tests. Record
verification limits in the [review](../verification/reviews/S08.md).
