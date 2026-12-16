# Lint knowledge

Cases in which a lint violation is waivable. Each has conditions: ALL must be verified in the RTL (cite file:line) before a waiver. Anything else is a
fix, a spec decision or a question. Your own cases go in `config/sanity/lint_knowledge.md` (U1, U2, …): they win over these.

## L1 — Input declared but not read, kept by the interface
A port of a standard or shared interface (a bus signal the block does not use: `pprot`, `pstrb`, an unused address bit) that the spec lists as part
of the interface.
Conditions: (1) the spec's port list has the port; (2) nothing in the module is meant to depend on it (the spec gives it no function in this block);
(3) it is an input (an unread internal signal or an undriven output is never this case).

## L2 — Output or instance pin left unconnected on purpose
An instance output that the parent does not need (a status flag, an unused half of a result).
Conditions: (1) the pin is an output of the instance; (2) the connection is written explicitly empty (`.o_x()`) or the spec says the parent does not
use it; (3) no input of any instance is left unconnected by it.

## L3 — Width mismatch that cannot lose a value
An assignment or comparison whose sides differ in width, where the wider side's upper bits are provably zero or not needed.
Conditions: (1) the value's range fits the narrower side (a counter compared with a constant below its maximum, a sum whose carry the spec says is
dropped: cite it); (2) no signed operand is extended or truncated; (3) the spec does not ask for the full width.

## L4 — Tool-inserted or generated code
A violation inside code the project does not write by hand (a generated CSR block, a vendor memory wrapper or cell model).
Conditions: (1) the file is generated or vendor code (its header or the project's generator says so); (2) the violation is inside it, not at its
connection to hand-written RTL; (3) regenerating is the only way to change it.

## L5 — A constant or tie-off by design
A signal tied to a constant, or a constant condition, that a parameter value makes so (a disabled feature, a width of 1).
Conditions: (1) the constant comes from a parameter or a `generate` branch; (2) another value of the parameter makes the logic live; (3) the spec
allows the configuration in use.
