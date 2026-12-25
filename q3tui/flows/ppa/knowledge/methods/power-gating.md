---
id: power-gating
title: "Power gating"
class: intent
owner: spec
scores: {power: 9, performance: 4, area: 3}
---
# Power gating

Switch off the supply of an idle block to remove nearly all leakage. Needs isolation on outputs, and retention when state must survive.

- **Use when:** The block is idle long enough to pay for switching off and on; leakage matters.
- **Function:** Power intent or constraints (UPF / SDC), not RTL
- **Watch:** Off sequence: stop the clock, enable isolation, save, switch off. Power up in the reverse order. A wrong order spreads X.

## Example

```tcl
# UPF
set_isolation iso_blk -domain PD_BLK \
  -isolation_signal iso_en -clamp_value 0 -applies_to outputs
set_retention ret_blk -domain PD_BLK \
  -save_signal {save high} -restore_signal {restore high}
```

## Tool support

- Design Compiler: Reads UPF, inserts isolation and retention. You write the control FSM; power switches are inserted in P&R.
- Genus: Like DC (read/apply/commit_power_intent).
- Yosys: Not done by the tool.

Check with: check_mv_design.
