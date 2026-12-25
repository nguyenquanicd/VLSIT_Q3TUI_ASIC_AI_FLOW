---
id: fsm-encoding
title: "FSM one-hot encoding"
class: state
owner: rtl
scores: {power: 6, performance: 8, area: 3}
---
# FSM one-hot encoding

One flip-flop per state; state decode and next-state logic get shorter. Binary is smaller; gray toggles less when states advance in order.

- **Use when:** The FSM decode is on the critical path.
- **Function:** Same I/O per cycle, but registers or assumptions change (simulation / sequential check)
- **Watch:** When the tool recodes the FSM, formal equivalence needs the mapping file (SVF).

## Before

```systemverilog
// binary
typedef enum logic [1:0] {IDLE, RUN, FIN} st_b;
st_b s;
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n) s <= IDLE;
  else unique case (s)
    IDLE: if (go)   s <= RUN;
    RUN:  if (done) s <= FIN;
    FIN:            s <= IDLE;
    default:        s <= IDLE;
  endcase
```

## After

```systemverilog
// one-hot
typedef enum logic [2:0] {H_IDLE=3'b001, H_RUN=3'b010, H_FIN=3'b100} st_h;
st_h h;
always_ff @(posedge clk or negedge rst_n)
  if (!rst_n) h <= H_IDLE;
  else unique case (h)
    H_IDLE: if (go)   h <= H_RUN;
    H_RUN:  if (done) h <= H_FIN;
    H_FIN:            h <= H_IDLE;
    default:          h <= H_IDLE;
  endcase
```

## Tool support

- Design Compiler: set_app_var fsm_auto_inferring true (default false), set_fsm_encoding_style one_hot. Codes assigned by hand are kept.
- Genus: No attribute found in Genus 23.1 that recodes an FSM; the RTL code is kept.
- Yosys: synth runs the fsm pass but skips small FSMs like the example (tried); force it with (* fsm_encoding = "one-hot" *).

Check with: report_fsm (after enabling fsm_auto_inferring).
