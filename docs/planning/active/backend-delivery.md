# Backend delivery

Target Linux and WSL 2 first. Use the [client contract](../../../src/api/client.ts)
and [reviewed scenarios](../archive/phase-01-api.md) as the acceptance boundary.
Run deterministic interface tests against the project server with isolated
[client test fixtures](../../guidelines/testing.md#client-test-fixtures).
Each row has an independent review before dependent work is accepted.

| Task | Depends on | Scope | Evidence required for acceptance |
| --- | --- | --- | --- |
| B0 | - | Review API-01 through API-13 and probe the embedded SDK in scripts/probe-opencode.ts | Record catalog metadata, available authentication methods, credential selection and limits of offline verification. |
| B1 | - | workspace/project.ts, ipc/server.ts, api/transport/project-client.ts, cli/launcher.ts, server/main.ts | Initialize and discover nested roots. Race two opens, enforce manager access, detach, reconnect, recover a stale socket and deliver End Session once over SSE. |
| B2 | - | persistence/project-state.ts and subsequent store migrations | Reopen SQLite after restart. Reject future schema versions, roll back failed writes, resume the same session and clear overrides only on End Session. Verify crash recovery for each additional store. |
| B3 | B1, B2 | workspace and definitions | Resolve project, user and site sources. Exercise workflow CRUD, previews, references, cycles, Git worktrees and revision conflicts against real files. |
| B4 | B0, B2 | settings, connections and credential adapters | Test atomic inheritance across clients, isolated sign-in and provider discovery. Verify each authentication path with explicit live evidence. |
| B5 | B3, B4 | engine | Exercise Execute scopes, scheduling, modes, Pause, Resume, stale detection, checkpoint recovery and activities. |
| B6 | B3, B5 | runtime and workspace | Exercise trust, process trees, cancellation, offset log reads, retries and unexpected exits. |
| B7 | B5, B6 | artifacts and review | Verify evidence identity, bounded reads, freshness, individual and batch approval and distinct gate decisions. |
| B8 | B7 | ticket service | Exercise discussion, no-change resolution, repair, verification, handbacks and revision conflicts. |
| B9 | B0, B4, B8 | model runtime, plugin and usage stores | Verify permitted requests, streaming, retries, missing usage, subscription estimates, quota and budget holds. |
| B10 | B8, B9 | assistant | Verify shared history, workbench context, cancellation, authorization and delegation through the same operations as the client. |
| B11 | B1, B2, B3, B4, B5, B6, B7, B8, B9, B10 | application and release entry point | Verify Problems and navigation, complete snapshot and event recovery, background work, executable launch outside checkout and end-to-end conformance. |

The technical lead coordinates backend development. See the
[review record](../../verification/backend.md#review-record) for evidence and open
items and [backend design](../../architecture/backend/README.md) for implementation details.
