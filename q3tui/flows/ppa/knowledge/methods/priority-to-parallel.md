---
id: priority-to-parallel
title: "Priority chain to parallel mux"
class: state
owner: rtl
scores: {power: 6, performance: 8, area: 6}
---
# Priority chain to parallel mux

When the conditions are never true together, drop the priority and use a flat mux instead of a long chain.

- **Use when:** The conditions are proven mutually exclusive.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** If the one-hot assumption is wrong the result differs. Add the assertion $onehot0(sel).

## Before

```systemverilog
always_comb
  if      (sel[0]) y = a;
  else if (sel[1]) y = b;
  else if (sel[2]) y = c;
  else if (sel[3]) y = d;
  else             y = '0;
```

## After

```systemverilog
// valid only when sel is one-hot or 0
assign z = ({8{sel[0]}} & a) | ({8{sel[1]}} & b)
         | ({8{sel[2]}} & c) | ({8{sel[3]}} & d);
```

## Tool support

- Design Compiler: Done when the tool can prove exclusivity. unique case tells it.
- Genus: Same as DC.
- Yosys: Same as DC (unique / parallel_case).

Check with: report_logic_levels.
