"""Print a hw-spec-v2 project's documents to PDF with Q3TUI's renderer (Typst; ```blocks drawn by ELK, WaveDrom,
Mermaid; register appendix from spec/csr/<ip>.json; draw.io copies in docs/drawio/).

    uv run --project <Q3TUI repo> python pdf.py <project dir>

Installs the renderer once into $Q3TUI_HOME/pdf (Node.js needed). Prints the problems it met (a diagram that does
not draw, text under 7.5 pt).
"""

from __future__ import annotations

import sys
from pathlib import Path

from q3tui.flows.spec.lib import pdf


def main(root: Path) -> int:
    spec, docs = root / "spec", root / "docs"
    docs.mkdir(exist_ok=True)
    pairs = [(md, docs / f"{md.stem}.pdf") for md in sorted(spec.glob("*.md")) if md.stem == "has" or md.stem.startswith("hdd_")]
    if not pairs:
        print("no spec/has.md or spec/hdd_*.md")
        return 1
    problems = pdf.render(pairs, print)
    for p in problems:
        print(f"problem: {p}")
    print("wrote " + ", ".join(str(p.relative_to(root)) for _, p in pairs))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()))
