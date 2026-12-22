from pathlib import Path

import pytest

EXAMPLE = Path(__file__).resolve().parents[1] / "examples" / "sync_fifo"


@pytest.fixture
def example_dir() -> Path:
    return EXAMPLE


@pytest.fixture(autouse=True)
def _isolate_env(monkeypatch, tmp_path):
    monkeypatch.delenv("Q3TUI_CONFIG", raising=False)
    monkeypatch.setenv("Q3TUI_HOME", str(tmp_path / "home"))
    from q3tui.core.icons import set_style

    set_style("unicode")  # icon style is process-wide; a test that switches it must not leak


@pytest.fixture(autouse=True)
def _reads_kind():
    """The `reads` step kind of the test flow (tests/fakes.py `use_test_flow`)."""
    from q3tui.steps import KINDS, register_kind

    register_kind("reads", "tests.fakes:ReadsStep")
    yield
    KINDS.pop("reads", None)


@pytest.fixture(autouse=True)
def _offline_pdf(monkeypatch):
    """The spec flow's `pdf` step never installs Node packages or starts a browser in a test: a stand-in writes the files."""
    from q3tui.flows.spec.lib import pdf

    def fake_render(docs, log=None, style="vendor"):
        for _, out in docs:
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(b"%PDF-1.4 test\n")
        return []

    monkeypatch.setattr(pdf, "render", fake_render)
    monkeypatch.setattr(pdf, "problem", lambda: None)
    from q3tui.steps.spec import diagrams

    monkeypatch.setattr(diagrams, "d2_text_pt", lambda source: None)  # (no D2 binary run: the size check is tested on its own)
    monkeypatch.setattr(diagrams, "wave_text_pt", lambda source: None)  # (nor the renderer: its own test)
    monkeypatch.setattr(diagrams, "mermaid_text_pt", lambda source: None)
    monkeypatch.setattr(diagrams, "blocks_text_pt", lambda source: None)


@pytest.fixture(autouse=True)
def _fresh_session_totals():
    """Session running totals (llm/runtime.py) are per process: never carried from one test into the next."""
    from q3tui.llm import runtime

    runtime._TOTALS.clear()
    yield
    runtime._TOTALS.clear()
