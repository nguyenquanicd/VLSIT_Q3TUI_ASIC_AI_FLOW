---
id: dvfs
title: "DVFS / multi-voltage"
class: intent
owner: spec
scores: {power: 10, performance: 5, area: 4}
---
# DVFS / multi-voltage

Set voltage and frequency by load. Dynamic power is proportional to V² × f.

- **Use when:** The load varies a lot; there are a regulator, a PLL and a controller. An SoC-level decision.
- **Function:** Power intent or constraints (UPF / SDC), not RTL
- **Watch:** The UPF above is shortened (no supply nets). Timing must be signed off at every voltage corner.

## Example

```tcl
# UPF: two voltage domains
create_power_domain PD_TOP -include_scope
create_power_domain PD_CORE -elements {u_core}
set_level_shifter ls_core -domain PD_CORE -applies_to outputs
```

## Tool support

- Design Compiler: Reads UPF (load_upf) and inserts level shifters. You design the DVFS controller and the regulator.
- Genus: Reads UPF/CPF (read_power_intent) and inserts level shifters.
- Yosys: Not done by the tool.

Check with: check_mv_design.
