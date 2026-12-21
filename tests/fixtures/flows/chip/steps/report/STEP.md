---
schema_version: 1
version: "1.0.0"
description: Publish the lint result as a reviewable Markdown section.
gate: manual
inputs: [lint_result]
outputs:
  report:
    paths: [report.md]
    view: {kind: sections, review: true}
tasks:
  - report:
      type: tool
      tool: report
      read: [lint_result]
      write: [report]
pass:
  - kind: tool
    call: report
    select: $.exit_code
    operator: eq
    value: 0
  - kind: exists
    artifact: report
---
