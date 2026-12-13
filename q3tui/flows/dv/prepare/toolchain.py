"""The tools of the dv flow's `prepare` step. Generic part (what prepare uses): `locate` finds a program by name — the tools an IP's build needs
are listed by the prepare LLM, which wrote the Makefile (`ToolNeed`), never by this module —; `resolve` / `set_role` turn your answer to a tool
question into a role of config/tools.json. RISC-V helper (only `q3tui act riscv_tools_setup`, and the old `{riscv_prefix}` / `{spike}` placeholders of a
`sw_build` command): `find` looks for a RISC-V GCC, Spike and dtc (`$RISCV/bin`, PATH, `~/.q3tui/tools`); `setup` writes them into config/tools.json;
`install` puts what is missing into `~/.q3tui/tools` (the xPack GCC download, Spike and dtc built from source, riscv-tests cloned). During a run, a
tool not found is installed into the project's tools/<name>/ from the LLM's recipe (`run_recipe`: code runs it, refuses root / a package manager,
finds the program)."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

GCC_NAMES = ("riscv64-unknown-elf-gcc", "riscv32-unknown-elf-gcc", "riscv-none-elf-gcc")
GCC_URL = ("https://github.com/xpack-dev-tools/riscv-none-elf-gcc-xpack/releases/download/v14.2.0-3/"
           "xpack-riscv-none-elf-gcc-14.2.0-3-linux-x64.tar.gz")
SPIKE_REPO = "https://github.com/riscv-software-src/riscv-isa-sim"
DTC_REPO = "https://git.kernel.org/pub/scm/utils/dtc/dtc.git"
TESTS_REPO = "https://github.com/riscv-software-src/riscv-tests"
SW_BUILD = {"cmd": "make -C {src} -j8 PROG_DIR={out} {tool_vars}", "parse": "generic", "timeout_s": 3600,
            "description": "build the test programs of src/sw (the Makefile the prepare step writes) into PROG_DIR; {tool_vars}: VAR=<path> of each "
                           "tool the build needs that has a Makefile variable"}


def home_tools() -> Path:
    return Path(os.environ.get("Q3TUI_HOME") or "~/.q3tui").expanduser() / "tools"


@dataclass
class Toolchain:
    gcc: str | None = None  # the gcc driver; the prefix of the other binutils is its name without "gcc"
    spike: str | None = None
    dtc: str | None = None  # Spike runs dtc to make the device tree of the simulated machine
    make: str | None = None
    tests: Path | None = None  # a riscv-tests checkout (a reference the LLM may read)
    problems: list[str] = field(default_factory=list)

    @property
    def prefix(self) -> str:
        return self.gcc[: -len("gcc")] if self.gcc and self.gcc.endswith("gcc") else ""

    @property
    def path_dirs(self) -> list[str]:
        """The folders to put in front of PATH for a build (Spike finds dtc on PATH)."""
        return list(dict.fromkeys(str(Path(b).parent) for b in (self.gcc, self.spike, self.dtc) if b and "/" in b))

    @property
    def ready(self) -> bool:
        return bool(self.gcc and self.spike and self.dtc and self.make)


def _search_dirs() -> list[Path]:
    home = home_tools()
    dirs = [Path(os.environ["RISCV"]) / "bin"] if os.environ.get("RISCV") else []
    dirs += [Path(d) for d in os.environ.get("PATH", "").split(os.pathsep) if d]
    dirs += [home / "riscv-gcc" / "bin", home / "spike" / "bin", home / "dtc" / "bin"]
    return list(dict.fromkeys(dirs))


def _which(names, dirs) -> str | None:
    for d in dirs:
        for n in names:
            p = d / n
            if p.is_file() and os.access(p, os.X_OK):
                return str(p)
    return None


def _role_binary(tools, name: str) -> tuple[str | None, str | None]:
    """(binary, problem) of a configured role; (None, None) when it is not configured."""
    from q3tui.eda.tools import available, binary_of

    role = tools.roles.get(name) if tools is not None else None
    if role is None:
        return None, None
    b = binary_of(role)
    if not available(tools, name):
        return None, f"the tool '{b}' (role '{name}') was not found (check config/tools.json)"
    return shutil.which(b) or b, None


def _generic_dirs() -> list[Path]:
    """Where a tool the build needs is looked for when no role names it: PATH, then every `bin/` under ~/.q3tui/tools."""
    dirs = [Path(d) for d in os.environ.get("PATH", "").split(os.pathsep) if d]
    home = home_tools()
    dirs += sorted(home.glob("*/bin")) if home.is_dir() else []
    return list(dict.fromkeys(dirs))


# where tools are usually installed by hand on a machine without them on PATH (a site's /tools/<vendor>/<tool>/bin, /opt/<tool>/bin); depth-limited
HOST_GLOBS = ("/opt/*/bin", "/opt/*/*/bin", "/usr/local/*/bin", "/tools/*/bin", "/tools/*/*/bin", "/tools/*/*/*/bin", "~/.local/bin", "~/opt/*/bin",
              "~/tools/*/bin")
_HOST: list[Path] | None = None


def host_dirs() -> list[Path]:
    """The bin/ folders of the usual install places and of every environment variable naming a folder with a bin/ ($RISCV, $XYZ_HOME), once per
    process (rv32iv: the RISC-V GCC was in /tools/OSS/riscv/bin, not on PATH — a 690 MB download was started for it)."""
    global _HOST
    if _HOST is None:
        import glob

        dirs = [Path(v) / "bin" for v in os.environ.values() if v.startswith("/") and os.pathsep not in v and len(v) < 300
                and (Path(v) / "bin").is_dir()]
        for g in HOST_GLOBS:
            dirs += [Path(d) for d in sorted(glob.glob(os.path.expanduser(g))) if Path(d).is_dir()]
        _HOST = list(dict.fromkeys(dirs))
    return _HOST


def role_of(tools, name: str) -> str | None:
    """The role of config/tools.json that names the program `name`: the role called so, or one whose command runs it."""
    from q3tui.eda.tools import binary_of

    roles = tools.roles if tools is not None else {}
    if name in roles:
        return name
    return next((n for n, r in roles.items() if Path(binary_of(r) or "").name == name), None)


def locate(tools, name: str, near: list[str] = ()) -> tuple[str | None, str]:
    """(the path of the program `name`, or None; where it was looked for). Its role in config/tools.json first; without one PATH, ~/.q3tui/tools and
    the folders of the tools already found (`near`: a compiler's objcopy sits next to it). Nothing here knows which tools an IP needs: the
    prepare step's LLM lists them (`ToolNeed`)."""
    from q3tui.eda.tools import available, binary_of

    rname = role_of(tools, name)
    if rname is not None:
        b = binary_of(tools.roles[rname])
        if available(tools, rname):
            return (b if "/" in b else shutil.which(b) or b), ""
        p = _which([Path(b).name], [*_generic_dirs(), *(Path(d) for d in near), *host_dirs()])  # (the role's program, installed somewhere else)
        return p, ("" if p else f"role '{rname}' of config/tools.json runs '{b}', which was not found (nor on PATH, in ~/.q3tui/tools, /opt, /tools)")
    p = _which([name], [*_generic_dirs(), *(Path(d) for d in near), *host_dirs()])
    return p, ("" if p else "no role in config/tools.json, not on PATH nor in ~/.q3tui/tools, /opt, /tools")


_PATHLIKE = re.compile(r"(~?/[^\s'\"`,;]+)")


def resolve(answer: str, name: str) -> str | None:
    """The program `name` an answer points at: a path to it (any executable), or to the folder holding it (or that folder's bin/). None: no path."""
    for m in _PATHLIKE.finditer(answer or ""):
        p = Path(m.group(1).rstrip(".)")).expanduser()
        if p.is_file() and os.access(p, os.X_OK):
            return str(p)
        for d in (p, p / "bin"):
            if d.is_dir() and (b := _which([name], [d])):
                return b
    return None


def set_role(tools_json: Path, role: str, binary: str, description: str = "") -> None:
    """Write the program you gave into config/tools.json (your answer: it replaces the binary of that role). `sw_build`: the binary of its command."""
    data = json.loads(tools_json.read_text()) if tools_json.is_file() else {"roles": {}}
    roles = data.setdefault("roles", {})
    old = dict(roles.get(role) or (SW_BUILD if role == "sw_build" else {}))
    if role == "sw_build":
        roles[role] = {**old, "cmd": " ".join([binary, *str(old.get("cmd") or SW_BUILD["cmd"]).split(None, 1)[1:]])}
    else:
        roles[role] = {**old, "cmd": f"{binary} {{args}}", "parse": old.get("parse", "generic"), "description": old.get("description") or description or role}
    tools_json.parent.mkdir(parents=True, exist_ok=True)
    tools_json.write_text(json.dumps(data, indent=2) + "\n")


def find(tools=None) -> Toolchain:
    """The toolchain: configured roles first, then a search (see the module doc)."""
    tc = Toolchain()
    dirs = _search_dirs()
    tc.gcc, p = _role_binary(tools, "riscv_gcc")
    tc.problems += [p] if p else []
    tc.gcc = tc.gcc or (None if p else _which(GCC_NAMES, dirs))
    tc.spike, p = _role_binary(tools, "iss")
    tc.problems += [p] if p else []
    tc.spike = tc.spike or (None if p else _which(["spike"], dirs))
    near = [Path(tc.spike).parent, Path(tc.spike).parent.parent.parent / "bin"] if tc.spike else []  # (a site build: <tools>/spike/bin/spike next to <tools>/bin/dtc)
    tc.dtc = _which(["dtc"], [*near, *dirs])
    tc.make = shutil.which("make")
    t = home_tools() / "riscv-tests"
    tc.tests = t if (t / "isa").is_dir() else None
    for what, have in (("a RISC-V GCC (riscv64-unknown-elf-gcc, riscv32-unknown-elf-gcc or riscv-none-elf-gcc)", tc.gcc), ("Spike (the reference ISA simulator)", tc.spike),
                       ("dtc (Spike needs it)", tc.dtc), ("make", tc.make)):
        if not have:
            tc.problems.append(f"{what} was not found")
    return tc


def roles_for(tc: Toolchain) -> dict:
    """The roles `setup` writes for a toolchain it found: the binaries by full path, PATH for Spike's dtc."""
    path = os.pathsep.join([*tc.path_dirs, "/usr/bin", "/bin"])
    return {"riscv_gcc": {"cmd": f"{tc.gcc} {{args}}", "parse": "generic", "description": "the RISC-V GCC the prepare step builds the test programs with"},
            "iss": {"cmd": f"{tc.spike} {{args}}", "parse": "generic", "env": {"PATH": path}, "description": "Spike, the reference ISA simulator (expected results)"},
            "sw_build": {**SW_BUILD, "env": {"PATH": path}}}


def write_roles(tools_json: Path, roles: dict) -> list[str]:
    """Add the roles to config/tools.json (one already there is kept: it is yours). Returns the names added."""
    data = json.loads(tools_json.read_text()) if tools_json.is_file() else {"roles": {}}
    have = data.setdefault("roles", {})
    added = [n for n in roles if n not in have]
    for n in added:
        have[n] = roles[n]
    if added:
        tools_json.parent.mkdir(parents=True, exist_ok=True)
        tools_json.write_text(json.dumps(data, indent=2) + "\n")
    return added


def install_steps(tc: Toolchain, dest: Path) -> list[tuple[str, list[str], Path | None]]:
    """(what, argv, cwd) of every command `install` runs for what is missing (shell-free; `sh -c` only where a build needs `cd` + several commands)."""
    steps: list[tuple[str, list[str], Path | None]] = []
    if not tc.gcc:
        tar = dest / "riscv-gcc.tar.gz"
        steps += [("GCC: download", ["curl", "-fL", "-o", str(tar), GCC_URL], None),
                  ("GCC: unpack", ["sh", "-c", f'mkdir -p "{dest}/riscv-gcc" && tar -xzf "{tar}" -C "{dest}/riscv-gcc" --strip-components=1 && rm -f "{tar}"'], None)]
    if not tc.dtc:
        steps += [("dtc: clone", ["git", "clone", "--depth", "1", DTC_REPO, str(dest / "src" / "dtc")], None),
                  ("dtc: build", ["make", "-j8", "NO_PYTHON=1", "NO_YAML=1", f"PREFIX={dest / 'dtc'}", "install-bin"], dest / "src" / "dtc")]
    if not tc.spike:
        src = dest / "src" / "riscv-isa-sim"
        steps += [("Spike: clone", ["git", "clone", "--depth", "1", SPIKE_REPO, str(src)], None),
                  ("Spike: build", ["sh", "-c", f'mkdir -p build && cd build && ../configure --prefix="{dest / "spike"}" && make -j8 && make install'], src)]
    if not tc.tests:
        steps.append(("riscv-tests: clone", ["git", "clone", "--depth", "1", "--recurse-submodules", "--shallow-submodules", TESTS_REPO, str(dest / "riscv-tests")], None))
    return steps


def install(tc: Toolchain, dest: Path | None = None, log=None) -> list[str]:
    """Install what `tc` lacks into `dest` (default ~/.q3tui/tools). Returns what was done; raises RuntimeError with the output's end on a failed command."""
    dest = dest or home_tools()
    dest.mkdir(parents=True, exist_ok=True)
    done = []
    for what, argv, cwd in install_steps(tc, dest):
        if log:
            log(f"{what} …")
        env = {**os.environ, "PATH": os.pathsep.join([str(dest / "dtc" / "bin"), os.environ.get("PATH", "")])}  # (Spike's configure looks for dtc)
        res = subprocess.run(argv, cwd=cwd, capture_output=True, text=True, timeout=3600, env=env)
        if res.returncode:
            raise RuntimeError(f"{what} failed: " + (res.stderr or res.stdout).strip()[-600:])
        done.append(what)
    return done


# -- installing a missing tool into the project (generic: the LLM's recipe, code runs it) ------------------------------------------------------------

# never in a recipe: root, a system package manager, a path at the file system's root (the recipe runs as you, with your network)
_FORBIDDEN = re.compile(r"(^|[\s;&|(`])(sudo|su|doas|apt|apt-get|aptitude|yum|dnf|zypper|pacman|brew|snap|port)(\s|$)|\brm\s+-[rRf]+\s+(/|~)(\s|$)")
HOST_UTILS = ("curl", "wget", "git", "tar", "xz", "unzip", "make", "cmake", "ninja", "gcc", "g++", "cc", "autoconf", "python3", "bison", "flex")


def tool_prefix(tools_dir: Path, name: str) -> Path:
    """The folder a tool is installed into: `<project>/tools/<name>/`."""
    return tools_dir / (re.sub(r"[^\w.+-]", "_", name).strip("._") or "tool")


def host_info() -> str:
    """The platform and the generic utilities a recipe may use (what is there to download and build with)."""
    import platform

    distro = ""
    try:
        rel = Path("/etc/os-release").read_text()
        distro = (re.search(r'^PRETTY_NAME="?([^"\n]*)', rel, re.M) or [None, ""])[1]
    except OSError:
        pass
    have = [u for u in HOST_UTILS if shutil.which(u)]
    return (f"{platform.system()} {platform.machine()}{f' ({distro})' if distro else ''}, glibc {platform.libc_ver()[1] or '?'}; "
            f"available: {', '.join(have) or 'none'}; missing: {', '.join(u for u in HOST_UTILS if u not in have) or 'none'}")


def recipe_problems(cmds: list[str]) -> list[str]:
    return [f"`{c[:120]}`: no root, system package manager or path at / in a recipe — install into $PREFIX only" for c in cmds if _FORBIDDEN.search(c)]


def run_recipe(name: str, steps: list[dict], binary: str, prefix: Path, path_dirs: list[str], timeout_s: int, log=None) -> tuple[str | None, str]:
    """Run an install recipe in `prefix` (bash, `$PREFIX`, `$JOBS`; the tools installed before it first on PATH): (the program's path, or None;
    what happened — the failing step and the end of its output). Its output goes to `<prefix>/install.log`."""
    prefix.mkdir(parents=True, exist_ok=True)
    env = {**os.environ, "PREFIX": str(prefix), "JOBS": str(max(1, (os.cpu_count() or 2) - 1)),
           "PATH": os.pathsep.join([str(prefix / "bin"), *path_dirs, os.environ.get("PATH", "")])}
    bad = recipe_problems([s.get("cmd", "") for s in steps])
    if bad:
        return None, "; ".join(bad)
    with open(prefix / "install.log", "a") as fh:
        for st in steps:
            what, cmd = st.get("what") or "step", st.get("cmd") or ""
            if log:
                log(f"{name}: {what} …")
            fh.write(f"\n$ {cmd}\n")
            fh.flush()
            try:
                res = subprocess.run(["bash", "-c", cmd], cwd=prefix, env=env, capture_output=True, text=True, timeout=timeout_s)
            except subprocess.TimeoutExpired:
                return None, f"`{what}` ran past {timeout_s} s: `{cmd}`"
            fh.write(res.stdout + res.stderr)
            if res.returncode:
                tail = "\n".join((res.stdout + res.stderr).strip().splitlines()[-30:])
                return None, f"`{what}` failed (rc={res.returncode}): `{cmd}`\n{tail}"
    return find_installed(prefix, name, binary), f"installed into {prefix}"


def find_installed(prefix: Path, name: str, binary: str = "") -> str | None:
    """The program after a recipe: where the recipe said, else an executable of that name anywhere under `prefix` (a bin/ first)."""
    if binary:
        p = (prefix / binary).resolve()
        if p.is_file() and os.access(p, os.X_OK) and p.is_relative_to(prefix.resolve()):
            return str(p)
    hits = [p for p in prefix.rglob(Path(binary).name if binary else name) if p.is_file() and os.access(p, os.X_OK)] if prefix.is_dir() else []
    hits += [p for p in prefix.rglob(name) if p.is_file() and os.access(p, os.X_OK) and p not in hits] if binary and Path(binary).name != name else []
    hits.sort(key=lambda p: (p.parent.name != "bin", len(p.parts)))
    return str(hits[0]) if hits else None


def installed_dirs(tools_dir: Path) -> list[str]:
    """The bin/ folders of the tools installed into the project (a later build finds an earlier one: Spike's configure looks for dtc)."""
    return [str(d) for d in sorted(tools_dir.glob("*/bin")) if d.is_dir()] if tools_dir.is_dir() else []
