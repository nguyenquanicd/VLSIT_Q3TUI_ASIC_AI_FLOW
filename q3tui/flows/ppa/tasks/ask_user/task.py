"""Task `ask_user`: a decision that is yours, as a blocking question with a pick list. Asked once per `key`; answered later, the step runs
again and reads it here. Under auto-answer (pipeline.auto_answer, the gate mode, --yes) nobody is asked: `auto` is taken and said."""
from __future__ import annotations

from q3tui.steps.common import Question, QuestionOption, assign_question_ids, load_answers

TASK = ("ask_user", "a decision of yours, as a question with a pick list; the answer is kept and used by the next run")


def is_auto(step, engine) -> bool:
    pc = engine.project.cfg.pipeline
    return bool(pc.auto_answer or pc.gate_modes.get(step.name) == "auto_answer" or getattr(engine, "_yes", False))


def starts(answer: str | None, *words: str) -> bool:
    a = (answer or "").strip().lower()
    return any(a.startswith(w.lower()) for w in words)


def run(step, ctx, key: str, prefix: str, question: str, options: list[tuple[str, str]], auto: str = "") -> str | None:
    """Your answer to the question `key`, or None while it is awaited. `auto`: the answer an unattended run takes (default: the first option)."""
    engine, auto = ctx.engine, auto or options[0][0]
    if is_auto(step, engine):
        ctx.emit("warning", message=f"auto-answer: {question[:200]} → {auto}")
        step.task(ctx, "ask_user", f"auto-answer: {auto}")
        return auto
    asked = step.read(engine, f"questions/{step.name}.asks.json", {}) or {}  # {question id: key}
    qs = step.questions_list(engine)
    answers = {**(engine.state.accepted_defaults.get(step.name) or {}), **load_answers(step.answers_file(engine))}
    qid = next((q.id for q in qs if asked.get(q.id) == key), None)
    if qid is None:
        q = Question(id="", question=question, blocking=True, kind="design_choice", default_assumption=auto,
                     options=[QuestionOption(label=a, description=b) for a, b in options])
        [q] = assign_question_ids([q], [], prefix, taken={x.id for x in qs} | set(answers))
        qid = q.id
        # an open question of an earlier key is no longer the question
        step.save_questions(engine, [*(x for x in qs if x.id in answers), q])
        step.write(engine, f"questions/{step.name}.asks.json", {**asked, qid: key})
        step.write_questions_file(engine)
    answer = answers.get(qid)
    step.task(ctx, "ask_user", f"{qid}: {answer}" if answer else f"{qid} waits for you: {question}", "done" if answer else "waiting")
    return answer


def withdraw(step, engine) -> None:
    """Take back this step's open question: what it asks about is out of date (answered ones stay as the record)."""
    answers = {**(engine.state.accepted_defaults.get(step.name) or {}), **load_answers(step.answers_file(engine))}
    step.save_questions(engine, [q for q in step.questions_list(engine) if q.id in answers])
    step.write_questions_file(engine)
