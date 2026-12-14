#!/usr/bin/env python3
"""CI: compare the failed tests of a pytest run with the known failures (`tests/known_failures.txt`).

The suite has failures that predate the CI (listed there, one test id per line, `#` comments). A test that fails and is not listed fails
the job; a listed test that now passes is reported so the list can shrink (remove its line). Usage:
    python scripts/ci_check_failures.py <junit xml> [tests/known_failures.txt]
Exit code: 0 when no new failure, 1 when there is one, 2 when the report cannot be read.
"""

from __future__ import annotations

import sys
import xml.etree.ElementTree as ET
from pathlib import Path


def test_ids(junit: Path) -> tuple[set[str], set[str]]:
    """Test ids (`tests/test_x.py::test_name`) of the failed or errored test cases, and of every test case that ran (not skipped)."""
    root = ET.parse(junit).getroot()
    failed, ran = set(), set()
    for case in root.iter("testcase"):
        if case.find("skipped") is not None:
            continue
        cls, name = case.get("classname", ""), case.get("name", "")
        parts = cls.split(".")
        # pytest junit: classname "tests.test_x" (or "tests.test_x.TestClass"), name "test_name[param]"
        mod = [p for p in parts if p.startswith("test_")]
        path = "/".join(parts[: parts.index(mod[0]) + 1]) + ".py" if mod else cls.replace(".", "/") + ".py"
        rest = parts[parts.index(mod[0]) + 1:] if mod else []
        tid = "::".join([path, *rest, name])
        ran.add(tid)
        if case.find("failure") is not None or case.find("error") is not None:
            failed.add(tid)
    return failed, ran


def known(path: Path) -> set[str]:
    if not path.is_file():
        return set()
    return {ln.split("#", 1)[0].strip() for ln in path.read_text().splitlines() if ln.split("#", 1)[0].strip()}


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    junit = Path(sys.argv[1])
    listed = known(Path(sys.argv[2]) if len(sys.argv) > 2 else Path("tests/known_failures.txt"))
    try:
        failed, ran = test_ids(junit)
    except (OSError, ET.ParseError) as exc:
        print(f"cannot read {junit}: {exc}")
        return 2
    new, fixed = sorted(failed - listed), sorted((listed & ran) - failed)  # (a listed test that did not run says nothing)
    print(f"{len(ran)} test(s) ran, {len(failed)} failed: {len(failed & listed)} known, {len(new)} new; {len(fixed)} known failure(s) now pass")
    for t in new:
        print(f"::error::new failure: {t}")
    for t in fixed:
        print(f"::notice::known failure now passes (remove it from tests/known_failures.txt): {t}")
    return 1 if new else 0


if __name__ == "__main__":
    sys.exit(main())
