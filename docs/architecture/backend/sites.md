# Backend sites

## Site management

Opening a project checks its registrations. Missing project sites open Sites with
explicit restore actions. A server checks shared settings and site registry stamps
every 500 ms, serializing changes with writes and End Session. Changes that affect
an execution while paused invalidate Resume.

At confirmation, copy declared model assets, skills and response schemas for
included steps into the private project state directory under `model-inputs/`.
Identify each input by SHA-256, publish through a temporary file and verify the
digest before use. A changed or missing pinned input cannot fall back to a different
version on disk. Legacy records without pins retain their original lookup behavior.

The definition service reads each scope's `sites.yaml` and uses `project:<id>` or
`user:<id>` for registered sources. Legacy links retain their original IDs. Resolve
bundled resources under the supplying site after checking project and user overrides.
Stage Git contents and validate link ownership before publication. Keep managed project
links out of Git through a bounded section in `.q3studio/.gitignore`. Preserve unrelated
rules. Restore uses the pinned commit without resolving a moving branch again.
