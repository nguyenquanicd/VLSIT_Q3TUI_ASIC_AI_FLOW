---
schema_version: 1
version: "1.0.0"
description: Check a small RTL source and publish a reviewed report.
sources:
  rtl:
    paths: [chip.sv]
    writable: false
stages:
  - verify
---
