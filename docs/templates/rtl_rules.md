# Project RTL quality rules (template for `config/rtl_rules.md`)

> **Purpose:** functional-quality rules a project adds in front of Q3TUI's default rules (`rtl_rule_default.md`), which already cover
> style, naming, synthesis and the prohibited constructs. These rules target the defects generated RTL most often has: a stub instead of
> a feature, a handshake that drops or changes data, an unstated priority between events of one cycle, a counter that overflows silently.
> **How to use:** copy this file to `<project>/config/rtl_rules.md` before the `rtl` step runs (the rule stack, docs/spec/rtl-flow.md
> "Rules": your file is read first; changing it later marks the RTL stale and the modules are generated again). Delete or edit any rule
> that does not fit the IP. The ids `QLT-*` do not exist in the default rules, so nothing is overridden.
> **Checking:** these rules are read by the generator and the style judge; Q3TUI's code checker does not check them. The quality gate
> (`scripts/quality_gate.py`, docs/guides/rtl-quality.md) and the simulation find what they break.

## Quality rules

- **QLT-01** Every requirement the module implements MUST be traced in a comment with its id (`// REQ-012: ...`) on the logic section
  that implements it, and every `REQ-*` assigned to the module MUST appear in it at least once.
- **QLT-02** A feature, mode or response the spec defines MUST be implemented, never left as a stub, a constant output, a `TODO` or a
  placeholder; a behavior the spec does not define MUST be raised as a question instead of being guessed.
- **QLT-03** On a valid/ready (or request/acknowledge) interface, the sender MUST keep valid asserted and the payload stable from the
  cycle valid rises until the handshake cycle, and valid MUST NOT depend combinationally on ready of the same interface.
- **QLT-04** When two events can change one register in the same cycle (set and clear, push and pop, read and write of one address,
  a new request and the completion of the old one), the priority MUST be the one the spec states, written in one `if` / `else if`
  chain or one `case` (COM-13), with a comment that names the priority.
- **QLT-05** Every counter, pointer and length field MUST have the width the spec range needs (derived from parameters, PAR-03), and
  its behavior at the limit (wrap, saturate, stop or error) MUST be the one the spec states, written explicitly.
- **QLT-06** Every FSM state MUST be reachable from reset and MUST have at least one exit condition that the spec defines (or be a
  documented terminal state); a wait state MUST also leave on the error or abort condition the spec defines.
- **QLT-07** Every error condition the spec defines (decode error, protocol violation, overflow, timeout) MUST produce the specified
  response or status, and a transaction MUST NOT be dropped silently.
- **QLT-08** Every output port MUST be driven by logic that implements its spec function in every mode; a constant drive is allowed
  only where the spec defines the value, with a comment that cites it.
- **QLT-09** Register and CSR reset values MUST be the values of the spec's register table (the CSR workbook), not zero by default.
- **QLT-10** Every input bit that the design does not use MUST be listed in a comment that says why it is unused (the spec reason),
  so a lint `UNUSED` finding is a decision, not an omission.
