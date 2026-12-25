"""dv step `prepare`: the programs and data the plain testbench's tests load (docs/spec/dv-flow.md "Test programs").

The LLM (one stage, `prepare`) reads the testbench, the test plan, the spec and the requirements (never the RTL: deny_dirs), finds for every test that loads files
where it reads them and in which format, and writes `src/sw/` (sources, scripts, a Makefile). It builds with the in-process tool `build`: code runs the tool
role `sw_build` (`make -C src/sw PROG_DIR=… {tool_vars}`) and answers with the errors and the files still missing. Its answer (`models.PrepareResult`) says
the folder, per test the files it reads, and the programs its Makefile and scripts run (`tools`: what an IP needs is the LLM's to say — a cross compiler, a
reference simulator, a model interpreter —, never this module's); code builds once more, checks every file exists (a missing one: a small fix session
with the build log, up to `rtl.max_fix_attempts` rounds) and writes `schemas/sw_manifest.json` (per test: ready / missing / external / not built). A file
only you can provide is `external`: a question, never a fix round.

Tools: code looks for every program the answer lists (`toolchain.locate`: its role in config/tools.json, else PATH, ~/.q3tui/tools, the folders of
the ones found, the project's tools/*/bin) and builds when all are there, with their folders first on PATH and `VAR=<path>` for those with a Makefile
variable. One not found is installed into tools/<name>/ (`tb.auto_install`: the stage `prepare_install` writes the recipe as data, code runs it and records
the program as its role); what could not be installed, and a missing build command, is a question for you (the Questions tab): where it is — a path
becomes its role in config/tools.json —, install it again, or leave the tests that need it blocked; the sources are written meanwhile. The UVM testbench kind has nothing to prepare. Update, not re-run: the step records
the hashes of its inputs; a run with sources already there lists what changed and asks for only that; change requests scoped to a test
(`[prepare:TC-004] …`, from `simulate` when a test is blocked) name what to make."""

from __future__ import annotations

import os
import shlex
from pathlib import Path

from q3tui.core.project import read_json, sha256_file, write_json
from q3tui.flows import skill_sections
from q3tui.flows.dv.prepare import toolchain
from q3tui.flows.spec.lib import artifacts
from q3tui.flows.spec.lib.base import VlsitStep
from q3tui.llm.runtime import Stage
from q3tui.pipeline.base import StepContext, StepFailed
from q3tui.steps.common import Question, QuestionOption, assign_question_ids, load_answers, split_feedback

SYSTEM = skill_sections(Path(__file__).parent / "md" / "skill.md")["SYSTEM"]
MANIFEST = "sw_manifest.json"
LEAVE = "Leave the tests that need it blocked"
ADD_BUILD = "Add the default build command (tool role `sw_build`: make)"
BUILD = "sw_build"  # (the build command's role: asked about as a tool too, when it or its program is missing)
INSTALL = "Install it into the project (tools/)"
INSTALL_TRIES = 2  # a recipe and one fix with its error, then the question

INSTALL_TASK = """# Task: install the programs the test programs' build needs, which are not on this machine

For each tool below, the bash commands that put it into its own folder `$PREFIX` (code runs them there, one by one, as the user — with the
network —, then checks the program is where you say). Prefer an official prebuilt release for this platform (download it, unpack it into
$PREFIX); else clone / download the source and build it with --prefix="$PREFIX" (make -j"$JOBS"). A tool that needs another one of this list
to build names it in `after` (its bin/ folder is on PATH then). Never root (sudo), a system package manager, or a path outside $PREFIX. Pin a
released version; a download you are not sure of: check its page first (WebFetch) when you can. Downloads resumable (`curl -fL -C - -o <file>`:
a step stopped at its time limit goes on from there next time), the smallest package that has the program (not a whole SDK when a toolchain-only
archive exists). `binary`: the program's path under $PREFIX.
A program that cannot be installed this way: no steps, the reason in `note`."""


def _sw_files(d: Path) -> list[Path]:
    return sorted(p for p in d.rglob("*") if p.is_file() and "__pycache__" not in p.parts) if d.is_dir() else []


def _with_kept(engine, old: dict, tests: list[dict], update: bool) -> list[dict]:
    """The tests of an answer plus, on an update, the earlier manifest's entries for the tests it does not list that are still in the plan: an update
    answer names the tests it touched (rv32iv: an update for 7 changed tests that load no files wrote a manifest without the 10 MNIST tests, which then
    failed on their missing plusargs instead of waiting for the toolchain as blocked)."""
    if not update:
        return tests
    planned = {c.get("tc_id") for c in (artifacts.read(engine.project, "selected_testplan.json") or {}).get("test_cases") or []}
    given = {t.get("tc_id") for t in tests}
    kept = [{k: v for k, v in t.items() if k not in ("status", "missing")} for t in old.get("tests") or []
            if isinstance(t, dict) and t.get("tc_id") not in given and (not planned or t.get("tc_id") in planned)]
    return [*tests, *kept]


class PrepareStep(VlsitStep):
    name = "prepare"
    title = "Test programs"
    deps = ("tb",)
    artifact = MANIFEST
    tool_roles = ("sw_build",)  # riscv_gcc / iss are optional roles: found by a search when absent (toolchain.find)

    def _plain(self, engine) -> bool:
        from q3tui.flows.dv import uvm

        return uvm.testbench_kind(uvm.tb_options(engine)) == "plain"

    def sw_dir(self, engine) -> Path:
        return engine.project.src_dir / "sw"

    # -- files -------------------------------------------------------------------------------------

    def inputs(self, engine) -> list[Path]:
        p = engine.project
        tb = engine.by_name.get("tb")
        tb_files = [f for f in tb.outputs(engine) if f.suffix in (".sv", ".svh")] if tb is not None else []
        return [*p.spec_documents(), artifacts.path(p, "structured_spec.json"), artifacts.path(p, "test_plan.json"), *tb_files, self._q_paths(engine)[1]]

    def outputs(self, engine) -> list[Path]:
        return [*_sw_files(self.sw_dir(engine)), *(f for f in (artifacts.path(engine.project, MANIFEST), self._q_paths(engine)[2]) if f.is_file())]

    def reset_files(self, engine) -> list[Path]:
        return [*self.outputs(engine), *super().reset_files(engine)]


    def more_to_do(self, engine) -> str | None:
        if self._plain(engine) and _no_plusargs(read_json(artifacts.path(engine.project, MANIFEST), None) or {}):
            return "the test programs' manifest does not say which plusargs each test's run gets"
        return self._tools_to_install(engine)

    def _tools_to_install(self, engine) -> str | None:
        """Tools the build needs that are still missing and not yet tried (`tb.auto_install`; one you said to leave is not): the next run installs
        them — also in a project prepared before installing existed."""
        if not (self._plain(engine) and engine.project.cfg.tb.auto_install):
            return None
        man = read_json(artifacts.path(engine.project, MANIFEST), None) or {}
        if man.get("built", True):
            return None
        meta = engine.state.step_meta.get(self.name) or {}
        answers = load_answers(self._q_paths(engine)[1])
        left = {n for q, n in (meta.get("tool_questions") or {}).items() if (answers.get(q) or "").strip().startswith(LEAVE)}
        tried = meta.get("install") or {}
        todo = [n for n, p in (man.get("toolchain") or {}).items()
                if not p and n != BUILD and n not in left and int((tried.get(n) or {}).get("tries", 0)) < INSTALL_TRIES]
        return f"tools to install into {engine.project.rel(engine.project.tools_dir)}/: {', '.join(todo)}" if todo else None

    def partial(self, engine) -> str | None:
        """A streamed plan built only in part: how much of it this step's result covers."""
        if not self._plain(engine):
            return None
        from q3tui.flows.dv.plain import review

        part = review.built_part(engine.project)
        return f"{part[0]}/{part[1]} tests prepared" if part else None

    def missing_input(self, engine) -> str | None:
        if not self._plain(engine):
            return None
        if not artifacts.path(engine.project, "selected_testplan.json").is_file():
            return "the testbench is not built yet (step tb: schemas/selected_testplan.json)"
        return None

    # -- the toolchain and the build ----------------------------------------------------------------

    def _tools(self, project):
        from q3tui.eda.base import ToolUnavailable
        from q3tui.eda.tools import load_tools

        try:
            return load_tools(project.cfg, project.root)
        except ToolUnavailable:
            return None

    @staticmethod
    def _locate_all(tools, needs: list[dict], installed: list[str] = ()) -> dict[str, tuple[str | None, str]]:
        """name → (path or None, where it was looked for), for the build command and every tool the build needs; a second pass looks next to the
        ones found (a compiler's objcopy, a simulator's helper). `installed`: the bin/ folders of the tools installed into the project."""
        found: dict[str, tuple[str | None, str]] = {}
        names = [BUILD, *dict.fromkeys(t["name"] for t in needs if t.get("name"))]
        for _ in range(2):
            near = list(dict.fromkeys([*installed, *(str(Path(p).parent) for p, _ in found.values() if p and "/" in p)]))
            for n in names:
                if not (found.get(n) or (None,))[0]:
                    found[n] = toolchain.locate(tools, n, near) if (n != BUILD or (tools is not None and BUILD in tools.roles)) \
                        else (None, "no tool role 'sw_build' in config/tools.json")
        return found

    def build(self, ctx: StepContext, tools, needs: list[dict], found: dict, prog_dir: Path) -> tuple[bool, str]:
        """Run `sw_build` once: (ok, the log's end). The folders of the tools found go first on PATH; `{tool_vars}` is `VAR=<path>` of each tool that
        has a Makefile variable."""
        from dataclasses import replace

        from q3tui.eda.tools import run_role

        project = ctx.project
        role = tools.roles[BUILD]
        dirs = [str(Path(p).parent) for n, (p, _) in found.items() if p and "/" in p and n != BUILD]
        values = {"src": self.sw_dir(ctx.engine), "out": prog_dir, "project": project.root,
                  "tool_vars": " ".join(f"{t['var']}={shlex.quote(found[t['name']][0])}" for t in needs
                                        if t.get("var") and (found.get(t["name"]) or (None,))[0])}
        if "{riscv_prefix}" in role.cmd or "{spike}" in role.cmd:  # (a build command written before the LLM listed its tools: the RISC-V helper's names)
            tc = toolchain.find(tools)
            values |= {"riscv_prefix": tc.prefix, "spike": tc.spike or "spike"}
            dirs += tc.path_dirs
        env = {**role.env}
        env["PATH"] = os.pathsep.join([*dict.fromkeys(dirs), env.get("PATH") or os.environ.get("PATH", "")])
        tools = replace(tools, roles={**tools.roles, BUILD: role.model_copy(update={"env": env})})
        work = project.build_dir / "sw"
        work.mkdir(parents=True, exist_ok=True)
        prog_dir.mkdir(parents=True, exist_ok=True)
        res = run_role(tools, BUILD, work, {**values, "workdir": work}, log_name="sw_build.log")
        text = Path(res.log_path).read_text(errors="replace") if res.log_path and Path(res.log_path).is_file() else ""
        tail = "\n".join(text.splitlines()[-60:])
        ok = res.returncode in tools.roles[BUILD].ok_returncodes and not res.timed_out
        return ok, (f"rc={res.returncode}{' (timed out)' if res.timed_out else ''}\n" + tail)

    def _tools_json(self, project) -> Path:
        from q3tui.eda.tools import tools_file

        return tools_file(project.cfg, project.root) or project.config_dir / "tools.json"

    def _apply_tool_answers(self, ctx: StepContext, tools, meta: dict, answers: dict[str, str]) -> bool:
        """Your answers to the tool questions, each applied once: a path → the program of that tool's role in config/tools.json (the role that runs
        it, or a new one named after it); yes to the build command → the default `sw_build` role. True when config/tools.json changed."""
        project, changed = ctx.project, False
        done = meta.setdefault("tool_applied", [])
        needs = {t["name"]: t for t in meta.get("tools") or [] if t.get("name")}
        for qid, name in (meta.get("tool_questions") or {}).items():
            ans = (answers.get(qid) or "").strip()
            if not ans or qid in done or ans.startswith(LEAVE):
                continue
            done.append(qid)
            if ans.startswith(INSTALL):  # (try the install again: the next run asks for a recipe)
                (meta.get("install") or {}).pop(name, None)
                ctx.emit("log", message=f"prepare: {qid} — {name} is installed into {project.rel(project.tools_dir)}/ by this run")
                continue
            path = self._tools_json(project)
            if name == BUILD and (tools is None or BUILD not in tools.roles):
                if toolchain.write_roles(path, {BUILD: dict(toolchain.SW_BUILD)}):
                    changed = True
                    ctx.emit("log", message=f"prepare: {qid} — the default build command (role sw_build) is in {project.rel(path)}")
                continue
            from q3tui.eda.tools import binary_of

            prog = Path(binary_of(tools.roles[BUILD])).name if name == BUILD else name
            binary = toolchain.resolve(ans, prog)
            if binary:
                role = BUILD if name == BUILD else (toolchain.role_of(tools, name) or name)
                toolchain.set_role(path, role, binary, (needs.get(name) or {}).get("purpose", ""))
                changed = True
                ctx.emit("log", message=f"prepare: {qid} — {prog} is {binary}: written into {project.rel(path)} (role {role})")
        return changed

    def _tool_questions(self, project, meta: dict, answers: dict[str, str], lack: list[str], found: dict) -> list[tuple[str, Question]]:
        """One question per program the build needs and does not find (the build command's too): (name, question). Not again for one you said to
        leave blocked; again, saying so, after an answer that gave no path where it is."""
        prior: dict[str, list[tuple[str, str]]] = {}
        for qid, name in (meta.get("tool_questions") or {}).items():
            if answers.get(qid):
                prior.setdefault(name, []).append((qid, answers[qid].strip()))
        needs = {t["name"]: t for t in meta.get("tools") or [] if t.get("name")}
        tj = project.rel(self._tools_json(project))
        out: list[tuple[str, Question]] = []
        for name in lack:
            before = prior.get(name, [])
            if any(a.startswith(LEAVE) for _, a in before):
                continue
            note = "".join(f" (your answer {q}: \"{a[:80]}\" — it is still not found there)" for q, a in before[-1:] if not a.startswith(INSTALL))
            tried = (meta.get("install") or {}).get(name) or {}
            if tried.get("error"):
                note += f" Installing it into {project.rel(toolchain.tool_prefix(project.tools_dir, name))}/ failed: {tried['error'][:300]}"
            where = (found.get(name) or (None, ""))[1]
            if name == BUILD and "no tool role" in where:
                text = (f"{tj} has no build command for the test programs (tool role `sw_build`), so src/sw cannot be built and the tests that load "
                        f"its files stay BLOCKED. Add the default one (`{toolchain.SW_BUILD['cmd']}`)?{note}")
                opts = [QuestionOption(label=ADD_BUILD, description="the next run builds src/sw with make"),
                        QuestionOption(label=LEAVE, description="those tests are not run")]
            else:
                purpose = "it runs the Makefile of src/sw" if name == BUILD else (needs.get(name) or {}).get("purpose") or "the build of src/sw runs it"
                text = (f"The test programs need `{name}` ({purpose}) and it was not found ({where}). Where is it? Give the path of the program or of its "
                        f"folder: it goes into {tj} and the next run builds.{note}")
                opts = [QuestionOption(label=LEAVE, description="the tests that load these programs are not run (BLOCKED)"),
                        QuestionOption(label=INSTALL, description="the next run downloads or builds it into the project again")]
            out.append((name, Question(id="", question=text, blocking=True, kind="design_choice", options=opts,
                                       default_assumption="the tests that load these programs stay BLOCKED until it is found")))
        return out

    async def _install(self, ctx: StepContext, meta: dict, answers: dict[str, str], lack: list[str], needs: list[dict]) -> bool:
        """The tools not found go into the project's tools/<name>/: an LLM stage writes the recipe (data: bash steps, the program's path), code runs
        it (`toolchain.run_recipe`) and records the program as its role in config/tools.json. A failed recipe gets one fix with its error; then
        (and for the build command, and for a tool you said to leave) the question. True when one was installed."""
        import anyio

        project = ctx.project
        tried = meta.setdefault("install", {})
        left = {n for qid, n in (meta.get("tool_questions") or {}).items() if (answers.get(qid) or "").strip().startswith(LEAVE)}
        todo = [n for n in lack if n != BUILD and n not in left and int((tried.get(n) or {}).get("tries", 0)) < INSTALL_TRIES]
        if not todo:
            return False
        by = {t["name"]: t for t in needs if t.get("name")}
        tdir = project.tools_dir
        ctx.emit("log", message=f"prepare: installing {', '.join(todo)} into {project.rel(tdir)}/ …")
        prompt = "\n".join([INSTALL_TASK, "", f"This machine: {toolchain.host_info()}", "", "## The tools", *(
            f"- `{n}` — {(by.get(n) or {}).get('purpose') or 'the build of the test programs runs it'}; $PREFIX = {toolchain.tool_prefix(tdir, n)}"
            for n in todo), "", "Return `tools` (one per tool above)."])
        from q3tui.flows.rtl.lib.models import InstallPlan

        session, plan, done_any = None, {}, False
        for attempt in range(INSTALL_TRIES):
            ask = [n for n in todo if n not in plan or plan[n].get("error")]
            if not ask:
                break
            if attempt:
                prompt = "\n".join(["# The recipes below failed: fix them (the error and the end of the output are code's)", *(
                    f"\n## `{n}`\n{plan[n]['error']}" for n in ask), "", "Return `tools` (the fixed ones, whole)."])
            res = await ctx.llm(Stage(name="prepare_install", system_prompt=SYSTEM, prompt=prompt, cwd=project.root, builtin_tools=["WebFetch"],
                                      output_model=InstallPlan, deny_dirs=[project.rtl_dir], max_turns=ctx.cfg.tb.max_turns, resume=session))
            session = res.session_id or session
            recipes = {t.name: t for t in (res.output.tools if res.output else []) if t.name in ask}
            order = self._install_order(recipes)
            for n in ask:
                tried.setdefault(n, {})["tries"] = int((tried.get(n) or {}).get("tries", 0)) + 1
            for n in order:
                r = recipes[n]
                if not r.steps:
                    plan[n] = {"error": f"no recipe: {r.note or 'the installer gave no steps'}"}
                    continue
                prefix = toolchain.tool_prefix(tdir, n)
                path, what = await anyio.to_thread.run_sync(lambda: toolchain.run_recipe(
                    n, [st.model_dump() for st in r.steps], r.binary, prefix, toolchain.installed_dirs(tdir), ctx.cfg.tb.install_timeout_s,
                    log=lambda m: ctx.emit("log", message=f"prepare: {m}")))
                if path:
                    plan[n] = {"path": path}
                    tried[n] = {"tries": tried[n]["tries"], "path": path}
                    role = toolchain.role_of(self._tools(project), n) or n
                    toolchain.set_role(self._tools_json(project), role, path, (by.get(n) or {}).get("purpose", ""))
                    ctx.emit("log", message=f"prepare: {n} installed — {project.rel(Path(path))} (role {role} in {project.rel(self._tools_json(project))})"
                                            + (f"; {r.note}" if r.note else ""))
                    done_any = True
                else:
                    plan[n] = {"error": what if not what.startswith("installed into") else f"the steps ran but `{r.binary or n}` is not under {prefix}"}
                    tried[n]["error"] = plan[n]["error"]
            for n in ask:
                if n not in recipes:
                    plan[n] = {"error": "the installer returned no recipe for it"}
                    tried[n]["error"] = plan[n]["error"]
        failed = [n for n in todo if (plan.get(n) or {}).get("error")]
        if failed:
            ctx.emit("warning", message="prepare: could not install " + "; ".join(f"{n} ({plan[n]['error'].splitlines()[0][:160]})" for n in failed)
                                        + " — asked you (Questions tab)")
        return done_any

    @staticmethod
    def _install_order(recipes: dict) -> list[str]:
        """The recipes, each after the ones it names in `after` (a cycle or an unknown name is ignored)."""
        out: list[str] = []

        def visit(n: str, path: tuple = ()) -> None:
            if n in out or n in path or n not in recipes:
                return
            for d in recipes[n].after:
                visit(d, (*path, n))
            out.append(n)

        for n in recipes:
            visit(n)
        return out

    @staticmethod
    def _missing(prog_dir: Path, tests: list[dict]) -> dict[str, list[str]]:
        return {t["tc_id"]: m for t in tests if (m := [f for f in [*(t.get("files") or []), *([t["plusargs_file"]] if t.get("plusargs_file") else [])]
                                                       if not (prog_dir / f).is_file()])}

    # -- run -------------------------------------------------------------------------------------------

    async def run(self, ctx: StepContext) -> None:
        import anyio

        engine, project = ctx.engine, ctx.project
        man_path = artifacts.path(project, MANIFEST)
        if not self._plain(engine):
            write_json(man_path, {"prog_dir": "", "tests": [], "note": "UVM testbench: nothing to prepare"})
            ctx.emit("log", message="prepare: the UVM testbench loads no programs")
            return
        meta = engine.state.step_meta.setdefault(self.name, {})
        answers = load_answers(self._q_paths(engine)[1])
        self._apply_tool_answers(ctx, self._tools(project), meta, answers)  # (before the search: a path you gave is a role now)
        tools = self._tools(project)
        needs: list[dict] = list(meta.get("tools") or [])  # (the programs the last answer listed: the LLM's to say, per IP)
        found = await anyio.to_thread.run_sync(lambda: self._locate_all(tools, needs, toolchain.installed_dirs(project.tools_dir)))
        can_call = bool(found[BUILD][0])
        old = read_json(man_path, None) or {}
        snap = {project.rel(f): sha256_file(f) for f in self.inputs(engine) if f.is_file()}
        changed = sorted(k for k in set(snap) | set(meta.get("inputs") or {}) if snap.get(k) != (meta.get("inputs") or {}).get(k))
        sw = self.sw_dir(engine)
        update = bool(_sw_files(sw)) and bool(old) and not ctx.regenerate
        by_unit, general = split_feedback(ctx.feedback, self.name)

        state = {"prog_dir": Path(old.get("prog_dir") or "build/tb/programs")}

        def tools_fn():
            from claude_agent_sdk import tool

            @tool("build", "Build src/sw with its Makefile into PROG_DIR (the build command, with the tools found) and list the errors and the files still missing. "
                           "Argument prog_dir: the folder the testbench reads, relative to the project.", {"prog_dir": str})
            async def build_tool(args: dict) -> dict:
                d = str(args.get("prog_dir") or state["prog_dir"])
                target = (project.root / d).resolve()
                if not target.is_relative_to(project.build_dir.resolve()):
                    return {"content": [{"type": "text", "text": f"prog_dir must be inside {project.rel(project.build_dir)}/ (got {d})"}]}
                state["prog_dir"] = Path(d)
                ok, log = await anyio.to_thread.run_sync(lambda: self.build(ctx, tools, needs, found, target))
                return {"content": [{"type": "text", "text": ("clean\n" if ok else "the build failed\n") + log}]}

            return [build_tool]

        tb_files = [project.rel(f) for f in self.inputs(engine) if f.suffix in (".sv", ".svh")]
        parts = ["# Task: " + ("update the test programs" if update else "prepare the test programs"), "",
                 f"Specification: {', '.join(project.rel(d) for d in project.spec_documents()) or 'spec/'} (read the parts you need: ISA, memory map, reset, halt)",
                 "Requirements: schemas/structured_spec.json. Test plan: schemas/test_plan.json.",
                 f"Testbench (read it: it says what each test loads, from where, in which format): {', '.join(tb_files)}",
                 f"Write in: {project.rel(sw)}/ (with a Makefile)."]
        refs = sorted(d for d in toolchain.home_tools().glob("*") if d.is_dir() and not (d / "bin").is_dir()) if toolchain.home_tools().is_dir() else []
        if refs:
            parts.append(f"Reference checkouts you may read and reuse: {', '.join(str(d) for d in refs)}")
        if needs:
            parts.append("The tools your last answer listed: " + "; ".join(
                f"{t['name']} " + (f"found ({found[t['name']][0]})" if found[t['name']][0] else "NOT FOUND") for t in needs if t.get("name") in found))
        if can_call:
            parts.append("Build with the `build` tool until it says clean.")
        else:
            parts.append(f"No `build` tool this time ({found[BUILD][1]}): write the sources and the Makefile.")
        # an interrupted run (no manifest yet) left files in src/sw: continue from them, never start over (rv32iv: a 9-minute run stopped for the
        # usage limit; the next one would have written the Makefile, the linker script and the generators again)
        partial = sorted(project.rel(f) for f in _sw_files(sw)) if (not old and not ctx.regenerate) else []
        if partial:
            parts += ["", f"An earlier run of this task was interrupted: `{project.rel(sw)}/` already has these files from it — read them and go on "
                          "from there (complete, fix, add what is missing); do not write them again from scratch:", *(f"- {f}" for f in partial[:60])]
        if update:
            parts += ["", f"`{project.rel(sw)}/` already has the programs of the last run (manifest: schemas/{MANIFEST}): change only what the changes below need."]
            if changed:
                parts += ["Inputs changed since:", *(f"- {c}" for c in changed[:40])]
            if _no_plusargs(old):
                parts += ["The manifest does not say yet which plusargs each test's run gets: return every test that reads files, each with its "
                          "`plusargs` (and `plusargs_file`) — what the testbench reads with $value$plusargs."]
        if general or by_unit:
            parts += ["", "## Change requests"] + [f"- {f}" for f in general] + [f"- {u}: {f}" for u, fs in by_unit.items() for f in fs]
        answers = load_answers(self._q_paths(engine)[1])
        if answers:
            parts += ["", "## Your answers"] + [f"- {k}: {v}" for k, v in answers.items()]
        sw.mkdir(parents=True, exist_ok=True)
        before = {project.rel(f): sha256_file(f) for f in _sw_files(sw)}
        deny = [project.rtl_dir, project.src_dir / "sva", project.model_dir, project.arch_dir, project.build_dir]  # never the RTL, nor old tool output
        add = refs
        stage = Stage(name="prepare", system_prompt=SYSTEM, prompt="\n".join(parts), cwd=project.root, builtin_tools=["Read", "Grep", "Glob", "Write", "Edit"],
                      sdk_tools=tools_fn() if can_call else [], output_model=_result_model(), add_dirs=add, deny_dirs=deny, write_dirs=[sw],
                      max_turns=ctx.cfg.tb.max_turns)
        out = (await ctx.llm(stage)).output
        prog_rel = Path(out.prog_dir or str(state["prog_dir"]))
        prog_dir = (project.root / prog_rel).resolve()
        if not prog_dir.is_relative_to(project.build_dir.resolve()):
            raise StepFailed(f"prepare: prog_dir {out.prog_dir} is outside {project.rel(project.build_dir)}/ (the testbench's default must be under build/)")
        tests = _with_kept(engine, old, [t.model_dump() for t in out.tests], update)
        if out.tools or not needs:  # (an answer without the list keeps the last one)
            needs = [t.model_dump() for t in out.tools]
        meta["tools"] = needs
        found = await anyio.to_thread.run_sync(lambda: self._locate_all(tools, needs, toolchain.installed_dirs(project.tools_dir)))
        lack = [n for n, (p, _) in found.items() if not p]  # (each one installed into the project, or a question for you)
        if lack and ctx.cfg.tb.auto_install and await self._install(ctx, meta, answers, lack, needs):
            tools = self._tools(project)  # (config/tools.json has their roles now)
            found = await anyio.to_thread.run_sync(lambda: self._locate_all(tools, needs, toolchain.installed_dirs(project.tools_dir)))
            lack = [n for n, (p, _) in found.items() if not p]
        can_build = not lack
        why_not = [f"{n}: {where}" for n, (_, where) in found.items() if n in lack]
        missing: dict[str, list[str]] = {}
        log = ""
        if can_build:
            ok, log = await anyio.to_thread.run_sync(lambda: self.build(ctx, tools, needs, found, prog_dir))
            missing = self._missing(prog_dir, tests)
            for i in range(int(ctx.cfg.rtl.max_fix_attempts)):
                if ok and not missing:
                    break
                fix = ["# Task: fix the build of the test programs", "", f"prog_dir: {project.rel(prog_dir)}",
                       "Build with the `build` tool until it says clean.", "",
                       "## The build" + (" failed" if not ok else ""), "```", log, "```"]
                if missing:
                    fix += ["", "## Files the tests read that the build did not make"] + [f"- {t}: {', '.join(m)}" for t, m in missing.items()]
                stage = Stage(name=f"prepare_fix{i + 1}", system_prompt=SYSTEM, prompt="\n".join(fix), cwd=project.root, builtin_tools=["Read", "Grep", "Glob", "Write", "Edit"],
                              sdk_tools=tools_fn(), output_model=_result_model(), add_dirs=add, deny_dirs=deny, write_dirs=[sw], max_turns=ctx.cfg.tb.max_turns)
                fixed = (await ctx.llm(stage)).output
                if fixed.tests:
                    tests = _with_kept(engine, {"tests": tests}, [t.model_dump() for t in fixed.tests], True)
                if fixed.tools:
                    needs = meta["tools"] = [t.model_dump() for t in fixed.tools]
                    found = await anyio.to_thread.run_sync(lambda: self._locate_all(tools, needs, toolchain.installed_dirs(project.tools_dir)))
                ok, log = await anyio.to_thread.run_sync(lambda: self.build(ctx, tools, needs, found, prog_dir))
                missing = self._missing(prog_dir, tests)
        rows = []
        for t in tests:
            status = ("missing" if t["tc_id"] in missing else "external" if not all((prog_dir / f).is_file() for f in t.get("external") or [])
                      else "ready" if can_build else "not built")
            rows.append({**t, "status": status, "missing": missing.get(t["tc_id"], [])})
        write_json(man_path, {"prog_dir": project.rel(prog_dir), "built": can_build, "tools": needs, "toolchain": {n: p for n, (p, _) in found.items()},
                              "problems": why_not if not can_build else [], "tests": rows, "summary": out.summary})
        answers = load_answers(self._q_paths(engine)[1])
        current = self.questions_list(engine)
        kept = [q for q in current if q.id in answers]
        tool_asks = self._tool_questions(project, meta, answers, lack, found)
        asks = [q for _, q in tool_asks] + [q for q in out.questions if q.question.strip()]
        new = assign_question_ids(asks, [q for q in current if q.id not in answers], "PRE", taken={*answers, *(q.id for q in kept)})
        meta["tool_questions"] = {**{k: v for k, v in (meta.get("tool_questions") or {}).items() if k in answers},
                                  **{q.id: tool for (tool, _), q in zip(tool_asks, new)}}
        self.save_questions(engine, [*kept, *new])
        self.write_questions_file(engine)
        meta["inputs"] = snap
        after = {project.rel(f): sha256_file(f) for f in _sw_files(sw)}
        ctx.unchanged = after == before and old.get("tests") == rows
        n_ready = sum(r["status"] == "ready" for r in rows)
        ctx.emit("log", message=f"prepare: {n_ready} of {len(rows)} test(s) have their files in {project.rel(prog_dir)}")
        if not can_build:
            asked = [f"{q.id} ({tool})" for (tool, _), q in zip(tool_asks, new)]
            ctx.emit("warning", message="prepare: the programs are written but not built: " + "; ".join(why_not)
                                        + (f" — asked you where: {', '.join(asked)} (Questions tab)" if asked else " — you said to leave those tests blocked"))
        elif missing:
            ctx.emit("warning", message="prepare: still missing after the fix rounds: " + "; ".join(f"{t}: {', '.join(m[:4])}" for t, m in missing.items()))
        ext = [f"{r['tc_id']}: {', '.join(r['external'])}" for r in rows if r["status"] == "external"]
        if ext:
            ctx.emit("warning", message="prepare: files only you can provide (put them in " + project.rel(prog_dir) + "): " + "; ".join(ext))


def _no_plusargs(man: dict) -> bool:
    """A manifest written before tests carried the plusargs of their run (they were never passed: rv32iv's MNIST tests failed on "a required
    plusarg is missing" once their files were built)."""
    tests = [t for t in man.get("tests") or [] if isinstance(t, dict) and t.get("files")]
    return bool(tests) and all("plusargs" not in t for t in tests)


def _result_model():
    from q3tui.flows.rtl.lib.models import PrepareResult

    return PrepareResult
