"""HIE-02: the IP top holds connections only (interface, parameters, declarations, named instances). Read from the syntax tree.

Allowed in an `assign`, a declaration or a port connection of the top: rename, constant slice, concatenation, replication, cast, constant. Found:
processes, functions / tasks, gate primitives, operators on signals, selection by a run-time index. The `VLSIT_SYNTHESIS` macro is defined, so a
simulation-only branch is not read.

The result is a warning of the rtl step, not a problem for its fix rounds: a fix session changes one file and cannot create the child module that
would take the logic; that is a change of the specification's hierarchy (14.2). A top that instantiates nothing is a one-module design: not checked."""

from __future__ import annotations

import re

from q3tui.flows.rtl.lib.rules_check import Violation

_PROCESS = {"AlwaysFFBlock": "always_ff", "AlwaysCombBlock": "always_comb", "AlwaysBlock": "always", "AlwaysLatchBlock": "always_latch",
            "InitialBlock": "initial"}
_RESIZE = {"$unsigned", "$bits", "$size", "$clog2"}
_HEAD = "`define VLSIT_SYNTHESIS\n"


def top_logic(text: str) -> list[Violation]:
    """The logic of a top module, one finding per line (empty: connections only, no instance, or pyslang cannot be used)."""
    try:
        from pyslang import syntax
    except Exception:  # noqa: BLE001
        return []
    source = _HEAD + text
    root = syntax.SyntaxTree.fromText(source).root
    consts: set[str] = set()
    found: dict[int, str] = {}
    state = {"instances": 0}

    def kind(n) -> str:
        return str(n.kind).split(".")[-1]

    def add(n, what: str) -> None:
        found.setdefault(source.count("\n", 0, n.sourceRange.start.offset), what)  # (the added first line: already 1-based)

    def names(n) -> set[str]:
        got: set[str] = set()
        n.visit(lambda x: got.add(x.identifier.valueText) if kind(x) in ("IdentifierName", "IdentifierSelectName") else None)
        return got

    def constant(n) -> bool:
        return all(x in consts or re.match(r"(L?PARA|ENUM)_", x) for x in names(n))

    def problem(expr) -> str | None:
        """Why an expression is more than a connection."""
        why: list[str] = []

        def look(x):
            if why:
                return
            if isinstance(x, syntax.ElementSelectSyntax):
                if x.selector is not None and not constant(x.selector):
                    why.append(f"a selection by the run-time index `{str(x.selector).strip()}`")
            elif isinstance(x, syntax.InvocationExpressionSyntax):
                if str(x.left).strip() not in _RESIZE and not constant(x):
                    why.append(f"a call of `{str(x.left).strip()}`")
            elif isinstance(x, syntax.ConditionalExpressionSyntax):
                if not constant(x):
                    why.append("the operator `?:`")
            elif isinstance(x, (syntax.BinaryExpressionSyntax, syntax.PrefixUnaryExpressionSyntax)):
                if not constant(x):
                    why.append(f"the operator `{x.operatorToken.valueText or str(x.operatorToken).strip()}`")

        expr.visit(look)
        return why[0] if why else None

    def collect(n):
        k = kind(n)
        if k == "ParameterDeclaration":
            consts.update(d.name.valueText for d in n.declarators if hasattr(d, "name"))
        elif k == "GenvarDeclaration":
            consts.update(i.identifier.valueText for i in n.identifiers if hasattr(i, "identifier"))
        elif k == "LoopGenerate":
            consts.add(n.identifier.valueText)
        elif k == "HierarchyInstantiation":
            state["instances"] += 1

    root.visit(collect)
    if not state["instances"]:
        return []

    def visit(n):
        k = kind(n)
        if k in _PROCESS:
            add(n, f"a process ({_PROCESS[k]})")
        elif k in ("FunctionDeclaration", "TaskDeclaration"):
            add(n, "a function or task")
        elif k == "PrimitiveInstantiation":
            add(n, "a gate primitive")
        elif k == "ContinuousAssign":
            for a in n.assignments:
                if hasattr(a, "left") and (why := problem(a.left) or problem(a.right)):
                    add(a, f"an assign with {why}")
        elif k in ("DataDeclaration", "NetDeclaration"):
            for d in n.declarators:
                init = getattr(d, "initializer", None)
                if init is not None and (why := problem(init.expr)):
                    add(d, f"a declaration with {why}")
        elif k == "NamedPortConnection" and n.expr is not None:
            if why := problem(n.expr):
                add(n, f"port connection `.{n.name.valueText}` with {why}")

    root.visit(visit)
    return [Violation("HIE-02", f"the top contains {what}; it holds connections and instances only", ln) for ln, what in sorted(found.items())]
