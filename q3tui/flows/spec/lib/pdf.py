"""The spec as PDF (step `pdf` of the spec flow): each Markdown document → a document tree + SVG diagrams (Node:
markdown-it; D2 for block diagrams, Mermaid in a headless Chromium for state machines and sequences, WaveDrom for
timing diagrams and bit fields) → Typst, which lays it out as a datasheet (cover page, contents with page numbers,
header / footer, a page per chapter). Code adds figures: a visual memory map, coloured pipeline grids and the register
appendix from spec/csr/<ip>.json.

Everything runs from `$Q3TUI_HOME/pdf/` (like the gateway's LiteLLM): `npm install` of the pinned packages (fonts
included: DejaVu, so the diagrams are measured with the font Typst prints), the pinned Typst and D2 binaries downloaded
from their GitHub releases, and a headless Chromium only when a document has a Mermaid diagram: `$Q3TUI_CHROME`, a
Chrome / Chromium on PATH, else the Chrome-for-Testing headless shell of puppeteer's version. `$Q3TUI_TYPST` and
`$Q3TUI_D2` point to binaries of yours instead. Every download is unpacked by this module (puppeteer's own download
does not unpack on some file systems)."""

from __future__ import annotations

import json
import os
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path

from q3tui.core import keys

PACKAGES = ("puppeteer-core@24.43.1", "mermaid@11.17.2", "wavedrom@3.11.1", "markdown-it@14.3.3", "json5@2.2.3", "onml@2.5.0",
            "dejavu-fonts-ttf@2.37.3", "elkjs@0.12.2")
TYPST_VERSION = "0.15.1"
D2_VERSION = "0.11.0"
_SCRIPTS = Path(__file__).parents[1] / "pdf" / "scripts"
SCRIPT = _SCRIPTS / "render.mjs"
TEMPLATE = _SCRIPTS / "spec.typ"
CFT = "https://storage.googleapis.com/chrome-for-testing-public/{v}/{p}/chrome-headless-shell-{p}.zip"
TYPST_URL = "https://github.com/typst/typst/releases/download/v{v}/typst-{t}.{ext}"
D2_URL = "https://github.com/terrastruct/d2/releases/download/v{v}/d2-v{v}-{t}.tar.gz"
RENDER_TIMEOUT_S = 600


class PdfError(RuntimeError):
    """The renderer cannot run: Node / npm missing, the install or a download failed, a render failed."""


def home() -> Path:
    return keys.home() / "pdf"


def installed() -> bool:
    marker = home() / ".q3tui-pdf"
    return marker.is_file() and marker.read_text().split() == list(PACKAGES)


def problem() -> str | None:
    """Why the renderer cannot be made here (None: it is installed, or it can be)."""
    if installed():
        return None if shutil.which("node") else "Node.js (node) is not on PATH"
    missing = [t for t in ("node", "npm") if not shutil.which(t)]
    return f"the PDF renderer needs Node.js: {' and '.join(missing)} not found on PATH" if missing else None


def _machine() -> tuple[str, str]:
    system, machine = platform.system(), platform.machine().lower()
    return system, "arm64" if machine in ("arm64", "aarch64") else "x64" if machine in ("x86_64", "amd64") else machine


def _platform() -> str:
    system, arch = _machine()
    if system == "Linux" and arch == "x64":
        return "linux64"
    if system == "Darwin":
        return "mac-arm64" if arch == "arm64" else "mac-x64"
    if system == "Windows":
        return "win64"
    raise PdfError(f"no headless Chromium download for {system}/{arch}: set Q3TUI_CHROME to a Chrome or Chromium")


def _typst_target() -> tuple[str, str]:
    system, arch = _machine()
    cpu = {"x64": "x86_64", "arm64": "aarch64"}.get(arch)
    target = {"Linux": f"{cpu}-unknown-linux-musl", "Darwin": f"{cpu}-apple-darwin", "Windows": f"{cpu}-pc-windows-msvc"}.get(system)
    if not cpu or not target:
        raise PdfError(f"no Typst download for {system}/{arch}: set Q3TUI_TYPST to a typst binary (≥ 0.14)")
    return target, "zip" if system == "Windows" else "tar.xz"


def _d2_target() -> str:
    system, arch = _machine()
    os_name = {"Linux": "linux", "Darwin": "macos", "Windows": "windows"}.get(system)
    if not os_name or arch not in ("x64", "arm64"):
        raise PdfError(f"no D2 download for {system}/{arch}: set Q3TUI_D2 to a d2 binary")
    return f"{os_name}-{'amd64' if arch == 'x64' else 'arm64'}"


def chrome_version() -> str:
    """The Chrome version the installed puppeteer-core is made for."""
    rev = home() / "node_modules" / "puppeteer-core" / "lib" / "cjs" / "puppeteer" / "revisions.js"
    m = re.search(r"'chrome-headless-shell':\s*'([\d.]+)'", rev.read_text()) if rev.is_file() else None
    if not m:
        raise PdfError(f"cannot read puppeteer's Chrome version from {rev}")
    return m.group(1)


def _shell(version: str) -> Path:
    p = _platform()
    exe = "chrome-headless-shell.exe" if p == "win64" else "chrome-headless-shell"
    return home() / "chrome" / version / f"chrome-headless-shell-{p}" / exe


def browser() -> Path | None:
    """The Chromium to draw Mermaid with: $Q3TUI_CHROME, a Chrome / Chromium on PATH, or the downloaded headless shell."""
    if env := os.environ.get("Q3TUI_CHROME"):
        return Path(env)
    for name in ("chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome"):
        if found := shutil.which(name):
            return Path(found)
    try:
        exe = _shell(chrome_version())
    except PdfError:
        return None
    return exe if exe.is_file() else None


def _typst_exe() -> Path:
    target, _ = _typst_target()
    return home() / "typst" / TYPST_VERSION / f"typst-{target}" / ("typst.exe" if target.endswith("msvc") else "typst")


def _d2_exe() -> Path:
    return home() / "d2" / D2_VERSION / f"d2-v{D2_VERSION}" / "bin" / ("d2.exe" if _d2_target().startswith("windows") else "d2")


def typst() -> Path:
    return Path(os.environ["Q3TUI_TYPST"]) if os.environ.get("Q3TUI_TYPST") else _typst_exe()


def d2() -> Path:
    return Path(os.environ["Q3TUI_D2"]) if os.environ.get("Q3TUI_D2") else _d2_exe()


def fonts() -> Path:
    return home() / "node_modules" / "dejavu-fonts-ttf" / "ttf"


def _unzip(archive: Path, dest: Path) -> None:
    """Unpack keeping the executable bits (zipfile drops them)."""
    with zipfile.ZipFile(archive) as z:
        for info in z.infolist():
            out = z.extract(info, dest)
            mode = info.external_attr >> 16
            if mode and not info.is_dir():
                os.chmod(out, mode & 0o777)


def _unpack(archive: Path, dest: Path) -> None:
    if archive.name.endswith(".zip"):
        _unzip(archive, dest)
    else:
        with tarfile.open(archive) as t:
            t.extractall(dest, filter="data")  # (keeps the owner's executable bit; no paths outside dest)


def _download(url: str, dest: Path, exe: Path, what: str, say, env: str) -> Path:
    if exe.is_file():
        return exe
    say(f"downloading {what} (once)")
    dest.mkdir(parents=True, exist_ok=True)
    archive = dest / url.rsplit("/", 1)[1]
    try:
        with urllib.request.urlopen(url, timeout=120) as r, open(archive, "wb") as f:
            shutil.copyfileobj(r, f)
        _unpack(archive, dest)
    except (OSError, zipfile.BadZipFile, tarfile.TarError) as exc:
        raise PdfError(f"downloading {what} failed ({url}): {exc}; or set {env}") from exc
    finally:
        archive.unlink(missing_ok=True)
    if not exe.is_file():
        raise PdfError(f"the {what} download has no {exe.name}")
    return exe


def _download_chrome(say) -> Path:
    version = chrome_version()
    url = CFT.format(v=version, p=_platform())
    return _download(url, home() / "chrome" / version, _shell(version), f"the headless Chromium {version} (~120 MB)", say, "Q3TUI_CHROME")


def install(log=None, chrome: bool = False) -> dict[str, Path | None]:
    """Make the renderer's Node folder (once: a minute or two), find or download Typst and D2, and a Chromium when
    `chrome` (Mermaid diagrams). Returns {typst, d2, chrome}."""
    say = log or (lambda line: None)
    if (p := problem()) is not None:
        raise PdfError(p)
    home().mkdir(parents=True, exist_ok=True)
    import fcntl

    with open(home() / ".install.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not installed():
            say(f"installing the PDF renderer into {home()} (once): {', '.join(PACKAGES)}")
            (home() / "package.json").write_text('{"name": "q3tui-pdf", "private": true, "type": "module"}\n')
            cmd = ["npm", "install", "--no-audit", "--no-fund", "--loglevel=error", "--prefix", str(home()), *PACKAGES]
            done = subprocess.run(cmd, capture_output=True, text=True, stdin=subprocess.DEVNULL, cwd=home(),
                                  env={**os.environ, "PUPPETEER_SKIP_DOWNLOAD": "1"})
            if done.returncode:
                raise PdfError(f"npm install failed: {(done.stderr or done.stdout).strip()[-600:]}")
            (home() / ".q3tui-pdf").write_text(" ".join(PACKAGES) + "\n")
        tools: dict[str, Path | None] = {"typst": typst(), "d2": d2(), "chrome": None}
        if not os.environ.get("Q3TUI_TYPST"):
            target, ext = _typst_target()
            tools["typst"] = _download(TYPST_URL.format(v=TYPST_VERSION, t=target, ext=ext), home() / "typst" / TYPST_VERSION,
                                       _typst_exe(), f"Typst {TYPST_VERSION}", say, "Q3TUI_TYPST")
        if not os.environ.get("Q3TUI_D2"):
            tools["d2"] = _download(D2_URL.format(v=D2_VERSION, t=_d2_target()), home() / "d2" / D2_VERSION, _d2_exe(),
                                    f"D2 {D2_VERSION}", say, "Q3TUI_D2")
        if chrome:
            tools["chrome"] = browser() or _download_chrome(say)
        return tools


def csr_files(md: Path) -> list[Path]:
    """The register maps a document's PDF prints in its appendix: spec/csr/<ip>.json for spec/hdd_<ip>.md, every map
    for spec/has.md."""
    folder = md.parent / "csr"
    if md.name == "has.md":
        return sorted(folder.glob("*.json"))
    if md.stem.startswith("hdd_"):
        f = folder / f"{md.stem[4:]}.json"
        return [f] if f.is_file() else []
    return []


def job(docs: list[tuple[Path, Path]], tools: dict, work: Path, style: str = "vendor") -> dict:
    """What render.mjs is given: each Markdown file, its PDF and register maps, the binaries, the fonts."""
    nm = home() / "node_modules"
    return {"style": style, "typst": str(tools["typst"]), "d2": str(tools["d2"]), "chrome": str(tools["chrome"]) if tools.get("chrome") else None,
            "fonts": str(fonts()), "work": str(work), "assets": {"mermaid": str(nm / "mermaid" / "dist" / "mermaid.min.js")},
            "docs": [{"md": str(md), "pdf": str(pdf), "csr": [str(f) for f in csr_files(md)],
                      "kind": "has" if md.name == "has.md" else "hdd" if md.stem.startswith("hdd_") else "doc"} for md, pdf in docs]}


def _sync(src: Path, dest: Path) -> None:
    if not dest.is_file() or dest.read_text() != src.read_text():
        dest.write_text(src.read_text())


def render(docs: list[tuple[Path, Path]], log=None, style: str = "vendor") -> list[str]:
    """Write each (Markdown, PDF) pair. Returns the problems found on the way (diagrams that do not draw: printed as
    their source with the error; diagrams whose text would be under 7.5 pt)."""
    mermaid = any("```mermaid" in md.read_text(errors="replace") for md, _ in docs)
    tools = install(log, chrome=mermaid)
    script = home() / "render.mjs"  # (next to its node_modules: Node resolves the imports from the script's folder)
    _sync(SCRIPT, script)
    (home() / "work").mkdir(exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="render-", dir=home() / "work"))
    try:
        _sync(TEMPLATE, work / "spec.typ")
        spec = work / "job.json"
        spec.write_text(json.dumps(job(docs, tools, work, style)))
        for _, pdf in docs:
            pdf.parent.mkdir(parents=True, exist_ok=True)
        try:
            done = subprocess.run(["node", str(script), str(spec)], capture_output=True, text=True, cwd=home(),
                                  stdin=subprocess.DEVNULL, timeout=RENDER_TIMEOUT_S)
        except subprocess.TimeoutExpired as exc:
            raise PdfError(f"the PDF renderer did not finish in {RENDER_TIMEOUT_S} s") from exc
        if done.returncode:
            raise PdfError(f"the PDF renderer failed: {(done.stderr or done.stdout).strip()[-1200:]}")
        try:
            out = json.loads(done.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError) as exc:
            raise PdfError(f"the PDF renderer's reply is not readable: {done.stdout.strip()[-300:]}") from exc
    finally:
        if not os.environ.get("Q3TUI_PDF_KEEP"):  # (set it to look at the document trees and figures of a render)
            shutil.rmtree(work, ignore_errors=True)
    return [f"{Path(p['doc']).name}: {p['problem']}" for p in out.get("problems", [])]


def tree(md: Path) -> dict:
    """The document tree render.mjs makes of one Markdown file (diagrams not drawn; for tests and debugging)."""
    script = home() / "render.mjs"
    _sync(SCRIPT, script)
    done = subprocess.run(["node", str(script), "--ast", str(md), *map(str, csr_files(md))], capture_output=True, text=True,
                          cwd=home(), stdin=subprocess.DEVNULL, timeout=60)
    if done.returncode:
        raise PdfError(f"render.mjs --ast failed: {(done.stderr or done.stdout).strip()[-600:]}")
    return json.loads(done.stdout)
