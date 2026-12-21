---
schema_version: 1
version: "1.0.0"
description: Check the module declaration and closing keyword.
gate: manual
inputs: [rtl]
outputs:
  lint_result:
    paths: [lint.txt]
tasks:
  - lint:
      type: tool
      tool: lint
      read: [rtl]
      write: [lint_result]
pass:
  - kind: tool
    call: lint
    select: $.exit_code
    operator: eq
    value: 0
  - kind: exists
    artifact: lint_result
---
