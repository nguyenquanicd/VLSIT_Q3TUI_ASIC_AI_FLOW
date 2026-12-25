"""The flow's PPA knowledge (`knowledge/`): `index.md` (one line per method, given to the LLM), `methods/<id>.md` (opened when a method fits),
`ppa_methods.html` (the same for people, English / Vietnamese)."""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path

FOLDER = Path(__file__).parent.parent / "knowledge"
INDEX, HTML = FOLDER / "index.md", FOLDER / "ppa_methods.html"


@lru_cache
def methods() -> dict[str, dict]:
    """{id: front matter (id, title, class, owner, scores)} of every method."""
    import yaml

    return {(d := yaml.safe_load(f.read_text().split("---")[1]))["id"]: d for f in sorted((FOLDER / "methods").glob("*.md"))}


def text(method: str) -> str:
    """A method's Markdown without its front matter."""
    f = FOLDER / "methods" / f"{method}.md"
    return f.read_text().split("---", 2)[2].strip() if method in methods() else ""
